import { createServer } from 'node:http'
import { createServer as createHttpsServer } from 'node:https'
import { createHmac, randomBytes } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { once } from 'node:events'
import { digest, matches } from './access.mjs'
import { api, isReady } from './hermes.mjs'
import { attachWebSocket, splitSafeChunks } from './ws.mjs'
import {
  createMediaStore,
  makePreviewVariant,
  MAX_INBOUND_BATCH_BYTES,
  MAX_INBOUND_IMAGES,
  MAX_UPLOAD_BYTES,
  normalizeInboundImage,
  parseMultipartFile
} from './media.mjs'
import { createHermesTranscriber, MAX_AUDIO_UPLOAD_BYTES, sniffAudio } from './stt.mjs'

const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i
const mediaIdRe = /^[a-f0-9]{32}$/
const route = /^\/turns\/([A-Za-z0-9_-]{1,160})\/(events|updates|control|steer)$/
const mediaRoute = /^\/turns\/([A-Za-z0-9_-]{1,160})\/media\/([a-f0-9]{32})$/
const packageFile = new URL('../build/rayneo-hermes.rpk', import.meta.url)
const maxInterim = 1000
const lookupTool = /(^|[._:/-])(read|search|find|grep|glob|list|ls|cat|view|fetch|web|browse|browser|doc|docs|lookup|query|inspect|stat|memory|recall|vision|extract|get)($|[._:/-])/

class Rejected extends Error {
  constructor(status) {
    super('Request rejected')
    this.status = status
  }
}

async function input(req) {
  if (req.headers['content-type']?.split(';')[0].trim() !== 'application/json') throw new Rejected(415)
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    if ((size += chunk.length) > 32768) throw new Rejected(413)
    chunks.push(chunk)
  }
  try {
    const obj = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    if (obj && typeof obj === 'object' && !Array.isArray(obj)) return obj
  } catch { /* 只向客户端返回状态码。 */ }
  throw new Rejected(400)
}

export async function* parseStream(body) {
  const decoder = new TextDecoder()
  let buffer = ''
  for await (const chunk of body) {
    buffer += decoder.decode(chunk, { stream:true })
    let boundary
    while ((boundary = /\r?\n\r?\n/.exec(buffer))) {
      const frame = buffer.slice(0,boundary.index)
      buffer = buffer.slice(boundary.index + boundary[0].length)
      const data = frame.split(/\r?\n/).filter(line => line.startsWith('data:'))
        .map(line => line.slice(5).trimStart()).join('\n')
      if (data && data !== '[DONE]') yield JSON.parse(data)
    }
    if (buffer.length > 12_000_000) throw new Rejected(502)
  }
}

function pendingSteer(value) {
  if (typeof value === 'string') return value.trim() ? [value] : undefined
  if (!Array.isArray(value)) return undefined
  const list = value.filter(item => typeof item === 'string' && item.trim())
  return list.length ? list : undefined
}

function terminal(status, output, steer) {
  if (status === 'completed') {
    const done = { kind:'done', text: typeof output === 'string' ? output : '' }
    const unconsumed = pendingSteer(steer)
    if (unconsumed) done.pendingSteer = unconsumed
    return done
  }
  if (status === 'cancelled' || status === 'interrupted') return { kind:'stopped' }
  if (status === 'failed' || status === 'unknown') return { kind:'failed' }
}

// 只投递当前待处理的提示，绝不沿用重放流里已经过期的审批。
function pending(state) {
  const p = state.pending_controls?.[0] ?? state.approval
  if (!p) return null
  const id = p.prompt_id ?? p.request_id
  const form = p.kind ?? 'approval'
  const generation = p.execution_generation ?? null
  if (!id || !['approval','clarify'].includes(form)) return null
  const lines = form === 'clarify' ? [p.question,...(p.choices ?? [])] : [p.description,p.command]
  const text = lines.filter(line => typeof line === 'string' && line.trim()).join('\n')
  // 不能完整呈现的编辑请求仅允许拒绝，避免盲批。
  const canApprove = Boolean(text && !p.edit && text.length <= 4096 && (!p.choices || p.choices.includes('once')))
  return { id, form, generation, canApprove, text: text.slice(0,4096) || '请在 Mac 上核对操作' }
}

async function control(request, path, data) {
  const {action,id,generation,answer} = data
  if (action === 'stop') return request(path + '/stop', {})
  if (!['once','deny','clarify'].includes(action)) throw new Rejected(400)
  const p = pending(await request(path))
  if (!p || p.id !== id || p.generation !== generation ||
      (action === 'clarify') !== (p.form === 'clarify') ||
      (action === 'once' && !p.canApprove)) throw new Rejected(409)
  const reply = { request_id:id }
  if (generation !== null) reply.execution_generation = generation
  if (action === 'clarify') {
    if (typeof answer !== 'string' || !answer.trim() || answer.length > 4096) throw new Rejected(400)
    reply.answer = answer.trim()
  } else reply.choice = action
  return request(path + '/' + p.form,reply)
}

async function steer(request, path, data, steered) {
  if (typeof data.text !== 'string' || !data.text.trim() || data.text.length > 4096) throw new Rejected(400)
  const state = await request(path)
  if (state?.status !== 'running') throw new Rejected(409)
  let entry = steered.get(path)
  if (!entry) {
    if (steered.size >= 1000) steered.delete(steered.keys().next().value)
    entry = { active: 0, accepted: false }
    steered.set(path, entry)
  }
  entry.active++
  try {
    const result = await request(path + '/steer', { input: data.text.trim() })
    if (result?.accepted === true && (result.run_id === undefined || result.run_id === path.slice(1))) {
      entry.accepted = true
      return { accepted: true }
    }
    if (result?.accepted === false) throw new Rejected(409)
    throw new Rejected(502)
  } finally {
    entry.active--
    if (!entry.accepted && entry.active === 0 && steered.get(path) === entry) steered.delete(path)
  }
}

function consumeSteer(steered, path) {
  const entry = steered?.get(path)
  if (!entry) return false
  if (entry.active === 0) steered.delete(path)
  return true
}

async function finalizeDone(end, resolveMedia) {
  if (!end || end.kind !== 'done' || !resolveMedia) return end
  const resolved = await resolveMedia(end.text)
  const out = { ...end, text: resolved.text }
  if (resolved.images.length) out.images = resolved.images
  return out
}

function clipText(value, limit) {
  if (value.length <= limit) return value
  return Array.from(value).slice(0, limit).join('')
}

function hasToolError(error) {
  return typeof error === 'string' ? error.trim().length > 0 : Boolean(error)
}

function activityText(item) {
  if (item.event === 'tool.started') {
    const name = typeof item.tool === 'string' ? item.tool.trim().toLowerCase() : ''
    return lookupTool.test(name) ? '正在查阅资料' : '正在执行操作'
  }
  if (item.event === 'tool.completed') {
    return hasToolError(item.error) ? '操作遇到问题正在等待处理' : '正在继续处理'
  }
  return ''
}

function getProgress(progressState, path) {
  if (!progressState) return null
  let entry = progressState.get(path)
  if (!entry) {
    if (progressState.size >= 1000) progressState.delete(progressState.keys().next().value)
    entry = { hasInterim: false, lastActivity: null }
    progressState.set(path, entry)
  }
  return entry
}

// 旧版 SSE 和手机版分段读取共用同一份事件过滤及游标规则。
async function* changes(path, request, last, signal, wasSteered, resolveMedia, progress = false, progressState) {
  const response = await request(path + '/events', undefined, {
    headers: { 'Last-Event-ID':String(last), Accept:'text/event-stream' }, signal
  })
  const state = progress ? getProgress(progressState, path) : null
  for await (const item of parseStream(response.body)) {
    const finished = terminal(item.event?.replace(/^run\./,''), item.output, item.pending_steer)
    if (finished) {
      progressState?.delete(path)
      const hadSteer = wasSteered?.()
      if (finished.kind === 'done' && item.pending_steer === undefined && hadSteer) {
        try {
          const unconsumed = pendingSteer((await request(path))?.pending_steer)
          if (unconsumed) finished.pendingSteer = unconsumed
        } catch { /* 已收到终稿，不因补充查询失败丢弃结果。 */ }
      }
      yield await finalizeDone(finished, resolveMedia)
      return
    }
    if (item.event === 'message.delta' && typeof item.delta === 'string' &&
        Number.isSafeInteger(item.seq) && item.seq > last) {
      last = item.seq
      if (state) state.lastActivity = null
      yield { kind:'delta', text:item.delta, seq:last }
    } else if (progress && item.event === 'message.interim' && typeof item.text === 'string' &&
        Number.isSafeInteger(item.seq) && item.seq > last) {
      if (state) {
        state.hasInterim = true
        state.lastActivity = null
      }
      const trimmed = item.text.trim()
      if (!trimmed) continue
      last = item.seq
      yield { kind:'interim', text:clipText(trimmed, maxInterim), alreadyStreamed:item.already_streamed === true, seq:last }
    } else if (progress && !state?.hasInterim &&
        (item.event === 'tool.started' || item.event === 'tool.completed') &&
        Number.isSafeInteger(item.seq) && item.seq > last) {
      const text = activityText(item)
      if (!text) continue
      if (state?.lastActivity && state.lastActivity.text === text && item.seq > state.lastActivity.seq) continue
      last = item.seq
      if (state) state.lastActivity = { text, seq: last }
      yield { kind:'activity', text, seq:last }
    } else if (/^(approval|clarify)\.(request|responded|settled)$/.test(item.event)) {
      yield { kind:'prompt',prompt:pending(await request(path)) }
    }
  }
}

// 手机只需普通 JSON 请求。先核对终态和审批，避免断线后依赖仍然存活的事件流。
async function updates(signal, path, request, after, steered, resolveMedia, progress = false, progressState) {
  if (!Number.isSafeInteger(after) || after < -1) throw new Rejected(400)
  const state = await request(path)
  const end = terminal(state.status,state.output,state.pending_steer)
  if (end) { steered?.delete(path); progressState?.delete(path); return [await finalizeDone(end, resolveMedia)] }
  const prompt = pending(state)
  const batch = [{kind:'prompt',prompt}]
  if (prompt || signal?.aborted) return batch

  const abort = new AbortController()
  const close = () => abort.abort()
  signal?.addEventListener('abort', close, { once: true })
  let limit = setTimeout(close,14000)
  let shortened = false
  try {
    for await (const event of changes(path,request,after,abort.signal,() => consumeSteer(steered,path),resolveMedia,progress,progressState)) {
      if (event.kind === 'prompt' && !event.prompt) continue
      if (event.kind === 'activity' && batch.at(-1)?.kind === 'activity') {
        batch[batch.length - 1] = event
      } else {
        batch.push(event)
      }
      if (event.kind !== 'delta' && event.kind !== 'interim' && event.kind !== 'activity') break
      if (batch.length >= 65) break
      if (!shortened) {
        shortened = true
        clearTimeout(limit)
        limit = setTimeout(close,250)
      }
    }
  } catch (error) {
    // 状态查询已成功。上游流到期或中断时交付已读片段，下次从原任务补读。
    if (!abort.signal.aborted && !(error instanceof Rejected) && !(error instanceof TypeError)) throw error
  } finally {
    clearTimeout(limit)
    signal?.removeEventListener('abort', close)
    close()
  }
  return batch
}

async function stream(req, res, path, request, stillPaired, steered, resolveMedia, progress = false, progressState) {
  const last = Number(req.headers['last-event-id'] ?? -1)
  if (!Number.isSafeInteger(last) || last < -1) throw new Rejected(400)
  const abort = new AbortController()
  res.on('close', () => abort.abort())
  const state = await request(path)
  const end = terminal(state.status,state.output,state.pending_steer)
  const emit = async payload => {
    if (!res.write('data: ' + JSON.stringify(payload) + '\n\n')) {
      await once(res,'drain',{ signal:abort.signal })
    }
  }
  res.writeHead(200, { 'Content-Type':'text/event-stream; charset=utf-8','X-Accel-Buffering':'no' })
  if (end) { steered?.delete(path); progressState?.delete(path); await emit(await finalizeDone(end, resolveMedia)); return }
  const pulse = setInterval(() => {
    if (!stillPaired()) { abort.abort(); res.end(); return }
    res.write(': live\n\n')
  }, 10000)
  try {
    await emit({ kind:'prompt',prompt:pending(state) })
    for await (const event of changes(path,request,last,abort.signal,() => consumeSteer(steered,path),resolveMedia,progress,progressState)) await emit(event)
  } finally {
    clearInterval(pulse)
    abort.abort()
  }
}

function createCore({ key, send = fetch, mediaOptions, transcribe }) {
  const steered = new Map()
  const mediaStore = createMediaStore(mediaOptions?.store)
  const stt = typeof transcribe === 'function' ? { transcribe, close() {} } : createHermesTranscriber()
  const progressState = new Map()
  const ticket = (device,id) => createHmac('sha256',key).update('rayneo/' + device + '/' + id).digest('hex')
  async function request(path, body, opts={}) {
    const response = await send(api + '/runs' + path, {
      method:body ? 'POST' : 'GET', body:body ? JSON.stringify(body) : undefined,
      headers:{ Authorization:'Bearer '+key, 'Content-Type':'application/json', ...opts.headers },
      signal:opts.signal ?? AbortSignal.timeout(opts.timeoutMs ?? 15000), redirect:'error'
    })
    if (!response.ok) {
      await response.body?.cancel()
      throw new Rejected(response.status === 409 ? 409 : 502)
    }
    return opts.signal ? response : response.json()
  }

  function resolveOutboundMedia(device, id, mediaId, preview) {
    const item = mediaStore.getOutboundImage(device, id, mediaId)
    if (!item) throw new Rejected(404)
    let body = item.data
    let mime = item.mime
    if (preview) {
      item.preview ??= makePreviewVariant(item.data, item.mime, mediaOptions)
      if (!item.preview) throw new Rejected(502)
      body = item.preview.data
      mime = item.preview.mime
    }
    return { body, mime }
  }

  async function submitTurn(device, data) {
    if (typeof data.id !== 'string' || !uuid.test(data.id) || typeof data.chat !== 'string' ||
        !uuid.test(data.chat) || typeof data.text !== 'string' || data.text.length > 4096) {
      throw new Rejected(400)
    }
    const text = data.text.trim()
    const resolvedImages = []
    if (data.images !== undefined) {
      if (!Array.isArray(data.images) || !data.images.length || data.images.length > MAX_INBOUND_IMAGES) {
        throw new Rejected(400)
      }
      const seen = new Set()
      let totalBytes = 0
      for (const id of data.images) {
        if (typeof id !== 'string' || !mediaIdRe.test(id) || seen.has(id)) throw new Rejected(400)
        seen.add(id)
        const stored = mediaStore.getUpload(device, id)
        if (!stored) throw new Rejected(404)
        totalBytes += stored.size
        if (totalBytes > MAX_INBOUND_BATCH_BYTES) throw new Rejected(413)
        resolvedImages.push(stored)
      }
    }
    if (!text && !resolvedImages.length) throw new Rejected(400)
    const session = 'rayneo-' + digest(device + data.chat).slice(0,32)
    let upstreamInput = text
    if (resolvedImages.length) {
      const promptText = text || (resolvedImages.length > 1 ? '请查看这些图片。' : '请查看这张图片。')
      upstreamInput = [{
        role: 'user',
        content: [
          { type: 'text', text: promptText },
          ...resolvedImages.map(img => ({
            type: 'image_url',
            image_url: { url: `data:${img.mime};base64,${img.data.toString('base64')}` }
          }))
        ]
      }]
    }
    const result = await request('', { input:upstreamInput, session_id:session }, {
      headers:{ 'Idempotency-Key':'rayneo-' + digest(device + data.id) },
      timeoutMs: resolvedImages.length ? 25000 : 15000
    })
    const id = result.run_id
    if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{1,160}$/.test(id)) throw new Rejected(502)
    return { id, ticket:ticket(device,id) }
  }

  async function dispatchJson({ method, url, device, ticketHeader, progressHeader, readBody, signal, recheck }) {
    const get = method === 'GET'
    const post = method === 'POST'
    if (get && url === '/ready') {
      if (!await isReady(key)) throw new Rejected(503)
      return { ok: true }
    }
    if (post && url === '/turns') {
      return submitTurn(device, await readBody())
    }
    const match = route.exec(url)
    if (!match) throw new Rejected(404)
    const [,id,action] = match
    if (!matches(ticket(device,id),ticketHeader)) throw new Rejected(403)
    const resolveMedia = output => mediaStore.resolveOutbound(device, id, output, mediaOptions)
    if (post && action === 'updates') {
      const data = await readBody()
      const progress = data.progress === true || progressHeader === '1'
      const batch = await updates(signal,'/'+id,request,data.after,steered,resolveMedia,progress,progressState)
      if (recheck && !recheck()) throw new Rejected(401)
      return batch
    }
    if (post && action === 'control') {
      await control(request,'/'+id,await readBody())
      return { ok: true }
    }
    if (post && action === 'steer') {
      return steer(request,'/'+id,await readBody(),steered)
    }
    throw new Rejected(405)
  }

  async function transcribeAudio(raw) {
    const audio = sniffAudio(raw)
    if (!audio) throw new Rejected(400)
    const result = await stt.transcribe({ data: raw, mime: audio.mime, ext: audio.ext })
    const text = typeof result?.text === 'string' ? result.text.trim().slice(0, 4096) : ''
    return { text }
  }

  return { steered, progressState, mediaStore, ticket, request, resolveOutboundMedia, dispatchJson, transcribeAudio, close: () => stt.close?.() }
}

export function createBridge({ owner, access, key, identify, send = fetch, mediaOptions, transcribe }) {
  if (!owner || !key || typeof identify !== 'function') throw new Error('Missing configuration')
  const core = createCore({ key, send, mediaOptions, transcribe })

  const server = createServer({requestTimeout:60000}, async (req,res) => {
    res.setHeader('Cache-Control','no-store')
    res.setHeader('Content-Type','application/json; charset=utf-8')
    res.setHeader('X-Content-Type-Options','nosniff')
    const ok = (data = {ok:true}) => res.end(JSON.stringify(data))
    try {
      if (req.headers['tailscale-user-login'] !== owner) throw new Rejected(403)
      const get = req.method === 'GET'
      const post = req.method === 'POST'
      const parsedUrl = new URL(req.url ?? '/', 'http://127.0.0.1')
      const pathname = parsedUrl.pathname
      if (get && req.url === '/health') return ok()
      if (get && req.url === '/rayneo-hermes.rpk') {
        const bytes = await readFile(packageFile)
        res.setHeader('Content-Type','application/octet-stream')
        res.setHeader('Content-Disposition','attachment; filename="rayneo-hermes.rpk"')
        return res.end(bytes)
      }
      const node = await identify(req)
      if (!access.allows(node)) throw new Rejected(403)
      if (post && req.url === '/device') {
        if (Object.keys(await input(req)).length) throw new Rejected(400)
        const token = access.issueFor(node)
        if (!token) throw new Rejected(403)
        return ok({token})
      }
      const device = access.verifyFor(node,req.headers.authorization)
      if (!device) throw new Rejected(401)
      if (post && pathname === '/media') {
        const raw = await parseMultipartFile(req, mediaOptions?.maxUploadBytes ?? MAX_UPLOAD_BYTES)
        const normalized = normalizeInboundImage(raw, mediaOptions)
        if (!normalized) throw new Rejected(400)
        return ok(core.mediaStore.saveUpload(device, normalized))
      }
      if (post && pathname === '/audio/transcribe') {
        const raw = await parseMultipartFile(req, mediaOptions?.maxAudioUploadBytes ?? MAX_AUDIO_UPLOAD_BYTES)
        return ok(await core.transcribeAudio(raw))
      }
      const mediaMatch = mediaRoute.exec(pathname)
      if (mediaMatch) {
        if (!get) throw new Rejected(405)
        const [, id, mediaId] = mediaMatch
        if (!matches(core.ticket(device, id), req.headers['x-rayneo-ticket'])) throw new Rejected(403)
        const { body, mime } = core.resolveOutboundMedia(device, id, mediaId, parsedUrl.searchParams.get('variant') === 'preview')
        res.setHeader('Content-Type', mime)
        res.setHeader('Content-Length', String(body.length))
        return res.end(body)
      }
      const match = route.exec(req.url)
      if (get && match?.[2] === 'events') {
        const [, id] = match
        if (!matches(core.ticket(device, id), req.headers['x-rayneo-ticket'])) throw new Rejected(403)
        const resolveMedia = output => core.mediaStore.resolveOutbound(device, id, output, mediaOptions)
        const progress = req.headers['x-rayneo-progress'] === '1'
        await stream(req,res,'/'+id,core.request,() => access.verifyFor(node,req.headers.authorization) === device,core.steered,resolveMedia,progress,core.progressState)
        return res.end()
      }
      const closeAbort = new AbortController()
      const onClose = () => closeAbort.abort()
      res.once('close', onClose)
      try {
        const result = await core.dispatchJson({
          method: req.method,
          url: req.url,
          device,
          ticketHeader: req.headers['x-rayneo-ticket'],
          progressHeader: req.headers['x-rayneo-progress'],
          readBody: () => input(req),
          signal: closeAbort.signal,
          recheck: () => access.verifyFor(node,req.headers.authorization) === device
        })
        return ok(result)
      } finally {
        res.off('close', onClose)
      }
    } catch (err) {
      // 不把 Hermes 的工具参数、堆栈、令牌或异常正文送到手机或日志。
      const status = err instanceof Rejected ? err.status :
        (Number.isInteger(err?.status) && err.status >= 400 && err.status < 600 ? err.status : 502)
      if (!res.headersSent) res.statusCode = status
      res.end()
    }
  })
  server.on('close', () => core.close())
  return server
}

function sendWsReply(ws, rid, status, data) {
  const payload = data === undefined ? { rid, status } : { rid, status, data }
  const text = JSON.stringify(payload)
  if (Buffer.byteLength(text, 'utf8') <= 48000) {
    ws.send(text)
    return
  }
  const encoded = JSON.stringify(data)
  const chunks = splitSafeChunks(encoded, 12000)
  for (let i = 0; i < chunks.length; i++) {
    ws.send(JSON.stringify({ rid, status, part: i, total: chunks.length, raw: chunks[i] }))
  }
}

export function createLanBridge({ key, tlsKey, cert, lanAccess, send = fetch, mediaOptions, allowAddress, onStage, transcribe }) {
  if (!key || !tlsKey || !cert || !lanAccess) throw new Error('Missing LAN bridge configuration')
  const core = createCore({ key, send, mediaOptions, transcribe })
  const maxUploadBytes = mediaOptions?.maxUploadBytes ?? MAX_UPLOAD_BYTES
  const maxAudioUploadBytes = mediaOptions?.maxAudioUploadBytes ?? MAX_AUDIO_UPLOAD_BYTES
  const server = createHttpsServer({ key: tlsKey, cert }, (_req, res) => {
    res.statusCode = 404
    res.end()
  })

  attachWebSocket(server, {
    path: '/ws',
    protocol: 'rayneo.hermes.v1',
    maxPayloadBytes: 65536,
    allowRequest: (_req, socket) => !allowAddress || allowAddress(socket.remoteAddress),
    onConnection(ws) {
      const inflight = new Map()
      const stagedUploads = new Map()
      ws.onClose(() => {
        for (const controller of inflight.values()) controller.abort()
        inflight.clear()
        stagedUploads.clear()
      })
      ws.onMessage(raw => {
        let msg
        try { msg = JSON.parse(raw) } catch { return }
        if (!msg || typeof msg !== 'object' || Array.isArray(msg)) return
        const rid = typeof msg.rid === 'string' && msg.rid.length > 0 && msg.rid.length <= 64 ? msg.rid : ''
        if (!rid) return
        if (msg.cancel === true) {
          inflight.get(rid)?.abort()
          inflight.delete(rid)
          return
        }
        const method = msg.method
        const url = msg.path
        if ((method !== 'GET' && method !== 'POST') || typeof url !== 'string' || !url.startsWith('/')) {
          sendWsReply(ws, rid, 400)
          return
        }
        const controller = new AbortController()
        inflight.set(rid, controller)
        void (async () => {
          let status = 200
          let data
          try {
            const parsedUrl = new URL(url, 'http://127.0.0.1')
            const pathname = parsedUrl.pathname
            if (method === 'POST' && pathname === '/device') {
              const body = msg.body ?? {}
              if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).length) {
                throw new Rejected(400)
              }
              data = { token: lanAccess.issue() }
              return
            }
            const device = lanAccess.verify(msg.token)
            if (!device) throw new Rejected(401)
            if (method === 'POST' && pathname === '/media/start') {
              if (stagedUploads.size >= 8) throw new Rejected(429)
              const uploadId = randomBytes(12).toString('hex')
              stagedUploads.set(uploadId, { device, kind: 'image', chunks: [], size: 0 })
              data = { uploadId }
              return
            }
            if (method === 'POST' && pathname === '/media/chunk') {
              const body = msg.body
              const staged = typeof body?.uploadId === 'string' ? stagedUploads.get(body.uploadId) : null
              if (!staged || staged.device !== device || staged.kind !== 'image' || typeof body?.base64 !== 'string' || !body.base64) {
                throw new Rejected(400)
              }
              const chunk = Buffer.from(body.base64, 'base64')
              if (!chunk.length) throw new Rejected(400)
              staged.size += chunk.length
              if (staged.size > maxUploadBytes) {
                stagedUploads.delete(body.uploadId)
                throw new Rejected(413)
              }
              staged.chunks.push(chunk)
              data = { ok: true }
              return
            }
            if (method === 'POST' && pathname === '/media/finish') {
              const body = msg.body
              const staged = typeof body?.uploadId === 'string' ? stagedUploads.get(body.uploadId) : null
              if (!staged || staged.device !== device || staged.kind !== 'image') throw new Rejected(404)
              stagedUploads.delete(body.uploadId)
              const normalized = normalizeInboundImage(Buffer.concat(staged.chunks), mediaOptions)
              if (!normalized) throw new Rejected(400)
              data = core.mediaStore.saveUpload(device, normalized)
              return
            }
            if (method === 'POST' && pathname === '/audio/start') {
              if (stagedUploads.size >= 8) throw new Rejected(429)
              const uploadId = randomBytes(12).toString('hex')
              stagedUploads.set(uploadId, { device, kind: 'audio', chunks: [], size: 0 })
              data = { uploadId }
              return
            }
            if (method === 'POST' && pathname === '/audio/chunk') {
              const body = msg.body
              const staged = typeof body?.uploadId === 'string' ? stagedUploads.get(body.uploadId) : null
              if (!staged || staged.device !== device || staged.kind !== 'audio' || typeof body?.base64 !== 'string' || !body.base64) {
                throw new Rejected(400)
              }
              const chunk = Buffer.from(body.base64, 'base64')
              if (!chunk.length) throw new Rejected(400)
              staged.size += chunk.length
              if (staged.size > maxAudioUploadBytes) {
                stagedUploads.delete(body.uploadId)
                throw new Rejected(413)
              }
              staged.chunks.push(chunk)
              data = { ok: true }
              return
            }
            if (method === 'POST' && pathname === '/audio/finish') {
              const body = msg.body
              const staged = typeof body?.uploadId === 'string' ? stagedUploads.get(body.uploadId) : null
              if (!staged || staged.device !== device || staged.kind !== 'audio') throw new Rejected(404)
              stagedUploads.delete(body.uploadId)
              data = await core.transcribeAudio(Buffer.concat(staged.chunks))
              return
            }
            const mediaMatch = mediaRoute.exec(pathname)
            if (mediaMatch) {
              if (method !== 'GET') throw new Rejected(405)
              const [, id, mediaId] = mediaMatch
              if (!matches(core.ticket(device, id), typeof msg.ticket === 'string' ? msg.ticket : undefined)) {
                throw new Rejected(403)
              }
              const { body, mime } = core.resolveOutboundMedia(device, id, mediaId, parsedUrl.searchParams.get('variant') === 'preview')
              data = { mime, base64: body.toString('base64') }
              return
            }
            data = await core.dispatchJson({
              method,
              url,
              device,
              ticketHeader: typeof msg.ticket === 'string' ? msg.ticket : undefined,
              readBody: async () => {
                const body = msg.body
                if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Rejected(400)
                if (Buffer.byteLength(JSON.stringify(body), 'utf8') > 32768) throw new Rejected(413)
                return body
              },
              signal: controller.signal,
              recheck: () => lanAccess.verify(msg.token) === device
            })
          } catch (err) {
            status = err instanceof Rejected ? err.status :
              (Number.isInteger(err?.status) && err.status >= 400 && err.status < 600 ? err.status : 502)
            data = undefined
          } finally {
            inflight.delete(rid)
            const stage = url === '/ready' ? 'ready' : url === '/device' ? 'device' : ''
            if (stage) onStage?.(stage, status)
            if (!ws.closed && !controller.signal.aborted) {
              sendWsReply(ws, rid, status, data)
            }
          }
        })()
      })
    }
  })

  server.on('close', () => core.close())
  return server
}
