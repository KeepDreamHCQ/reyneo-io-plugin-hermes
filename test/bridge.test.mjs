import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { createBridge, createLanBridge, parseStream } from '../mac/bridge.mjs'
import { isBlockedIp, sniffImage } from '../mac/media.mjs'
import { isSilentPcmWav, resolveHermesRuntime, sniffAudio } from '../mac/stt.mjs'
import { pairing, lanPairing } from '../mac/access.mjs'
import { certFingerprint, ensureLanCert, isLanOrTailscaleAddress } from '../mac/lan-tls.mjs'
import { connect as tlsConnect } from 'node:tls'
import { createHash, randomBytes, X509Certificate } from 'node:crypto'

function store(t) {
  const dir = mkdtempSync(join(tmpdir(), 'rayneo-test-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return pairing(dir)
}

test('免码绑定只接受同账号的指定节点，允许重装，换机立即撤销原绑定', t => {
  const a=store(t)
  assert.equal(a.issueFor('phone-A'),null)
  a.bind('phone-A')
  const first=a.issueFor('phone-A')
  assert.match(first,/^[a-f0-9]{64}$/)
  assert.equal(a.issueFor('phone-B'),null)
  assert.equal(a.verifyFor('phone-B','Bearer '+first),null)
  assert.ok(a.verifyFor('phone-A','Bearer '+first))
  const again=a.issueFor('phone-A')
  assert.ok(a.verifyFor('phone-A','Bearer '+again))
  a.bind('phone-B')
  assert.equal(a.issueFor('phone-A'),null)
  assert.equal(a.verifyFor('phone-A','Bearer '+again),null)
  assert.equal(a.verifyFor('phone-B','Bearer '+again),null)
  assert.throws(()=>a.bind(''))
})

test('任意字节切分的 UTF-8、SSE、多行和心跳', async () => {
  const input = ': open\r\n\r\ndata: {"delta":\r\ndata: "中文🤗"}\r\n\r\ndata: {"seq":2}\n\n'
  const bytes = Array.from(Buffer.from(input), n => Uint8Array.of(n))
  assert.deepEqual(await Array.fromAsync(parseStream(bytes)), [{delta:'中文🤗'},{seq:2}])
})

const owner = 'test@example.invalid'
const apiKey = 'mock-api-key-not-for-phone'
async function start(t,eventsResponse,steerResponse,mediaOptions,transcribe) {
  const access = store(t)
  access.bind('phone-A')
  const upstream = []
  const state = { status: 'running', pending_controls: [] }
  const events = [
    {event:'tool.started', args:'private'},
    {event:'reasoning.delta', delta:'private'},
    {event:'message.delta', delta:'答', seq:1},
    {event:'message.delta', delta:'复', seq:2},
    {event:'run.completed', output:'校正的终稿', seq:3, usage:'private'}
  ]
  async function send(url, options) {
    const path = new URL(url).pathname
    assert.equal(options.headers.Authorization, 'Bearer ' + apiKey)
    upstream.push({ path, ...options, json: options.body && JSON.parse(options.body) })
    if (path === '/v1/runs') return Response.json({run_id:'run_test'}, { status:202 })
    if (path.endsWith('/steer')) return steerResponse ? steerResponse(options) :
      Response.json({ object:'hermes.run.steer', run_id:'run_test', accepted:true })
    if (path.endsWith('/events')) return eventsResponse ? eventsResponse(options) :
      new Response(events.map(e=>'data: '+JSON.stringify(e)+'\n\n').join(''))
    return Response.json(state)
  }
  const server = createBridge({ access, owner, key: apiKey, send, mediaOptions, transcribe,
    identify: async req => req.headers['x-forwarded-for']==='100.71.22.10' ? 'phone-A':'phone-B' })
  await new Promise((resolve, reject) => server.once('error',reject).listen(0,'127.0.0.1',resolve))
  t.after(() => server.close())
  const url = 'http://127.0.0.1:' + server.address().port
  const headers = { 'x-forwarded-for':'100.71.22.10','Tailscale-User-Login': owner, 'content-type':'application/json' }
  const call = (path, body, extra) => fetch(url + path, {method:body?'POST':'GET',
    headers:{ ...headers,...extra }, body:body && JSON.stringify(body) })
  async function login() {
    const result = await call('/device',{})
    assert.equal(result.status,200)
    headers.Authorization='Bearer ' + (await result.json()).token
  }
  const turn = { chat:randomUUID(), id:randomUUID(), text:'请回答中文' }
  async function ask() {
    const r = await call('/turns',turn)
    assert.equal(r.status,200)
    const receipt = await r.json()
    assert.equal(receipt.id,'run_test')
    headers['X-Rayneo-Ticket'] = receipt.ticket
  }
  const stream = async (after=-1) => {
    const r = await call('/turns/run_test/events',null,{'Last-Event-ID':String(after)})
    assert.equal(r.status,200)
    return Array.fromAsync(parseStream(r.body))
  }
  return { call, login, turn, ask, upstream, stream, events, state, access, url, headers }
}

test('同账号其他节点不能领令牌、提交或续读，旧配对码也不能授权',async t=>{
  const {call,login,turn,ask,upstream,access}=await start(t)
  const other={'x-forwarded-for':'100.71.22.11'}
  assert.equal((await call('/device',{},other)).status,403)
  assert.equal((await call('/device',{}, {'Tailscale-User-Login':'other'})).status,403)
  assert.equal((await call('/device',{code:'12345678'})).status,400)
  assert.notEqual((await call('/pair',{code:'12345678'})).status,200)
  await login()
  assert.equal((await call('/turns',turn,other)).status,403)
  assert.equal((await call('/ready',null,other)).status,403)
  assert.equal(upstream.length,0)
  await ask()
  assert.equal((await call('/turns/run_test/updates',{after:0},other)).status,403)
  access.bind('phone-B')
  assert.equal((await call('/turns',turn)).status,403)
  assert.equal((await call('/turns',turn,other)).status,401)
  assert.equal(upstream.length,1)
})

test('身份、令牌和任务签名分别校验，禁止访问其他会话和透明代理', async t => {
  const { call, login, turn, ask, upstream } = await start(t)
  assert.equal((await call('/pair',{code:'12345678'},{'Tailscale-User-Login':'other'})).status,403)
  assert.equal((await call('/turns',turn)).status,401)
  await login()
  assert.equal((await call('/v1/models')).status,404)
  assert.equal((await call('/turns',{...turn,text:'   '})).status,400)
  assert.equal((await call('/turns',{...turn,text:'X'.repeat(40000)})).status,413)
  assert.equal((await call('/turns/run_test/events')).status,403)
  assert.equal((await call('/turns/run_test/updates',{after:-1})).status,403)
  assert.equal(upstream.length,0)
  await ask()
  assert.equal((await call('/turns/run_other/control',{action:'stop'})).status,403)
  assert.equal((await call('/turns/run_other/updates',{after:-1})).status,403)
  for (const after of [undefined,-2,0.5,'1']) {
    assert.equal((await call('/turns/run_test/updates',{after})).status,400)
  }
  assert.equal(upstream.length,1)
})

test('手机分批取回复，过滤工具和推理，续读不重放，终态直接返回',async t=>{
  const {login,ask,call,state,upstream}=await start(t)
  await login()
  await ask()
  const read=async after=>(await call('/turns/run_test/updates',{after})).json()
  assert.deepEqual(await read(1),[
    {kind:'prompt',prompt:null},
    {kind:'delta',seq:2,text:'复'},
    {kind:'done',text:'校正的终稿'}
  ])
  assert.equal(upstream.at(-1).headers['Last-Event-ID'],'1')
  state.pending_controls=[{kind:'clarify',request_id:'q',question:'哪天？',raw:'private'}]
  const question=await read(2)
  assert.equal(question.length,1)
  assert.equal(question[0].prompt.text,'哪天？')
  assert.ok(!JSON.stringify(question).includes('private'))
  state.status='completed'
  state.output='补回终稿'
  assert.deepEqual(await read(2),[{kind:'done',text:'补回终稿'}])
  assert.equal(upstream.filter(r=>r.path==='/v1/runs').length,1)
})

test('长回答在完成前交付首批，Hermes 事件流暂时不可用仍能从任务状态补回终稿',async t=>{
  let cancelled=false
  let lost=false
  const {login,ask,call,state}=await start(t,({signal})=>{
    if (lost) return new Response(null,{status:502})
    return new Response(new ReadableStream({
      start(out) {
        out.enqueue(Buffer.from('data: {"event":"message.delta","seq":3,"delta":"开始了。"}\n\n'))
        signal.addEventListener('abort',()=>{cancelled=true;out.error(signal.reason)})
      }
    }))
  })
  await login()
  await ask()
  const read=async after=>(await call('/turns/run_test/updates',{after})).json()
  assert.deepEqual((await read(-1)).at(-1),{kind:'delta',seq:3,text:'开始了。'})
  assert.ok(cancelled)
  lost=true
  assert.deepEqual(await read(3),[{kind:'prompt',prompt:null}])
  state.status='completed'
  state.output='开始了。已完成。'
  assert.deepEqual(await read(3),[{kind:'done',text:state.output}])
})

test('重试复用请求 ID 和会话，重连只接后续文字，终稿替换且不泄露工具数据', async t => {
  const { login, turn, ask, upstream, stream, state } = await start(t)
  await login()
  await ask()
  await ask()
  const [one,two] = upstream
  assert.ok(one.headers['Idempotency-Key'])
  assert.equal(one.headers['Idempotency-Key'],two.headers['Idempotency-Key'])
  assert.deepEqual(one.json,two.json)
  assert.equal(one.json.input,turn.text)
  turn.id=randomUUID()
  await ask()
  assert.equal(one.json.session_id,upstream[2].json.session_id)
  assert.notEqual(one.headers['Idempotency-Key'],upstream[2].headers['Idempotency-Key'])
  turn.chat=randomUUID()
  turn.id=randomUUID()
  await ask()
  assert.notEqual(one.json.session_id,upstream[3].json.session_id)
  const next = await stream(1)
  assert.deepEqual(next.filter(e => e.kind==='delta'),[{kind:'delta',text:'复',seq:2}])
  assert.deepEqual(next.at(-1),{kind:'done',text:'校正的终稿'})
  assert.ok(!JSON.stringify(next).includes('private'))
  assert.equal(upstream.at(-1).headers['Last-Event-ID'],'1')
  state.status='completed'
  state.output='断线后终稿'
  assert.deepEqual(await stream(),[{kind:'done',text:'断线后终稿'}])
})

test('只允许当前审批的单次同意和拒绝，转发澄清与停止',async t=>{
  const { login, ask, call, state, upstream, stream, events }=await start(t)
  await login()
  await ask()
  state.pending_controls=[{kind:'approval', prompt_id:'p', execution_generation:8,
    description:'需要批准',command:'example',choices:['once','deny','always'],raw:'private'}]
  events.length=0
  const pending=(await stream()).find(e => e.kind==='prompt').prompt
  assert.equal(pending.id,'p')
  assert.ok(pending.text.includes('example'))
  assert.ok(!JSON.stringify(pending).includes('private'))
  const act= (action, id='p', generation=8, answer) => call('/turns/run_test/control',{action,id,generation,answer})
  assert.equal((await act('always')).status,400)
  assert.equal((await act('once','wrong')).status,409)
  assert.equal((await act('once','p',7)).status,409)
  assert.equal(upstream.filter(e=>e.path.endsWith('/approval')).length,0)
  for (const choice of ['once','deny']) {
    assert.equal((await act(choice)).status,200)
    assert.deepEqual(upstream.at(-1).json,{request_id:'p',execution_generation:8,choice})
  }
  state.pending_controls=[{kind:'clarify',prompt_id:'q',execution_generation:9,question:'哪天？'}]
  assert.equal((await act('once','q',9)).status,409)
  assert.equal((await act('clarify','q',9,'明天')).status,200)
  assert.equal(upstream.at(-1).path,'/v1/runs/run_test/clarify')
  assert.deepEqual(upstream.at(-1).json,{request_id:'q', execution_generation:9,answer:'明天'})
  assert.equal((await act('stop')).status,200)
  assert.equal(upstream.at(-1).path,'/v1/runs/run_test/stop')
})

test('运行中同轮补充消息校验鉴权、票据和正文上限，转发 input，不停止也不新建任务', async t => {
  let steerReply = () => Response.json({ object:'hermes.run.steer', run_id:'run_test', accepted:true, secret:'private' })
  const { call, login, ask, state, upstream, access } = await start(t, undefined, () => steerReply())
  const other = { 'x-forwarded-for':'100.71.22.11' }
  assert.equal((await call('/turns/run_test/steer', { text:'未登录' })).status, 401)
  await login()
  assert.equal((await call('/turns/run_test/steer', { text:'无票据' })).status, 403)
  await ask()
  assert.equal((await call('/turns/run_test/steer', { text:'其他节点' }, other)).status, 403)
  assert.equal((await call('/turns/run_test/steer', { text:'其他账号' }, { 'Tailscale-User-Login':'other' })).status, 403)
  assert.equal((await call('/turns/run_other/steer', { text:'错任务' })).status, 403)
  assert.equal((await call('/turns/run_test/steer')).status, 405)
  for (const bad of [{}, { text:'' }, { text:'   ' }, { text:123 }, { text:'x'.repeat(4097) }]) {
    assert.equal((await call('/turns/run_test/steer', bad)).status, 400)
  }
  assert.equal((await call('/turns/run_test/steer', { text:'a'.repeat(4096) })).status, 200)
  assert.equal(upstream.filter(r => r.path === '/v1/runs/run_test/steer').length, 1)

  const logs = []
  const origLog = console.log, origWarn = console.warn, origErr = console.error
  console.log = (...a) => logs.push(a.join(' '))
  console.warn = (...a) => logs.push(a.join(' '))
  console.error = (...a) => logs.push(a.join(' '))
  t.after(() => { console.log = origLog; console.warn = origWarn; console.error = origErr })

  const secretNote = '补充细节：先查北京天气'
  const okRes = await call('/turns/run_test/steer', { text: '  ' + secretNote + '  ' })
  assert.equal(okRes.status, 200)
  assert.deepEqual(await okRes.json(), { accepted: true })
  assert.equal(upstream.at(-1).path, '/v1/runs/run_test/steer')
  assert.deepEqual(upstream.at(-1).json, { input: secretNote })
  assert.equal(upstream.filter(r => r.path.endsWith('/stop')).length, 0)
  assert.equal(upstream.filter(r => r.path === '/v1/runs').length, 1)
  assert.ok(!logs.join('\n').includes(secretNote))

  // 上游 409 或 accepted:false 原样返回 409；未知或异常返回 502
  steerReply = () => new Response('conflict-detail', { status: 409 })
  const conflict = await call('/turns/run_test/steer', { text:'刚结束' })
  assert.equal(conflict.status, 409)
  assert.equal(await conflict.text(), '')
  steerReply = () => Response.json({ object:'hermes.run.steer', run_id:'run_test', accepted:false })
  assert.equal((await call('/turns/run_test/steer', { text:'拒绝' })).status, 409)
  steerReply = () => Response.json({ ok: true })
  assert.equal((await call('/turns/run_test/steer', { text:'未知响应' })).status, 502)
  steerReply = () => new Response(null, { status: 500 })
  assert.equal((await call('/turns/run_test/steer', { text:'上游故障' })).status, 502)

  // 非运行中拒绝且不再向上游发 /steer、/stop 或新建任务
  const beforeSteers = upstream.filter(r => r.path.endsWith('/steer')).length
  for (const status of ['queued', 'completed', 'cancelled', 'interrupted', 'failed']) {
    state.status = status
    assert.equal((await call('/turns/run_test/steer', { text:'非运行中' })).status, 409)
  }
  assert.equal(upstream.filter(r => r.path.endsWith('/steer')).length, beforeSteers)
  assert.equal(upstream.filter(r => r.path.endsWith('/stop')).length, 0)
  assert.equal(upstream.filter(r => r.path === '/v1/runs').length, 1)

  // 换机解绑后立即拒绝
  state.status = 'running'
  access.bind('phone-B')
  assert.equal((await call('/turns/run_test/steer', { text:'已撤销设备' })).status, 403)
})

test('终态所有途径透传未消费 pending_steer（兼容单串不拆行和数组），过滤未知数据', async t => {
  const { call, login, ask, state, events, stream } = await start(t)
  await login()
  await ask()
  const read = async after => (await call('/turns/run_test/updates', { after })).json()

  // 1) SSE run.completed 携带单字符串（含换行，不得拆行）
  events.splice(0, events.length,
    { event:'message.delta', delta:'答', seq:1 },
    { event:'run.completed', output:'终稿A', seq:2, pending_steer:'晚到第一行\n晚到第二行', secret:'private' }
  )
  const viaUpdatesSse = await read(-1)
  assert.deepEqual(viaUpdatesSse.at(-1), { kind:'done', text:'终稿A', pendingSteer:['晚到第一行\n晚到第二行'] })
  assert.ok(!JSON.stringify(viaUpdatesSse).includes('private'))

  // 2) SSE run.completed 携带数组及未知项，stream 途径同样透传并过滤
  events.splice(0, events.length,
    { event:'run.completed', output:'终稿B', seq:3, pending_steer:['第一条', 123, null, '   ', { bad:1 }, '第二条\n续行'] }
  )
  const viaStreamSse = await stream(2)
  assert.deepEqual(viaStreamSse.at(-1), { kind:'done', text:'终稿B', pendingSteer:['第一条', '第二条\n续行'] })

  // 3) 接受过 steer 后，即使 run.completed 事件未带 pending_steer，也从终态快照补回未消费文本
  assert.equal((await call('/turns/run_test/steer', { text:'晚到补充' })).status, 200)
  events.splice(0, events.length, { event:'run.completed', output:'终稿C', seq:4 })
  state.pending_steer = '晚到未消费\n整段保留'
  const viaFallback = await read(3)
  assert.deepEqual(viaFallback.at(-1), { kind:'done', text:'终稿C', pendingSteer:['晚到未消费\n整段保留'] })

  // 4) 快照终态：updates 和 stream 均透传单串与数组，忽略空白与未知数据
  state.status = 'completed'
  state.output = '快照终稿'
  state.pending_steer = '快照单串\n不拆行'
  assert.deepEqual(await read(4), [{ kind:'done', text:'快照终稿', pendingSteer:['快照单串\n不拆行'] }])
  assert.deepEqual(await stream(4), [{ kind:'done', text:'快照终稿', pendingSteer:['快照单串\n不拆行'] }])

  state.pending_steer = ['条一', '条二']
  assert.deepEqual(await read(4), [{ kind:'done', text:'快照终稿', pendingSteer:['条一', '条二'] }])

  for (const invalid of [undefined, null, '', '   ', [], [null, 42, '', '  '], 123, true, { leaked:'secret' }]) {
    state.pending_steer = invalid
    const res = await read(4)
    assert.deepEqual(res, [{ kind:'done', text:'快照终稿' }])
    assert.ok(!JSON.stringify(res).includes('secret'))
  }

  // 5) 非 done 终态（cancelled/failed）不误传 pending_steer
  state.pending_steer = '不应透传'
  state.status = 'cancelled'
  assert.deepEqual(await read(4), [{ kind:'stopped' }])
  state.status = 'failed'
  assert.deepEqual(await stream(4), [{ kind:'failed' }])
})

test('等待 /steer 响应期间 SSE run.completed 先到（未带 pending_steer），仍补查状态快照；同任务多次 steer 互不覆盖', async t => {
  let steerEntered, releaseSteer
  let steerMode = 'hold'
  const steerReady = new Promise(resolve => { steerEntered = resolve })
  const steerGate = new Promise(resolve => { releaseSteer = resolve })
  t.after(() => releaseSteer())
  const { call, login, ask, state, events } = await start(t, undefined, async () => {
    if (steerMode === 'hold') {
      steerEntered()
      await steerGate
      return Response.json({ object:'hermes.run.steer', run_id:'run_test', accepted:true })
    }
    if (steerMode === '409') return new Response(null, { status:409 })
    return Response.json({ object:'hermes.run.steer', run_id:'run_test', accepted:true })
  })
  await login()
  await ask()

  // 1) /steer 请求已发出但尚未返回 HTTP 响应，SSE run.completed（不带 pending_steer）已先到达
  const pendingReq = call('/turns/run_test/steer', { text:'竞态补充' })
  await steerReady
  state.pending_steer = '竞态晚到\n未消费'
  events.splice(0, events.length, { event:'run.completed', output:'竞态终稿', seq:1 })
  const batch = await (await call('/turns/run_test/updates', { after:0 })).json()
  assert.deepEqual(batch.at(-1), { kind:'done', text:'竞态终稿', pendingSteer:['竞态晚到\n未消费'] })
  releaseSteer()
  assert.equal((await pendingReq).status, 200)

  // 2) 同任务首次 steer 成功，第二次 steer 409 失败，不得清除首次记录
  steerMode = 'ok'
  assert.equal((await call('/turns/run_test/steer', { text:'第一次' })).status, 200)
  steerMode = '409'
  assert.equal((await call('/turns/run_test/steer', { text:'第二次冲突' })).status, 409)
  state.pending_steer = '首次未消费'
  events.splice(0, events.length, { event:'run.completed', output:'终稿二', seq:2 })
  const batch2 = await (await call('/turns/run_test/updates', { after:1 })).json()
  assert.deepEqual(batch2.at(-1), { kind:'done', text:'终稿二', pendingSteer:['首次未消费'] })
})

const PNG_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgYGBgAAAABQABh6FO1AAAAABJRU5ErkJggg==',
  'base64'
)

function multipartBody(fieldName, filename, bytes, contentType = 'image/png') {
  const boundary = '----RayNeoTestBoundary7MA4YWxkTrZu0gW'
  const head = Buffer.from(
    `--${boundary}\r\nContent-Disposition: form-data; name="${fieldName}"; filename="${filename}"\r\n` +
    `Content-Type: ${contentType}\r\n\r\n`
  )
  const tail = Buffer.from(`\r\n--${boundary}--\r\n`)
  return {
    contentType: `multipart/form-data; boundary=${boundary}`,
    body: Buffer.concat([head, bytes, tail])
  }
}

test('POST /media 鉴权、格式嗅探、多图提交、纯图提交与幂等重试', async t => {
  const { call, login, upstream, url, headers } = await start(t)
  const upload = (bytes, extra = {}, filename = 'shot.png') => {
    const mp = multipartBody('file', filename, bytes)
    return fetch(url + '/media', {
      method: 'POST',
      headers: { ...headers, 'content-type': mp.contentType, ...extra },
      body: mp.body
    })
  }

  // 未登录拒绝
  assert.equal((await upload(PNG_1X1)).status, 401)
  await login()
  // 其他节点/账号/错误 Content-Type/非图片字节拒绝
  assert.equal((await upload(PNG_1X1, { 'x-forwarded-for': '100.71.22.11' })).status, 403)
  assert.equal((await upload(PNG_1X1, { 'Tailscale-User-Login': 'other' })).status, 403)
  assert.equal((await call('/media', { bad: 1 })).status, 415)
  assert.equal((await upload(Buffer.from('not an image'))).status, 400)

  // 上传有效 PNG
  const res1 = await upload(PNG_1X1)
  assert.equal(res1.status, 200)
  const m1 = await res1.json()
  assert.match(m1.id, /^[a-f0-9]{32}$/)
  assert.equal(m1.mime, 'image/png')
  assert.equal(m1.size, PNG_1X1.length)

  // 纯图（无文字）提交 + 幂等重试：向 Hermes 转发规范 multimodal input 数组
  const imgTurn = { chat: randomUUID(), id: randomUUID(), text: '', images: [m1.id] }
  const t1 = await call('/turns', imgTurn)
  assert.equal(t1.status, 200)
  const t1Retry = await call('/turns', imgTurn)
  assert.equal(t1Retry.status, 200)
  assert.equal(upstream.length, 2)
  assert.equal(upstream[0].headers['Idempotency-Key'], upstream[1].headers['Idempotency-Key'])
  assert.deepEqual(upstream[0].json, upstream[1].json)
  assert.ok(Array.isArray(upstream[0].json.input))
  assert.equal(upstream[0].json.input[0].role, 'user')
  assert.equal(upstream[0].json.input[0].content[0].type, 'text')
  assert.equal(upstream[0].json.input[0].content[1].type, 'image_url')
  assert.equal(
    upstream[0].json.input[0].content[1].image_url.url,
    'data:image/png;base64,' + PNG_1X1.toString('base64')
  )

  // 图文混发
  const res2 = await upload(PNG_1X1, {}, 'second.png')
  const m2 = await res2.json()
  const mixed = { chat: imgTurn.chat, id: randomUUID(), text: '对比这两张图', images: [m1.id, m2.id] }
  assert.equal((await call('/turns', mixed)).status, 200)
  const content = upstream[2].json.input[0].content
  assert.equal(content[0].text, '对比这两张图')
  assert.equal(content.length, 3)

  // 参数校验与隔离
  assert.equal((await call('/turns', { chat: randomUUID(), id: randomUUID(), text: '', images: [] })).status, 400)
  assert.equal((await call('/turns', { chat: randomUUID(), id: randomUUID(), text: 'hi', images: [m1.id, m1.id] })).status, 400)
  assert.equal((await call('/turns', { chat: randomUUID(), id: randomUUID(), text: 'hi', images: ['z'.repeat(32)] })).status, 400)
  assert.equal((await call('/turns', { chat: randomUUID(), id: randomUUID(), text: 'hi', images: ['0'.repeat(32)] })).status, 404)
})

test('出站图片提取（MEDIA、data URL、远程 HTTPS）与鉴权下载、代码保护、路径防护及 SSRF 拦截', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'rayneo-out-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const localImg = join(dir, 'chart.png')
  const fakeTxt = join(dir, 'notes.txt')
  writeFileSync(localImg, PNG_1X1)
  writeFileSync(fakeTxt, 'plain text')

  const fetched = []
  const { call, login, ask, state, events, url, headers } = await start(t, undefined, undefined, {
    fetchRemote: async remoteUrl => {
      fetched.push(remoteUrl)
      return { data: PNG_1X1, mime: 'image/png', size: PNG_1X1.length }
    }
  })
  await login()
  await ask()

  // 1) MEDIA 本地图片 + 代码块内假标签（应保留，不提取）+ 敏感路径（应拒绝）
  const codeSample = '```\nMEDIA:' + localImg + '\n```'
  const output = `图表如下：\nMEDIA:${localImg}\n\n${codeSample}\nMEDIA:/etc/passwd`
  events.splice(0, events.length, { event: 'run.completed', output, seq: 1 })
  const batch = await (await call('/turns/run_test/updates', { after: -1 })).json()
  const done = batch.at(-1)
  assert.equal(done.kind, 'done')
  assert.ok(done.text.includes('图表如下：'))
  assert.ok(done.text.includes(codeSample))
  assert.ok(!done.text.replace(codeSample, '').includes('MEDIA:' + localImg))
  assert.equal(done.images.length, 1)
  const imgMeta = done.images[0]
  assert.equal(imgMeta.mime, 'image/png')
  assert.equal(imgMeta.size, PNG_1X1.length)

  // 下载验证：原图与 preview 变体、票据和设备鉴权
  const dlOk = await fetch(url + `/turns/run_test/media/${imgMeta.id}`, { headers })
  assert.equal(dlOk.status, 200)
  assert.equal(dlOk.headers.get('content-type'), 'image/png')
  assert.deepEqual(Buffer.from(await dlOk.arrayBuffer()), PNG_1X1)

  const dlPreview = await fetch(url + `/turns/run_test/media/${imgMeta.id}?variant=preview`, { headers })
  assert.equal(dlPreview.status, 200)
  assert.ok(sniffImage(Buffer.from(await dlPreview.arrayBuffer())))

  assert.equal((await fetch(url + `/turns/run_test/media/${imgMeta.id}`, {
    headers: { ...headers, 'X-Rayneo-Ticket': '0'.repeat(64) }
  })).status, 403)
  assert.equal((await fetch(url + `/turns/run_test/media/${imgMeta.id}`, {
    method: 'POST', headers
  })).status, 405)
  assert.equal((await fetch(url + `/turns/run_test/media/${'0'.repeat(32)}`, { headers })).status, 404)

  // 2) 纯图片回复（data URL + 远程 HTTPS）：text 清空为空串，两张不同内容均提取（同内容去重）
  const png2 = Buffer.concat([PNG_1X1, Buffer.from([0x00])])
  const dataUrl = `data:image/png;base64,${png2.toString('base64')}`
  state.status = 'completed'
  state.output = `![示意图](${dataUrl})\n![远端图](https://cdn.example.com/pic.png)`
  const snapBatch = await (await call('/turns/run_test/updates', { after: 1 })).json()
  assert.equal(snapBatch[0].kind, 'done')
  assert.equal(snapBatch[0].text, '')
  assert.equal(snapBatch[0].images.length, 2)
  assert.equal(snapBatch[0].images[0].alt, '示意图')
  assert.equal(snapBatch[0].images[1].alt, '远端图')
  assert.deepEqual(fetched, ['https://cdn.example.com/pic.png'])

  // 3) SSRF IP 黑名单验证
  for (const ip of ['127.0.0.1', '10.0.0.1', '100.64.0.1', '100.100.100.100', '169.254.169.254',
    '192.168.1.1', '::1', '::ffff:127.0.0.1', 'fc00::1', 'fe80::1']) {
    assert.equal(isBlockedIp(ip), true, '应拦截内网地址: ' + ip)
  }
  assert.equal(isBlockedIp('93.184.216.34'), false)
})

function openRawWss(port, expectedFingerprint) {
  return new Promise((resolve, reject) => {
    const socket = tlsConnect({ host: '127.0.0.1', port, rejectUnauthorized: false })
    socket.once('error', reject)
    socket.once('secureConnect', () => {
      const peer = socket.getPeerCertificate()
      const pem = '-----BEGIN CERTIFICATE-----\n' + peer.raw.toString('base64').replace(/.{1,64}/g, '$&\n') + '-----END CERTIFICATE-----\n'
      assert.equal(certFingerprint(pem), expectedFingerprint)
      const wsKey = randomBytes(16).toString('base64')
      socket.write([
        'GET /ws HTTP/1.1',
        'Host: 127.0.0.1:' + port,
        'Upgrade: websocket',
        'Connection: Upgrade',
        'Sec-WebSocket-Key: ' + wsKey,
        'Sec-WebSocket-Version: 13',
        'Sec-WebSocket-Protocol: rayneo.hermes.v1',
        '', ''
      ].join('\r\n'))

      let buf = Buffer.alloc(0)
      let upgraded = false
      const waiters = new Map()
      const chunkMap = new Map()

      const decodeFrames = () => {
        while (buf.length >= 2) {
          const b0 = buf[0], b1 = buf[1]
          const opcode = b0 & 0x0f
          let len = b1 & 0x7f, offset = 2
          if (len === 126) { if (buf.length < 4) return; len = buf.readUInt16BE(2); offset = 4 }
          else if (len === 127) { if (buf.length < 10) return; len = Number(buf.readBigUInt64BE(2)); offset = 10 }
          if (buf.length < offset + len) return
          const payload = buf.subarray(offset, offset + len)
          buf = buf.subarray(offset + len)
          if (opcode === 0x1) {
            const msg = JSON.parse(payload.toString('utf8'))
            if (typeof msg.part === 'number' && typeof msg.total === 'number') {
              const c = chunkMap.get(msg.rid) ?? { status: msg.status, total: msg.total, parts: Array(msg.total), count: 0 }
              c.parts[msg.part] = msg.raw
              c.count++
              chunkMap.set(msg.rid, c)
              if (c.count === c.total) {
                chunkMap.delete(msg.rid)
                waiters.get(msg.rid)?.resolve({ status: c.status, data: JSON.parse(c.parts.join('')) })
                waiters.delete(msg.rid)
              }
            } else {
              waiters.get(msg.rid)?.resolve({ status: msg.status, data: msg.data })
              waiters.delete(msg.rid)
            }
          }
        }
      }

      socket.on('data', chunk => {
        buf = Buffer.concat([buf, chunk])
        if (!upgraded) {
          const end = buf.indexOf('\r\n\r\n')
          if (end < 0) return
          const head = buf.subarray(0, end).toString('utf8')
          const expectedAccept = createHash('sha1').update(wsKey + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64')
          assert.ok(head.startsWith('HTTP/1.1 101'))
          assert.ok(head.includes('Sec-WebSocket-Accept: ' + expectedAccept))
          assert.ok(head.includes('Sec-WebSocket-Protocol: rayneo.hermes.v1'))
          buf = buf.subarray(end + 4)
          upgraded = true
          let seq = 0
          const sendMasked = text => {
            const data = Buffer.from(text, 'utf8')
            const mask = randomBytes(4)
            let hdr
            if (data.length < 126) hdr = Buffer.from([0x81, 0x80 | data.length])
            else { hdr = Buffer.alloc(4); hdr[0] = 0x81; hdr[1] = 0x80 | 126; hdr.writeUInt16BE(data.length, 2) }
            const masked = Buffer.allocUnsafe(data.length)
            for (let i = 0; i < data.length; i++) masked[i] = data[i] ^ mask[i & 3]
            socket.write(Buffer.concat([hdr, mask, masked]))
          }
          resolve({
            rpc(method, path, { token, ticket, body } = {}) {
              const rid = String(++seq)
              const p = Promise.withResolvers()
              waiters.set(rid, p)
              sendMasked(JSON.stringify({ rid, method, path, ...(token ? { token } : {}), ...(ticket ? { ticket } : {}), ...(body !== undefined ? { body } : {}) }))
              return p.promise
            },
            close() { socket.destroy() }
          })
        }
        if (upgraded) decodeFrames()
      })
    })
  })
}

test('局域网 WSS：持久化自签名证书、免码绑定、问答、超 48 KiB 分片回复与图片上传下载', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'rayneo-lan-test-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const tls1 = ensureLanCert(dir)
  const tls2 = ensureLanCert(dir)
  assert.match(tls1.fingerprint, /^[a-f0-9]{64}$/)
  assert.equal(tls1.fingerprint, tls2.fingerprint, '重启后应复用同一张持久化证书')
  assert.ok(new X509Certificate(tls1.cert).publicKey.export({ type: 'spki', format: 'der' }).length <= 128, '必须使用 RFC 5480 命名曲线而非显式 EC 参数')
  assert.equal(isLanOrTailscaleAddress('192.168.1.10'), true)
  assert.equal(isLanOrTailscaleAddress('100.64.0.10'), true)
  assert.equal(isLanOrTailscaleAddress('::ffff:127.0.0.1'), true)
  assert.equal(isLanOrTailscaleAddress('8.8.8.8'), false)

  const lanAccess = lanPairing(dir)
  const longText = '超长局域网回复'.repeat(4000) // > 80 KB UTF-8，强制触发服务端分片
  const state = { status: 'completed', output: longText, pending_controls: [] }
  const upstream = []
  async function send(url, options) {
    const path = new URL(url).pathname
    upstream.push({ path, json: options.body && JSON.parse(options.body) })
    if (path === '/v1/runs') return Response.json({ run_id: 'run_lan' }, { status: 202 })
    if (path.endsWith('/steer')) return Response.json({ object: 'hermes.run.steer', run_id: 'run_lan', accepted: true })
    return Response.json(state)
  }

  const server = createLanBridge({
    key: apiKey,
    tlsKey: tls1.key,
    cert: tls1.cert,
    lanAccess,
    send,
    allowAddress: isLanOrTailscaleAddress
  })
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve))
  t.after(() => server.close())

  const client = await openRawWss(server.address().port, tls1.fingerprint)
  t.after(() => client.close())

  // 1) 未登录拒绝 /turns
  const unauth = await client.rpc('POST', '/turns', { body: { id: randomUUID(), chat: randomUUID(), text: 'hi' } })
  assert.equal(unauth.status, 401)

  // 2) 纯 IP 免码绑定获取 64 位令牌
  const paired = await client.rpc('POST', '/device', { body: {} })
  assert.equal(paired.status, 200)
  assert.match(paired.data.token, /^[a-f0-9]{64}$/)
  const token = paired.data.token

  // 3) 分片上传图片并提交
  const st = await client.rpc('POST', '/media/start', { token, body: {} })
  assert.equal(st.status, 200)
  const ch = await client.rpc('POST', '/media/chunk', { token, body: { uploadId: st.data.uploadId, base64: PNG_1X1.toString('base64') } })
  assert.equal(ch.status, 200)
  const fin = await client.rpc('POST', '/media/finish', { token, body: { uploadId: st.data.uploadId } })
  assert.equal(fin.status, 200)
  assert.equal(fin.data.mime, 'image/png')

  const turn = await client.rpc('POST', '/turns', {
    token,
    body: { id: randomUUID(), chat: randomUUID(), text: '局域网提问', images: [fin.data.id] }
  })
  assert.equal(turn.status, 200)
  const receipt = turn.data

  // 4) 超 48 KiB 终稿通过分片完整还原
  const batch = await client.rpc('POST', `/turns/${receipt.id}/updates`, {
    token, ticket: receipt.ticket, body: { after: -1 }
  })
  assert.equal(batch.status, 200)
  assert.deepEqual(batch.data, [{ kind: 'done', text: longText }])

  // 5) 出站图片通过 WSS 下载
  state.output = `图如下：\n![图](data:image/png;base64,${PNG_1X1.toString('base64')})`
  const imgBatch = await client.rpc('POST', `/turns/${receipt.id}/updates`, {
    token, ticket: receipt.ticket, body: { after: -1 }
  })
  assert.equal(imgBatch.data[0].images.length, 1)
  const dl = await client.rpc('GET', `/turns/${receipt.id}/media/${imgBatch.data[0].images[0].id}`, {
    token, ticket: receipt.ticket
  })
  assert.equal(dl.status, 200)
  assert.deepEqual(Buffer.from(dl.data.base64, 'base64'), PNG_1X1)
})

function makeWav(payloadBytes = 64) {
  const buf = Buffer.alloc(44 + payloadBytes)
  buf.write('RIFF', 0, 'ascii')
  buf.writeUInt32LE(36 + payloadBytes, 4)
  buf.write('WAVE', 8, 'ascii')
  buf.write('fmt ', 12, 'ascii')
  buf.writeUInt32LE(16, 16)
  buf.writeUInt16LE(1, 20)
  buf.writeUInt16LE(1, 22)
  buf.writeUInt32LE(16000, 24)
  buf.writeUInt32LE(32000, 28)
  buf.writeUInt16LE(2, 32)
  buf.writeUInt16LE(16, 34)
  buf.write('data', 36, 'ascii')
  buf.writeUInt32LE(payloadBytes, 40)
  return buf
}

test('POST /audio/transcribe 与局域网 /audio/* 校验鉴权、格式、大小限制、透传转写且不泄露隐私', async t => {
  const wav = makeWav(128)
  assert.deepEqual(sniffAudio(wav), { mime: 'audio/wav', ext: '.wav' })
  assert.equal(isSilentPcmWav(wav), true)
  const loudWav = makeWav(128)
  loudWav.writeInt16LE(4000, 44)
  assert.equal(isSilentPcmWav(loudWav), false)
  assert.equal(sniffAudio(PNG_1X1), null)
  assert.equal(sniffAudio(Buffer.from('not-audio')), null)

  let sttReply = async () => ({ text: '  上海今天天气如何，发送  ' })
  const seenAudio = []
  const { url, headers, login, access } = await start(t, undefined, undefined, { maxAudioUploadBytes: 512 }, async audio => {
    seenAudio.push(audio)
    return sttReply(audio)
  })
  const uploadAudioRaw = (bytes, extra = {}) => {
    const { contentType, body } = multipartBody('file', 'clip.wav', bytes, 'audio/wav')
    return fetch(url + '/audio/transcribe', {
      method: 'POST',
      headers: { ...headers, 'content-type': contentType, ...extra },
      body
    })
  }

  // 1) 未登录 401，错误节点/账号 403
  assert.equal((await uploadAudioRaw(wav)).status, 401)
  await login()
  assert.equal((await uploadAudioRaw(wav, { 'x-forwarded-for': '100.71.22.11' })).status, 403)
  assert.equal((await uploadAudioRaw(wav, { 'Tailscale-User-Login': 'other' })).status, 403)

  // 2) 非音频 400、超大小限制 413
  assert.equal((await uploadAudioRaw(PNG_1X1)).status, 400)
  assert.equal((await uploadAudioRaw(makeWav(600))).status, 413)
  assert.equal(seenAudio.length, 0)

  // 3) 合法 WAV 成功返回裁剪后的文字，不打印隐私日志
  const logs = []
  const origLog = console.log, origWarn = console.warn, origErr = console.error
  console.log = (...a) => logs.push(a.join(' '))
  console.warn = (...a) => logs.push(a.join(' '))
  console.error = (...a) => logs.push(a.join(' '))
  t.after(() => { console.log = origLog; console.warn = origWarn; console.error = origErr })

  const okRes = await uploadAudioRaw(wav)
  assert.equal(okRes.status, 200)
  assert.deepEqual(await okRes.json(), { text: '上海今天天气如何，发送' })
  assert.equal(seenAudio.length, 1)
  assert.equal(seenAudio[0].mime, 'audio/wav')
  assert.equal(seenAudio[0].ext, '.wav')
  assert.ok(!logs.join('\n').includes('上海今天天气'))

  // 4) 空转写返回空串，503 不可用与 502 异常不透传堆栈正文
  sttReply = async () => ({ text: '   ' })
  assert.deepEqual(await (await uploadAudioRaw(wav)).json(), { text: '' })

  sttReply = async () => { const e = new Error('SECRET_KEY_LEAK'); e.status = 503; throw e }
  const unavail = await uploadAudioRaw(wav)
  assert.equal(unavail.status, 503)
  assert.equal(await unavail.text(), '')

  sttReply = async () => { throw new Error('INTERNAL_STACK_LEAK') }
  const failed = await uploadAudioRaw(wav)
  assert.equal(failed.status, 502)
  assert.equal(await failed.text(), '')

  // 5) 换机撤销后立即 403
  access.bind('phone-B')
  assert.equal((await uploadAudioRaw(wav)).status, 403)

  // 6) 局域网 WSS /audio/start -> chunk -> finish 同样生效且与 /media 隔离
  const dir = mkdtempSync(join(tmpdir(), 'rayneo-lan-audio-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const tls = ensureLanCert(dir)
  const lanServer = createLanBridge({
    key: apiKey, tlsKey: tls.key, cert: tls.cert, lanAccess: lanPairing(dir),
    send: async () => Response.json({ ok: true }),
    transcribe: async audio => ({ text: '局域网直发:' + audio.mime })
  })
  await new Promise((resolve, reject) => lanServer.once('error', reject).listen(0, '127.0.0.1', resolve))
  t.after(() => lanServer.close())
  const wsClient = await openRawWss(lanServer.address().port, tls.fingerprint)
  t.after(() => wsClient.close())
  const lanToken = (await wsClient.rpc('POST', '/device', { body: {} })).data.token
  const ast = await wsClient.rpc('POST', '/audio/start', { token: lanToken, body: {} })
  assert.equal(ast.status, 200)
  // audio uploadId 不能混用于 /media/finish
  assert.equal((await wsClient.rpc('POST', '/media/finish', { token: lanToken, body: { uploadId: ast.data.uploadId } })).status, 404)
  assert.equal((await wsClient.rpc('POST', '/audio/chunk', { token: lanToken, body: { uploadId: ast.data.uploadId, base64: wav.toString('base64') } })).status, 200)
  const afin = await wsClient.rpc('POST', '/audio/finish', { token: lanToken, body: { uploadId: ast.data.uploadId } })
  assert.equal(afin.status, 200)
  assert.deepEqual(afin.data, { text: '局域网直发:audio/wav' })

  // 7) resolveHermesRuntime 兼容真实 shell 单引号转义包装脚本
  const rtDir = mkdtempSync(join(tmpdir(), 'rayneo-rt-test-'))
  t.after(() => rmSync(rtDir, { recursive: true, force: true }))
  const fakePy = join(rtDir, 'python3')
  const innerWrap = join(rtDir, 'inner-hermes')
  const outerWrap = join(rtDir, 'outer-hermes')
  writeFileSync(fakePy, '#!/bin/sh\n')
  writeFileSync(innerWrap, `#!/bin/sh\nexec ${fakePy} -I -c 'import sys\nsys.path.insert(0, '"'"'${rtDir}'"'"')\n'\n`)
  writeFileSync(outerWrap, `#!/bin/sh\nexec ${innerWrap} "$@"\n`)
  assert.deepEqual(resolveHermesRuntime(outerWrap), { python: fakePy, repo: rtDir })
})

test('opt-in 后透传 message.interim（限长去空、不泄露隐私、续读不重放、兼容旧客户端且审批/终态优先）', async t => {
  const { call, login, ask, state, events, stream } = await start(t)
  await login()
  await ask()
  const longText = '进'.repeat(1500)
  events.splice(0, events.length,
    { event:'reasoning.delta', delta:'secret-thought', seq:1 },
    { event:'message.interim', text:'   ', already_streamed:false, seq:2 },
    { event:'message.interim', text:'  第一阶段汇报  ', already_streamed:true, seq:3, reasoning:'secret-r', preview:'secret-p', args:'secret-a' },
    { event:'message.interim', text:longText, already_streamed:false, seq:4 },
    { event:'tool.started', tool:'web_search', args:'secret-q', seq:5 },
    { event:'message.delta', delta:'正文', seq:6 },
    { event:'run.completed', output:'最终答复', seq:7 }
  )

  // 旧客户端不传 progress:true（或 X-Rayneo-Progress:1）时，不返回 interim/activity
  const legacyUpdates = await (await call('/turns/run_test/updates', { after:-1 })).json()
  assert.deepEqual(legacyUpdates, [
    { kind:'prompt', prompt:null },
    { kind:'delta', text:'正文', seq:6 },
    { kind:'done', text:'最终答复' }
  ])
  const legacyStream = await stream(-1)
  assert.equal(legacyStream.some(e => e.kind === 'interim' || e.kind === 'activity'), false)

  // 新客户端 opt-in：返回独立 interim，限长去空，不泄露隐私，且网关已有 interim 后不再发 activity
  const next = await (await call('/turns/run_test/updates', { after:-1, progress:true })).json()
  const interims = next.filter(e => e.kind === 'interim')
  assert.equal(interims.length, 2)
  assert.deepEqual(interims[0], { kind:'interim', text:'第一阶段汇报', alreadyStreamed:true, seq:3 })
  assert.equal(interims[1].seq, 4)
  assert.equal(interims[1].alreadyStreamed, false)
  assert.ok(interims[1].text.length <= 1000 && interims[1].text.length > 0)
  assert.equal(next.some(e => e.kind === 'activity'), false)
  assert.deepEqual(next.filter(e => e.kind === 'delta'), [{ kind:'delta', text:'正文', seq:6 }])
  assert.deepEqual(next.at(-1), { kind:'done', text:'最终答复' })
  assert.ok(!JSON.stringify(next).includes('secret'))

  // 按 seq 续读不重放已收到的 interim
  const resumed = await (await call('/turns/run_test/updates', { after:3, progress:true })).json()
  assert.deepEqual(resumed.filter(e => e.kind === 'interim').map(e => e.seq), [4])

  // SSE 显式 opt-in 头也支持 interim
  const sseProgress = await (async () => {
    const r = await call('/turns/run_test/events', null, { 'Last-Event-ID':'-1', 'X-Rayneo-Progress':'1' })
    assert.equal(r.status, 200)
    return Array.fromAsync(parseStream(r.body))
  })()
  assert.deepEqual(sseProgress.filter(e => e.kind === 'interim').map(e => e.seq), [3, 4])

  // 审批和终态优先于事件流
  state.pending_controls = [{ kind:'approval', prompt_id:'p1', execution_generation:1, description:'需确认', command:'echo ok', choices:['once','deny'] }]
  const withPrompt = await (await call('/turns/run_test/updates', { after:-1, progress:true })).json()
  assert.equal(withPrompt.length, 1)
  assert.equal(withPrompt[0].kind, 'prompt')
  assert.equal(withPrompt[0].prompt.id, 'p1')

  state.status = 'completed'
  state.output = '直接终态'
  assert.deepEqual(await (await call('/turns/run_test/updates', { after:-1, progress:true })).json(), [{ kind:'done', text:'直接终态' }])
})

test('长任务中 message.interim 批次及时返回，不等待 6 秒超时', async t => {
  let cancelled = false
  const { call, login, ask } = await start(t, ({ signal }) => new Response(new ReadableStream({
    start(out) {
      out.enqueue(Buffer.from('data: {"event":"message.interim","text":"正在分析","already_streamed":false,"seq":2}\n\n'))
      signal.addEventListener('abort', () => { cancelled = true; out.error(signal.reason) })
    }
  })))
  await login()
  await ask()
  const started = Date.now()
  const batch = await (await call('/turns/run_test/updates', { after:-1, progress:true })).json()
  const elapsed = Date.now() - started
  assert.deepEqual(batch, [
    { kind:'prompt', prompt:null },
    { kind:'interim', text:'正在分析', alreadyStreamed:false, seq:2 }
  ])
  assert.ok(cancelled)
  assert.ok(elapsed < 1500, `expected timely batch, got ${elapsed}ms`)
})

test('无 interim 时用真实 tool.started/tool.completed 生成脱敏固定中文 activity，高频工具不阻塞正文且不循环回放', async t => {
  const { call, login, ask, events } = await start(t)
  await login()
  await ask()

  // 1) 各类工具状态映射与脱敏（不泄露工具名、参数、错误详情，且不把工具完成说成任务成功）
  events.splice(0, events.length,
    { event:'tool.started', tool:'web_search', args:{ q:'secret-query' }, preview:'secret-preview', seq:1 }
  )
  let batch = await (await call('/turns/run_test/updates', { after:-1, progress:true })).json()
  assert.deepEqual(batch, [
    { kind:'prompt', prompt:null },
    { kind:'activity', text:'正在查阅资料', seq:1 }
  ])
  assert.ok(!JSON.stringify(batch).includes('web_search'))
  assert.ok(!JSON.stringify(batch).includes('secret'))

  // 同类重复 tool.started 不循环回放
  events.splice(0, events.length,
    { event:'tool.started', tool:'read_file', args:{ path:'/etc/passwd' }, seq:2 }
  )
  batch = await (await call('/turns/run_test/updates', { after:1, progress:true })).json()
  assert.deepEqual(batch, [{ kind:'prompt', prompt:null }])

  // 执行类工具与错误完成、正常完成
  events.splice(0, events.length,
    { event:'tool.started', tool:'terminal', args:{ cmd:'rm -rf /tmp/x' }, seq:3 }
  )
  batch = await (await call('/turns/run_test/updates', { after:1, progress:true })).json()
  assert.deepEqual(batch, [
    { kind:'prompt', prompt:null },
    { kind:'activity', text:'正在执行操作', seq:3 }
  ])
  assert.ok(!JSON.stringify(batch).includes('terminal'))
  assert.ok(!JSON.stringify(batch).includes('rm -rf'))

  events.splice(0, events.length,
    { event:'tool.completed', tool:'terminal', error:'EACCES /private/key', seq:4 }
  )
  batch = await (await call('/turns/run_test/updates', { after:3, progress:true })).json()
  assert.deepEqual(batch, [
    { kind:'prompt', prompt:null },
    { kind:'activity', text:'操作遇到问题正在等待处理', seq:4 }
  ])
  assert.ok(!JSON.stringify(batch).includes('EACCES'))
  assert.ok(!JSON.stringify(batch).includes('/private/key'))

  events.splice(0, events.length,
    { event:'tool.completed', tool:'terminal', error:null, seq:5 }
  )
  batch = await (await call('/turns/run_test/updates', { after:4, progress:true })).json()
  assert.equal(batch.length, 2)
  assert.equal(batch[1].kind, 'activity')
  assert.equal(batch[1].seq, 5)
  assert.doesNotMatch(batch[1].text, /成功|已完成|完成/)
  assert.ok(!JSON.stringify(batch).includes('terminal'))

  // 2) 高频工具事件（100条）与正文同批到达时，不得占满批次或阻塞 delta/done
  const burst = []
  for (let i = 0; i < 50; i++) {
    burst.push({ event:'tool.started', tool:'web_search', seq: 10 + i * 2 })
    burst.push({ event:'tool.completed', tool:'web_search', error:null, seq: 11 + i * 2 })
  }
  burst.push({ event:'message.delta', delta:'正文不被阻塞', seq:200 })
  burst.push({ event:'run.completed', output:'最终结果', seq:201 })
  events.splice(0, events.length, ...burst)
  batch = await (await call('/turns/run_test/updates', { after:5, progress:true })).json()
  assert.ok(batch.length <= 65)
  assert.equal(batch.filter(e => e.kind === 'activity').length, 1)
  assert.deepEqual(batch.filter(e => e.kind === 'delta'), [{ kind:'delta', text:'正文不被阻塞', seq:200 }])
  assert.deepEqual(batch.at(-1), { kind:'done', text:'最终结果' })
})

test('局域网 WSS：progress opt-in 接收 interim 与 activity，旧端不接收，脱敏、续读与审批优先', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'rayneo-lan-progress-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const tls1 = ensureLanCert(dir)
  const lanAccess = lanPairing(dir)
  const state = { status: 'running', pending_controls: [] }
  const events = []
  async function send(url) {
    const path = new URL(url).pathname
    if (path === '/v1/runs') return Response.json({ run_id: 'run_lan_p' }, { status: 202 })
    if (path.endsWith('/events')) return new Response(events.map(e => 'data: ' + JSON.stringify(e) + '\n\n').join(''))
    return Response.json(state)
  }
  const server = createLanBridge({
    key: apiKey, tlsKey: tls1.key, cert: tls1.cert, lanAccess, send,
    allowAddress: isLanOrTailscaleAddress
  })
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve))
  t.after(() => server.close())

  const client = await openRawWss(server.address().port, tls1.fingerprint)
  t.after(() => client.close())
  const token = (await client.rpc('POST', '/device', { body: {} })).data.token
  const receipt = (await client.rpc('POST', '/turns', {
    token, body: { id: randomUUID(), chat: randomUUID(), text: '进度测试' }
  })).data

  // 1) 旧 WSS 客户端不传 progress:true，不返回 interim/activity
  events.splice(0, events.length,
    { event: 'tool.started', tool: 'web_search', args: { q: 'secret-ws' }, seq: 1 },
    { event: 'message.interim', text: '不应泄露给旧端', already_streamed: false, seq: 2 },
    { event: 'message.delta', delta: '正文', seq: 3 },
    { event: 'run.completed', output: '旧端终稿', seq: 4 }
  )
  const legacy = await client.rpc('POST', `/turns/${receipt.id}/updates`, {
    token, ticket: receipt.ticket, body: { after: -1 }
  })
  assert.equal(legacy.status, 200)
  assert.deepEqual(legacy.data, [
    { kind: 'prompt', prompt: null },
    { kind: 'delta', text: '正文', seq: 3 },
    { kind: 'done', text: '旧端终稿' }
  ])

  // 2) 新 WSS 客户端 opt-in：无 interim 时返回脱敏 activity
  events.splice(0, events.length,
    { event: 'tool.started', tool: 'web_search', args: { q: 'secret-ws' }, seq: 1 },
    { event: 'tool.completed', tool: 'web_search', error: 'EACCES /secret/key', seq: 2 }
  )
  const actRes = await client.rpc('POST', `/turns/${receipt.id}/updates`, {
    token, ticket: receipt.ticket, body: { after: -1, progress: true }
  })
  assert.equal(actRes.status, 200)
  assert.deepEqual(actRes.data, [
    { kind: 'prompt', prompt: null },
    { kind: 'activity', text: '操作遇到问题正在等待处理', seq: 2 }
  ])
  assert.ok(!JSON.stringify(actRes.data).includes('secret'))
  assert.ok(!JSON.stringify(actRes.data).includes('web_search'))

  // 3) 新 WSS 客户端 opt-in：收到 interim 后抑制 activity、续读不重放、终稿分离
  events.splice(0, events.length,
    { event: 'message.interim', text: '阶段一', already_streamed: false, seq: 3, reasoning: 'secret-r' },
    { event: 'message.interim', text: '阶段二', already_streamed: true, seq: 4 },
    { event: 'tool.started', tool: 'terminal', args: { cmd: 'secret-cmd' }, seq: 5 },
    { event: 'message.delta', delta: '正文片段', seq: 6 },
    { event: 'run.completed', output: '最终答复', seq: 7 }
  )
  const progRes = await client.rpc('POST', `/turns/${receipt.id}/updates`, {
    token, ticket: receipt.ticket, body: { after: 2, progress: true }
  })
  assert.equal(progRes.status, 200)
  assert.deepEqual(progRes.data, [
    { kind: 'prompt', prompt: null },
    { kind: 'interim', text: '阶段一', alreadyStreamed: false, seq: 3 },
    { kind: 'interim', text: '阶段二', alreadyStreamed: true, seq: 4 },
    { kind: 'delta', text: '正文片段', seq: 6 },
    { kind: 'done', text: '最终答复' }
  ])
  assert.ok(!JSON.stringify(progRes.data).includes('secret'))

  const resumed = await client.rpc('POST', `/turns/${receipt.id}/updates`, {
    token, ticket: receipt.ticket, body: { after: 3, progress: true }
  })
  assert.deepEqual(resumed.data.filter(e => e.kind === 'interim').map(e => e.seq), [4])

  // 4) 审批优先于 WSS 事件流
  state.pending_controls = [{ kind: 'approval', prompt_id: 'p_ws', execution_generation: 1, description: '需确认', command: 'echo 1', choices: ['once', 'deny'] }]
  const promptRes = await client.rpc('POST', `/turns/${receipt.id}/updates`, {
    token, ticket: receipt.ticket, body: { after: -1, progress: true }
  })
  assert.equal(promptRes.status, 200)
  assert.equal(promptRes.data.length, 1)
  assert.equal(promptRes.data[0].kind, 'prompt')
  assert.equal(promptRes.data[0].prompt.id, 'p_ws')
})
