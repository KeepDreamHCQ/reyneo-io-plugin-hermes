import { AbortSignal, Buffer, crypto, fetch, files, http, timers, WebSocketClient, type Timeout } from 'rapp'
import manifest from '../manifest.json' with { type: 'json' }

const mediaIdRe = /^[a-f0-9]{32}$/
const mimeRe = /^image\/[a-z0-9.+-]+$/i
const WSS_PROTOCOL = 'rayneo.hermes.v1'
const UPLOAD_CHUNK_BYTES = 24 * 1024

export type Endpoint =
  | { transport: 'https'; host: string }
  | { transport: 'wss'; host: string; port: number; fingerprint: string }

export type Question = { id: string; chat: string; text: string; images?: string[] }
export type Receipt = { id: string; ticket: string }
export type UploadedMedia = { id: string; mime: string; size: number }
export type TurnImage = { id: string; mime: string; size: number; alt?: string }
export type Prompt = {
  id: string
  generation: number | null
  form: 'approval' | 'clarify'
  text: string
  canApprove: boolean
}
export type Action = 'stop' | 'once' | 'deny' | 'clarify'
export type Update =
  | { kind: 'delta'; seq: number; text: string }
  | { kind: 'interim'; seq: number; text: string; alreadyStreamed: boolean }
  | { kind: 'activity'; seq: number; text: string }
  | { kind: 'prompt'; prompt: Prompt | null }
export type End = { kind: 'done'; text: string; images?: TurnImage[]; pendingSteer?: string[] } | { kind: 'stopped' | 'failed' }

export class HttpError extends Error {
  status: number
  constructor(status: number) {
    super('HTTP ' + status)
    this.status = status
  }
}

export class TransportError extends Error {
  code: string
  constructor(code: string, message?: string) {
    super(message || code)
    this.code = code
  }
}

let currentEndpoint: Endpoint = {
  transport: 'https',
  host: manifest.networkHosts[0] ?? ''
}

type ChunkState = {
  status: number
  total: number
  count: number
  parts: Array<string | undefined>
}

type PendingCall = {
  resolve: (value: unknown) => void
  reject: (err: unknown) => void
  timer: Timeout
  onAbort?: () => void
  signal?: AbortSignal
  chunks?: ChunkState
}

class LanRpcClient {
  private ws: WebSocketClient | null = null
  private wsKey = ''
  private connecting: Promise<WebSocketClient> | null = null
  private pending = new Map<string, PendingCall>()
  private seq = 0

  private endpointKey(ep: Extract<Endpoint, { transport: 'wss' }>) {
    return `${ep.host}:${ep.port}:${ep.fingerprint}`
  }

  private rejectAll(err: unknown) {
    for (const [, entry] of this.pending) {
      timers.clearTimeout(entry.timer)
      if (entry.signal && entry.onAbort) entry.signal.removeEventListener('abort', entry.onAbort)
      entry.reject(err)
    }
    this.pending.clear()
  }

  async close() {
    const socket = this.ws
    this.ws = null
    this.wsKey = ''
    this.connecting = null
    this.rejectAll(new Error('cancelled'))
    if (socket) {
      try { await socket.close({ code: 1000, reason: 'switch' }) } catch { /* ignore */ }
    }
  }

  private async ensureOpen(ep: Extract<Endpoint, { transport: 'wss' }>): Promise<WebSocketClient> {
    const key = this.endpointKey(ep)
    if (this.ws && this.wsKey === key && this.ws.state === 'open') return this.ws
    if (this.connecting && this.wsKey === key) return this.connecting
    if (this.ws && this.wsKey !== key) await this.close()

    this.wsKey = key
    const client = new WebSocketClient()
    let lastErrorCode = ''
    client.onMessage(raw => {
      if (typeof raw !== 'string') return
      this.handleMessage(raw)
    })
    client.onError(err => {
      lastErrorCode = err?.code || 'NETWORK_ERROR'
      if (this.ws === client) {
        this.ws = null
        this.rejectAll(new TransportError(lastErrorCode, err?.message))
      }
    })
    client.onClose(event => {
      if (this.ws === client) {
        this.ws = null
        const code = event?.errorCode || lastErrorCode || 'CONNECTION_CLOSED'
        this.rejectAll(new TransportError(code))
      }
    })

    const url = `wss://${ep.host}:${ep.port}/ws`
    const attempt = client.connect({
      url,
      certificateSha256: ep.fingerprint,
      protocols: [WSS_PROTOCOL],
      connectTimeoutMs: 10000
    }).then(() => {
      if (this.wsKey !== key) {
        void client.close({ code: 1000 }).catch(() => {})
        throw new Error('cancelled')
      }
      this.ws = client
      return client
    }).catch(err => {
      const code = typeof (err as { code?: unknown })?.code === 'string'
        ? (err as { code: string }).code : (lastErrorCode || 'NETWORK_ERROR')
      throw new TransportError(code, (err as Error)?.message)
    }).finally(() => {
      if (this.connecting === attempt) this.connecting = null
    })

    this.connecting = attempt
    return attempt
  }

  private settle(rid: string, status: number, data: unknown) {
    const entry = this.pending.get(rid)
    if (!entry) return
    this.pending.delete(rid)
    timers.clearTimeout(entry.timer)
    if (entry.signal && entry.onAbort) entry.signal.removeEventListener('abort', entry.onAbort)
    if (status < 200 || status >= 300) entry.reject(new HttpError(status))
    else entry.resolve(data)
  }

  private handleMessage(raw: string) {
    let msg: Record<string, unknown>
    try { msg = JSON.parse(raw) as Record<string, unknown> } catch { return }
    const rid = typeof msg.rid === 'string' ? msg.rid : ''
    const status = typeof msg.status === 'number' && Number.isInteger(msg.status) ? msg.status : 502
    const entry = rid ? this.pending.get(rid) : undefined
    if (!entry) return

    if (typeof msg.part === 'number' && typeof msg.total === 'number' && typeof msg.raw === 'string') {
      const total = msg.total
      const part = msg.part
      if (!Number.isInteger(total) || total <= 0 || total > 1024 || !Number.isInteger(part) || part < 0 || part >= total) {
        this.settle(rid, 502, undefined)
        return
      }
      entry.chunks ??= { status, total, count: 0, parts: Array<string | undefined>(total) }
      if (entry.chunks.parts[part] === undefined) {
        entry.chunks.parts[part] = msg.raw
        entry.chunks.count++
      }
      if (entry.chunks.count === entry.chunks.total) {
        try {
          const parsed = JSON.parse(entry.chunks.parts.join(''))
          this.settle(rid, entry.chunks.status, parsed)
        } catch {
          this.settle(rid, 502, undefined)
        }
      }
      return
    }
    this.settle(rid, status, msg.data)
  }

  async call<T>(
    ep: Extract<Endpoint, { transport: 'wss' }>,
    method: 'GET' | 'POST',
    path: string,
    token: string,
    body?: object,
    receipt?: Receipt,
    cancel?: AbortSignal,
    timeoutMs = 18000
  ): Promise<T> {
    if (cancel?.aborted) throw new Error('cancelled')
    const socket = await this.ensureOpen(ep)
    if (cancel?.aborted) throw new Error('cancelled')
    const rid = String(++this.seq)
    const frame: Record<string, unknown> = { rid, method, path }
    if (token) frame.token = token
    if (receipt) frame.ticket = receipt.ticket
    if (body !== undefined) frame.body = body

    return new Promise<T>((resolve, reject) => {
      const sendCancel = () => {
        if (socket.state === 'open') {
          void socket.send(JSON.stringify({ rid, cancel: true })).catch(() => {})
        }
      }
      const timer = timers.setTimeout(() => {
        const entry = this.pending.get(rid)
        if (!entry) return
        this.pending.delete(rid)
        if (entry.signal && entry.onAbort) entry.signal.removeEventListener('abort', entry.onAbort)
        sendCancel()
        reject(new TransportError('TIMEOUT'))
      }, timeoutMs)

      const onAbort = () => {
        const entry = this.pending.get(rid)
        if (!entry) return
        this.pending.delete(rid)
        timers.clearTimeout(entry.timer)
        sendCancel()
        reject(new Error('cancelled'))
      }

      if (cancel) cancel.addEventListener('abort', onAbort, { once: true })
      this.pending.set(rid, {
        resolve: resolve as (v: unknown) => void,
        reject,
        timer,
        signal: cancel,
        onAbort
      })

      void socket.send(JSON.stringify(frame)).catch(err => {
        const entry = this.pending.get(rid)
        if (!entry) return
        this.pending.delete(rid)
        timers.clearTimeout(entry.timer)
        if (entry.signal && entry.onAbort) entry.signal.removeEventListener('abort', entry.onAbort)
        const code = typeof (err as { code?: unknown })?.code === 'string'
          ? (err as { code: string }).code : 'NETWORK_ERROR'
        reject(new TransportError(code, (err as Error)?.message))
      })
    })
  }
}

const lanRpc = new LanRpcClient()

export function getEndpoint(): Endpoint {
  return currentEndpoint
}

export function setEndpoint(endpoint: Endpoint) {
  const same = currentEndpoint.transport === endpoint.transport &&
    currentEndpoint.host === endpoint.host &&
    (currentEndpoint.transport === 'https' ||
      (endpoint.transport === 'wss' && currentEndpoint.port === endpoint.port && currentEndpoint.fingerprint === endpoint.fingerprint))
  if (!same) {
    void lanRpc.close()
    currentEndpoint = endpoint
  }
}

export async function disconnectClient(): Promise<void> {
  await lanRpc.close()
}

function httpsBase(ep: Extract<Endpoint, { transport: 'https' }>): string {
  return 'https://' + ep.host
}

function headers(token: string, receipt?: Receipt): Record<string,string> {
  const out: Record<string,string> = { 'Content-Type': 'application/json' }
  if (token) out.Authorization = 'Bearer ' + token
  if (receipt) out['X-Rayneo-Ticket'] = receipt.ticket
  return out
}

async function request<T>(path: string, token: string, body?: object, receipt?: Receipt,
                          cancel?: AbortSignal, timeoutMs = 18000): Promise<T> {
  const ep = currentEndpoint
  if (ep.transport === 'wss') {
    return lanRpc.call<T>(ep, body ? 'POST' : 'GET', path, token, body, receipt, cancel, timeoutMs)
  }
  const timeout = AbortSignal.timeout(timeoutMs)
  const result = await fetch(httpsBase(ep) + path, {
    method: body ? 'POST' : 'GET', headers: headers(token,receipt),
    body: body ? JSON.stringify(body) : undefined, redirect: 'error',
    signal: cancel ? AbortSignal.any([timeout,cancel]) : timeout
  })
  if (!result.ok) throw new HttpError(result.status)
  return JSON.parse(await result.text()) as T
}

export async function pairDevice(): Promise<string> {
  const { token } = await request<{token: string}>('/device', '', {})
  if (typeof token !== 'string' || !/^[a-f0-9]{64}$/.test(token)) throw new HttpError(502)
  return token
}

export async function ready(token: string) {
  const response = await request<{ok:boolean}>('/ready', token)
  if (!response?.ok) throw new HttpError(503)
}

export async function submit(token: string, question: Question): Promise<Receipt> {
  const receipt = await request<Receipt>('/turns', token, question)
  if (!receipt || !/^[A-Za-z0-9_-]{1,160}$/.test(receipt.id) || !/^[a-f0-9]{64}$/.test(receipt.ticket)) {
    throw new HttpError(502)
  }
  return receipt
}

export async function control(token: string, receipt: Receipt, action: Action, prompt?: Prompt, answer?: string) {
  return request('/turns/' + receipt.id + '/control', token,
    { action, id: prompt?.id, generation: prompt?.generation, answer }, receipt)
}

export async function steer(token: string, receipt: Receipt, text: string): Promise<void> {
  let response: unknown
  try {
    response = await request<unknown>('/turns/' + receipt.id + '/steer', token, { text }, receipt)
  } catch (err) {
    if (err instanceof HttpError) throw err
    if (err instanceof SyntaxError) throw new HttpError(502)
    throw err
  }
  if (!response || typeof response !== 'object' || (response as { accepted?: unknown }).accepted !== true) {
    throw new HttpError(502)
  }
}

function transferStatus(err: unknown): number | null {
  if (!err || typeof err !== 'object') return null
  const code = (err as { statusCode?: unknown }).statusCode
  return typeof code === 'number' && Number.isInteger(code) && code >= 100 && code <= 599 ? code : null
}

function safeFilename(name: string): string {
  const cleaned = name.replace(/[^A-Za-z0-9_.-]/g, '_').slice(0, 64)
  return cleaned && !cleaned.startsWith('.') ? cleaned : 'photo.jpg'
}

function validateUploadedMedia(parsed: unknown): UploadedMedia {
  const obj = parsed as { id?: unknown; mime?: unknown; size?: unknown }
  if (!obj || typeof obj !== 'object' || typeof obj.id !== 'string' || !mediaIdRe.test(obj.id) ||
      typeof obj.mime !== 'string' || !mimeRe.test(obj.mime) ||
      typeof obj.size !== 'number' || !Number.isSafeInteger(obj.size) || obj.size <= 0) {
    throw new HttpError(502)
  }
  return { id: obj.id, mime: obj.mime, size: obj.size }
}

export async function uploadImage(token: string, ref: string, filename = 'photo.jpg',
                                  cancel?: AbortSignal): Promise<UploadedMedia> {
  if (cancel?.aborted) throw new Error('cancelled')
  const ep = currentEndpoint
  const isMediaRef = ref.startsWith('media://')
  if (ep.transport === 'wss') {
    const tmpPath = isMediaRef
      ? 'uploads/u_' + crypto.randomUUID().replace(/-/g, '') + '.bin'
      : ref
    try {
      if (isMediaRef) {
        await files.promises.mkdir('uploads', { recursive: true })
        await files.copy(ref, tmpPath, { overwrite: true })
      }
      if (cancel?.aborted) throw new Error('cancelled')
      const bytes = await files.promises.readFile(tmpPath)
      const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes)
      const started = await lanRpc.call<{ uploadId?: unknown }>(ep, 'POST', '/media/start', token, {}, undefined, cancel, 20000)
      if (typeof started?.uploadId !== 'string' || !started.uploadId) throw new HttpError(502)
      for (let offset = 0; offset < buf.length; offset += UPLOAD_CHUNK_BYTES) {
        if (cancel?.aborted) throw new Error('cancelled')
        const slice = buf.subarray(offset, Math.min(offset + UPLOAD_CHUNK_BYTES, buf.length))
        await lanRpc.call(ep, 'POST', '/media/chunk', token, {
          uploadId: started.uploadId,
          base64: slice.toString('base64')
        }, undefined, cancel, 20000)
      }
      const done = await lanRpc.call<unknown>(ep, 'POST', '/media/finish', token, {
        uploadId: started.uploadId
      }, undefined, cancel, 30000)
      return validateUploadedMedia(done)
    } finally {
      if (isMediaRef) void files.promises.unlink(tmpPath).catch(() => {})
    }
  }
  const timeout = AbortSignal.timeout(45000)
  const signal = cancel ? AbortSignal.any([timeout, cancel]) : timeout
  const task = http.uploadFile(isMediaRef ? {
    url: httpsBase(ep) + '/media',
    ref,
    filename: safeFilename(filename),
    name: 'file',
    headers: token ? { Authorization: 'Bearer ' + token } : undefined
  } : {
    url: httpsBase(ep) + '/media',
    path: ref,
    name: 'file',
    headers: token ? { Authorization: 'Bearer ' + token } : undefined
  })
  const onAbort = () => { void task.cancel().catch(() => {}) }
  signal.addEventListener('abort', onAbort, { once: true })
  try {
    const result = await task.done
    if (result.statusCode < 200 || result.statusCode >= 300) throw new HttpError(result.statusCode)
    return validateUploadedMedia(JSON.parse(result.body ?? ''))
  } catch (err) {
    if (err instanceof HttpError) throw err
    if (err instanceof SyntaxError) throw new HttpError(502)
    const status = transferStatus(err)
    if (status !== null) throw new HttpError(status)
    throw err
  } finally {
    signal.removeEventListener('abort', onAbort)
  }
}

function validateTranscribedAudio(parsed: unknown): string {
  const obj = parsed as { text?: unknown }
  if (!obj || typeof obj !== 'object' || typeof obj.text !== 'string') {
    throw new HttpError(502)
  }
  return obj.text
}

export async function transcribeAudio(token: string, path: string, cancel?: AbortSignal): Promise<string> {
  if (cancel?.aborted) throw new Error('cancelled')
  const ep = currentEndpoint
  if (ep.transport === 'wss') {
    const bytes = await files.promises.readFile(path)
    if (cancel?.aborted) throw new Error('cancelled')
    const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes)
    const started = await lanRpc.call<{ uploadId?: unknown }>(ep, 'POST', '/audio/start', token, {}, undefined, cancel, 20000)
    if (typeof started?.uploadId !== 'string' || !started.uploadId) throw new HttpError(502)
    for (let offset = 0; offset < buf.length; offset += UPLOAD_CHUNK_BYTES) {
      if (cancel?.aborted) throw new Error('cancelled')
      const slice = buf.subarray(offset, Math.min(offset + UPLOAD_CHUNK_BYTES, buf.length))
      await lanRpc.call(ep, 'POST', '/audio/chunk', token, {
        uploadId: started.uploadId,
        base64: slice.toString('base64')
      }, undefined, cancel, 20000)
    }
    const done = await lanRpc.call<unknown>(ep, 'POST', '/audio/finish', token, {
      uploadId: started.uploadId
    }, undefined, cancel, 45000)
    return validateTranscribedAudio(done)
  }
  const timeout = AbortSignal.timeout(45000)
  const signal = cancel ? AbortSignal.any([timeout, cancel]) : timeout
  const task = http.uploadFile({
    url: httpsBase(ep) + '/audio/transcribe',
    path,
    name: 'file',
    headers: token ? { Authorization: 'Bearer ' + token } : undefined
  })
  const onAbort = () => { void task.cancel().catch(() => {}) }
  signal.addEventListener('abort', onAbort, { once: true })
  try {
    const result = await task.done
    if (result.statusCode < 200 || result.statusCode >= 300) throw new HttpError(result.statusCode)
    return validateTranscribedAudio(JSON.parse(result.body ?? ''))
  } catch (err) {
    if (err instanceof HttpError) throw err
    if (err instanceof SyntaxError) throw new HttpError(502)
    const status = transferStatus(err)
    if (status !== null) throw new HttpError(status)
    throw err
  } finally {
    signal.removeEventListener('abort', onAbort)
  }
}

export async function downloadTurnImage(token: string, receipt: Receipt, mediaId: string, path: string,
                                        opts?: { preview?: boolean; signal?: AbortSignal }): Promise<string> {
  if (!mediaIdRe.test(mediaId)) throw new HttpError(400)
  if (opts?.signal?.aborted) throw new Error('cancelled')
  const suffix = opts?.preview ? '?variant=preview' : ''
  const ep = currentEndpoint
  if (ep.transport === 'wss') {
    const res = await lanRpc.call<{ mime?: unknown; base64?: unknown }>(
      ep, 'GET', '/turns/' + receipt.id + '/media/' + mediaId + suffix, token, undefined, receipt, opts?.signal, 30000
    )
    if (!res || typeof res.base64 !== 'string' || !res.base64) throw new HttpError(502)
    const targetPath = path.startsWith('/') ? path : '/data/' + path
    const slash = targetPath.lastIndexOf('/')
    if (slash > 0) {
      await files.promises.mkdir(targetPath.slice(0, slash), { recursive: true })
    }
    await files.promises.writeFile(targetPath, Buffer.from(res.base64, 'base64'))
    return path
  }
  const timeout = AbortSignal.timeout(30000)
  const signal = opts?.signal ? AbortSignal.any([timeout, opts.signal]) : timeout
  const task = http.downloadFile({
    url: httpsBase(ep) + '/turns/' + receipt.id + '/media/' + mediaId + suffix,
    path,
    overwrite: true,
    headers: { Authorization: 'Bearer ' + token, 'X-Rayneo-Ticket': receipt.ticket }
  })
  const onAbort = () => { void task.cancel().catch(() => {}) }
  signal.addEventListener('abort', onAbort, { once: true })
  try {
    const result = await task.done
    if (result.statusCode < 200 || result.statusCode >= 300) throw new HttpError(result.statusCode)
    return result.filePath || path
  } catch (err) {
    if (err instanceof HttpError) throw err
    const status = transferStatus(err)
    if (status !== null) throw new HttpError(status)
    throw err
  } finally {
    signal.removeEventListener('abort', onAbort)
  }
}

function parsePendingSteer(value: unknown): string[] | undefined {
  if (typeof value === 'string') return value.trim() ? [value] : undefined
  if (!Array.isArray(value)) return undefined
  const list = value.filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
  return list.length ? list : undefined
}

function parseTurnImages(value: unknown): TurnImage[] | undefined {
  if (!Array.isArray(value)) return undefined
  const list: TurnImage[] = []
  for (const item of value) {
    if (list.length >= 8) break
    if (!item || typeof item !== 'object') continue
    const raw = item as { id?: unknown; mime?: unknown; size?: unknown; alt?: unknown }
    if (typeof raw.id !== 'string' || !mediaIdRe.test(raw.id)) continue
    if (typeof raw.mime !== 'string' || !mimeRe.test(raw.mime)) continue
    if (typeof raw.size !== 'number' || !Number.isSafeInteger(raw.size) || raw.size <= 0) continue
    const alt = typeof raw.alt === 'string' && raw.alt.trim() ? raw.alt.trim().slice(0, 120) : undefined
    list.push(alt ? { id: raw.id, mime: raw.mime, size: raw.size, alt } : { id: raw.id, mime: raw.mime, size: raw.size })
  }
  return list.length ? list : undefined
}

// 和配对、发消息、停止走同一条请求路径（HTTPS fetch 或 LAN WSS RPC）。Mac 等到有新片段就返回一批。
export async function observe(token: string, receipt: Receipt, after: number, signal: AbortSignal,
                              onUpdate: (update: Update) => void): Promise<End> {
  const path = '/turns/' + receipt.id + '/updates'
  while (!signal.aborted) {
    const batch = await request<Array<Update | End>>(path,token,{after,progress:true},receipt,signal)
    if (signal.aborted) break
    if (!Array.isArray(batch) || !batch.length || batch.length > 65) throw new HttpError(502)
    const before = after
    for (const event of batch) {
      if (signal.aborted) break
      if (!event || typeof event !== 'object') throw new HttpError(502)
      if (event.kind === 'delta') {
        if (typeof event.text !== 'string' || !Number.isSafeInteger(event.seq)) throw new HttpError(502)
        if (event.seq <= after) continue
        after = event.seq
        onUpdate({ kind: 'delta', seq: event.seq, text: event.text })
      } else if (event.kind === 'interim') {
        if (typeof event.text !== 'string' || typeof event.alreadyStreamed !== 'boolean' ||
            !Number.isSafeInteger(event.seq)) throw new HttpError(502)
        if (event.seq <= after) continue
        after = event.seq
        if (!event.text.trim()) continue
        onUpdate({ kind: 'interim', seq: event.seq, text: event.text, alreadyStreamed: event.alreadyStreamed })
      } else if (event.kind === 'activity') {
        if (typeof event.text !== 'string' || !Number.isSafeInteger(event.seq)) throw new HttpError(502)
        if (event.seq <= after) continue
        after = event.seq
        if (!event.text.trim()) continue
        onUpdate({ kind: 'activity', seq: event.seq, text: event.text })
      } else if (event.kind === 'prompt') onUpdate(event)
      else if (event.kind === 'done' && typeof event.text === 'string') {
        const raw = event as { text: string; images?: unknown; pendingSteer?: unknown; pending_steer?: unknown }
        const images = parseTurnImages(raw.images)
        const pendingSteer = parsePendingSteer(raw.pendingSteer ?? raw.pending_steer)
        const done: Extract<End, { kind: 'done' }> = { kind: 'done', text: raw.text }
        if (images) done.images = images
        if (pendingSteer) done.pendingSteer = pendingSteer
        return done
      } else if (event.kind === 'stopped' || event.kind === 'failed') return { kind: event.kind }
      else throw new HttpError(502)
    }
    if (before === after) await timers.promises.setTimeout(700,undefined,{signal})
  }
  throw new Error('cancelled')
}
