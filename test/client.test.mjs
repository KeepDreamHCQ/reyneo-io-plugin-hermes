import './host.mjs'
import {test} from 'node:test'
import assert from 'node:assert/strict'
import {mock} from './rapp.mjs'
import manifest from '../manifest.json' with {type:'json'}
const {pairDevice,ready,submit,observe,steer,uploadImage,downloadTurnImage,transcribeAudio,setEndpoint,disconnectClient,HttpError,TransportError} = await import('../src/client.ts')
const {parseHostInput,parseScanPayload,ProfileInputError} = await import('../src/profiles.ts')
const token='f'.repeat(64)
const receipt={id:'run_check',ticket:'d'.repeat(64)}

test('插件只使用声明的 HTTPS 主机，提交请求只有会话、请求号和文字',async()=>{
  const requests=[]
  mock.fetch=async(url,options)=>{
    requests.push({url,options})
    return Response.json(url.endsWith('/device')?{token}:receipt)
  }
  assert.equal(await pairDevice(),token)
  const question={chat:crypto.randomUUID(),id:crypto.randomUUID(),text:'天气'}
  assert.deepEqual(await submit(token,question),receipt)
  assert.equal(requests[0].url,'https://'+manifest.networkHosts[0]+'/device')
  assert.deepEqual(JSON.parse(requests[0].options.body),{})
  assert.equal(requests[0].options.headers.Authorization,undefined)
  assert.deepEqual(JSON.parse(requests[1].options.body),question)
  assert.equal(requests[1].options.headers.Authorization,'Bearer '+token)
})

test('手机用普通 POST 读取中文批次，跳过重放，按最新游标续接并读取终稿',async()=>{
  const reads=[]
  const first={kind:'delta',seq:5,text:'中文'}
  const last={kind:'done',text:'中文终稿'}
  mock.fetch=async(url,options)=>{
    reads.push({url,options})
    return Response.json(reads.length===1 ? [{kind:'delta',seq:4,text:'重放'},first] : [first,last])
  }
  const seen=[]
  const got=await observe(token,receipt,4,new AbortController().signal,event=>seen.push(event))
  assert.deepEqual(got,last)
  assert.deepEqual(seen,[first])
  assert.deepEqual(reads.map(r=>JSON.parse(r.options.body)),[{after:4,progress:true},{after:5,progress:true}])
  for (const {url,options} of reads) {
    assert.equal(url,'https://'+manifest.networkHosts[0]+'/turns/run_check/updates')
    assert.equal(options.method,'POST')
    assert.equal(options.headers.Authorization,'Bearer '+token)
    assert.equal(options.headers['X-Rayneo-Ticket'],receipt.ticket)
  }
})

test('HTTP 401、无效数据、断线和主动离开不当成完成',async()=>{
  for (const step of ['unauthorized','empty','error','abort']) {
    const c=new AbortController()
    mock.fetch=async(url,options)=>{
      if (step==='unauthorized') return new Response(null,{status:401})
      if (step==='empty') return Response.json([])
      if (step==='abort') {
        c.abort()
        assert.ok(options.signal.aborted)
        return Response.json([{kind:'done',text:'迟到'}])
      }
      throw new Error('disconnected')
    }
    await assert.rejects(observe(token,receipt,-1,c.signal,assert.fail),step==='unauthorized'?{status:401}:undefined)
  }
})

test('steer 仅在 accepted===true 时成功，保留 409 与其他 HttpError，且不自动重发',async()=>{
  const requests=[]
  mock.fetch=async(url,options)=>{
    requests.push({url,options})
    return Response.json({accepted:true})
  }
  assert.equal(await steer(token,receipt,'补充一句'),undefined)
  assert.equal(requests.length,1)
  assert.equal(requests[0].url,'https://'+manifest.networkHosts[0]+'/turns/run_check/steer')
  assert.equal(requests[0].options.method,'POST')
  assert.equal(requests[0].options.headers.Authorization,'Bearer '+token)
  assert.equal(requests[0].options.headers['X-Rayneo-Ticket'],receipt.ticket)
  assert.deepEqual(JSON.parse(requests[0].options.body),{text:'补充一句'})

  for (const status of [409,400,401,403,502]) {
    let calls=0
    mock.fetch=async()=>{ calls++; return new Response(null,{status}) }
    await assert.rejects(steer(token,receipt,'重试测试'),err=>err instanceof HttpError && err.status===status)
    assert.equal(calls,1)
  }

  for (const body of [
    JSON.stringify({accepted:false}),
    JSON.stringify({accepted:'true'}),
    JSON.stringify({accepted:1}),
    JSON.stringify({ok:true}),
    JSON.stringify({}),
    'null',
    'not-json'
  ]) {
    let calls=0
    mock.fetch=async()=>{ calls++; return new Response(body,{status:200,headers:{'Content-Type':'application/json'}}) }
    await assert.rejects(steer(token,receipt,'非接受'),err=>err instanceof HttpError && err.status===502)
    assert.equal(calls,1)
  }

  let netCalls=0
  mock.fetch=async()=>{ netCalls++; throw new Error('network down') }
  await assert.rejects(steer(token,receipt,'断网'),/network down/)
  assert.equal(netCalls,1)
})

test('observe 的 done 终态透传 pendingSteer（兼容单串不拆行、数组和 pending_steer），过滤未知数据',async()=>{
  const runEnd = async payload => {
    mock.fetch = async () => Response.json([payload])
    return observe(token, receipt, -1, new AbortController().signal, assert.fail)
  }

  assert.deepEqual(
    await runEnd({ kind:'done', text:'终稿', pendingSteer:['补充1', '补充2'] }),
    { kind:'done', text:'终稿', pendingSteer:['补充1', '补充2'] }
  )
  assert.deepEqual(
    await runEnd({ kind:'done', text:'终稿', pendingSteer:'晚到第一行\n晚到第二行', extra:'leak' }),
    { kind:'done', text:'终稿', pendingSteer:['晚到第一行\n晚到第二行'] }
  )
  assert.deepEqual(
    await runEnd({ kind:'done', text:'终稿', pending_steer:'晚到单串\n不拆行' }),
    { kind:'done', text:'终稿', pendingSteer:['晚到单串\n不拆行'] }
  )
  assert.deepEqual(
    await runEnd({ kind:'done', text:'终稿', pending_steer:['保留A', 123, null, '', '   ', { bad:1 }, '保留B'], secret:'x' }),
    { kind:'done', text:'终稿', pendingSteer:['保留A', '保留B'] }
  )

  for (const bad of [undefined, null, '', '   ', [], [null, 42, '', '  '], 123, true, { leaked:'secret' }]) {
    const got = await runEnd({ kind:'done', text:'终稿', pendingSteer:bad, unknown:'drop' })
    assert.deepEqual(got, { kind:'done', text:'终稿' })
    assert.equal('pendingSteer' in got, false)
    assert.equal('unknown' in got, false)
  }

  assert.deepEqual(await runEnd({ kind:'stopped', pendingSteer:['忽略'], extra:'x' }), { kind:'stopped' })
  assert.deepEqual(await runEnd({ kind:'failed', pending_steer:'忽略', extra:'x' }), { kind:'failed' })
})

test('uploadImage 与 downloadTurnImage 使用原生传输、校验鉴权头和响应、支持取消', async () => {
  const uploads = []
  let cancelled = 0
  const mediaId = 'a'.repeat(32)
  mock.uploadFile = opts => {
    uploads.push(opts)
    return {
      done: Promise.resolve({ statusCode: 200, body: JSON.stringify({ id: mediaId, mime: 'image/png', size: 128 }) }),
      onProgress: () => () => {},
      onFailure: () => () => {},
      cancel: async () => { cancelled++; return { cancelled: true } }
    }
  }
  const uploaded = await uploadImage(token, 'media://s/1', '中文 pic!.png')
  assert.deepEqual(uploaded, { id: mediaId, mime: 'image/png', size: 128 })
  assert.equal(uploads[0].url, 'https://' + manifest.networkHosts[0] + '/media')
  assert.equal(uploads[0].ref, 'media://s/1')
  assert.equal(uploads[0].name, 'file')
  assert.equal(uploads[0].headers.Authorization, 'Bearer ' + token)
  assert.match(uploads[0].filename, /^[A-Za-z0-9_.-]+$/)

  const uploadedPath = await uploadImage(token, 'imports/local.png', 'local.png')
  assert.deepEqual(uploadedPath, { id: mediaId, mime: 'image/png', size: 128 })
  assert.equal(uploads[1].path, 'imports/local.png')
  assert.equal(uploads[1].ref, undefined)
  assert.equal(uploads[1].filename, undefined)

  // 非 2xx / 无效 JSON 返回 HttpError
  mock.uploadFile = () => ({
    done: Promise.resolve({ statusCode: 413, body: '' }),
    cancel: async () => ({ cancelled: true })
  })
  await assert.rejects(uploadImage(token, 'media://s/2'), err => err instanceof HttpError && err.status === 413)

  // 下载原图与 preview 变体
  const downloads = []
  mock.downloadFile = opts => {
    downloads.push(opts)
    return {
      done: Promise.resolve({ statusCode: 200, filePath: opts.path, size: 64 }),
      cancel: async () => { cancelled++; return { cancelled: true } }
    }
  }
  assert.equal(await downloadTurnImage(token, receipt, mediaId, 'received/a.png'), 'received/a.png')
  assert.equal(downloads[0].url, 'https://' + manifest.networkHosts[0] + '/turns/run_check/media/' + mediaId)
  assert.equal(downloads[0].headers.Authorization, 'Bearer ' + token)
  assert.equal(downloads[0].headers['X-Rayneo-Ticket'], receipt.ticket)
  assert.equal(downloads[0].overwrite, true)

  await downloadTurnImage(token, receipt, mediaId, 'received/a_prev.jpg', { preview: true })
  assert.ok(downloads[1].url.endsWith('?variant=preview'))

  // 取消信号触发 native cancel
  const ac = new AbortController()
  mock.downloadFile = () => ({
    done: new Promise((_, reject) => { ac.signal.addEventListener('abort', () => reject(new Error('cancelled'))) }),
    cancel: async () => { cancelled++; return { cancelled: true } }
  })
  const pending = downloadTurnImage(token, receipt, mediaId, 'received/c.png', { signal: ac.signal })
  ac.abort()
  await assert.rejects(pending)
  assert.ok(cancelled >= 1)
})

test('observe 的 done 终态解析并过滤 images，无图片时不附加 images 字段', async () => {
  const validId = 'b'.repeat(32)
  mock.fetch = async () => Response.json([{
    kind: 'done',
    text: '',
    images: [
      { id: validId, mime: 'image/png', size: 256, alt: '结果图', secret: 'drop' },
      { id: 'bad-id', mime: 'image/png', size: 10 },
      { id: 'c'.repeat(32), mime: 'text/plain', size: 10 },
      { id: 'd'.repeat(32), mime: 'image/jpeg', size: 0 }
    ]
  }])
  const got = await observe(token, receipt, -1, new AbortController().signal, assert.fail)
  assert.deepEqual(got, {
    kind: 'done',
    text: '',
    images: [{ id: validId, mime: 'image/png', size: 256, alt: '结果图' }]
  })

  mock.fetch = async () => Response.json([{ kind: 'done', text: '纯文字', images: [{ id: 'bad' }] }])
  const plain = await observe(token, receipt, -1, new AbortController().signal, assert.fail)
  assert.deepEqual(plain, { kind: 'done', text: '纯文字' })
  assert.equal('images' in plain, false)
})

test('profiles 解析局域网/公网输入、二维码、IP#指纹与错误校验', () => {
  const fp = 'a'.repeat(64)
  const lan = parseHostInput('192.168.1.10', 'lan', fp.toUpperCase())
  assert.deepEqual(lan, {
    id: 'lan:192.168.1.10:8788', mode: 'lan', transport: 'wss',
    address: '192.168.1.10', host: '192.168.1.10', port: 8788, fingerprint: fp
  })

  const lanPort = parseHostInput('192.168.1.10:9000#' + fp, 'lan')
  assert.equal(lanPort.port, 9000)
  assert.equal(lanPort.address, '192.168.1.10:9000')
  assert.equal(lanPort.fingerprint, fp)

  const pubDomain = parseHostInput('https://your-mac.tailnet.ts.net/health', 'public')
  assert.deepEqual(pubDomain, {
    id: 'public:https:your-mac.tailnet.ts.net', mode: 'public', transport: 'https',
    address: 'your-mac.tailnet.ts.net', host: 'your-mac.tailnet.ts.net'
  })

  const pubWss = parseHostInput('100.64.0.10', 'public', fp)
  assert.deepEqual(pubWss, {
    id: 'public:wss:100.64.0.10:8788', mode: 'public', transport: 'wss',
    address: '100.64.0.10', host: '100.64.0.10', port: 8788, fingerprint: fp
  })

  assert.throws(() => parseHostInput('192.168.1.10', 'lan', ''), ProfileInputError)
  assert.throws(() => parseHostInput('100.64.0.10', 'public', ''), ProfileInputError)
  assert.throws(() => parseHostInput('not a host!', 'lan', fp), ProfileInputError)
  assert.throws(() => parseHostInput('192.168.1.10', 'lan', 'short'), ProfileInputError)

  assert.deepEqual(
    parseScanPayload(JSON.stringify({ v: 1, m: 'lan', a: '192.168.1.10:8788', f: fp })),
    { address: '192.168.1.10:8788', mode: 'lan', fingerprint: fp }
  )
  assert.deepEqual(
    parseScanPayload(`192.168.1.10:8788#${fp}`),
    { address: '192.168.1.10:8788', fingerprint: fp }
  )
  assert.deepEqual(parseScanPayload(fp), { fingerprint: fp })
})

test('局域网 WSS 客户端支持指纹授权连接、RPC、分片重组、图片收发与取消', async t => {
  const fp = 'c'.repeat(64)
  t.after(async () => {
    await disconnectClient()
    setEndpoint({ transport: 'https', host: manifest.networkHosts[0] })
    mock.wsConnect = null
    mock.fsData.clear()
  })

  const connectedOpts = []
  const sentFrames = []
  let activeEmit = null
  mock.wsConnect = async (opts, { emitMessage }) => {
    connectedOpts.push(opts)
    activeEmit = emitMessage
    return {
      async send(raw) {
        const msg = JSON.parse(raw)
        sentFrames.push(msg)
        if (msg.cancel) return
        if (msg.path === '/device') return emitMessage(JSON.stringify({ rid: msg.rid, status: 200, data: { token } }))
        if (msg.path === '/ready') return emitMessage(JSON.stringify({ rid: msg.rid, status: 200, data: { ok: true } }))
        if (msg.path === '/turns') return emitMessage(JSON.stringify({ rid: msg.rid, status: 200, data: receipt }))
        if (msg.path.endsWith('/updates')) {
          // 模拟服务端超 48 KiB 分片回复
          const payload = JSON.stringify([{ kind: 'done', text: '长文本' + '字'.repeat(100) }])
          const mid = Math.floor(payload.length / 2)
          emitMessage(JSON.stringify({ rid: msg.rid, status: 200, part: 0, total: 2, raw: payload.slice(0, mid) }))
          emitMessage(JSON.stringify({ rid: msg.rid, status: 200, part: 1, total: 2, raw: payload.slice(mid) }))
          return
        }
        if (msg.path === '/media/start') return emitMessage(JSON.stringify({ rid: msg.rid, status: 200, data: { uploadId: 'u1' } }))
        if (msg.path === '/media/chunk') return emitMessage(JSON.stringify({ rid: msg.rid, status: 200, data: { ok: true } }))
        if (msg.path === '/media/finish') return emitMessage(JSON.stringify({ rid: msg.rid, status: 200, data: { id: 'e'.repeat(32), mime: 'image/png', size: 12 } }))
        if (msg.path.includes('/media/')) {
          return emitMessage(JSON.stringify({ rid: msg.rid, status: 200, data: { mime: 'image/png', base64: Buffer.from('pngdata').toString('base64') } }))
        }
      },
      async close() {}
    }
  }

  setEndpoint({ transport: 'wss', host: '192.168.1.10', port: 8788, fingerprint: fp })
  assert.equal(await pairDevice(), token)
  await ready(token)
  assert.equal(connectedOpts.length, 1, '同端点应复用单个 WSS 连接')
  assert.equal(connectedOpts[0].url, 'wss://192.168.1.10:8788/ws')
  assert.equal(connectedOpts[0].certificateSha256, fp)

  const q = { chat: crypto.randomUUID(), id: crypto.randomUUID(), text: '局域网测试' }
  assert.deepEqual(await submit(token, q), receipt)
  const done = await observe(token, receipt, -1, new AbortController().signal, () => {})
  assert.deepEqual(done, { kind: 'done', text: '长文本' + '字'.repeat(100) })

  const copiedTargets = []
  const prevFilesCopy = mock.filesCopy
  mock.filesCopy = async (src, dst, opts) => {
    copiedTargets.push(dst)
    return prevFilesCopy(src, dst, opts)
  }
  t.after(() => { mock.filesCopy = prevFilesCopy })
  mock.fsData.set('media://lan/1', Buffer.from('hello-image'))
  const up = await uploadImage(token, 'media://lan/1', 'a.png')
  assert.equal(up.id, 'e'.repeat(32))
  assert.ok(copiedTargets.length === 1 && copiedTargets[0].startsWith('uploads/') && !copiedTargets[0].startsWith('/'),
    '局域网 WSS 拷贝 MediaRef 必须使用应用相对路径 uploads/...')
  mock.fsData.set('imports/direct.png', Buffer.from('direct-image'))
  const upDirect = await uploadImage(token, 'imports/direct.png', 'direct.png')
  assert.equal(upDirect.id, 'e'.repeat(32))
  assert.equal(copiedTargets.length, 1, '沙箱相对路径上传不应再调用 files.copy')
  assert.equal(await downloadTurnImage(token, receipt, 'e'.repeat(32), 'received/lan.png'), 'received/lan.png')
  assert.equal(mock.fsData.get('/data/received/lan.png').toString(), 'pngdata')

  // TLS_ERROR 透传为 TransportError
  await disconnectClient()
  mock.wsConnect = async () => {
    const err = new Error('fingerprint mismatch')
    err.code = 'TLS_ERROR'
    throw err
  }
  await assert.rejects(ready(token), err => err instanceof TransportError && err.code === 'TLS_ERROR')
  assert.ok(activeEmit !== null && sentFrames.length > 0)
})

test('transcribeAudio 同时支持 HTTPS 路径上传（无 filename）与局域网 WSS 分片上传，校验错误和取消', async t => {
  t.after(async () => {
    await disconnectClient()
    setEndpoint({ transport: 'https', host: manifest.networkHosts[0] })
    mock.wsConnect = null
    mock.fsData.clear()
  })

  // 1) HTTPS 路径上传
  const uploads = []
  let cancelled = 0
  mock.uploadFile = opts => {
    uploads.push(opts)
    return {
      done: Promise.resolve({ statusCode: 200, body: JSON.stringify({ text: '你好 Hermes' }) }),
      cancel: async () => { cancelled++; return { cancelled: true } }
    }
  }
  assert.equal(await transcribeAudio(token, 'voice_tmp/clip_1.wav'), '你好 Hermes')
  assert.equal(uploads[0].url, 'https://' + manifest.networkHosts[0] + '/audio/transcribe')
  assert.equal(uploads[0].path, 'voice_tmp/clip_1.wav')
  assert.equal('filename' in uploads[0], false)
  assert.equal(uploads[0].name, 'file')
  assert.equal(uploads[0].headers.Authorization, 'Bearer ' + token)

  // 非 2xx / 坏 JSON 抛 HttpError
  mock.uploadFile = () => ({
    done: Promise.resolve({ statusCode: 503, body: '' }),
    cancel: async () => ({ cancelled: true })
  })
  await assert.rejects(transcribeAudio(token, 'voice_tmp/clip_2.wav'), err => err instanceof HttpError && err.status === 503)

  mock.uploadFile = () => ({
    done: Promise.resolve({ statusCode: 200, body: JSON.stringify({ bad: 1 }) }),
    cancel: async () => ({ cancelled: true })
  })
  await assert.rejects(transcribeAudio(token, 'voice_tmp/clip_3.wav'), err => err instanceof HttpError && err.status === 502)

  // 取消信号触发 native cancel
  const ac = new AbortController()
  mock.uploadFile = () => ({
    done: new Promise((_, reject) => { ac.signal.addEventListener('abort', () => reject(new Error('cancelled'))) }),
    cancel: async () => { cancelled++; return { cancelled: true } }
  })
  const pending = transcribeAudio(token, 'voice_tmp/clip_4.wav', ac.signal)
  ac.abort()
  await assert.rejects(pending)
  assert.ok(cancelled >= 1)

  // 2) WSS 分片上传
  const fp = 'd'.repeat(64)
  const wssPaths = []
  mock.wsConnect = async (_opts, { emitMessage }) => ({
    async send(raw) {
      const msg = JSON.parse(raw)
      wssPaths.push(msg.path)
      if (msg.path === '/audio/start') return emitMessage(JSON.stringify({ rid: msg.rid, status: 200, data: { uploadId: 'a1' } }))
      if (msg.path === '/audio/chunk') return emitMessage(JSON.stringify({ rid: msg.rid, status: 200, data: { ok: true } }))
      if (msg.path === '/audio/finish') return emitMessage(JSON.stringify({ rid: msg.rid, status: 200, data: { text: '局域网转写' } }))
    },
    async close() {}
  })
  setEndpoint({ transport: 'wss', host: '192.168.1.10', port: 8788, fingerprint: fp })
  mock.fsData.set('voice_tmp/lan.wav', Buffer.from('RIFFxxxxWAVEdata'))
  assert.equal(await transcribeAudio(token, 'voice_tmp/lan.wav'), '局域网转写')
  assert.deepEqual(wssPaths, ['/audio/start', '/audio/chunk', '/audio/finish'])
})

test('observe 显式 opt-in 接收 interim 与 activity，推进游标跳过重放，不混作 delta/done，校验异常结构',async()=>{
  const reads=[]
  const batches=[
    [
      {kind:'prompt',prompt:null},
      {kind:'interim',seq:1,text:'旧汇报',alreadyStreamed:false},
      {kind:'interim',seq:2,text:'正在检索资料',alreadyStreamed:false,extra:'drop'},
      {kind:'activity',seq:3,text:'正在查阅资料',tool:'secret'}
    ],
    [
      {kind:'activity',seq:3,text:'重复状态'},
      {kind:'interim',seq:4,text:'   ',alreadyStreamed:true},
      {kind:'delta',seq:5,text:'正文'},
      {kind:'done',text:'终稿'}
    ]
  ]
  mock.fetch=async(url,options)=>{
    reads.push(JSON.parse(options.body))
    return Response.json(batches[reads.length-1])
  }
  const seen=[]
  const end=await observe(token,receipt,1,new AbortController().signal,event=>seen.push(event))
  assert.deepEqual(end,{kind:'done',text:'终稿'})
  assert.deepEqual(reads,[{after:1,progress:true},{after:3,progress:true}])
  assert.deepEqual(seen,[
    {kind:'prompt',prompt:null},
    {kind:'interim',seq:2,text:'正在检索资料',alreadyStreamed:false},
    {kind:'activity',seq:3,text:'正在查阅资料'},
    {kind:'delta',seq:5,text:'正文'}
  ])

  for (const bad of [
    {kind:'interim',seq:6,text:'缺布尔'},
    {kind:'interim',seq:'6',text:'错序号',alreadyStreamed:false},
    {kind:'interim',seq:6,text:123,alreadyStreamed:false},
    {kind:'activity',seq:6,text:null},
    {kind:'activity',seq:6.5,text:'小数序号'}
  ]) {
    mock.fetch=async()=>Response.json([bad])
    await assert.rejects(
      observe(token,receipt,5,new AbortController().signal,assert.fail),
      err=>err instanceof HttpError && err.status===502
    )
  }
})

test('局域网 WSS observe 发送 progress:true，接收 interim/activity 并推进游标与终稿分离', async t => {
  const fp = 'e'.repeat(64)
  t.after(async () => {
    await disconnectClient()
    setEndpoint({ transport: 'https', host: manifest.networkHosts[0] })
    mock.wsConnect = null
  })
  const bodies = []
  const batches = [
    [
      { kind: 'prompt', prompt: null },
      { kind: 'interim', seq: 2, text: '正在整理思路', alreadyStreamed: false, extra: 'drop' },
      { kind: 'activity', seq: 3, text: '正在查阅资料', tool: 'secret' }
    ],
    [
      { kind: 'activity', seq: 3, text: '重复忽略' },
      { kind: 'delta', seq: 4, text: '回答正文' },
      { kind: 'done', text: 'WSS终稿' }
    ]
  ]
  mock.wsConnect = async (_opts, { emitMessage }) => ({
    async send(raw) {
      const msg = JSON.parse(raw)
      if (msg.cancel) return
      if (msg.path.endsWith('/updates')) {
        bodies.push(msg.body)
        emitMessage(JSON.stringify({ rid: msg.rid, status: 200, data: batches[bodies.length - 1] }))
      }
    },
    async close() {}
  })
  setEndpoint({ transport: 'wss', host: '192.168.1.10', port: 8788, fingerprint: fp })
  const seen = []
  const end = await observe(token, receipt, 1, new AbortController().signal, e => seen.push(e))
  assert.deepEqual(end, { kind: 'done', text: 'WSS终稿' })
  assert.deepEqual(bodies, [{ after: 1, progress: true }, { after: 3, progress: true }])
  assert.deepEqual(seen, [
    { kind: 'prompt', prompt: null },
    { kind: 'interim', seq: 2, text: '正在整理思路', alreadyStreamed: false },
    { kind: 'activity', seq: 3, text: '正在查阅资料' },
    { kind: 'delta', seq: 4, text: '回答正文' }
  ])
})
