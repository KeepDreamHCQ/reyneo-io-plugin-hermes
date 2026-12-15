import './host.mjs'
import { registerHooks } from 'node:module'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { setTimeout as wait } from 'node:timers/promises'
import { audioCapture, mock, speechRecognition as asr, replies } from './rapp.mjs'

const rappUrl = new URL('./rapp.mjs', import.meta.url).href
const rappShimUrl = new URL('./rapp.mjs?shim=ui', import.meta.url).href
registerHooks({
  resolve(specifier, context, next) {
    if (specifier === 'rapp') return { url: rappShimUrl, shortCircuit: true }
    return next(specifier, context)
  },
  load(url, context, next) {
    if (url !== rappShimUrl) return next(url, context)
    return {
      format: 'module',
      shortCircuit: true,
      source: `import * as base from ${JSON.stringify(rappUrl)}
export * from ${JSON.stringify(rappUrl)}
const wrap = node => { if (node && !node.alert) node.alert = function(v){ this.alertProps = v; return this }; return node }
export const Column = (p, c) => wrap(base.Column(p, c))
export const Icon = (p, c) => wrap({ kind: 'Icon', props: p, children: Array.isArray(c) ? c : [], events: {}, style(v){ this.layout = v; return this }, design(){ return this }, onClick(fn){ this.click = fn; return this }, onEvent(n, fn){ this.events[n] = fn; return this }, popup(v){ this.popupProps = v; return this } })
`
    }
  }
})

const { Assistant } = await import('../src/assistant.ts')
const { disconnectClient } = await import('../src/client.ts')

async function until(predicate) {
  for(let i=0;i<240;i++){
    if(predicate()) return
    await wait(10)
  }
  assert.fail('未进入预期状态')
}

async function setup(t,{paired=true,sources=['glasses','phone'],visible=true,timing}={}) {
  const token='a'.repeat(64)
  const jobs=[]
  const {read,reads,send}=replies()
  const requests=[]
  const sets={}
  let final=''
  let cancelled=0
  let rev=0
  await disconnectClient()
  mock.data.clear()
  if(paired) mock.data.set('device',token)
  mock.visible=visible
  mock.fetch=async (url,init)=>{
    const input=init.body && JSON.parse(init.body)
    const path=new URL(url).pathname
    if(path.endsWith('/updates')) return read(init)
    requests.push({path,input})
    if(path==='/device') return Response.json({token})
    if(path==='/turns') return Response.json({id:'run_'+requests.length,ticket:'b'.repeat(64)})
    if(path.endsWith('/steer')) return Response.json({accepted:true})
    return Response.json({ok:true})
  }
  Object.assign(asr,{
    capabilities:async()=>({available:true,sources}),
    start:async({source})=>{
      const session={sessionId:'s'+jobs.length,source,state:'recording'}
      jobs.push(session)
      return session
    },
    finish:async()=>({...jobs.at(-1),text:final}),
    cancel:async()=>{cancelled++}
  })
  for(const k of ['onResult','onState','onError']) asr[k]=cb=>{sets[k]=cb;return ()=>delete sets[k]}
  const assistant=new Assistant(timing ? { timing } : undefined)
  t.after(()=>{assistant.exit()})
  await assistant.open(visible)
  return {
    a:assistant, jobs, reads, requests, cancelled:()=>cancelled,
    finish(text){final=text;sets.onState({...jobs.at(-1),state:'completed'})},
    quiet(){sets.onError({...jobs.at(-1),code:'ASR_NO_SPEECH'})},
    interim(text){sets.onResult({sessionId:jobs.at(-1).sessionId,source:jobs.at(-1).source,isFinal:false,segmentId:'seg',revision:++rev,text})},
    send
  }
}

test('免码升级：旧令牌失效只自动换一次，未绑定不收音、不误发，重试可恢复',async t=>{
  const {a,jobs}=await setup(t,{visible:false})
  const paths=[]
  const fresh='b'.repeat(64)
  mock.fetch=async(url,o)=>{
    const p=new URL(url).pathname
    paths.push(p)
    if(p==='/device')return Response.json({token:fresh})
    return o.headers.Authorization==='Bearer '+fresh ? Response.json({ok:true}) : new Response('',{status:401})
  }
  await a.open(false)
  assert.deepEqual(paths,['/ready','/device','/ready'])
  assert.equal(mock.data.get('connections')?.items?.[0]?.token,fresh)
  await a.open(false)
  assert.deepEqual(paths,['/ready','/device','/ready','/ready'])
  mock.data.clear()
  const good=mock.fetch
  mock.fetch=async()=>new Response('',{status:403})
  await a.open(true)
  assert.equal(a.connected.get(),false)
  assert.equal(a.paired.get(),false)
  assert.equal(a.showConnect.get(),true)
  a.selectMode('public')
  await a.connectFromInput()
  assert.equal(a.connected.get(),false)
  assert.equal(a.paired.get(),false)
  assert.match(a.status.get(),/绑定/)
  a.typed.set('不应发送')
  a.sendText()
  assert.equal(a.sendDisabled.get(),true)
  assert.equal(jobs.length,0)
  mock.fetch=good
  a.primary()
  await until(()=>a.connected.get())
  assert.deepEqual(paths.slice(4),['/device','/ready'])
})

test('临时断网不刷新令牌，连续拒绝只更新一次，不循环请求',async t=>{
  const {a,jobs}=await setup(t,{visible:false})
  const paths=[]
  mock.fetch=async url=>{paths.push(new URL(url).pathname);throw new Error('offline')}
  await a.open(false)
  assert.deepEqual(paths,['/ready'])
  assert.ok(mock.data.has('connections') || mock.data.has('device'))
  mock.fetch=async url=>{
    const path=new URL(url).pathname
    paths.push(path)
    return path==='/device' ? Response.json({token:'c'.repeat(64)}) : new Response('',{status:401})
  }
  await a.open(false)
  assert.deepEqual(paths,['/ready','/ready','/device','/ready'])
  assert.equal(a.connected.get(),false)
  assert.equal(a.paired.get(),false)
  assert.equal(jobs.length,0)
})

test('首次连接页：无历史记录不误发请求，支持扫码填局域网 WSS 绑定、保存列表、双模式切换与删除', async t => {
  const fp = 'd'.repeat(64)
  const lanToken = 'e'.repeat(64)
  const pubToken = 'f'.repeat(64)
  const { a, jobs } = await setup(t, { paired: false, visible: false })
  t.after(() => { mock.wsConnect = null; mock.scan = async () => null })

  // 首次启动无已保存记录，停留在连接页且不收音
  assert.equal(a.showConnect.get(), true)
  assert.equal(a.paired.get(), false)
  assert.equal(a.profiles.get().length, 0)
  assert.equal(jobs.length, 0)

  // 1) 扫码填入局域网二维码并绑定
  mock.scan = async () => ({ text: JSON.stringify({ v: 1, m: 'lan', a: '192.168.1.10:8788', f: fp }), format: 'qrCode' })
  await a.scanQr()
  assert.equal(a.hostMode.get(), 'lan')
  assert.equal(a.hostInput.get(), '192.168.1.10:8788')
  assert.equal(a.fingerprintInput.get(), fp)

  const wsUrls = []
  mock.wsConnect = async (opts, { emitMessage }) => {
    wsUrls.push(opts)
    return {
      async send(raw) {
        const msg = JSON.parse(raw)
        if (msg.path === '/device') emitMessage(JSON.stringify({ rid: msg.rid, status: 200, data: { token: lanToken } }))
        else if (msg.path === '/ready') emitMessage(JSON.stringify({ rid: msg.rid, status: 200, data: { ok: true } }))
      },
      async close() {}
    }
  }

  await a.connectFromInput()
  assert.equal(a.connected.get(), true)
  assert.equal(a.paired.get(), true)
  assert.equal(a.showConnect.get(), false)
  assert.equal(a.connectionTag.get(), '局域网')
  assert.equal(wsUrls[0].url, 'wss://192.168.1.10:8788/ws')
  assert.equal(wsUrls[0].certificateSha256, fp)
  assert.equal(a.profiles.get().length, 1)
  assert.equal(a.profiles.get()[0].address, '192.168.1.10')

  // 2) 从聊天页点「切换」回到连接页，支持「返回」，也可新增公网 Tailscale 连接
  a.openConnections()
  assert.equal(a.showConnect.get(), true)
  assert.equal(a.canReturnToChat.get(), true)
  a.closeConnections()
  assert.equal(a.showConnect.get(), false)

  a.openConnections()
  a.hostInput.set('')
  a.fingerprintInput.set('')
  a.selectMode('public')
  assert.ok(a.hostInput.get().length > 0, '切到公网地址时若输入框为空应预填默认 Tailscale 域名')
  assert.equal(a.needsFingerprint.get(), false)

  mock.fetch = async url => {
    const p = new URL(url).pathname
    if (p === '/device') return Response.json({ token: pubToken })
    return Response.json({ ok: true })
  }
  await a.connectFromInput()
  assert.equal(a.connected.get(), true)
  assert.equal(a.connectionTag.get(), '公网')
  assert.equal(a.profiles.get().length, 2)

  // 3) 点击已连接列表一键切回局域网
  const lanId = a.profiles.get().find(p => p.mode === 'lan').id
  await a.connectProfile(lanId)
  assert.equal(a.connectionTag.get(), '局域网')
  assert.equal(a.activeProfileId.get(), lanId)

  // 4) 下次启动预加载立即显示已保存列表并自动重连；失败时回退到连接页并保留列表
  const a2 = new Assistant()
  t.after(() => a2.exit())
  await a2.preload()
  assert.equal(a2.hasProfiles.get(), true)
  assert.equal(a2.profiles.get().length, 2)
  assert.equal(a2.activeProfileId.get(), lanId)
  await a2.open(false)
  assert.equal(a2.connected.get(), true)
  assert.equal(a2.activeProfileId.get(), lanId)

  await disconnectClient()
  mock.wsConnect = async () => { const e = new Error('unreachable'); e.code = 'TIMEOUT'; throw e }
  const a3 = new Assistant()
  t.after(() => a3.exit())
  await a3.open(false)
  assert.equal(a3.connected.get(), false)
  assert.equal(a3.showConnect.get(), true)
  assert.equal(a3.hasProfiles.get(), true)
  assert.equal(a3.profiles.get().length, 2)

  // 5) 删除记录
  await a3.removeProfile(lanId)
  assert.equal(a3.profiles.get().length, 1)
  assert.equal(a3.hasProfiles.get(), true)
  assert.equal(a3.profiles.get()[0].mode, 'public')
  await a3.removeProfile(a3.profiles.get()[0].id)
  assert.equal(a3.profiles.get().length, 0)
  assert.equal(a3.hasProfiles.get(), false)
})

test('首次公网绑定，跨句发送，语音暂停，终稿自动续听，同会话追问，停止后退出清屏',async t=>{
  const {a,jobs,reads,requests,finish,send,interim} = await setup(t,{paired:false})
  assert.equal(requests.length,0,'首次启动应停在连接页，不自动发请求')
  a.selectMode('public')
  await a.connectFromInput()
  assert.deepEqual(requests.map(x=>x.path),['/device','/ready'])
  assert.equal(a.paired.get(),true)
  await until(()=>jobs.length===1)
  assert.ok(a.noDraft.get())
  interim('中间识别，发送')
  assert.ok(!a.noDraft.get())
  assert.equal(a.draft.get(),'中间识别，发送')
  finish('请查询')
  await until(()=>jobs.length===2)
  assert.equal(a.draft.get(),'请查询')
  finish('天气，发送消息。')
  await until(()=>reads.length===1)
  assert.ok(a.noDraft.get())
  const first = requests.find(r=>r.path==='/turns').input
  assert.equal(first.text,'请查询天气')
  await send({kind:'delta',seq:1,text:'今'})
  assert.ok(!a.hud.get().includes('今'))
  await send({kind:'delta',seq:2,text:'天晴。'})
  assert.equal(a.hud.get(),'今天晴。')
  assert.equal(jobs.length,2,'思考与回答期间不应自动死循环开麦')
  assert.equal(a.listening.get(),false)
  await send({kind:'done',text:'今天晴朗。'})
  await until(()=>jobs.length===3 && a.primaryLabel.get()==='暂停')
  assert.equal(a.hud.get(),'今天晴朗。')
  finish('明天呢 over over')
  await until(()=>reads.length===4)
  assert.equal(requests.at(-1).input.chat,first.chat)
  assert.deepEqual(a.history.get(),[{question:'请查询天气',answer:'今天晴朗。'}])
  a.primary()
  await until(()=>requests.at(-1).input?.action==='stop' && reads.at(-1).signal.aborted)
  await wait(50)
  assert.equal(jobs.length,3)
  assert.equal(a.listening.get(),false)
  a.exit()
  assert.ok(a.closed.get())
  assert.deepEqual(a.history.get(),[])
  assert.equal(a.answer.get(),'')
})

test('眼镜只执行整句终稿，翻页不跳回末页、不污染草稿，结束不发送',async t=>{
  const {a,jobs,finish,interim,requests,send}=await setup(t)
  await until(()=>jobs.length===1)
  interim('结束。')
  finish('如何结束对话，发送')
  await send({kind:'done',text:'甲'.repeat(150)+'乙'.repeat(150)+'丙'.repeat(150)+'丁'.repeat(150)})
  await until(()=>a.primaryLabel.get()==='暂停' && jobs.length===2)
  for(const [cmd,num] of [['上一页。',3],['上一页',2],['首页',1],['上一页',1],['下一页',2],['翻页',3],['最后一页',4],['下一页',4]]) {
    const n=jobs.length
    interim(cmd.slice(0,1));interim(cmd)
    assert.equal(a.secondaryLabel.get(),'清空草稿')
    finish(cmd)
    await until(()=>jobs.length>n)
    assert.equal(a.pageLabel.get(),num+' / 4',cmd)
    assert.equal(a.draft.get(),'')
  }
  const say=async text=>{const n=jobs.length;finish(text);await until(()=>jobs.length>n)}
  await say('讲讲如何暂停')
  await say('上一页')
  assert.equal(a.draft.get(),'讲讲如何暂停')
  assert.equal(a.pageLabel.get(),'3 / 4')
  a.typed.set('手机输入')
  await say('清空草稿。')
  assert.equal(a.draft.get(),'')
  assert.equal(a.typed.get(),'手机输入')
  await say('新草稿')
  await say('重新输入')
  assert.equal(a.draft.get(),'')
  finish('结束。')
  await until(()=>a.closed.get())
  assert.equal(a.hud.get(),'对话已结束')
  assert.deepEqual(requests.filter(r=>r.path==='/turns').map(r=>r.input.text),['如何结束对话'])
})

test('语音暂停进入仅口令模式，忽略正文和发送，继续后仍能提交原草稿',async t=>{
  const {a,jobs,finish,requests,reads,send,interim}=await setup(t)
  await until(()=>jobs.length===1)
  finish('原来草稿')
  await until(()=>jobs.length===2)
  interim('暂停');finish('暂停。')
  await until(()=>jobs.length===3)
  assert.equal(a.primaryLabel.get(),'继续')
  assert.ok(a.status.get().includes('口令'))
  assert.equal(a.draft.get(),'原来草稿')
  finish('这不是指令，发送')
  await until(()=>jobs.length===4)
  assert.equal(a.draft.get(),'原来草稿')
  assert.equal(requests.filter(r=>r.path==='/turns').length,0)
  finish('继续！')
  await until(()=>jobs.length===5)
  assert.equal(a.primaryLabel.get(),'暂停')
  finish('发送')
  await until(()=>reads.length===1)
  assert.equal(requests.at(-1).input.text,'原来草稿')
  await send({kind:'done',text:'好'})
})

test('仅口令模式连续两次无声也要关麦',async t=>{
  const {a,jobs,finish,quiet}=await setup(t)
  await until(()=>jobs.length===1)
  finish('暂停')
  await until(()=>jobs.length===2)
  quiet()
  await until(()=>jobs.length===3)
  finish('')
  await wait(200)
  assert.equal(a.listening.get(),false)
  assert.equal(a.status.get(),'已暂停')
  assert.equal(jobs.length,3)
})

test('流式回答翻回第二页，收到手机确认提示后保留阅读位置，末页仍跟随',async t=>{
  const {a,send}=await setup(t,{visible:true})
  a.primary() // 暂停初始听写，专注验证翻页与提示恢复
  a.typed.set('请分段回答')
  a.sendText()
  const text='甲'.repeat(150)+'乙'.repeat(150)+'丙'.repeat(150)
  await send({kind:'delta',seq:0,text})
  a.page(-1)
  assert.equal(a.pageLabel.get(),'2 / 3')
  assert.equal(a.hud.get().replaceAll('\n',''),'乙'.repeat(150))
  // 翻阅旧页期间收到尾部流式新字不唤醒镜上刷屏，保留当前阅读位置
  await send({kind:'delta',seq:1,text:'丁'.repeat(150)})
  assert.equal(a.pageLabel.get(),'2 / 3')
  assert.equal(a.hud.get().replaceAll('\n',''),'乙'.repeat(150))
  await send({kind:'prompt',prompt:{id:'p',generation:1,form:'approval',text:'测试',canApprove:true}})
  assert.equal(a.pageLabel.get(),'')
  assert.equal(a.hud.get(),'测试')
  await a.respond('deny')
  assert.equal(a.hud.get().replaceAll('\n',''),'乙'.repeat(150))
  // 翻页时自动拉齐最新流式页码，翻回末页恢复跟随
  a.page(1)
  assert.equal(a.pageLabel.get(),'3 / 4')
  a.page(1)
  assert.equal(a.pageLabel.get(),'4 / 4')
  await send({kind:'done',text:text+'丁'.repeat(150)+'戊'})
  assert.equal(a.pageLabel.get(),'5 / 5')
  assert.equal(a.hud.get(),'戊')
})

test('有旧回复时，语音和表冠都翻当前长草稿，清空后恢复原回复页',async t=>{
  const {a,jobs,finish,interim,send,requests}=await setup(t)
  await until(()=>jobs.length===1)
  finish('上一问，发送')
  await send({kind:'done',text:'甲'.repeat(150)+'乙'.repeat(150)+'丙'.repeat(150)})
  await until(()=>jobs.length===2)
  a.page(-1)
  const say=async text=>{const n=jobs.length;interim(text);finish(text);await until(()=>jobs.length>n)}
  const draft='天'.repeat(150)+'地'.repeat(150)+'人'.repeat(150)
  await say(draft)
  assert.equal(a.pageLabel.get(),'3 / 3')
  await say('上一页')
  assert.equal(a.hud.get().replaceAll('\n',''),'地'.repeat(150))
  a.page(-1)
  assert.equal(a.hud.get().replaceAll('\n',''),'天'.repeat(150))
  await say('下一页')
  assert.equal(a.pageLabel.get(),'2 / 3')
  assert.equal(a.draft.get(),draft)
  await say('清空草稿')
  assert.equal(a.pageLabel.get(),'2 / 3')
  assert.equal(a.hud.get().replaceAll('\n',''),'乙'.repeat(150))
  assert.equal(requests.filter(r=>r.path==='/turns').length,1)
})

test('连续语音翻阅长草稿，临时口令不重置页码',async t=>{
  const {a,jobs,finish,interim}=await setup(t)
  await until(()=>jobs.length===1)
  const draft='讲'.repeat(600)
  finish(draft)
  await until(()=>jobs.length===2)
  assert.equal(a.pageLabel.get(),'4 / 4')
  for (const page of [3,2]) {
    const n=jobs.length
    interim('上一页');finish('上一页')
    await until(()=>jobs.length>n)
    assert.equal(a.pageLabel.get(),page+' / 4')
    assert.equal(a.draft.get(),draft)
  }
})

test('语音暂停最多60秒，手动暂停或画面消失立即关麦',async t=>{
  const {a,jobs,finish,cancelled}=await setup(t)
  await until(()=>jobs.length===1)
  t.mock.timers.enable({apis:['setTimeout']})
  finish('暂停')
  await new Promise(resolve=>setImmediate(resolve))
  assert.equal(a.primaryLabel.get(),'继续')
  assert.equal(jobs.length,2)
  t.mock.timers.tick(10000)
  await new Promise(resolve=>setImmediate(resolve))
  assert.equal(cancelled(),0)
  assert.equal(a.listening.get(),true)
  t.mock.timers.tick(50000)
  await new Promise(resolve=>setImmediate(resolve))
  assert.equal(cancelled(),1)
  assert.equal(a.status.get(),'已暂停')
  t.mock.timers.reset()
  a.primary()
  await until(()=>jobs.length===3)
  a.primary()
  await until(()=>cancelled()===2)
  assert.equal(jobs.length,3)
  a.primary()
  await until(()=>jobs.length===4)
  finish('暂停')
  await until(()=>jobs.length===5)
  a.visibility(false)
  await until(()=>cancelled()===3)
  a.visibility(true)
  await wait(40)
  assert.equal(jobs.length,5)
})

test('语音问答思考中默认关麦，审批到达时开启限时审批收音，非整句允许不能发送或同意审批',async t=>{
  const {a,jobs,finish,requests,send,reads}=await setup(t)
  await until(()=>jobs.length===1)
  finish('测试，发送')
  await send({kind:'delta',seq:0,text:'答'.repeat(325)})
  assert.equal(a.listening.get(),false,'思考和回答期间应默认关麦省电')
  assert.equal(jobs.length,1)
  a.page(-1)
  assert.equal(a.pageLabel.get(),'2 / 3')
  await send({kind:'prompt',prompt:{form:'approval',id:'p',generation:1,text:'请确认',canApprove:true}})
  assert.equal(a.source.get(),'眼镜·仅口令')
  await until(()=>jobs.length===2)
  finish('同意，发送')
  await until(()=>jobs.length===3)
  assert.equal(a.promptText.get(),'请确认')
  assert.equal(a.draft.get(),'')
  assert.equal(requests.at(-1).path,'/turns')
  finish('停止回答')
  await until(()=>a.primaryLabel.get()==='继续')
  assert.equal(requests.filter(r=>r.input?.action==='stop').length,1)
  assert.equal(reads.at(-1).signal.aborted,true)
  assert.equal(a.listening.get(),false)
})

test('任务思考中不再死循环开麦，审批收音窗限时自动关麦且停麦后过期指令不影响下轮',async t=>{
  const {a,jobs,finish,quiet,requests,send,cancelled}=await setup(t)
  await until(()=>jobs.length===1)
  t.mock.timers.enable({apis:['setTimeout']})
  finish('测试，发送')
  await new Promise(resolve=>setImmediate(resolve))
  assert.equal(jobs.length,1,'思考中不应开启持续监听')
  assert.equal(a.listening.get(),false)
  // 超过 65 秒思考期全程保持关麦，不产生任何重启录音
  t.mock.timers.tick(65000)
  await new Promise(resolve=>setImmediate(resolve))
  assert.equal(jobs.length,1)
  assert.equal(a.listening.get(),false)
  assert.equal(a.primaryLabel.get(),'停止')
  // 审批到达后临时开启有界审批收音窗，退后台立即关麦且挂起过期「结束」终稿不得影响下轮
  t.mock.timers.reset()
  await send({kind:'prompt',prompt:{id:'p-bg',generation:1,form:'approval',text:'确认执行',canApprove:true}})
  await until(()=>jobs.length===2 && a.listening.get()===true)
  const original=asr.finish
  const pending=Promise.withResolvers()
  asr.finish=()=>pending.promise
  finish('结束')
  a.visibility(false)
  await until(()=>cancelled()>=1 && a.listening.get()===false)
  assert.equal(a.primaryLabel.get(),'停止')
  await send({kind:'done',text:'完成'})
  await until(()=>a.answer.get()==='完成')
  asr.finish=original
  pending.resolve({...jobs[1],text:'结束'})
  await new Promise(resolve=>setImmediate(resolve))
  assert.equal(a.answer.get(),'完成')
  assert.equal(a.closed.get(),false)
  assert.equal(a.primaryLabel.get(),'继续')
  assert.equal(requests.at(-1).path,'/turns')
})

test('断线后插入态支持限时语音重连，退后台不再收音',async t=>{
  const {a,jobs,finish,requests,send,reads,cancelled}=await setup(t)
  await until(()=>jobs.length===1)
  finish('问题，发送')
  await send({kind:'delta',seq:7,text:'第一段。'})
  // 主动进入插入对话开麦期间发生断线 -> 保留短时口令重连窗口
  a.insert()
  await until(()=>jobs.length===2 && a.inserting.get())
  await send(new Response(null,{status:400}))
  assert.equal(a.primaryLabel.get(),'重连')
  assert.match(a.source.get(),/仅口令/)
  await until(()=>jobs.length===3)
  finish('重新连接。')
  await until(()=>reads.length===3)
  assert.deepEqual(reads.map(r=>r.after),[-1,7,7])
  assert.equal(requests.filter(r=>r.path==='/turns').length,1)
  a.suspend()
  await wait(20)
  await send({kind:'done',text:'完成'})
  assert.equal(a.listening.get(),false)
  assert.equal(a.answer.get(),'完成')
  assert.equal(jobs.length,3)
})

test('仅手机打字也能发送，保留口令原文，回复同步、去重、按时间保留历史',async t=>{
  const {a,jobs,requests,reads,send} = await setup(t,{paired:false,visible:false})
  a.selectMode('public')
  await a.connectFromInput()
  assert.deepEqual(requests.map(x=>x.path),['/device','/ready'])
  assert.equal(a.paired.get(),true)
  for(const bad of ['   ','字'.repeat(4097)]) {
    a.typed.set(bad)
    assert.ok(a.sendDisabled.get())
    a.sendText()
  }
  a.typed.set('  如何取消发送  ')
  assert.equal(a.sendDisabled.get(),false)
  a.sendText()
  a.sendText()
  assert.equal(a.question.get(),'如何取消发送')
  assert.equal(a.typed.get(),'')
  assert.ok(a.sendDisabled.get())
  await until(()=>reads.length===1)
  const posts=()=>requests.filter(r=>r.path==='/turns').map(r=>r.input)
  assert.equal(posts().length,1)
  assert.equal(posts()[0].text,'如何取消发送')
  await send({kind:'delta',seq:1,text:'第一段。'})
  assert.equal(a.answer.get(),'第一段。')
  assert.equal(a.hud.get(),'','眼镜不可见时应冻结镜上 HUD 更新以节省 BLE 功耗')
  await send({kind:'done',text:'完整回答。'})
  a.typed.set('第二问')
  await until(()=>!a.sendDisabled.get())
  assert.equal(a.answer.get(),'完整回答。')
  a.sendText()
  await until(()=>reads.length===3)
  await send({kind:'done',text:'第二答'})
  await until(()=>a.answer.get()==='第二答')
  a.typed.set('第三问')
  a.sendText()
  await until(()=>reads.length===4)
  assert.equal(new Set(posts().map(p=>p.chat)).size,1)
  assert.equal(new Set(posts().map(p=>p.id)).size,3)
  assert.deepEqual(a.history.get(),[
    {question:'如何取消发送',answer:'完整回答。'},
    {question:'第二问',answer:'第二答'}
  ])
  assert.equal(jobs.length,0)
  await send({kind:'done',text:'第三答'})
  await until(()=>a.answer.get()==='第三答')
  a.visibility(true)
  await until(()=>jobs.length===1)
  assert.equal(a.hud.get(),'第三答')
  a.typed.set('还没发')
  a.exit()
  assert.equal(a.typed.get(),'')
  assert.deepEqual(a.history.get(),[])
  assert.equal(a.hud.get(),'对话已结束')
})

test('打字打断收音，不发送临时识别，保留语音草稿且不遮挡眼镜回复',async t=>{
  const {a,jobs,requests,reads,send,finish,interim,cancelled} = await setup(t)
  await until(()=>jobs.length===1)
  finish('之前的语音')
  await until(()=>jobs.length===2)
  interim('临时内容发送')
  a.typed.set('先发文字')
  a.sendText()
  await until(()=>reads.length===1 && cancelled()===1)
  assert.equal(a.hud.get(),'先发文字')
  assert.equal(a.draft.get(),'之前的语音')
  await send({kind:'delta',seq:1,text:'收到。'})
  assert.equal(a.hud.get(),'收到。')
  await send({kind:'done',text:'已收到。'})
  await until(()=>a.primaryLabel.get()==='暂停' && jobs.length===3)
  assert.equal(a.hud.get(),'已收到。')
  finish('发送')
  await until(()=>reads.length===3)
  const posts=requests.filter(r=>r.path==='/turns')
  assert.deepEqual(posts.map(r=>r.input.text),['先发文字','之前的语音'])
  assert.equal(posts[0].input.chat,posts[1].input.chat)
  assert.deepEqual(a.history.get(),[{question:'先发文字',answer:'已收到。'}])
  await send({kind:'done',text:'语音回复'})
  await until(()=>jobs.length===4 && a.primaryLabel.get()==='暂停')
})

test('必须先同意才能使用手机麦克风，连续两次无声或断连时保留终稿草稿并暂停',async t=>{
  const {a,jobs,finish,quiet,cancelled} = await setup(t,{sources:['phone']})
  await until(()=>a.offerPhone.get())
  assert.equal(jobs.length,0)
  a.confirmPhone()
  await until(()=>jobs.length===1)
  assert.equal(jobs[0].source,'phone')
  finish('草稿')
  await until(()=>jobs.length===2)
  quiet()
  await until(()=>jobs.length===3)
  quiet()
  await until(()=>a.primaryLabel.get()==='继续')
  assert.equal(a.draft.get(),'草稿')
  a.primary()
  await until(()=>jobs.length===4)
  a.visibility(false)
  await until(()=>cancelled()===1)
  a.visibility(true)
  await wait(80)
  assert.equal(jobs.length,4)
  assert.equal(a.draft.get(),'草稿')
  a.clear()
  assert.equal(a.draft.get(),'')
})

test('仅手机场景不收音，审批需要手机明确操作，网络中断重连原任务',async t=>{
  const {a,jobs,reads,requests,finish,send} = await setup(t,{visible:false})
  assert.equal(jobs.length,0)
  a.visibility(true)
  await until(()=>jobs.length===1)
  finish('整理，发送')
  await until(()=>reads.length===1)
  await send({kind:'delta',seq:12,text:'好的。'})
  await send(new Error('disconnected'))
  assert.ok(a.connected.get())
  assert.equal(a.status.get(),'已送达，正在恢复回复')
  await until(()=>reads.length===3)
  assert.deepEqual(reads.map(r=>r.after),[-1,12,12])
  assert.equal(requests.filter(r=>r.path==='/turns').length,1)
  const prompt={form:'approval',id:'p',generation:1,text:'测试请求',canApprove:true}
  await send({kind:'prompt',prompt})
  assert.equal(a.promptText.get(),'测试请求')
  assert.equal(requests.at(-1).path,'/turns')
  await a.respond('once')
  assert.deepEqual(requests.at(-1).input,{action:'once',id:'p',generation:1})
  await send({kind:'done',text:'好'.repeat(320)})
  await until(()=>jobs.length===3 && a.primaryLabel.get()==='暂停')
  assert.ok(a.prevEnabled.get())
  a.page(-1)
  assert.ok(a.nextEnabled.get())
  a.exit()
  assert.equal(reads.at(-1).signal.aborted,true)
})

test('读取失败单独确认 Mac 连通性，点重连只续读已送达的任务',async t=>{
  const {a,requests,reads,send}=await setup(t,{visible:false})
  a.typed.set('只提交一次')
  a.sendText()
  await send({kind:'delta',seq:7,text:'先答。'})
  await send(new Response(null,{status:400}))
  assert.ok(a.connected.get())
  assert.equal(requests.at(-1).path,'/ready')
  assert.equal(a.status.get(),'已送达，回复读取失败，请重连')
  assert.equal(a.primaryLabel.get(),'重连')
  a.primary()
  await send({kind:'done',text:'先答。后答。'})
  assert.deepEqual(reads.map(r=>r.after),[-1,7,7])
  assert.equal(requests.filter(r=>r.path==='/turns').length,1)
  assert.equal(a.answer.get(),'先答。后答。')
  a.visibility(true)
  assert.equal(a.hud.get(),a.answer.get())
})

test('读取和就绪探测都失败时显示 Mac 未连接',async t=>{
  const {a,reads,send}=await setup(t,{visible:false})
  a.typed.set('检查断线')
  a.sendText()
  await until(()=>reads.length===1)
  const fetch=mock.fetch
  mock.fetch=async(url,opts)=>{
    if(url.endsWith('/ready')) throw new Error('offline')
    return fetch(url,opts)
  }
  await send(new Response(null,{status:400}))
  assert.ok(!a.connected.get())
  assert.equal(a.status.get(),'连接中断，请检查私网后重连')
})

test('提交回执丢失时原样重试，等待停止回执期间的迟到消息不再上镜',async t=>{
  const {a,jobs,finish,reads,requests,send}=await setup(t)
  await until(()=>jobs.length===1)
  const respond=mock.fetch
  let lost=true
  mock.fetch=async (url,options)=>{
    const result=await respond(url,options)
    if(lost && url.endsWith('/turns')){lost=false;throw new Error('lost')}
    return result
  }
  finish('不要重复，发送')
  await until(()=>reads.length===1)
  const posts=requests.filter(e=>e.path==='/turns')
  assert.equal(posts.length,2)
  assert.deepEqual(posts[0].input,posts[1].input)
  a.primary()
  await send({kind:'done',text:'迟到'})
  await until(()=>a.primaryLabel.get()==='继续')
  assert.equal(a.answer.get(),'')
  assert.equal(jobs.length,1)
  assert.equal(a.listening.get(),false)
})

test('首次提交尚未返回时退出，收到回执后只停止一次',async t=>{
  const {a,jobs,finish,requests,reads}=await setup(t)
  await until(()=>jobs.length===1)
  const respond=mock.fetch
  let release
  const gate=new Promise(resolve=>{release=resolve})
  mock.fetch=async (url,options)=>{
    const response=await respond(url,options)
    if(url.endsWith('/turns')) await gate
    return response
  }
  finish('稍等，发送')
  await until(()=>requests.at(-1).path==='/turns')
  a.exit()
  release()
  await until(()=>a.closed.get())
  assert.equal(requests.filter(e=>e.input?.action==='stop').length,1)
  assert.equal(reads.length,0)
  assert.equal(a.question.get(),'')
})

test('拒绝权限时不会擅自换成手机，清空或暂停均不会发送旧的临时识别', async t=>{
  const {a,jobs,requests,interim,cancelled}=await setup(t)
  await until(()=>jobs.length===1)
  interim('草稿发送')
  a.clear()
  await until(()=>jobs.length===2)
  assert.equal(cancelled(),1)
  assert.equal(a.draft.get(),'')
  asr.finish=async()=>{throw {data:JSON.stringify({code:'PERMISSION_DENIED'})}}
  a.primary()
  assert.equal(a.primaryLabel.get(),'继续')
  await until(()=>cancelled()===2)
  asr.start=async()=>{throw {data:JSON.stringify({code:'PERMISSION_DENIED'})}}
  a.primary()
  await until(()=>a.status.get().includes('权限'))
  assert.equal(a.offerPhone.get(),false)
  assert.equal(requests.filter(r=>r.path==='/turns').length,0)
})

test('语音暂停与继续切换时首次 asr.start 返回 BUSY 能重试恢复，草稿不丢不误发',async t=>{
  const {a,jobs,finish,requests,reads,send}=await setup(t)
  await until(()=>jobs.length===1)
  finish('原来草稿')
  await until(()=>jobs.length===2)
  const start=asr.start
  let busy=0
  let busyHits=0
  asr.start=async opts=>{
    if(busy>0){
      busy--
      busyHits++
      throw {data:JSON.stringify({code:'BUSY'})}
    }
    return start(opts)
  }
  busy=1
  finish('暂停')
  await until(()=>jobs.length===3)
  assert.equal(busyHits,1)
  assert.equal(a.primaryLabel.get(),'继续')
  assert.equal(a.listening.get(),true)
  assert.match(a.source.get(),/仅口令/)
  assert.equal(a.draft.get(),'原来草稿')
  assert.equal(requests.filter(r=>r.path==='/turns').length,0)
  busy=1
  finish('继续')
  await until(()=>jobs.length===4 && a.primaryLabel.get()==='暂停')
  assert.equal(busyHits,2)
  assert.equal(a.listening.get(),true)
  assert.equal(a.draft.get(),'原来草稿')
  assert.equal(requests.filter(r=>r.path==='/turns').length,0)
  finish('继续说')
  await until(()=>jobs.length===5)
  assert.equal(a.draft.get(),'原来草稿继续说')
  assert.equal(requests.filter(r=>r.path==='/turns').length,0)
  finish('发送')
  await until(()=>reads.length===1)
  assert.deepEqual(requests.filter(r=>r.path==='/turns').map(r=>r.input.text),['原来草稿继续说'])
  await send({kind:'done',text:'好'})
})

test('仅听口令时提示可说继续，手动暂停或口令超时后明确提示已关麦需要按继续',async t=>{
  const {a,jobs,finish}=await setup(t)
  await until(()=>jobs.length===1)
  t.mock.timers.enable({apis:['setTimeout']})
  finish('暂停')
  await new Promise(resolve=>setImmediate(resolve))
  assert.equal(a.primaryLabel.get(),'继续')
  assert.match(a.tip.get(),/说.*继续/)
  t.mock.timers.tick(60000)
  await new Promise(resolve=>setImmediate(resolve))
  assert.equal(a.status.get(),'已暂停')
  assert.match(a.tip.get(),/已关麦.*按.*继续/)
  t.mock.timers.reset()
  a.primary()
  await until(()=>jobs.length===3)
  a.primary()
  assert.equal(a.status.get(),'已暂停')
  assert.match(a.tip.get(),/已关麦.*按.*继续/)
})

test('非流式宿主无 completed 时，语音暂停第58秒主动 finish 取「继续」恢复听写，保留60秒取消且不影响正常听写',async t=>{
  const {a,jobs,finish,cancelled}=await setup(t)
  await until(()=>jobs.length===1)
  t.mock.timers.enable({apis:['setTimeout']})
  let finishCalls=0
  const baseFinish=asr.finish
  asr.finish=async()=>{
    finishCalls++
    return {...jobs.at(-1),text:'继续'}
  }
  t.mock.timers.tick(59000)
  await new Promise(resolve=>setImmediate(resolve))
  assert.equal(finishCalls,0)
  asr.finish=baseFinish
  finish('暂停')
  await new Promise(resolve=>setImmediate(resolve))
  assert.equal(jobs.length,2)
  assert.equal(a.primaryLabel.get(),'继续')
  asr.finish=async()=>{
    finishCalls++
    return {...jobs.at(-1),text:'继续'}
  }
  t.mock.timers.tick(58000)
  await new Promise(resolve=>setImmediate(resolve))
  await new Promise(resolve=>setImmediate(resolve))
  assert.equal(finishCalls,1)
  assert.equal(a.primaryLabel.get(),'暂停')
  assert.equal(jobs.length,3)
  asr.finish=baseFinish
  finish('暂停')
  await new Promise(resolve=>setImmediate(resolve))
  assert.equal(jobs.length,4)
  asr.finish=()=>new Promise(()=>{})
  t.mock.timers.tick(58000)
  await new Promise(resolve=>setImmediate(resolve))
  t.mock.timers.tick(2000)
  await new Promise(resolve=>setImmediate(resolve))
  assert.equal(cancelled(),1)
  assert.equal(a.listening.get(),false)
  assert.equal(a.status.get(),'已暂停')
  t.mock.timers.reset()
})

test('语音审批上镜开有界新会话，700ms轮询不重启，仅整句「允许。」单次批准后立刻关麦，普通听写保留「允许」',async t=>{
  const {a,jobs,finish,interim,requests,reads,send}=await setup(t)
  await until(()=>jobs.length===1)
  finish('检查目录，发送')
  await until(()=>reads.length===1 && a.compactThinking.get())
  assert.equal(a.listening.get(),false)
  assert.equal(jobs.length,1)
  const prompt={id:'p1',generation:1,form:'approval',text:'执行 ls -la',canApprove:true}
  await send({kind:'prompt',prompt})
  await until(()=>jobs.length===2 && a.listening.get())
  assert.equal(a.hud.get(),'执行 ls -la')
  assert.notEqual(a.hudTitle.get(),'Hermes')
  assert.match(a.tip.get(),/允许/)
  await send({kind:'prompt',prompt:{...prompt}})
  await wait(30)
  assert.equal(jobs.length,2)
  interim('允许')
  finish('不要允许')
  await until(()=>jobs.length===3)
  finish('允许发送')
  await until(()=>jobs.length===4)
  assert.equal(requests.filter(r=>r.path.endsWith('/control')).length,0)
  finish('允许。')
  await until(()=>requests.some(r=>r.path.endsWith('/control')))
  await until(()=>a.listening.get()===false)
  const controls=requests.filter(r=>r.path.endsWith('/control'))
  assert.equal(controls.length,1)
  assert.deepEqual(controls[0].input,{action:'once',id:'p1',generation:1})
  await send({kind:'done',text:'完成'})
  await until(()=>a.primaryLabel.get()==='暂停')
  const n=jobs.length
  finish('允许')
  await until(()=>jobs.length>n)
  assert.equal(a.draft.get(),'允许')
})

test('长审批从第一页开始，轮询不重置页码，看完末页才可说允许并保留原回答书签',async t=>{
  const {a,jobs,finish,requests,send}=await setup(t)
  await until(()=>jobs.length===1)
  finish('长回答，发送')
  await send({kind:'delta',seq:0,text:'甲'.repeat(150)+'乙'.repeat(150)+'丙'.repeat(150)})
  await until(()=>a.pageLabel.get()==='3 / 3')
  assert.equal(a.listening.get(),false)
  a.page(-1)
  assert.equal(a.pageLabel.get(),'2 / 3')
  const prompt={id:'p2',generation:2,form:'approval',text:'审'.repeat(150)+'批'.repeat(25),canApprove:true}
  await send({kind:'prompt',prompt})
  await until(()=>jobs.length===2)
  assert.equal(a.pageLabel.get(),'1 / 2')
  assert.doesNotMatch(a.tip.get(),/允许/)
  finish('允许')
  await until(()=>jobs.length===3)
  assert.equal(requests.filter(r=>r.path.endsWith('/control')).length,0)
  await send({kind:'prompt',prompt:{...prompt}})
  assert.equal(a.pageLabel.get(),'1 / 2')
  assert.equal(jobs.length,3)
  finish('下一页')
  await until(()=>jobs.length===4)
  assert.equal(a.pageLabel.get(),'2 / 2')
  assert.match(a.tip.get(),/允许/)
  finish('允许。')
  await until(()=>requests.some(r=>r.path.endsWith('/control')))
  assert.deepEqual(requests.at(-1).input,{action:'once',id:'p2',generation:2})
  assert.equal(a.pageLabel.get(),'2 / 3')
  assert.equal(a.hud.get().replaceAll('\n',''),'乙'.repeat(150))
})

test('旧会话与换代迟到终稿均被丢弃，手机点击与语音允许互斥',async t=>{
  const {a,jobs,finish,requests,reads,send}=await setup(t)
  await until(()=>jobs.length===1)
  finish('部署，发送')
  await until(()=>reads.length===1 && a.compactThinking.get())
  a.insert()
  await until(()=>jobs.length===2 && a.inserting.get())
  const baseFinish=asr.finish
  const stale1=Promise.withResolvers()
  asr.finish=()=>stale1.promise
  finish('允许')
  await send({kind:'prompt',prompt:{id:'p1',generation:1,form:'approval',text:'第一步',canApprove:true}})
  await until(()=>jobs.length===3 && !a.inserting.get())
  stale1.resolve({...jobs[1],text:'允许'})
  await wait(30)
  assert.equal(requests.filter(r=>r.path.endsWith('/control')).length,0)
  const stale2=Promise.withResolvers()
  asr.finish=()=>stale2.promise
  finish('允许')
  await send({kind:'prompt',prompt:{id:'p1',generation:2,form:'approval',text:'第二步',canApprove:true}})
  await until(()=>jobs.length===4)
  stale2.resolve({...jobs[2],text:'允许'})
  await wait(30)
  assert.equal(requests.filter(r=>r.path.endsWith('/control')).length,0)
  asr.finish=baseFinish
  const baseFetch=mock.fetch
  const gate=Promise.withResolvers()
  mock.fetch=async(url,init)=>{
    if(url.endsWith('/control')) await gate.promise
    return baseFetch(url,init)
  }
  const click=a.respond('once')
  finish('允许')
  await wait(30)
  gate.resolve()
  await click
  assert.equal(requests.filter(r=>r.path.endsWith('/control')).length,1)
})

test('手机打字、已关麦、退后台、不可批准或澄清均不得语音批准',async t=>{
  const {a,jobs,finish,requests,reads,send,cancelled}=await setup(t)
  await until(()=>jobs.length===1)
  a.typed.set('打字发问')
  a.sendText()
  await wait(30)
  const before=jobs.length
  await send({kind:'prompt',prompt:{id:'t1',generation:1,form:'approval',text:'打字审批',canApprove:true}})
  await wait(30)
  assert.equal(jobs.length,before)
  await a.respond('deny')
  await send({kind:'done',text:'好'})
  await until(()=>jobs.length>before)
  const n1=jobs.length
  const readsBeforeN1=reads.length
  finish('语音发问，发送')
  await until(()=>reads.length>readsBeforeN1 && a.compactThinking.get())
  assert.equal(jobs.length,n1)
  await send({kind:'prompt',prompt:{id:'t2',generation:1,form:'approval',text:'仅手机确认',canApprove:false}})
  await wait(30)
  assert.doesNotMatch(a.tip.get(),/允许/)
  assert.equal(jobs.length,n1)
  assert.equal(a.listening.get(),false)
  await send({kind:'prompt',prompt:{id:'t3',generation:1,form:'clarify',text:'补充参数',canApprove:false}})
  await wait(30)
  assert.equal(jobs.length,n1)
  assert.equal(a.listening.get(),false)
  a.clarification.set('默认')
  await a.respond('clarify')
  a.insert()
  await until(()=>jobs.length===n1+1 && a.inserting.get())
  finish('暂停')
  await until(()=>a.listening.get()===false)
  const mutedJobs=jobs.length
  await send({kind:'prompt',prompt:{id:'t4',generation:1,form:'approval',text:'关麦后审批',canApprove:true}})
  await wait(30)
  assert.equal(jobs.length,mutedJobs)
  assert.equal(a.listening.get(),false)
  await a.respond('deny')
  await send({kind:'done',text:'完'})
  await until(()=>a.primaryLabel.get()==='继续')
  const beforeResume=jobs.length
  a.primary()
  await until(()=>jobs.length>beforeResume && a.primaryLabel.get()==='暂停')
  const readsBeforeT5=reads.length
  finish('再问，发送')
  await until(()=>reads.length>readsBeforeT5 && a.compactThinking.get())
  assert.equal(a.listening.get(),false)
  await send({kind:'prompt',prompt:{id:'t5',generation:1,form:'approval',text:'退后台审批',canApprove:true}})
  await until(()=>a.listening.get()===true && a.source.get()==='眼镜·仅口令')
  const c0=cancelled()
  a.visibility(false)
  await until(()=>cancelled()>c0 && a.listening.get()===false)
  assert.equal(requests.filter(r=>r.input?.action==='once').length,0)
})

test('前次 control pending 时新审批到达，pending 期不误批，前次完成后切新会话并可语音允许',async t=>{
  const {a,jobs,finish,requests,reads,send}=await setup(t)
  await until(()=>jobs.length===1)
  finish('继续部署，发送')
  await until(()=>reads.length===1 && a.compactThinking.get())
  await send({kind:'prompt',prompt:{id:'p1',generation:1,form:'approval',text:'旧审批',canApprove:true}})
  await until(()=>jobs.length===2)
  const baseFetch=mock.fetch
  const gate=Promise.withResolvers()
  mock.fetch=async(url,init)=>{
    if(url.endsWith('/control')) await gate.promise
    return baseFetch(url,init)
  }
  const pending=a.respond('deny')
  await send({kind:'prompt',prompt:{id:'p2',generation:2,form:'approval',text:'新审批',canApprove:true}})
  const duringPending=jobs.length
  finish('允许')
  await wait(30)
  assert.equal(requests.filter(r=>r.input?.action==='once').length,0)
  mock.fetch=baseFetch
  gate.resolve()
  await pending
  await until(()=>jobs.length>duringPending)
  assert.match(a.hudTitle.get(),/可说允许/)
  finish('允许。')
  await until(()=>requests.some(r=>r.input?.action==='once' && r.input?.id==='p2'))
  assert.deepEqual(requests.at(-1).input,{action:'once',id:'p2',generation:2})
})

test('审批会话 asr.finish 返回错误 source 或 sessionId 时必须丢弃不批准',async t=>{
  const {a,jobs,finish,requests,reads,send}=await setup(t)
  await until(()=>jobs.length===1)
  finish('执行脚本，发送')
  await until(()=>reads.length===1 && a.compactThinking.get())
  await send({kind:'prompt',prompt:{id:'p3',generation:1,form:'approval',text:'运行脚本',canApprove:true}})
  await until(()=>jobs.length===2)
  const baseFinish=asr.finish
  asr.finish=async()=>({...jobs.at(-1),source:'phone',text:'允许。'})
  finish('允许。')
  await until(()=>jobs.length===3)
  assert.equal(requests.filter(r=>r.input?.action==='once').length,0)
  asr.finish=baseFinish
  finish('允许。')
  await until(()=>requests.some(r=>r.input?.action==='once' && r.input?.id==='p3'))
  assert.deepEqual(requests.at(-1).input,{action:'once',id:'p3',generation:1})
  await send({kind:'prompt',prompt:{id:'p4',generation:2,form:'approval',text:'再次执行',canApprove:true}})
  await until(()=>jobs.length>=4)
  const beforeWrongId=jobs.length
  asr.finish=async()=>({...jobs.at(-1),sessionId:'wrong-session',text:'允许。'})
  finish('允许。')
  await until(()=>jobs.length>beforeWrongId)
  assert.equal(requests.filter(r=>r.input?.id==='p4').length,0)
  asr.finish=baseFinish
  finish('允许。')
  await until(()=>requests.some(r=>r.input?.action==='once' && r.input?.id==='p4'))
  assert.deepEqual(requests.at(-1).input,{action:'once',id:'p4',generation:2})
})

test('思考中未出字自动进入极简降亮且关麦，旋钮回亮、显示界面恢复直到下轮',async t=>{
  const {a,jobs,finish,reads,send}=await setup(t)
  assert.equal(a.compactThinking.get(),false)
  await until(()=>jobs.length===1)
  finish('分析架构，发送')
  await until(()=>reads.length===1 && a.compactThinking.get())
  assert.equal(a.listening.get(),false)
  assert.equal(jobs.length,1)
  assert.equal(a.glassesOpacity.get(),0.4)
  assert.equal(a.tip.get(),'')
  // 旋钮确认回亮并打开菜单，此时仍在极简态
  a.onGlassesConfirm()
  assert.equal(a.menuOpen.get(),true)
  assert.equal(a.glassesOpacity.get(),1)
  assert.equal(a.compactThinking.get(),true)
  // 选「显示界面」恢复完整 UI 直到下轮
  a.closeMenu()
  a.wake()
  assert.equal(a.compactThinking.get(),false)
  assert.equal(a.glassesOpacity.get(),1)
  assert.equal(a.tip.get(),'')
  await send({kind:'done',text:'第一轮回答'})
  await until(()=>a.primaryLabel.get()==='暂停' && jobs.length===2)
  assert.equal(a.compactThinking.get(),false)
  // 下一轮思考再次自动极简降亮且关麦
  finish('第二轮，发送')
  await until(()=>reads.length===2 && a.compactThinking.get())
  assert.equal(a.listening.get(),false)
  assert.equal(a.glassesOpacity.get(),0.4)
  a.wake()
  assert.equal(a.compactThinking.get(),false)
  await send({kind:'done',text:'第二轮回答'})
})

test('开始回答、审批、澄清、网络重试与错误均自动退出极简模式',async t=>{
  const {a,jobs,finish,reads,send}=await setup(t)
  await until(()=>jobs.length===1)
  // 1) 开始回答自动退出极简
  finish('问一，发送')
  await until(()=>reads.length===1 && a.compactThinking.get())
  assert.equal(a.compactThinking.get(),true)
  await send({kind:'delta',seq:1,text:'今'})
  assert.equal(a.compactThinking.get(),true)
  await send({kind:'delta',seq:2,text:'天晴。'})
  assert.equal(a.compactThinking.get(),false)
  assert.equal(a.tip.get(),'')
  await send({kind:'done',text:'今天晴。'})
  await until(()=>a.primaryLabel.get()==='暂停' && jobs.length===2)
  // 2) 审批与澄清自动退出极简
  const readsBeforeQ2=reads.length
  finish('问二，发送')
  await until(()=>reads.length>readsBeforeQ2 && a.compactThinking.get())
  assert.equal(a.compactThinking.get(),true)
  await send({kind:'prompt',prompt:{id:'ap1',generation:1,form:'approval',text:'确认执行',canApprove:true}})
  assert.equal(a.compactThinking.get(),false)
  await a.respond('deny')
  await send({kind:'prompt',prompt:{id:'cl1',generation:2,form:'clarify',text:'补充参数',canApprove:false}})
  assert.equal(a.compactThinking.get(),false)
  a.clarification.set('默认')
  await a.respond('clarify')
  // 3) 网络错误重连与断线自动退出极简
  await send(new Error('network'))
  assert.equal(a.compactThinking.get(),false)
  await send(new Response(null,{status:400}))
  assert.equal(a.compactThinking.get(),false)
  assert.equal(a.primaryLabel.get(),'重连')
})

test('手机打字发起时：思考期间保持关麦省电且不得语音批准，结束后仅原自动聆听态才恢复',async t=>{
  // 场景 A：眼镜正在聆听，手机打字发起 -> 思考期关麦，可手动唤醒，审批不得语音批准，答完自动恢复
  const {a,jobs,requests,reads,send}=await setup(t)
  await until(()=>jobs.length===1)
  a.typed.set('手机发问')
  a.sendText()
  await until(()=>reads.length===1 && a.compactThinking.get())
  assert.equal(a.listening.get(),false)
  assert.equal(jobs.length,1)
  a.wake()
  assert.equal(a.compactThinking.get(),false)
  await send({kind:'prompt',prompt:{id:'p-typed',generation:1,form:'approval',text:'禁止语音批',canApprove:true}})
  await wait(30)
  assert.equal(jobs.length,1)
  assert.equal(a.listening.get(),false)
  assert.equal(requests.filter(r=>r.input?.action==='once').length,0)
  await a.respond('deny')
  await send({kind:'done',text:'完成'})
  await until(()=>a.primaryLabel.get()==='暂停' && jobs.length===2)
  // 场景 B：已手动暂停（关麦），手机打字发起 -> 全程不开麦，答完也不自动开麦
  a.primary()
  assert.equal(a.primaryLabel.get(),'继续')
  assert.equal(a.listening.get(),false)
  const pausedJobs=jobs.length
  a.typed.set('暂停后手机发问')
  a.sendText()
  await until(()=>reads.length===2 && a.compactThinking.get())
  assert.equal(a.listening.get(),false)
  assert.equal(jobs.length,pausedJobs)
  await send({kind:'done',text:'好了'})
  await until(()=>a.answer.get()==='好了')
  assert.equal(a.primaryLabel.get(),'继续')
  assert.equal(a.listening.get(),false)
  assert.equal(jobs.length,pausedJobs)
})

test('任务默认关麦省电，旋钮执行「插入对话」后支持预览与跨句发送不打断原任务，发完自动关麦且支持手机直接发送',async t=>{
  const {a,jobs,finish,interim,quiet,requests,reads,send}=await setup(t)
  await until(()=>jobs.length===1)
  finish('未发草稿')
  await until(()=>jobs.length===2)
  finish('，发送')
  await until(()=>reads.length===1 && a.compactThinking.get())
  const firstTurn=requests.find(r=>r.path==='/turns')
  assert.equal(firstTurn.input.text,'未发草稿')
  assert.equal(a.compactThinking.get(),true)
  assert.equal(a.listening.get(),false)
  assert.equal(jobs.length,2)
  assert.equal(a.source.get(),'眼镜麦克风')
  assert.equal(a.inserting.get(),false)
  assert.equal(a.canInsert.get(),true)
  // 手机输入框可直接继续发送消息，不打断原任务且保持关麦
  a.typed.set('手机直接追加')
  assert.equal(a.sendDisabled.get(),false)
  a.sendText()
  await until(()=>requests.filter(r=>r.path.endsWith('/steer')).length===1)
  assert.equal(requests.at(-1).path,'/turns/run_2/steer')
  assert.deepEqual(requests.at(-1).input,{text:'手机直接追加'})
  assert.equal(a.compactThinking.get(),true)
  assert.equal(a.listening.get(),false)
  // 旋钮触发「插入对话」：退出思考极简、进入插入对话收音、支持实时预览和跨句拼草稿、不污染手机输入与原语音草稿
  a.typed.set('手机未发内容')
  a.insert()
  await until(()=>jobs.length===3 && a.inserting.get())
  assert.equal(a.source.get(),'眼镜·插入对话')
  assert.equal(a.compactThinking.get(),false)
  assert.equal(a.hudTitle.get(),'插入对话 · 正在聆听')
  assert.equal(a.hud.get(),'说出补充内容，最后说「发送」')
  interim('顺便加上')
  assert.equal(a.insertDraft.get(),'顺便加上')
  assert.equal(a.hud.get(),'顺便加上')
  assert.equal(a.draft.get(),'')
  finish('顺便加上')
  await until(()=>jobs.length===4)
  assert.equal(a.insertDraft.get(),'顺便加上')
  finish('注释，发送。')
  await until(()=>requests.filter(r=>r.path.endsWith('/steer')).length===2 && !a.inserting.get())
  assert.equal(requests.filter(r=>r.path==='/turns').length,1)
  assert.equal(requests.filter(r=>r.input?.action==='stop').length,0)
  assert.equal(requests.at(-1).path,'/turns/run_2/steer')
  assert.deepEqual(requests.at(-1).input,{text:'顺便加上注释'})
  assert.equal(a.typed.get(),'手机未发内容')
  assert.equal(a.draft.get(),'')
  assert.equal(a.insertDraft.get(),'')
  // 发完自动退出插入对话并立刻关麦，回到思考中极简
  assert.equal(a.inserting.get(),false)
  assert.equal(a.listening.get(),false)
  assert.equal(a.compactThinking.get(),true)
  assert.equal(a.source.get(),'眼镜麦克风')
  assert.equal(a.steers.get().length,2)
  assert.equal(a.steers.get()[1].state,'accepted')
  assert.doesNotMatch(a.steers.get()[1].label,/已消费|已执行|已完成/)
  assert.match(a.steerNote.get(),/提交|待/)
  // 旋钮再次执行插入对话，支持清空草稿、连续两次无声自动退出并关麦
  const nKnob=jobs.length
  a.insert()
  await until(()=>jobs.length>nKnob && a.inserting.get())
  assert.equal(a.source.get(),'眼镜·插入对话')
  const nDraft=jobs.length
  finish('说错了一句')
  await until(()=>jobs.length>nDraft)
  assert.equal(a.insertDraft.get(),'说错了一句')
  const nClear=jobs.length
  finish('清空草稿')
  await until(()=>jobs.length>nClear)
  assert.equal(a.insertDraft.get(),'')
  assert.equal(a.inserting.get(),true)
  const nQ1=jobs.length
  quiet()
  await until(()=>jobs.length>nQ1)
  assert.equal(a.hudTitle.get(),'插入对话 · 请再说一次')
  quiet()
  await until(()=>!a.inserting.get() && !a.listening.get())
  assert.equal(a.source.get(),'眼镜麦克风')
  // 插入对话期间若审批到达，立即退出插入对话并切换有界审批口令监听；提示期间不能插入对话
  const nInsAp=jobs.length
  a.insert()
  await until(()=>jobs.length>nInsAp && a.inserting.get())
  const beforeApproval=jobs.length
  await send({kind:'prompt',prompt:{id:'ap-steer',generation:1,form:'approval',text:'确认命令',canApprove:true}})
  await until(()=>jobs.length>beforeApproval && !a.inserting.get())
  assert.equal(a.canInsert.get(),false)
  assert.equal(a.source.get(),'眼镜·仅口令')
  const steerCountBeforePrompt=requests.filter(r=>r.path.endsWith('/steer')).length
  const nAp=jobs.length
  finish('插入对话')
  await until(()=>jobs.length>nAp)
  assert.equal(a.inserting.get(),false)
  assert.equal(requests.filter(r=>r.path.endsWith('/steer')).length,steerCountBeforePrompt)
  await a.respond('deny')
  assert.equal(a.canInsert.get(),true)
  assert.equal(a.listening.get(),false)
  await send({kind:'prompt',prompt:{id:'cl-steer',generation:2,form:'clarify',text:'要什么格式？',canApprove:false}})
  assert.equal(a.canInsert.get(),false)
  assert.equal(a.sendDisabled.get(),true)
  assert.equal(a.listening.get(),false)
  a.clarification.set('JSON')
  await a.respond('clarify')
  assert.equal(a.canInsert.get(),true)
  // 插入对话中说「暂停」设手动暂停后，再次旋钮插话发完恢复关麦，答完也不自动开麦
  const nPauseIns=jobs.length
  a.insert()
  await until(()=>jobs.length>nPauseIns && a.inserting.get())
  finish('暂停')
  await until(()=>a.listening.get()===false && !a.inserting.get())
  assert.equal(a.source.get(),'眼镜麦克风')
  const nManualKnob=jobs.length
  a.insert()
  await until(()=>jobs.length>nManualKnob && a.inserting.get())
  assert.equal(a.source.get(),'眼镜·插入对话')
  finish('关麦后旋钮插话，发送')
  await until(()=>requests.filter(r=>r.path.endsWith('/steer')).length===steerCountBeforePrompt+1 && !a.inserting.get())
  await wait(30)
  assert.equal(a.listening.get(),false,'插话发完应恢复关麦')
  await send({kind:'done',text:'第一轮完成'})
  await until(()=>a.primaryLabel.get()==='继续')
  const beforeBgResume=jobs.length
  a.primary()
  await until(()=>jobs.length>beforeBgResume && a.primaryLabel.get()==='暂停')
  // 退后台后立即退出插入对话且过期终稿丢弃
  const readsBeforeBg=reads.length
  finish('后台测试，发送')
  await until(()=>reads.length>readsBeforeBg && a.compactThinking.get())
  const nBgIns=jobs.length
  a.insert()
  await until(()=>jobs.length>nBgIns && a.inserting.get())
  const baseFinish=asr.finish
  const staleSteer=Promise.withResolvers()
  asr.finish=()=>staleSteer.promise
  finish('后台迟到补充，发送')
  a.visibility(false)
  await until(()=>a.listening.get()===false && !a.inserting.get())
  const steerBeforeStale=requests.filter(r=>r.path.endsWith('/steer')).length
  staleSteer.resolve({...jobs.at(-1),text:'后台迟到补充，发送'})
  asr.finish=baseFinish
  await wait(30)
  assert.equal(requests.filter(r=>r.path.endsWith('/steer')).length,steerBeforeStale)
  await send({kind:'done',text:'后台完成'})
  a.visibility(true)
  const beforeTypedResume=jobs.length
  a.primary()
  await until(()=>jobs.length>beforeTypedResume && a.primaryLabel.get()==='暂停')
  // 手机打字发起时，思考期关麦，主动执行「插入对话」后也能不打断原任务追加
  const readsBeforeTyped=reads.length
  a.typed.set('打字问题')
  a.sendText()
  await until(()=>reads.length>readsBeforeTyped && a.compactThinking.get())
  assert.equal(a.listening.get(),false)
  const steerBeforeTypedVoice=requests.filter(r=>r.path.endsWith('/steer')).length
  const nTypedIns=jobs.length
  a.insert()
  await until(()=>jobs.length>nTypedIns && a.inserting.get())
  finish('打字轮插话补充，发送')
  await until(()=>requests.filter(r=>r.path.endsWith('/steer')).length===steerBeforeTypedVoice+1 && !a.inserting.get())
  assert.deepEqual(requests.at(-1).input,{text:'打字轮插话补充'})
  assert.equal(a.listening.get(),false)
  await send({kind:'done',text:'打字回答'})
})

test('回执到达前手机与语音续发不吞掉且保序，手机打字保留原文且不污染语音草稿',async t=>{
  const {a,jobs,finish,requests,reads,send}=await setup(t)
  await until(()=>jobs.length===1)
  finish('先说一段')
  await until(()=>jobs.length===2)
  const baseFetch=mock.fetch
  const gate=Promise.withResolvers()
  mock.fetch=async(url,init)=>{
    const res=await baseFetch(url,init)
    if(new URL(url).pathname==='/turns') await gate.promise
    return res
  }
  a.typed.set('第一问')
  a.sendText()
  await until(()=>requests.some(r=>r.path==='/turns'))
  assert.equal(a.draft.get(),'先说一段')
  // 回执未返回前连续手机打字续发，保留「发送」原文
  a.typed.set('  先补充一，发送  ')
  assert.equal(a.sendDisabled.get(),false)
  a.sendText()
  assert.equal(a.typed.get(),'')
  a.typed.set('再补充二')
  a.sendText()
  assert.equal(a.steers.get().map(s=>s.state).join(','),'queued,queued')
  assert.equal(a.draft.get(),'先说一段')
  assert.equal(requests.filter(r=>r.path==='/turns').length,1)
  assert.equal(requests.filter(r=>r.path.endsWith('/steer')).length,0)
  // 回执到达后按序发到同一回执
  gate.resolve()
  await until(()=>requests.filter(r=>r.path.endsWith('/steer')).length===2)
  const steers=requests.filter(r=>r.path.endsWith('/steer'))
  assert.deepEqual(steers.map(s=>s.path),['/turns/run_2/steer','/turns/run_2/steer'])
  assert.deepEqual(steers.map(s=>s.input.text),['先补充一，发送','再补充二'])
  assert.equal(a.steers.get().map(s=>s.state).join(','),'accepted,accepted')
  assert.equal(a.draft.get(),'先说一段')
  mock.fetch=baseFetch
  await send({kind:'done',text:'都吸收了'})
  await until(()=>a.primaryLabel.get()==='暂停')
  // 本轮已消费（无 pendingSteer），不再重复发新轮
  assert.equal(requests.filter(r=>r.path==='/turns').length,1)
})

test('处理 409 与合并/单条 pendingSteer：原轮完成后同会话按序发后续轮且不重复',async t=>{
  const {a,requests,reads,send}=await setup(t,{visible:false})
  const baseFetch=mock.fetch
  let steerCall=0
  mock.fetch=async(url,init)=>{
    if(new URL(url).pathname.endsWith('/steer')){
      requests.push({path:new URL(url).pathname,input:JSON.parse(init.body)})
      steerCall++
      if(steerCall<=2) return Response.json({accepted:true})
      return new Response('',{status:409})
    }
    return baseFetch(url,init)
  }
  a.typed.set('主任务')
  a.sendText()
  await until(()=>reads.length===1)
  // 前两条 accepted，第三条 409，第四条应直接 deferred 不再乱序打 steer
  a.typed.set('补充A'); a.sendText()
  a.typed.set('补充B'); a.sendText()
  a.typed.set('补充C'); a.sendText()
  a.typed.set('补充D'); a.sendText()
  await until(()=>a.steers.get().length===4 && a.steers.get().every(s=>s.state==='accepted'||s.state==='deferred'))
  assert.equal(steerCall,3)
  assert.deepEqual(a.steers.get().map(s=>s.state),['accepted','accepted','deferred','deferred'])
  // Hermes 返回按换行合并的一条 pendingSteer（包含补充A与补充B）
  await send({kind:'done',text:'主任务完成',pendingSteer:['补充A\n补充B']})
  await until(()=>requests.filter(r=>r.path==='/turns').length===2)
  const turns1=requests.filter(r=>r.path==='/turns').map(r=>r.input)
  assert.equal(turns1[1].text,'补充A\n补充B')
  assert.equal(turns1[1].chat,turns1[0].chat)
  await send({kind:'done',text:'AB完成'})
  await until(()=>requests.filter(r=>r.path==='/turns').length===3)
  assert.equal(requests.filter(r=>r.path==='/turns')[2].input.text,'补充C')
  await send({kind:'done',text:'C完成'})
  await until(()=>requests.filter(r=>r.path==='/turns').length===4)
  assert.equal(requests.filter(r=>r.path==='/turns')[3].input.text,'补充D')
  await send({kind:'done',text:'D完成'})
  await until(()=>a.answer.get()==='D完成')
  assert.equal(requests.filter(r=>r.path==='/turns').length,4)
  assert.equal(new Set(requests.filter(r=>r.path==='/turns').map(r=>r.input.chat)).size,1)
})

test('不确定送达不可静默重发并保留可见内容和状态，同时退出极简模式',async t=>{
  const {a,requests,reads,send}=await setup(t,{visible:true})
  const baseFetch=mock.fetch
  let steerAttempts=0
  mock.fetch=async(url,init)=>{
    if(new URL(url).pathname.endsWith('/steer')){
      steerAttempts++
      throw new Error('timeout')
    }
    return baseFetch(url,init)
  }
  a.typed.set('原问题')
  a.sendText()
  await until(()=>reads.length===1)
  assert.equal(a.compactThinking.get(),true)
  a.typed.set('不能重复执行的指令')
  a.sendText()
  await until(()=>a.steers.get()[0]?.state==='uncertain')
  assert.equal(steerAttempts,1)
  assert.equal(a.compactThinking.get(),false)
  assert.equal(a.steers.get()[0].text,'不能重复执行的指令')
  assert.match(a.steers.get()[0].label,/未确认/)
  // 原轮完成后绝不静默重发，内容和状态继续保留可见
  await send({kind:'done',text:'原答案'})
  await wait(40)
  assert.equal(steerAttempts,1)
  assert.equal(requests.filter(r=>r.path==='/turns').length,1)
  assert.equal(a.steers.get().length,1)
  assert.equal(a.steers.get()[0].text,'不能重复执行的指令')
  assert.equal(a.steers.get()[0].state,'uncertain')
})

test('停止、退出与会话切换后迟到 steer 响应完全隔离，绝不自动发遗留消息',async t=>{
  const {a,requests,reads,send}=await setup(t,{visible:false})
  const baseFetch=mock.fetch
  const late409=Promise.withResolvers()
  mock.fetch=async(url,init)=>{
    if(new URL(url).pathname.endsWith('/steer')){
      requests.push({path:new URL(url).pathname,input:JSON.parse(init.body)})
      return late409.promise
    }
    return baseFetch(url,init)
  }
  a.typed.set('将被停止的任务')
  a.sendText()
  await until(()=>reads.length===1)
  a.typed.set('遗留补充')
  a.sendText()
  await until(()=>requests.some(r=>r.path.endsWith('/steer')))
  // 停止任务
  a.primary()
  await until(()=>a.primaryLabel.get()==='继续')
  // 迟到的 409 响应到达：必须被隔离，不能入队也不能自动发送
  late409.resolve(new Response('',{status:409}))
  await wait(40)
  assert.equal(requests.filter(r=>r.path==='/turns').length,1)
  // 再测退出隔离：已有 deferred 后续项时退出，绝不自动发送
  mock.fetch=async(url,init)=>{
    if(new URL(url).pathname.endsWith('/steer')) return new Response('',{status:409})
    return baseFetch(url,init)
  }
  a.typed.set('第二任务')
  a.sendText()
  await until(()=>reads.length===2)
  a.typed.set('不应发送的遗留')
  a.sendText()
  await until(()=>a.steers.get()[0]?.state==='deferred')
  a.exit()
  await until(()=>a.closed.get())
  await wait(40)
  assert.equal(requests.filter(r=>r.path==='/turns').length,2)
  assert.equal(a.steers.get().length,0)
})

test('手机麦克风在任务中默认关麦，进入插入对话显示「手机·插入对话」，取消/提示后自动关麦，暂停保留口令窗口',async t=>{
  const {a,jobs,finish,reads,send}=await setup(t,{sources:['phone']})
  await until(()=>a.offerPhone.get())
  a.confirmPhone()
  await until(()=>jobs.length===1)
  assert.equal(a.source.get(),'手机麦克风')
  finish('手机麦提问，发送')
  await until(()=>reads.length===1 && a.compactThinking.get())
  assert.equal(a.listening.get(),false)
  assert.equal(a.source.get(),'手机麦克风')
  a.insert()
  await until(()=>jobs.length===2 && a.inserting.get())
  assert.equal(a.source.get(),'手机·插入对话')
  a.cancelInsert()
  await until(()=>!a.inserting.get() && !a.listening.get())
  assert.equal(a.source.get(),'手机麦克风')
  a.insert()
  await until(()=>jobs.length===3 && a.inserting.get())
  assert.equal(a.source.get(),'手机·插入对话')
  await send({kind:'prompt',prompt:{id:'pm-ap',generation:1,form:'approval',text:'确认操作',canApprove:true}})
  assert.equal(a.inserting.get(),false)
  assert.equal(a.listening.get(),false)
  assert.equal(a.source.get(),'手机麦克风')
  await send({kind:'prompt',prompt:null})
  assert.equal(a.listening.get(),false)
  await send({kind:'prompt',prompt:{id:'pm-cl',generation:2,form:'clarify',text:'追问内容',canApprove:false}})
  assert.equal(a.listening.get(),false)
  a.clarification.set('确认')
  await a.respond('clarify')
  assert.equal(a.listening.get(),false)
  await send({kind:'done',text:'第一答'})
  await until(()=>a.primaryLabel.get()==='暂停')
  assert.equal(a.source.get(),'手机麦克风')
  const readsBeforeTyped=reads.length
  a.typed.set('手机麦期间打字')
  a.sendText()
  await until(()=>reads.length>readsBeforeTyped && a.compactThinking.get())
  assert.equal(a.listening.get(),false)
  assert.equal(a.source.get(),'手机麦克风')
  await send({kind:'done',text:'第二答'})
  await until(()=>a.primaryLabel.get()==='暂停')
  const beforePause=jobs.length
  finish('暂停')
  await until(()=>jobs.length>beforePause)
  assert.equal(a.source.get(),'手机·仅口令')
})

test('指令面板默认隐藏，语音打开选项或手动打开3秒无操作自动隐藏，续期、语音执行、弹窗与不可见均按预期关闭',async t=>{
  const {a,jobs,finish,reads,send,requests}=await setup(t)
  await until(()=>jobs.length===1)
  assert.equal(a.menuOpen.get(),false)
  // 1) 语音「打开选项」打开，3秒无操作自动隐藏，期间 touchMenu 续期
  t.mock.timers.enable({apis:['setTimeout']})
  finish('打开选项。')
  await new Promise(resolve=>setImmediate(resolve))
  assert.equal(a.menuOpen.get(),true)
  assert.equal(a.draft.get(),'')
  t.mock.timers.tick(2000)
  assert.equal(a.menuOpen.get(),true)
  a.touchMenu()
  t.mock.timers.tick(2000)
  assert.equal(a.menuOpen.get(),true,'续期后满2秒仍应保持显示')
  t.mock.timers.tick(1000)
  assert.equal(a.menuOpen.get(),false,'续期后满3秒无操作应自动隐藏')
  t.mock.timers.reset()
  await until(()=>jobs.length===2)
  // 2) 打开面板后，直接语音执行已有指令，同时隐藏指令面板且不污染草稿
  finish('未发草稿')
  await until(()=>jobs.length===3)
  finish('打开选项')
  await until(()=>jobs.length===4)
  assert.equal(a.menuOpen.get(),true)
  assert.equal(a.draft.get(),'未发草稿')
  // 面板打开时说「返回」关闭面板且保留草稿
  finish('返回。')
  await until(()=>jobs.length===5)
  assert.equal(a.menuOpen.get(),false)
  assert.equal(a.draft.get(),'未发草稿')
  // 面板关闭时说「返回」按普通草稿处理
  finish('返回')
  await until(()=>jobs.length===6)
  assert.equal(a.draft.get(),'未发草稿返回')
  a.openMenu()
  assert.equal(a.menuOpen.get(),true)
  finish('清空草稿')
  await until(()=>jobs.length===7)
  assert.equal(a.draft.get(),'')
  assert.equal(a.menuOpen.get(),false,'语音执行清空草稿后应隐藏指令面板')
  // 3) 思考极简态中旋钮回亮打开选项，执行「显示界面」唤醒并隐藏面板；审批上镜自动关闭面板并开审批麦
  finish('测试思考，发送')
  await until(()=>reads.length===1 && a.compactThinking.get())
  assert.equal(a.listening.get(),false)
  assert.equal(a.menuOpen.get(),false)
  a.onGlassesConfirm()
  assert.equal(a.menuOpen.get(),true)
  assert.equal(a.glassesOpacity.get(),1)
  assert.equal(a.compactThinking.get(),true)
  a.closeMenu()
  a.wake()
  assert.equal(a.compactThinking.get(),false)
  assert.equal(a.menuOpen.get(),false)
  a.openMenu()
  assert.equal(a.menuOpen.get(),true)
  await send({kind:'prompt',prompt:{id:'pm-menu',generation:1,form:'approval',text:'确认操作',canApprove:true}})
  assert.equal(a.menuOpen.get(),false,'审批到达应自动关闭指令面板')
  await until(()=>jobs.length===8 && a.listening.get())
  a.openMenu()
  assert.equal(a.menuOpen.get(),true)
  finish('允许。')
  await until(()=>requests.some(r=>r.input?.action==='once' && r.input?.id==='pm-menu'))
  assert.equal(a.menuOpen.get(),false,'语音允许后应关闭指令面板')
  await until(()=>a.listening.get()===false)
  await send({kind:'done',text:'甲'.repeat(150)+'乙'.repeat(150)})
  await until(()=>a.primaryLabel.get()==='暂停')
  // 4) 画面不可见时自动关闭面板，且不可见时不打开
  a.openMenu()
  assert.equal(a.menuOpen.get(),true)
  a.visibility(false)
  assert.equal(a.menuOpen.get(),false)
  a.openMenu()
  assert.equal(a.menuOpen.get(),false)
})

test('选图/拍照、上限裁剪、删除释放、纯图与图文发送、上传重试去重与接收图片渲染/降级/重试/退出清理', async t => {
  const { a, requests, send } = await setup(t, { visible: true })
  const released = []
  const previewed = []
  const unlinked = []
  const removedDirs = []
  const uploadedRefs = []
  const downloadedUrls = []
  let copyMode = 'ok'
  let downloadFailOnce = false

  mock.mediaRelease = async ref => { released.push(ref) }
  mock.filesUnlink = async path => { unlinked.push(path) }
  mock.filesRm = async path => { removedDirs.push(path) }
  mock.mediaCopy = async path => {
    if (copyMode === 'fail') throw new Error('UNSUPPORTED')
    return 'media://phone/copied/' + path
  }
  let uploadSeq = 0
  mock.uploadFile = opts => {
    uploadedRefs.push(opts.ref)
    const id = String(++uploadSeq).padStart(32, '0')
    return {
      done: Promise.resolve({ statusCode: 200, body: JSON.stringify({ id, mime: 'image/jpeg', size: 1024 }) }),
      cancel: async () => ({ cancelled: true })
    }
  }
  mock.downloadFile = opts => {
    downloadedUrls.push(opts.url)
    if (downloadFailOnce) {
      downloadFailOnce = false
      return {
        done: Promise.reject(new Error('network blip')),
        cancel: async () => ({ cancelled: true })
      }
    }
    return {
      done: Promise.resolve({ statusCode: 200, filePath: opts.path, size: 512 }),
      cancel: async () => ({ cancelled: true })
    }
  }

  let pickResult = [
    { ref: 'media://p/1', kind: 'photo', mimeType: 'image/jpeg', sizeBytes: 100, width: 800, height: 600 },
    { ref: 'media://p/2', kind: 'photo', mimeType: 'image/png', sizeBytes: 200, width: 400, height: 400 }
  ]
  const client = {
    target: 'phone',
    capabilities: async () => ({ pickPhotos: true, takePhoto: true, preview: true, maxSelection: 4 }),
    pick: async () => pickResult,
    takePhoto: async () => ({ ref: 'media://p/cam', kind: 'photo', mimeType: 'image/jpeg', sizeBytes: 150, width: 640, height: 480 }),
    preview: async ref => { previewed.push(ref) }
  }
  a.bindMedia(client)
  await until(() => a.canPickPhoto.get() && a.canTakePhoto.get() && !a.attachDisabled.get())

  // 1) 选 2 张图 + 拍 1 张，删掉 1 张（立即 release），纯图不输入文字也可发送
  await a.pickPhotos()
  assert.equal(a.draftImages.get().length, 2)
  assert.equal(a.sendDisabled.get(), false, '仅附带图片时发送按钮应可用')
  await a.takePhoto()
  assert.equal(a.draftImages.get().length, 3)
  a.previewImage(a.draftImages.get()[0])
  assert.deepEqual(previewed, ['media://p/1'])
  a.removeDraftImage(a.draftImages.get()[1].id)
  assert.equal(a.draftImages.get().length, 2)
  assert.ok(released.includes('media://p/2'))

  // 发送纯图消息：先上传 2 张，再 /turns 携带 images ID 数组
  a.sendText()
  await until(() => requests.some(r => r.path === '/turns'))
  assert.equal(a.draftImages.get().length, 0)
  assert.equal(a.questionImages.get().length, 2)
  assert.deepEqual(uploadedRefs, ['media://p/1', 'media://p/cam'])
  const turnReq = requests.find(r => r.path === '/turns').input
  assert.equal(turnReq.text, '')
  assert.deepEqual(turnReq.images, ['0'.repeat(31) + '1', '0'.repeat(31) + '2'])

  // 2) 收到纯图片回复（text 为空串）：主路径 media.copy 成功后展示 ref 并清理临时文件，镜上退出思考极简并提示
  const mediaId1 = 'e'.repeat(32)
  await send({ kind: 'done', text: '', images: [{ id: mediaId1, mime: 'image/png', size: 512, alt: '生成图' }] })
  await until(() => a.answerImages.get().length === 1 && a.answerImages.get()[0].status === 'ready')
  assert.equal(a.answer.get(), '')
  assert.equal(a.compactThinking.get(), false)
  assert.ok(a.hud.get().includes('收到 1 张图片'))
  assert.ok(a.answerImages.get()[0].ref.startsWith('media://phone/copied/received/'))
  assert.ok(unlinked.some(p => p.endsWith('.png')))

  // 3) 下一轮带文图回复，且 media.copy 不可用 -> 自动降级到 ?variant=preview + fallbackPath；第一轮进入 history
  copyMode = 'fail'
  downloadFailOnce = true
  a.typed.set('再画一张')
  a.sendText()
  await until(() => a.history.get().length === 1)
  assert.equal(a.history.get()[0].questionImages.length, 2)
  assert.equal(a.history.get()[0].answerImages.length, 1)
  const mediaId2 = 'f'.repeat(32)
  await send({ kind: 'done', text: '给你新图', images: [{ id: mediaId2, mime: 'image/jpeg', size: 800 }] })
  await until(() => a.answerImages.get().length === 1 && a.answerImages.get()[0].status === 'failed')
  a.retryImage(a.answerImages.get()[0].id)
  await until(() => a.answerImages.get()[0].status === 'ready')
  assert.ok(a.answerImages.get()[0].fallbackPath.endsWith('_preview.jpg'))
  assert.ok(downloadedUrls.some(u => u.endsWith('?variant=preview')))
  assert.ok(a.hud.get().includes('附 1 张图片'))

  // 4) 退出会话释放全部 MediaRef 并清理临时目录
  a.exit()
  assert.equal(a.questionImages.get().length, 0)
  assert.equal(a.answerImages.get().length, 0)
  assert.ok(released.includes('media://p/1'))
  assert.ok(released.includes('media://p/cam'))
  assert.ok(released.some(r => r.startsWith('media://phone/copied/')))
  assert.ok(removedDirs.includes('received'))
})

test('图片上传中点停止取消上传不发 /turns；413 超大图片不误报断线', async t => {
  const { a, requests } = await setup(t, { visible: false })
  let uploadCancelled = 0
  mock.uploadFile = () => {
    let rejectDone
    const done = new Promise((_, reject) => { rejectDone = reject })
    return {
      done,
      cancel: async () => { uploadCancelled++; rejectDone(new Error('cancelled')); return { cancelled: true } }
    }
  }
  const client = {
    target: 'phone',
    capabilities: async () => ({ pickPhotos: true, takePhoto: false, preview: false, maxSelection: 4 }),
    pick: async () => [{ ref: 'media://p/big', kind: 'photo', mimeType: 'image/jpeg', sizeBytes: 1000, width: 100, height: 100 }]
  }
  a.bindMedia(client)
  await until(() => a.canPickPhoto.get())
  await a.pickPhotos()
  a.sendText()
  await until(() => a.status.get() === '正在上传图片')
  a.primary()
  await until(() => a.status.get() === '已取消发送')
  assert.equal(uploadCancelled, 1)
  assert.equal(requests.filter(r => r.path === '/turns').length, 0)

  // 413 过大图片提示清晰且保持 connected=true
  mock.uploadFile = () => ({
    done: Promise.resolve({ statusCode: 413, body: '' }),
    cancel: async () => ({ cancelled: true })
  })
  await a.pickPhotos()
  a.sendText()
  await until(() => a.status.get().includes('图片过大'))
  assert.equal(a.connected.get(), true)
})

function makeLoudPcm(amplitude = 6000, samples = 320) {
  const buf = new Uint8Array(samples * 2)
  const view = new DataView(buf.buffer)
  for (let i = 0; i < samples; i++) view.setInt16(i * 2, i % 2 === 0 ? amplitude : -amplitude, true)
  return buf
}

function setupMockAudioCapture({ sources } = {}) {
  const listeners = { data: [], binary: [], sourceChanged: [], error: [], ended: [] }
  const defaultSources = sources ?? [
    { sourceId: 'g24', channelId: 'microphone.24h', kind: 'glasses', label: '全天智记', provenance: 'real', sampleRate: 16000, channels: 1, format: 'pcm_s16le' },
    { sourceId: 'p1', channelId: 'mic', kind: 'phone', label: '手机麦', provenance: 'real', sampleRate: 16000, channels: 1, format: 'pcm_s16le' }
  ]
  let epoch = 0
  let currentPath = ''
  const recordings = []
  Object.assign(audioCapture, {
    async capabilities() { return { available: defaultSources.length > 0, provenance: 'real', binaryFrames: true, sources: defaultSources } },
    async sources() { return defaultSources },
    async startRecording(opts) {
      epoch++
      currentPath = `${opts.destination.directory}/${opts.destination.stem}.wav`
      recordings.push({ source: opts.sources[0], path: currentPath, epoch })
      return { delivery: opts.delivery ?? 'binary', deliveryFailed: false, streaming: true, mode: opts.mode, onSourceLoss: opts.onSourceLoss, epoch, active: opts.sources, terminal: null, slotCount: 1 }
    },
    async stopRecording() {
      const seg = { path: currentPath, sourceId: recordings.at(-1).source.sourceId, channelId: recordings.at(-1).source.channelId, format: 'wav', sampleRate: 16000, channels: 1, epoch, sampleCount: 6400, bytes: 12844, durationMicros: 400000 }
      return { delivery: 'binary', deliveryFailed: false, streaming: true, mode: 'independent', onSourceLoss: 'stopAll', epoch, active: [recordings.at(-1).source], terminal: null, segments: [seg] }
    },
    async cancelRecording() {
      return { delivery: 'binary', deliveryFailed: false, streaming: true, mode: 'independent', onSourceLoss: 'stopAll', epoch, active: [], terminal: null, cancelled: true }
    },
    async stopStream() {
      return { delivery: 'binary', deliveryFailed: false, streaming: false, mode: null, onSourceLoss: null, epoch, active: [], terminal: null }
    },
    onData(fn) { listeners.data.push(fn); return () => { const i = listeners.data.indexOf(fn); if (i >= 0) listeners.data.splice(i, 1) } },
    onBinaryData(fn) { listeners.binary.push(fn); return () => { const i = listeners.binary.indexOf(fn); if (i >= 0) listeners.binary.splice(i, 1) } },
    onSourceChanged(fn) { listeners.sourceChanged.push(fn); return () => { const i = listeners.sourceChanged.indexOf(fn); if (i >= 0) listeners.sourceChanged.splice(i, 1) } },
    onError(fn) { listeners.error.push(fn); return () => { const i = listeners.error.indexOf(fn); if (i >= 0) listeners.error.splice(i, 1) } },
    onRecordingEnded(fn) { listeners.ended.push(fn); return () => { const i = listeners.ended.indexOf(fn); if (i >= 0) listeners.ended.splice(i, 1) } }
  })
  return {
    recordings,
    speakAndPause() {
      const rec = recordings.at(-1)
      const emit = bytes => {
        for (const fn of [...listeners.binary]) {
          fn({ sourceId: rec.source.sourceId, channelId: rec.source.channelId, epoch: rec.epoch, sequence: 1, sampleOffset: 0, timestampMicros: 0, sampleRate: 16000, channels: 1, bytes })
        }
      }
      for (let i = 0; i < 3; i++) emit(makeLoudPcm(6000))
      for (let i = 0; i < 4; i++) emit(makeLoudPcm(10))
    }
  }
}

test('语音输入模式默认雷鸟转文字、支持持久化，切换直发语音后走 Hermes STT 且眼镜端显示转换文字', async t => {
  const { a, jobs, requests, send } = await setup(t)
  // 加快单测 VAD 阈值
  a['audioTiming'] = { noSpeechMs: 600, silenceAfterSpeechMs: 60, minSpeechMs: 40, speechOnsetMs: 40, maxUtteranceMs: 2000, earlyFinishDelayMs: 20 }
  assert.equal(a.voiceMode.get(), 'rayneo')
  assert.equal(a.source.get(), '眼镜麦克风')

  const cap = setupMockAudioCapture()
  const uploadedPaths = []
  const unlinkedPaths = []
  const origUnlink = mock.filesUnlink
  mock.filesUnlink = async p => { unlinkedPaths.push(p) }
  t.after(() => { mock.filesUnlink = origUnlink })

  const sttReplies = ['帮我查一下上海天气', '顺便看明天穿什么，发送']
  mock.uploadFile = opts => {
    uploadedPaths.push(opts)
    const text = sttReplies.shift() ?? ''
    return {
      done: Promise.resolve({ statusCode: 200, body: JSON.stringify({ text }) }),
      cancel: async () => ({ cancelled: true })
    }
  }

  // 模拟硬件不支持并行 ASR（报 BUSY），直发模式应降级等待 Hermes 转写并上镜显示
  const origStart = asr.start
  asr.start = async () => { throw { code: 'BUSY' } }

  a.setVoiceMode('hermes')
  assert.equal(a.voiceMode.get(), 'hermes')
  assert.equal(mock.data.get('voiceMode'), 'hermes')
  await until(() => cap.recordings.length === 1)
  assert.equal(a.source.get(), '眼镜·直发语音')

  // 第一段停顿 -> 上传 WAV -> Hermes 转写 -> 草稿文字显示到眼镜端与手机端，尚未提交 /turns
  cap.speakAndPause()
  await until(() => cap.recordings.length === 2)
  assert.equal(uploadedPaths.length, 1)
  assert.ok(uploadedPaths[0].url.endsWith('/audio/transcribe'))
  assert.equal(a.draft.get(), '帮我查一下上海天气')
  assert.equal(a.hud.get(), '帮我查一下上海天气', '直发语音模式下眼镜端应显示 Hermes 转换后的文字')
  assert.equal(requests.filter(r => r.path === '/turns').length, 0)
  assert.equal(unlinkedPaths.length, 1, '上传后应删除沙箱临时 WAV')

  // 第二段带「发送」 -> 合并草稿并提交 /turns，随后眼镜显示 Hermes 回复
  cap.speakAndPause()
  await until(() => requests.filter(r => r.path === '/turns').length === 1)
  assert.equal(requests.filter(r => r.path === '/turns')[0].input.text, '帮我查一下上海天气顺便看明天穿什么')
  assert.equal(a.question.get(), '帮我查一下上海天气顺便看明天穿什么')
  await send({ kind: 'done', text: '上海今天 22 度晴。' })
  await until(() => a.hud.get() === '上海今天 22 度晴。' && cap.recordings.length === 3)

  // 验证重启后从 storage 恢复 voiceMode='hermes'
  asr.start = origStart
  const restored = new Assistant({ audioTiming: { noSpeechMs: 600, silenceAfterSpeechMs: 60, minSpeechMs: 40, speechOnsetMs: 40, maxUtteranceMs: 2000 } })
  t.after(() => restored.exit())
  await restored.open(false)
  assert.equal(restored.voiceMode.get(), 'hermes')

  // 切回雷鸟转文字模式并校验持久化
  a.setVoiceMode('rayneo')
  assert.equal(a.voiceMode.get(), 'rayneo')
  assert.equal(mock.data.get('voiceMode'), 'rayneo')
  const beforeJobs = jobs.length
  await until(() => jobs.length > beforeJobs)
})

test('直发语音模式支持控制口令、503/404 错误提示及眼镜不可用时手机确认切源', async t => {
  const { a, requests } = await setup(t)
  a['audioTiming'] = { noSpeechMs: 600, silenceAfterSpeechMs: 60, minSpeechMs: 40, speechOnsetMs: 40, maxUtteranceMs: 2000 }
  asr.capabilities = async () => ({ available: false, sources: [] })

  // 1) 仅手机麦可用时进入 fallback，确认后切手机麦
  const capPhoneOnly = setupMockAudioCapture({
    sources: [{ sourceId: 'p1', channelId: 'mic', kind: 'phone', label: '手机麦', provenance: 'real', sampleRate: 16000, channels: 1, format: 'pcm_s16le' }]
  })
  a.setVoiceMode('hermes')
  await until(() => a.offerPhone.get())
  a.confirmPhone()
  await until(() => capPhoneOnly.recordings.length === 1)
  assert.equal(a.source.get(), '手机·直发语音')

  // 2) 说「清空草稿」和「暂停」等口令正常工作
  const repliesQueue = ['先说一半', '清空草稿']
  mock.uploadFile = () => ({
    done: Promise.resolve({ statusCode: 200, body: JSON.stringify({ text: repliesQueue.shift() ?? '' }) }),
    cancel: async () => ({ cancelled: true })
  })
  capPhoneOnly.speakAndPause()
  await until(() => a.draft.get() === '先说一半' && capPhoneOnly.recordings.length === 2)
  capPhoneOnly.speakAndPause()
  await until(() => a.draft.get() === '' && capPhoneOnly.recordings.length === 3)
  assert.equal(requests.filter(r => r.path === '/turns').length, 0)

  // 3) Mac 中转返回 503 -> 明确提示 Hermes 语音识别未就绪
  mock.uploadFile = () => ({
    done: Promise.resolve({ statusCode: 503, body: '' }),
    cancel: async () => ({ cancelled: true })
  })
  capPhoneOnly.speakAndPause()
  await until(() => a.status.get() === 'Hermes 语音识别未就绪')

  // 4) 旧中转返回 404 -> 提示更新 Mac 中转
  mock.uploadFile = () => ({
    done: Promise.resolve({ statusCode: 404, body: '' }),
    cancel: async () => ({ cancelled: true })
  })
  a.primary()
  await until(() => capPhoneOnly.recordings.length === 4)
  capPhoneOnly.speakAndPause()
  await until(() => a.status.get() === '请更新 Mac 中转后重试')
})

test('语音指令管理：新增/校验/删除/恢复默认/持久化，语音触发直接发给 Hermes（双模式与问答中均生效）', async t => {
  const { a, jobs, requests, reads, finish, send } = await setup(t)
  a['audioTiming'] = { noSpeechMs: 600, silenceAfterSpeechMs: 60, minSpeechMs: 40, speechOnsetMs: 40, maxUtteranceMs: 2000, earlyFinishDelayMs: 20 }
  await until(() => jobs.length === 1)

  // 默认包含 14 条内置指令，未隐藏任何内置指令
  assert.equal(a.commandItems.get().length, 14)
  assert.equal(a.hasDisabledBuiltins.get(), false)
  assert.ok(a.commandItems.get().every(item => item.kind === 'builtin'))

  // 输入校验：空触发词、空内容、超长、内置重复、自定义重复
  assert.equal(a.addCustomCommand('   ', '/new'), '请输入触发词')
  assert.equal(a.addCustomCommand('。。。', '/new'), '请输入触发词')
  assert.equal(a.addCustomCommand('新建会话', '   '), '请输入发送给 Hermes 的内容')
  assert.equal(a.addCustomCommand('字'.repeat(65), '/new'), '触发词最多 64 字')
  assert.equal(a.addCustomCommand('新建会话', '字'.repeat(1025)), '发送内容最多 1024 字')
  assert.match(a.addCustomCommand('暂停', '/pause') ?? '', /重复/)

  // 新增自定义指令「新建会话 -> /new」与「查看状态 -> /status」
  assert.equal(a.addCustomCommand('新建会话', '/new'), null)
  assert.equal(a.addCustomCommand(' 新建会话！ ', '/other'), '该触发词已存在')
  assert.equal(a.addCustomCommand('查看状态', '/status'), null)
  assert.equal(a.commandItems.get()[0].trigger, '查看状态')
  assert.equal(a.commandItems.get()[0].detail, '发送：/status')
  assert.equal(a.commandItems.get()[1].trigger, '新建会话')
  assert.equal(a.commandItems.get()[1].detail, '发送：/new')
  const saved = mock.data.get('voiceCommands')
  assert.equal(saved?.custom?.length, 2)
  assert.equal(saved?.custom?.find(c => c.trigger === '新建会话')?.content, '/new')

  // 1) 雷鸟转文字模式：保留已有草稿，语音说「新建会话。」无需说「发送」直接提交 /new
  finish('未发草稿')
  await until(() => jobs.length === 2)
  assert.equal(a.draft.get(), '未发草稿')
  finish('新建会话。')
  await until(() => reads.length === 1)
  assert.equal(requests.filter(r => r.path === '/turns').at(-1).input.text, '/new')
  assert.equal(a.question.get(), '/new')
  assert.equal(a.draft.get(), '未发草稿', '触发自定义指令不应清空已有语音草稿')

  // 2) 回答进行中旋钮进入插入对话，说自定义触发词走 /steer 直接发给 Hermes 并自动关麦
  assert.equal(a.listening.get(), false)
  a.insert()
  await until(() => a.inserting.get() && jobs.length === 3)
  finish('查看状态！')
  await until(() => requests.some(r => r.path.endsWith('/steer') && r.input?.text === '/status'))
  await until(() => !a.inserting.get() && !a.listening.get())
  await send({ kind: 'done', text: '已创建新会话' })
  await until(() => a.answer.get() === '已创建新会话' && a.primaryLabel.get() === '暂停')

  // 3) 语音暂停后的仅口令窗口中说「新建会话」同样直接发送 /new
  const pausedBefore = jobs.length
  finish('暂停')
  await until(() => a.primaryLabel.get() === '继续' && jobs.length > pausedBefore)
  const turnsBeforePaused = requests.filter(r => r.path === '/turns').length
  finish('新建会话')
  await until(() => requests.filter(r => r.path === '/turns').length === turnsBeforePaused + 1)
  assert.equal(requests.filter(r => r.path === '/turns').at(-1).input.text, '/new')
  await send({ kind: 'done', text: '再次新建' })
  await until(() => a.answer.get() === '再次新建')

  // 4) 切到直发语音给 Hermes 模式，识别结果命中「新建会话」同样直接发送 /new
  const cap = setupMockAudioCapture()
  const origStart = asr.start
  asr.start = async () => { throw { code: 'BUSY' } }
  const origUnlink = mock.filesUnlink
  mock.filesUnlink = async () => {}
  t.after(() => { asr.start = origStart; mock.filesUnlink = origUnlink })
  mock.uploadFile = () => ({
    done: Promise.resolve({ statusCode: 200, body: JSON.stringify({ text: '新建会话。' }) }),
    cancel: async () => ({ cancelled: true })
  })
  a.primary() // 恢复聆听
  a.setVoiceMode('hermes')
  await until(() => cap.recordings.length === 1)
  const turnsBeforeHermes = requests.filter(r => r.path === '/turns').length
  cap.speakAndPause()
  await until(() => requests.filter(r => r.path === '/turns').length === turnsBeforeHermes + 1)
  assert.equal(requests.filter(r => r.path === '/turns').at(-1).input.text, '/new')
  await send({ kind: 'done', text: '直发新建完成' })
  await until(() => a.answer.get() === '直发新建完成')

  // 5) 删除内置指令「暂停」后不再触发暂停，变成普通草稿，且允许用「暂停」建自定义指令
  asr.start = origStart
  a.setVoiceMode('rayneo')
  const jobsBeforeDisable = jobs.length
  await until(() => jobs.length > jobsBeforeDisable)
  a.clear()
  const jobsAfterClear = jobs.length
  await until(() => jobs.length > jobsAfterClear)
  a.removeCommand('builtin:pause')
  assert.equal(a.hasDisabledBuiltins.get(), true)
  assert.ok(!a.commandItems.get().some(item => item.id === 'builtin:pause'))
  const jobsBeforeSayPause = jobs.length
  finish('暂停')
  await until(() => jobs.length > jobsBeforeSayPause)
  assert.equal(a.primaryLabel.get(), '暂停', '删除内置暂停指令后说「暂停」不应暂停聆听')
  assert.equal(a.draft.get(), '暂停')
  assert.equal(a.addCustomCommand('暂停', '/pause-now'), null, '删除内置指令后可复用同触发词新增自定义指令')

  // 6) 重启新实例从 storage 恢复自定义指令与已删除内置指令
  const restored = new Assistant()
  t.after(() => restored.exit())
  await restored.open(false)
  assert.equal(restored.hasDisabledBuiltins.get(), true)
  assert.ok(!restored.commandItems.get().some(item => item.id === 'builtin:pause'))
  assert.ok(restored.commandItems.get().some(item => item.kind === 'custom' && item.trigger === '新建会话' && item.detail === '发送：/new'))
  assert.ok(restored.commandItems.get().some(item => item.kind === 'custom' && item.trigger === '暂停' && item.detail === '发送：/pause-now'))

  // 7) 删除自定义指令后停止触发；恢复默认后内置指令全部回归
  const newCmdId = a.commandItems.get().find(item => item.kind === 'custom' && item.trigger === '新建会话').id
  a.removeCommand(newCmdId)
  assert.ok(!a.commandItems.get().some(item => item.id === newCmdId))
  a.clear()
  const jobsAfterDel = jobs.length
  await until(() => jobs.length > jobsAfterDel)
  const turnsBeforePlain = requests.filter(r => r.path === '/turns').length
  finish('新建会话')
  await until(() => jobs.length > jobsAfterDel + 1)
  assert.equal(requests.filter(r => r.path === '/turns').length, turnsBeforePlain)
  assert.equal(a.draft.get(), '新建会话')

  a.restoreBuiltinCommands()
  assert.equal(a.hasDisabledBuiltins.get(), false)
  assert.ok(a.commandItems.get().some(item => item.id === 'builtin:pause'))
})

test('阶段汇报与 activity 兜底：无进度保留思考中，有阶段实时上屏，activity 不冲掉 interim 且防刷屏，手动展开看进度，终稿替换且不入历史',async t=>{
  const {a,jobs,reads,finish,send}=await setup(t)
  await until(()=>jobs.length===1)
  finish('帮我排查服务告警，发送')
  await until(()=>reads.length===1)
  assert.equal(a.compactThinking.get(),true)
  assert.equal(a.compactText.get(),'思考中…')
  assert.equal(a.progress.get(),'')
  assert.equal(a.answer.get(),'')

  // 1) 无文字阶段时，activity 作为次要兜底及时显示
  let progressUpdates=0
  const offProgress=a.progress.subscribe(()=>{progressUpdates++})
  await send({kind:'activity',text:'正在查看日志',seq:1})
  assert.equal(a.compactThinking.get(),true)
  assert.equal(a.progress.get(),'正在查看日志')
  assert.equal(a.compactText.get(),'正在查看日志')
  assert.equal(a.answer.get(),'')
  // 重复 activity 不刷屏
  const updatesAfterFirst=progressUpdates
  await send({kind:'activity',text:'正在查看日志',seq:2})
  assert.equal(progressUpdates,updatesAfterFirst)

  // 2) interim 阶段汇报立即覆盖 activity，手机看完整，眼镜极简居中显示简短阶段
  const longInterim='正在分析三个核心服务模块的错误日志并比对最近一次发布后的调用链超时分布情况'
  await send({kind:'interim',text:longInterim,alreadyStreamed:false,seq:3})
  assert.equal(a.compactThinking.get(),true)
  assert.equal(a.progress.get(),longInterim)
  assert.ok(a.compactText.get().length > 0 && a.compactText.get().length < longInterim.length)
  assert.ok(a.compactText.get().endsWith('…'))
  assert.equal(a.answer.get(),'')

  // 3) 后续 activity 不能冲掉有效 interim
  await send({kind:'activity',text:'正在读取文件',seq:4})
  assert.equal(a.progress.get(),longInterim)
  assert.ok(a.compactText.get().startsWith('正在分析'))

  // 4) 手动展开（唤醒）眼镜后，完整 HUD 显示当前阶段进度
  a.wake()
  assert.equal(a.compactThinking.get(),false)
  assert.ok(a.hud.get().includes('正在分析三个核心服务模块'))

  // 5) 真实正文流式到达后恢复原正文视图，终稿替换并清空阶段，历史不含阶段文字
  await send({kind:'delta',seq:5,text:'根因是连接池耗尽。'})
  assert.equal(a.answer.get(),'根因是连接池耗尽。')
  assert.equal(a.progress.get(),'')
  assert.equal(a.hud.get(),'根因是连接池耗尽。')
  await send({kind:'done',text:'根因是连接池耗尽，已整理修复方案。'})
  await until(()=>a.primaryLabel.get()==='暂停')
  assert.equal(a.progress.get(),'')
  assert.equal(a.compactText.get(),'思考中…')
  assert.equal(a.answer.get(),'根因是连接池耗尽，已整理修复方案。')
  assert.equal(a.hud.get(),'根因是连接池耗尽，已整理修复方案。')
  offProgress()

  // 下一问归档历史：只包含最终回答，绝不包含阶段文字
  a.typed.set('第二问')
  a.sendText()
  assert.deepEqual(a.history.get(),[{question:'帮我排查服务告警',answer:'根因是连接池耗尽，已整理修复方案。'}])
  await send({kind:'done',text:'第二答'})
})

test('alreadyStreamed 去重：剥离已流式输出的阶段文本并恢复极简进度，但绝不误删正常回答',async t=>{
  const {a,reads,send}=await setup(t,{visible:true})
  a.primary()
  a.typed.set('检查配置')
  a.sendText()
  await until(()=>reads.length===1)

  // 1) 已 flush 到 answer 的阶段文本，收到 alreadyStreamed:true 后从 answer 剥离，转为 progress
  await send({kind:'delta',seq:1,text:'我先检查一下配置文件。'})
  assert.equal(a.answer.get(),'我先检查一下配置文件。')
  assert.equal(a.compactThinking.get(),false)
  await send({kind:'interim',text:'我先检查一下配置文件。',alreadyStreamed:true,seq:2})
  assert.equal(a.answer.get(),'')
  assert.equal(a.progress.get(),'我先检查一下配置文件。')
  assert.equal(a.compactThinking.get(),true)

  // 2) 未 flush 的短 delta 缓冲，收到 alreadyStreamed:true 后一并剥离且不再延迟刷出
  await send({kind:'delta',seq:3,text:'再查日志'})
  await send({kind:'interim',text:'再查日志',alreadyStreamed:true,seq:4})
  await wait(700)
  assert.equal(a.answer.get(),'')
  assert.equal(a.progress.get(),'再查日志')

  // 3) 正常回答已存在时，不匹配的 alreadyStreamed:true 与 alreadyStreamed:false 均不得误删正常回答
  await send({kind:'delta',seq:5,text:'这是第一段正常结论。'})
  assert.equal(a.answer.get(),'这是第一段正常结论。')
  await send({kind:'interim',text:'另一段不匹配的阶段汇报',alreadyStreamed:true,seq:6})
  assert.equal(a.answer.get(),'这是第一段正常结论。')
  await send({kind:'interim',text:'这是第一段正常结论。',alreadyStreamed:false,seq:7})
  assert.equal(a.answer.get(),'这是第一段正常结论。')

  // 4) 正常回答后追加的阶段文本，只剥离匹配后缀，保留正常回答
  await send({kind:'delta',seq:8,text:'\n\n正在核对最后一项。'})
  assert.equal(a.answer.get(),'这是第一段正常结论。\n\n正在核对最后一项。')
  await send({kind:'interim',text:'正在核对最后一项。',alreadyStreamed:true,seq:9})
  assert.equal(a.answer.get(),'这是第一段正常结论。')

  await send({kind:'done',text:'这是第一段正常结论。核对完成。'})
  await until(()=>a.answer.get()==='这是第一段正常结论。核对完成。')
  assert.equal(a.progress.get(),'')
})

test('长时间无新进展保持静默不提醒：无真实进展与已有真实进度过多个周期均不被定时文字替换，后续正常更新与终稿正常',async t=>{
  const {a,reads,send}=await setup(t,{visible:true})
  a.primary()
  t.mock.timers.enable({apis:['setTimeout','Date']})
  a.typed.set('跑全量构建')
  a.sendText()
  await until(()=>reads.length===1)
  assert.equal(a.compactThinking.get(),true)
  assert.equal(a.progress.get(),'')
  assert.equal(a.compactText.get(),'思考中…')

  // 1) 无真实进展经过多个 180 秒周期，手机与眼镜均保持静默不弹等待提醒
  for (let i=0;i<3;i++) {
    t.mock.timers.tick(180000)
    await new Promise(resolve=>setImmediate(resolve))
    assert.equal(a.progress.get(),'')
    assert.equal(a.compactText.get(),'思考中…')
    assert.equal(a.compactThinking.get(),true)
  }

  // 2) 已有 activity 兜底进度经过多个周期（含重复状态），不被定时文字替换
  await send({kind:'activity',text:'正在执行命令',seq:1})
  assert.equal(a.progress.get(),'正在执行命令')
  assert.equal(a.compactText.get(),'正在执行命令')
  t.mock.timers.tick(90000)
  await send({kind:'activity',text:'正在执行命令',seq:2})
  t.mock.timers.tick(90000)
  await new Promise(resolve=>setImmediate(resolve))
  assert.equal(a.progress.get(),'正在执行命令')
  assert.equal(a.compactText.get(),'正在执行命令')
  t.mock.timers.tick(360000)
  await new Promise(resolve=>setImmediate(resolve))
  assert.equal(a.progress.get(),'正在执行命令')
  assert.equal(a.compactText.get(),'正在执行命令')

  // 3) 已有 interim 真实阶段经过多个周期，不被定时文字替换或追加等待时长
  await send({kind:'interim',text:'编译已完成，正在运行测试',alreadyStreamed:false,seq:3})
  assert.equal(a.progress.get(),'编译已完成，正在运行测试')
  assert.equal(a.compactText.get(),'编译已完成，正在运行测试')
  t.mock.timers.tick(180000)
  await new Promise(resolve=>setImmediate(resolve))
  assert.equal(a.progress.get(),'编译已完成，正在运行测试')
  assert.equal(a.compactText.get(),'编译已完成，正在运行测试')
  t.mock.timers.tick(360000)
  await new Promise(resolve=>setImmediate(resolve))
  assert.equal(a.progress.get(),'编译已完成，正在运行测试')
  assert.equal(a.compactText.get(),'编译已完成，正在运行测试')

  // 4) 后续真实阶段、流式正文与最终答复均正常更新
  await send({kind:'interim',text:'测试全部通过，正在整理结果',alreadyStreamed:false,seq:4})
  assert.equal(a.progress.get(),'测试全部通过，正在整理结果')
  assert.equal(a.compactText.get(),'测试全部通过，正在整理结果')
  await send({kind:'delta',seq:5,text:'构建与测试已全部通过。'})
  assert.equal(a.answer.get(),'构建与测试已全部通过。')
  assert.equal(a.progress.get(),'')
  assert.equal(a.compactThinking.get(),false)
  await send({kind:'done',text:'构建与测试已全部通过，可以发布。'})
  await until(()=>a.answer.get()==='构建与测试已全部通过，可以发布。')
  assert.equal(a.progress.get(),'')
  assert.equal(a.compactText.get(),'思考中…')
  t.mock.timers.tick(360000)
  await new Promise(resolve=>setImmediate(resolve))
  assert.equal(a.progress.get(),'')
  assert.equal(a.compactText.get(),'思考中…')
  assert.equal(a.answer.get(),'构建与测试已全部通过，可以发布。')
  t.mock.timers.reset()
})

test('过期 seq 忽略，审批、澄清、断线恢复、停止优先于阶段与等待提醒',async t=>{
  const {a,reads,send}=await setup(t,{visible:true})
  a.primary()
  t.mock.timers.enable({apis:['setTimeout','Date']})
  a.typed.set('执行发布')
  a.sendText()
  await until(()=>reads.length===1)

  await send({kind:'interim',text:'准备发布脚本',alreadyStreamed:false,seq:5})
  assert.equal(a.progress.get(),'准备发布脚本')
  // 过期 seq 被忽略
  await send({kind:'interim',text:'过期阶段',alreadyStreamed:false,seq:3})
  assert.equal(a.progress.get(),'准备发布脚本')
  t.mock.timers.tick(700)
  await new Promise(resolve=>setImmediate(resolve))

  // 审批优先：退出极简，暂停提醒，显示审批内容
  await send({kind:'prompt',prompt:{id:'ap-p',generation:1,form:'approval',text:'确认发布到生产',canApprove:true}})
  assert.equal(a.compactThinking.get(),false)
  assert.equal(a.hud.get(),'确认发布到生产')
  t.mock.timers.tick(200000)
  await new Promise(resolve=>setImmediate(resolve))
  assert.equal(a.hud.get(),'确认发布到生产')
  assert.doesNotMatch(a.progress.get(),/分钟/)
  await a.respond('once')

  // 澄清优先
  await send({kind:'prompt',prompt:{id:'cl-p',generation:2,form:'clarify',text:'选择发布环境',canApprove:false}})
  assert.equal(a.compactThinking.get(),false)
  assert.equal(a.promptText.get(),'选择发布环境')
  a.clarification.set('staging')
  await a.respond('clarify')
  t.mock.timers.tick(700)
  await new Promise(resolve=>setImmediate(resolve))

  // 断线恢复优先：退出极简，重连只续读最新 seq
  await send(new Error('network'))
  assert.equal(a.compactThinking.get(),false)
  assert.equal(a.status.get(),'已送达，正在恢复回复')
  t.mock.timers.tick(600)
  await new Promise(resolve=>setImmediate(resolve))
  assert.equal(reads.at(-1).after,5)

  // 停止优先：清空进度和定时器
  t.mock.timers.reset()
  a.primary()
  await until(()=>a.primaryLabel.get()==='继续')
  assert.equal(a.progress.get(),'')
  assert.equal(a.compactText.get(),'思考中…')
})

test('眼镜与手机场景绑定：极简阶段居中无按钮、旋钮菜单保留、手机独立展示完整进度并在终稿后清空',async t=>{
  const { assistant } = await import('../src/session.ts')
  const { GlassesScene } = await import('../src/GlassesScene.ts')
  const { PhoneScene } = await import('../src/PhoneScene.ts')
  const token='a'.repeat(64)
  const {read,send}=replies()
  await disconnectClient()
  mock.data.clear()
  mock.data.set('device',token)
  mock.visible=true
  mock.fetch=async (url,init)=>{
    const path=new URL(url).pathname
    if(path.endsWith('/updates')) return read(init)
    if(path==='/turns') return Response.json({id:'run_scene',ticket:'b'.repeat(64)})
    return Response.json({ok:true})
  }
  Object.assign(asr,{
    capabilities:async()=>({available:true,sources:['glasses']}),
    start:async()=>({sessionId:'scene-1',source:'glasses',state:'recording'}),
    finish:async()=>({sessionId:'scene-1',source:'glasses',state:'completed',text:''}),
    cancel:async()=>{}
  })
  for(const k of ['onResult','onState','onError']) asr[k]=()=>()=>{}
  t.after(()=>{assistant.exit()})
  await assistant.open(true)
  const glasses=new GlassesScene()
  const phone=new PhoneScene()
  glasses.onCreate()
  phone.onCreate()
  const walk=(node,out=[])=>{
    if(!node) return out
    out.push(node)
    if(Array.isArray(node.children)) for(const c of node.children) walk(c,out)
    return out
  }
  const getVal=x=>x?.get ? x.get() : x
  const texts=root=>walk(root).filter(n=>n.kind==='Text').map(n=>getVal(n.props?.str)).filter(Boolean)
  const buttons=root=>walk(root).filter(n=>n.kind==='Button')

  assistant.typed.set('帮我总结变更')
  assistant.sendText()
  const g0=glasses.buildContent()
  assert.deepEqual(texts(g0),['思考中…'])
  assert.equal(buttons(g0).length,0)

  const fullPhase='正在对比提交记录并汇总关键变更说明与影响范围'
  await send({kind:'interim',text:fullPhase,alreadyStreamed:false,seq:1})
  const g1=glasses.buildContent()
  assert.equal(buttons(g1).length,0)
  assert.deepEqual(texts(g1),[assistant.compactText.get()])
  assert.ok(assistant.compactText.get().endsWith('…'))
  const p1=phone.buildContent()
  assert.ok(texts(p1).includes(fullPhase))

  // 旋钮菜单底部显示：保留居中阶段文字并缩短高度，按钮位于横向可滑动栏内
  assistant.openMenu()
  const gm=glasses.buildContent()
  assert.ok(texts(gm).includes(assistant.compactText.get()),'展开底部选项不应隐藏思考阶段文字')
  assert.ok(buttons(gm).some(b=>getVal(b.props?.label)==='显示界面'))
  const compactScroll=walk(gm).find(n=>n.kind==='Scroll' && n.props?.axis==='horizontal')
  assert.ok(compactScroll && getVal(compactScroll.layout?.height)===36)
  assistant.closeMenu()

  // 终稿替换
  await send({kind:'done',text:'共修改 3 个文件，测试全部通过。'})
  await until(()=>assistant.answer.get()==='共修改 3 个文件，测试全部通过。')
  const g2=glasses.buildContent()
  assert.ok(texts(g2).includes('共修改 3 个文件，测试全部通过。'))
  assert.ok(!texts(g2).includes(assistant.compactText.get()))
  const bodyHidden=walk(g2).find(n=>n.kind==='Text' && getVal(n.props?.str)==='共修改 3 个文件，测试全部通过。')
  assert.equal(getVal(bodyHidden.layout?.height),176)
  assert.equal(getVal(bodyHidden.props?.maxLines),6)
  // 未显示按钮时滑动旋钮直接唤醒底部菜单，正文仍可见且高度缩短按钮栏高度
  const { KeyEvent } = await import('rapp')
  glasses.onInputEvent(new KeyEvent(27,'Escape'))
  assert.equal(assistant.menuOpen.get(),false,'返回键不应打开菜单')
  glasses.onInputEvent(new KeyEvent(19,'ArrowRight'))
  assert.equal(assistant.menuOpen.get(),true,'滑动旋钮应直接唤醒菜单')
  const g2Menu=glasses.buildContent()
  assert.ok(texts(g2Menu).includes('共修改 3 个文件，测试全部通过。'),'打开底部菜单不应隐藏正文')
  const bodyMenu=walk(g2Menu).find(n=>n.kind==='Text' && getVal(n.props?.str)==='共修改 3 个文件，测试全部通过。')
  assert.equal(getVal(bodyMenu.layout?.height),136,'正文高度应缩短按钮栏高度')
  assert.equal(getVal(bodyMenu.props?.maxLines),5)
  assert.ok(walk(g2Menu).some(n=>n.kind==='Scroll' && n.props?.axis==='horizontal'))
  assistant.closeMenu()
  const p2=phone.buildContent()
  assert.ok(texts(p2).includes('共修改 3 个文件，测试全部通过。'))
  assert.ok(!texts(p2).includes(fullPhase))

  // 眼镜熄屏时手机照常展示完整进度且冻结镜上 HUD，亮屏后立即显示当前阶段进度
  assistant.visibility(false)
  const hudWhenOff=assistant.hud.get()
  assistant.typed.set('后台巡检状态')
  assistant.sendText()
  const offPhase='正在后台比对依赖版本与构建缓存状态'
  await send({kind:'interim',text:offPhase,alreadyStreamed:false,seq:1})
  assert.equal(assistant.progress.get(),offPhase)
  assert.equal(assistant.hud.get(),hudWhenOff)
  assert.equal(assistant.compactThinking.get(),false)
  const pOff=phone.buildContent()
  assert.ok(texts(pOff).includes(offPhase))
  assistant.visibility(true)
  assert.equal(assistant.compactThinking.get(),true)
  const gOn=glasses.buildContent()
  assert.equal(buttons(gOn).length,0)
  assert.deepEqual(texts(gOn),[assistant.compactText.get()])
  await send({kind:'done',text:'后台巡检完成。'})
  await until(()=>assistant.answer.get()==='后台巡检完成。')
})

test('自动变暗显示：三档降亮（1.0 / 0.4 / 最低 0.3 绝不纯黑）、旋钮回亮与阅读/暂停定时降亮', async t => {
  const { a, jobs, finish, reads, send } = await setup(t, {
    timing: {
      thinkingMinDimMs: 500,
      thinkingBrightGraceMs: 400,
      readDimMs: 600,
      readMinDimMs: 1200,
      idleDimMs: 300,
      idleMinDimMs: 700
    }
  })
  await until(() => jobs.length === 1)
  assert.equal(a.glassesOpacity.get(), 1)

  // 1) 思考态默认 0.4 -> 超时降到最低档 0.3（绝不低于 0.3）
  t.mock.timers.enable({ apis: ['setTimeout'] })
  finish('分析电量，发送')
  await new Promise(resolve => setImmediate(resolve))
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(a.compactThinking.get(), true)
  assert.equal(a.glassesOpacity.get(), 0.4)
  t.mock.timers.tick(500)
  assert.equal(a.glassesOpacity.get(), 0.3, '思考久等最低档应为 30%，不可纯黑')

  // 2) 旋钮点击立刻回亮 1.0 并打开菜单；关闭菜单后保持回亮宽限再退回 0.4 -> 0.3
  a.onGlassesConfirm()
  assert.equal(a.glassesOpacity.get(), 1)
  assert.equal(a.menuOpen.get(), true)
  a.closeMenu()
  assert.equal(a.glassesOpacity.get(), 1, '刚关菜单应在回亮宽限期内保持 1.0')
  t.mock.timers.tick(400)
  assert.equal(a.glassesOpacity.get(), 0.4)
  t.mock.timers.tick(500)
  assert.equal(a.glassesOpacity.get(), 0.3)

  // 3) 任意按键/触摸活动（onGlassesActivity）也可短暂回亮 1.0
  a.onGlassesActivity()
  assert.equal(a.glassesOpacity.get(), 1)
  t.mock.timers.tick(400)
  assert.equal(a.glassesOpacity.get(), 0.4)

  // 4) 阅读态（暂停看回复）定时降亮 1.0 -> 0.4 -> 0.3，翻页立刻回亮 1.0
  t.mock.timers.reset()
  await until(() => reads.length === 1)
  await send({ kind: 'done', text: '甲'.repeat(150) + '乙'.repeat(150) })
  await until(() => a.primaryLabel.get() === '暂停')
  t.mock.timers.enable({ apis: ['setTimeout'] })
  a.primary() // 手动暂停阅读
  assert.equal(a.glassesOpacity.get(), 1)
  t.mock.timers.tick(600)
  assert.equal(a.glassesOpacity.get(), 0.4)
  t.mock.timers.tick(600)
  assert.equal(a.glassesOpacity.get(), 0.3, '阅读静置最低档应停在 30%')
  a.page(-1)
  assert.equal(a.glassesOpacity.get(), 1, '翻页应立刻恢复 100% 亮度')

  // 5) 退出后静置待机同样最低 30%，绝不纯黑
  a.exit()
  assert.equal(a.closed.get(), true)
  assert.equal(a.glassesOpacity.get(), 1)
  t.mock.timers.tick(300)
  assert.equal(a.glassesOpacity.get(), 0.4)
  t.mock.timers.tick(400)
  assert.equal(a.glassesOpacity.get(), 0.3)
  t.mock.timers.tick(60000)
  assert.equal(a.glassesOpacity.get(), 0.3, '长时待机仍不可低于 30%')
  t.mock.timers.reset()
})

test('眼镜通信节流：眼镜不可见时冻结 HUD，可见时低频流式刷新、旧页冻结流式与预览节流', async t => {
  const { a, jobs, finish, interim, reads, send } = await setup(t, {
    visible: false,
    timing: { previewThrottleMs: 120, streamMinGapMs: 180, streamMaxWaitMs: 320 }
  })
  // 1) 不可见时手机正常更新 answer，眼镜 HUD 不刷
  const initialHud = a.hud.get()
  a.typed.set('后台提问')
  a.sendText()
  await until(() => reads.length === 1)
  await send({ kind: 'delta', seq: 1, text: '第一段很长的回复内容足够触发手机实时显示。' })
  assert.equal(a.answer.get(), '第一段很长的回复内容足够触发手机实时显示。')
  assert.equal(a.hud.get(), initialHud, '眼镜不可见时不应刷新 hud 触发 BLE 推送')
  assert.equal(a.compactThinking.get(), false, '不可见时不应切换镜端 compactThinking')
  // 切回可见时一次性同步最新正文
  a.visibility(true)
  assert.equal(a.hud.get(), '第一段很长的回复内容足够触发手机实时显示。')
  await send({ kind: 'done', text: '第一段很长的回复内容足够触发手机实时显示。' })
  await until(() => a.primaryLabel.get() === '暂停' && jobs.length === 1)

  // 2) 清空上一轮回复后，可见录音时 interim 预览走 leading + trailing 节流
  a.exit()
  a.primary()
  await until(() => jobs.length === 2)
  interim('你好')
  assert.equal(a.draft.get(), '你好')
  assert.equal(a.hud.get(), '你好', '首帧预览应立即上镜')
  interim('你好世界')
  assert.equal(a.draft.get(), '你好世界', '手机端草稿应实时更新')
  assert.equal(a.hud.get(), '你好', '节流窗口内眼镜端不应频繁重刷')
  await wait(160)
  assert.equal(a.hud.get(), '你好世界', '节流窗口结束后尾部应补齐最新预览')

  // 3) 可见流式回复：首段即出镜，后续短增量只更手机、等满窗/大块再刷镜，翻旧页时暂停刷镜
  const readsBeforeStream = reads.length
  finish('流式问题，发送')
  await until(() => reads.length > readsBeforeStream && a.compactThinking.get())
  await send({ kind: 'delta', seq: 1, text: '首句立刻上镜。' })
  assert.equal(a.answer.get(), '首句立刻上镜。')
  assert.equal(a.hud.get(), '首句立刻上镜。')
  // 紧接着来一段短句（<80 字且未满 streamMinGapMs）
  await send({ kind: 'delta', seq: 2, text: '补充短句。' })
  assert.equal(a.answer.get(), '首句立刻上镜。补充短句。', '手机端应立即看到新字')
  assert.equal(a.hud.get(), '首句立刻上镜。', '短增量在防抖期内不应立刻刷镜')
  await wait(360)
  assert.equal(a.hud.get(), '首句立刻上镜。补充短句。', '满最大等待时间后应批量刷镜')

  // 生成多页后往前翻页（answerPage !== undefined），继续来流式增量不得刷镜打断阅读
  await send({ kind: 'delta', seq: 3, text: '甲'.repeat(180) + '乙'.repeat(180) })
  await wait(240)
  a.page(-1)
  const pinnedPage = a.pageLabel.get()
  const pinnedHud = a.hud.get()
  await send({ kind: 'delta', seq: 4, text: '丙'.repeat(120) })
  await wait(360)
  assert.equal(a.pageLabel.get(), pinnedPage, '翻看旧页期间流式增量不应刷新眼镜页码')
  assert.equal(a.hud.get(), pinnedHud)
  assert.ok(a.answer.get().includes('丙'.repeat(120)), '手机端仍完整接收流式内容')
  await send({ kind: 'done', text: a.answer.get() })
  await until(() => a.primaryLabel.get() === '暂停')
})

test('直发语音与麦偏好：眼镜麦直发不启动并发 RayNeo ASR（仅靠 VAD+Hermes STT 检出发送），默认麦偏好持久化', async t => {
  const { a, requests, send } = await setup(t)
  a['audioTiming'] = { noSpeechMs: 600, silenceAfterSpeechMs: 60, minSpeechMs: 40, speechOnsetMs: 40, maxUtteranceMs: 2000 }
  const cap = setupMockAudioCapture()
  const origUnlink = mock.filesUnlink
  mock.filesUnlink = async () => {}
  t.after(() => { mock.filesUnlink = origUnlink })

  let asrStarts = 0
  const origStart = asr.start
  asr.start = async opts => { asrStarts++; return origStart(opts) }
  t.after(() => { asr.start = origStart })

  mock.uploadFile = () => ({
    done: Promise.resolve({ statusCode: 200, body: JSON.stringify({ text: '帮我查明天的日程，发送' }) }),
    cancel: async () => ({ cancelled: true })
  })

  a.setVoiceMode('hermes')
  await until(() => cap.recordings.length === 1)
  asrStarts = 0
  cap.speakAndPause()
  await until(() => requests.some(r => r.path === '/turns'))
  assert.equal(asrStarts, 0, '眼镜麦直发语音模式不得启动并发 RayNeo ASR 双管线')
  assert.equal(requests.find(r => r.path === '/turns').input.text, '帮我查明天的日程')
  await send({ kind: 'done', text: '明天上午十点开会。' })
  await until(() => a.hud.get() === '明天上午十点开会。')

  // 切换默认麦克风为手机麦并验证持久化 + 跨 exit 保留
  a.setVoiceMode('rayneo')
  a.setMicPref('phone')
  assert.equal(a.micPref.get(), 'phone')
  assert.equal(mock.data.get('micPref'), 'phone')
  await until(() => a.source.get().startsWith('手机'))
  a.exit()
  assert.equal(a.micPref.get(), 'phone')

  const restored = new Assistant()
  t.after(() => restored.exit())
  await restored.open(true)
  assert.equal(restored.micPref.get(), 'phone')
  assert.equal(restored.source.get(), '手机麦克风')
})

test('会话收尾与断连：答完1次静默快停关麦、审批语音有界超时/2次静默关闭、闲置及退出断局域网 WSS', async t => {
  const { a, jobs, finish, quiet, reads, send } = await setup(t, {
    timing: { approvalCommandMs: 400, idleDisconnectMs: 300 }
  })
  await until(() => jobs.length === 1)

  // 1) 无回复时 1 次静默不会立刻暂停
  quiet()
  await until(() => jobs.length === 2)
  assert.equal(a.primaryLabel.get(), '暂停')

  // 2) 语音提问 -> 审批到达 -> 2 次静默立刻关闭审批麦
  finish('检查脚本，发送')
  await until(() => reads.length === 1 && a.compactThinking.get())
  await send({ kind: 'prompt', prompt: { id: 'ap-q', generation: 1, form: 'approval', text: '运行检查', canApprove: true } })
  await until(() => jobs.length === 3 && a.listening.get())
  quiet()
  await until(() => jobs.length === 4)
  assert.equal(a.listening.get(), true)
  quiet()
  await until(() => a.listening.get() === false)
  assert.equal(a.source.get(), '眼镜麦克风')

  // 3) 新审批到达 -> 超过 approvalCommandMs 自动硬关麦
  await send({ kind: 'prompt', prompt: { id: 'ap-t', generation: 2, form: 'approval', text: '再次检查', canApprove: true } })
  await until(() => a.listening.get() === true)
  await wait(460)
  assert.equal(a.listening.get(), false, '审批语音超过硬上限应自动关麦')
  await a.respond('deny')

  // 4) 答完恢复听写，无草稿时仅 1 次静默立刻快停关麦
  await send({ kind: 'done', text: '检查通过。' })
  await until(() => a.primaryLabel.get() === '暂停' && a.listening.get())
  quiet()
  await until(() => a.primaryLabel.get() === '继续' && !a.listening.get())
  assert.equal(a.status.get(), '已完成 · 已关麦')

  // 5) 局域网 WSS 闲置超时与退出主动 close socket
  const fp = 'd'.repeat(64)
  let wsCloses = 0
  mock.wsConnect = async (opts, { emitMessage }) => ({
    async send(raw) {
      const msg = JSON.parse(raw)
      if (msg.path === '/device') emitMessage(JSON.stringify({ rid: msg.rid, status: 200, data: { token: 'c'.repeat(64) } }))
      else emitMessage(JSON.stringify({ rid: msg.rid, status: 200, data: { ok: true } }))
    },
    async close() { wsCloses++ }
  })
  t.after(() => { mock.wsConnect = null })
  a.openConnections()
  a.selectMode('lan')
  a.hostInput.set('192.168.1.10:8788')
  a.fingerprintInput.set(fp)
  await a.connectFromInput()
  assert.equal(a.connected.get(), true)
  a.primary() // 暂停进入闲置计时
  await wait(380)
  assert.equal(wsCloses, 1, '暂停闲置满 idleDisconnectMs 应主动断开局域网 WSS')
  await a.connectFromInput() // 再次连上局域网 WSS
  a.exit()
  await wait(40)
  assert.ok(wsCloses >= 2, '退出会话应立即断开局域网 WSS')
})

test('移除旧 powerMode 配置：启动自动忽略并清理旧键，5 个独立开关默认全开并可独立持久化恢复', async t => {
  const { a, jobs } = await setup(t)
  await until(() => jobs.length === 1)
  assert.equal(a.autoListen.get(), true)
  assert.equal(a.commandWindow.get(), true)
  assert.equal(a.voiceApproval.get(), true)
  assert.equal(a.glassesPreview.get(), true)
  assert.equal(a.glassesStream.get(), true)

  // 预置旧版 powerMode='ultra'：重启加载时应直接忽略并清理，保持 5 个开关默认全开且连接自动开麦
  mock.data.set('powerMode', 'ultra')
  mock.data.delete('glassesSwitches')
  const jobsBeforeClean = jobs.length
  const clean = new Assistant()
  t.after(() => clean.exit())
  await clean.open(true)
  assert.equal(mock.data.has('powerMode'), false, '启动时应清理废弃的 powerMode 键')
  assert.equal(clean.autoListen.get(), true)
  assert.equal(clean.commandWindow.get(), true)
  assert.equal(clean.voiceApproval.get(), true)
  assert.equal(clean.glassesPreview.get(), true)
  assert.equal(clean.glassesStream.get(), true)
  await until(() => jobs.length === jobsBeforeClean + 1)

  // 仅关闭其中两个开关，验证持久化与新实例恢复
  clean.setAutoListen(false)
  clean.setGlassesStream(false)
  assert.deepEqual(mock.data.get('glassesSwitches'), {
    version: 1,
    autoListen: false,
    commandWindow: true,
    voiceApproval: true,
    glassesPreview: true,
    glassesStream: false
  })

  const jobsBeforeReload = jobs.length
  const restored = new Assistant()
  t.after(() => restored.exit())
  await restored.open(true)
  assert.equal(restored.autoListen.get(), false)
  assert.equal(restored.commandWindow.get(), true)
  assert.equal(restored.voiceApproval.get(), true)
  assert.equal(restored.glassesPreview.get(), true)
  assert.equal(restored.glassesStream.get(), false)
  assert.equal(restored.connected.get(), true)
  assert.equal(restored.primaryLabel.get(), '继续', '关闭自动开麦时连接后不应自动开麦')
  assert.equal(restored.listening.get(), false)
  assert.equal(jobs.length, jobsBeforeReload)
})

test('5 个独立开关互不干扰、支持运行中即时生效且不影响固定自动变暗规则', async t => {
  const { a, jobs, finish, interim, reads, send } = await setup(t, {
    visible: false,
    timing: { thinkingMinDimMs: 120, previewThrottleMs: 0, streamMinGapMs: 0, streamMaxWaitMs: 40 }
  })

  // 1) 仅关闭 autoListen：不可见等待态切回可见不自动开麦（且不卡死在等眼镜态），答完不自动开麦，但其余 4 个开关仍正常生效
  a.setAutoListen(false)
  a.visibility(true)
  assert.equal(a.primaryLabel.get(), '继续', '关闭自动开麦后亮屏应进入可手动操作的暂停态')
  assert.equal(a.listening.get(), false)
  assert.equal(jobs.length, 0)

  a.primary()
  await until(() => jobs.length === 1)
  interim('预览仍上镜')
  assert.equal(a.hud.get(), '预览仍上镜', '仅关 autoListen 不应影响说话预览上镜')

  finish('独立开关测试一，发送')
  await until(() => reads.length === 1 && a.compactThinking.get())
  await send({ kind: 'delta', seq: 1, text: '流式照常上镜。' })
  assert.equal(a.hud.get(), '流式照常上镜。', '仅关 autoListen 不应影响流式回复上镜')

  const jobsBeforeAp1 = jobs.length
  await send({ kind: 'prompt', prompt: { id: 'ind-ap1', generation: 1, form: 'approval', text: '审批一', canApprove: true } })
  await until(() => jobs.length === jobsBeforeAp1 + 1 && a.listening.get(), '仅关 autoListen 不应影响语音审批监听')
  await a.respond('deny')
  await send({ kind: 'done', text: '流式照常上镜。' })
  await until(() => a.primaryLabel.get() === '继续' && !a.listening.get())

  // 2) 仅关闭 commandWindow：运行中立即关闭暂停口令窗口，且后续语音暂停直接关麦，但语音审批仍正常开启
  const startNextJob = async trigger => {
    const before = jobs.length
    await trigger()
    await until(() => jobs.length === before + 1)
  }
  a.setAutoListen(true)
  await startNextJob(() => a.primary())
  await startNextJob(() => finish('暂停'))
  assert.equal(a.listening.get(), true)
  a.setCommandWindow(false)
  assert.equal(a.listening.get(), false, '关闭暂停/断线口令窗口应立即停止当前口令监听')

  await startNextJob(() => a.primary())
  const jobsBeforePauseOff = jobs.length
  finish('暂停')
  await until(() => a.primaryLabel.get() === '继续' && !a.listening.get())
  assert.equal(jobs.length, jobsBeforePauseOff, '关闭 commandWindow 后语音暂停不得再开仅口令麦')

  await startNextJob(() => a.primary())
  const reads2 = reads.length
  finish('独立开关测试二，发送')
  await until(() => reads.length > reads2 && a.compactThinking.get())
  await startNextJob(() => send({ kind: 'prompt', prompt: { id: 'ind-ap2', generation: 1, form: 'approval', text: '审批二', canApprove: true } }))
  assert.equal(a.listening.get(), true, '关闭 commandWindow 不得影响语音审批')

  // 3) 仅关闭 voiceApproval：运行中立即关闭审批麦并更新镜上提示，重新开启立即恢复审批麦，再关闭后交手机处理
  a.setCommandWindow(true)
  a.setVoiceApproval(false)
  assert.equal(a.listening.get(), false, '关闭 voiceApproval 应立即关闭当前审批麦')
  assert.equal(a.hudTitle.get(), '审批 · 手机处理')
  await startNextJob(() => a.setVoiceApproval(true))
  assert.equal(a.listening.get(), true, '审批中重新开启 voiceApproval 应立即激活审批语音')
  a.setVoiceApproval(false)
  assert.equal(a.listening.get(), false)
  await a.respond('deny')
  await startNextJob(() => send({ kind: 'done', text: '第二轮完成。' }))
  assert.equal(a.primaryLabel.get(), '暂停')

  // 确认关闭 voiceApproval 不影响暂停口令窗口
  await startNextJob(() => finish('暂停'))
  assert.equal(a.listening.get(), true, '关闭 voiceApproval 不应影响暂停口令窗口')
  a.setCommandWindow(false)

  // 4) 仅关闭 glassesPreview：interim 只更手机 draft 不刷眼镜，同时验证关闭 glassesStream 时完稿才上镜、思考仍按固定默认规则降亮
  a.exit()
  a.setAutoListen(true)
  a.setGlassesPreview(false)
  a.setGlassesStream(true)
  await startNextJob(() => a.primary())
  const hudBeforePreviewOff = a.hud.get()
  interim('仅更新手机草稿')
  assert.equal(a.draft.get(), '仅更新手机草稿')
  assert.equal(a.hud.get(), hudBeforePreviewOff, '关闭 glassesPreview 不应向眼镜推送临时识别预览')

  const reads3 = reads.length
  finish('独立开关测试三，发送')
  await until(() => reads.length > reads3 && a.compactThinking.get())
  await send({ kind: 'delta', seq: 1, text: '关闭预览时流式仍上镜。' })
  assert.equal(a.hud.get(), '关闭预览时流式仍上镜。', '关闭 glassesPreview 不应影响流式回复上镜')
  await startNextJob(() => send({ kind: 'done', text: '关闭预览时流式仍上镜。' }))
  assert.equal(a.primaryLabel.get(), '暂停')

  // 5) 仅关闭 glassesStream：预览恢复上镜；流式不刷镜但思考态仍沿用既有自动变暗（0.4 -> 0.3）；中途打开立即补刷，再次关闭完稿一次上镜
  a.exit()
  a.setGlassesPreview(true)
  a.setGlassesStream(false)
  await startNextJob(() => a.primary())
  interim('预览已恢复上镜')
  assert.equal(a.hud.get(), '预览已恢复上镜', '关闭 glassesStream 不应影响说话预览上镜')

  const reads4 = reads.length
  finish('独立开关测试四，发送')
  await until(() => reads.length > reads4 && a.compactThinking.get())
  assert.equal(a.glassesOpacity.get(), 0.4)
  await wait(160)
  assert.equal(a.glassesOpacity.get(), 0.3, '关闭全部可选项时自动变暗仍应按固定默认规则降至 0.3')

  await send({ kind: 'delta', seq: 1, text: '流式关闭期间仅手机更新。'.repeat(4) })
  assert.ok(a.answer.get().includes('流式关闭期间仅手机更新'))
  assert.equal(a.compactThinking.get(), true, '关闭 glassesStream 时流式期间不应刷新眼镜 HUD')

  // 运行中开启流式上镜 -> 立即补刷缓存正文
  a.setGlassesStream(true)
  assert.ok(a.hud.get().includes('流式关闭期间仅手机更新'), '中途开启 glassesStream 应立即刷新已收到的流式正文')
  a.setGlassesStream(false)
  const hudFrozen = a.hud.get()
  await send({ kind: 'delta', seq: 2, text: '追加段落。'.repeat(20) })
  assert.equal(a.hud.get(), hudFrozen, '再次关闭 glassesStream 后新流式增量不应刷镜')
  await send({ kind: 'done', text: '流式关闭最终完稿。' })
  await until(() => a.hud.get() === '流式关闭最终完稿。')
  assert.equal(a.glassesOpacity.get(), 1)
})

test('媒体冷启动失败或未绑定场景句柄时图片按钮仍可点击：自动重试、forTarget/importFiles 降级与明确错误提示', async t => {
  const { a, requests } = await setup(t, { visible: false })
  const prevForTarget = mock.mediaForTarget
  const prevImport = mock.filesImportFiles
  const prevCopy = mock.mediaCopy
  const prevUnlink = mock.filesUnlink
  const prevUpload = mock.uploadFile
  t.after(() => {
    mock.mediaForTarget = prevForTarget
    mock.filesImportFiles = prevImport
    mock.mediaCopy = prevCopy
    mock.filesUnlink = prevUnlink
    mock.uploadFile = prevUpload
  })

  // 1) 未调用 bindMedia 时图片按钮也应可点（不永久置灰）
  assert.equal(a.attachDisabled.get(), false, '连接就绪后即使尚未绑定媒体句柄，图片按钮也应可点击')

  // 2) 冷启动 capabilities 首次报错、点击选图时自动重试并恢复
  let capCalls = 0
  const flakyClient = {
    target: 'phone',
    capabilities: async () => {
      capCalls++
      if (capCalls === 1) throw Object.assign(new Error('not ready'), { code: 'UNAVAILABLE' })
      return { pickPhotos: true, takePhoto: true, preview: false, maxSelection: 4 }
    },
    pick: async () => [{ ref: 'media://p/retry1', kind: 'photo', mimeType: 'image/jpeg', sizeBytes: 100, width: 100, height: 100 }],
    takePhoto: async () => ({ ref: 'media://p/retrycam', kind: 'photo', mimeType: 'image/jpeg', sizeBytes: 120, width: 100, height: 100 }),
    close: async () => {}
  }
  a.bindMedia(flakyClient)
  await wait(15)
  assert.equal(capCalls, 1)
  assert.equal(a.attachDisabled.get(), false, 'capabilities 首次失败不应把图片按钮永久禁用')
  await a.pickPhotos()
  assert.equal(capCalls, 2, '点击选图应重新探测 capabilities')
  assert.equal(a.draftImages.get().length, 1)
  assert.equal(a.draftImages.get()[0].ref, 'media://p/retry1')
  a.removeDraftImage(a.draftImages.get()[0].id)

  // 3) 场景未提供 Env.scene.media 时懒降级 media.forTarget('phone')；若 media.pick 仍不支持则降级 files.importFiles（含无 media.copy 时的沙箱 path 发送与退出清理）
  a.unbindMedia(flakyClient)
  let closedFallback = 0
  mock.mediaForTarget = () => ({
    target: 'phone',
    capabilities: async () => ({ pickPhotos: false, takePhoto: false, preview: false, maxSelection: 4 }),
    pick: async () => { throw Object.assign(new Error('unsupported'), { code: 'UNSUPPORTED' }) },
    takePhoto: async () => { throw Object.assign(new Error('unsupported'), { code: 'UNSUPPORTED' }) },
    close: async () => { closedFallback++ }
  })
  const importOpts = []
  mock.filesImportFiles = async opts => {
    importOpts.push(opts)
    return [{ path: 'imports/fallback.jpg', name: 'fallback.png', sizeBytes: 256 }]
  }
  mock.mediaCopy = async () => { throw Object.assign(new Error('no media copy'), { code: 'UNSUPPORTED' }) }
  const unlinked = []
  mock.filesUnlink = async p => { unlinked.push(p) }
  const uploads = []
  mock.uploadFile = opts => {
    uploads.push(opts)
    return {
      done: Promise.resolve({ statusCode: 200, body: JSON.stringify({ id: 'b'.repeat(32), mime: 'image/jpeg', size: 256 }) }),
      cancel: async () => ({ cancelled: true })
    }
  }

  await a.pickPhotos()
  assert.equal(importOpts.length, 1)
  assert.equal(importOpts[0]?.image?.ops?.format, 'jpeg', 'importFiles 必须带 image.ops 才能突破 128 KiB 普通文件上限')
  assert.deepEqual(importOpts[0]?.image?.ops?.resize, { width: 1024, height: 1024, mode: 'fit' })
  assert.equal(a.draftImages.get().length, 1)
  assert.equal(a.draftImages.get()[0].path, 'imports/fallback.jpg')
  assert.equal(a.draftImages.get()[0].ref, undefined)
  assert.equal(a.sendDisabled.get(), false)
  a.sendText()
  await until(() => requests.some(r => r.path === '/turns'))
  assert.equal(uploads.length, 1)
  assert.equal(uploads[0].path, 'imports/fallback.jpg')
  assert.equal(uploads[0].ref, undefined)
  assert.equal(uploads[0].filename, undefined)
  assert.equal(a.questionImages.get()[0].fallbackPath, 'imports/fallback.jpg')

  // 4) 拍照不可用或所有选图途径均报错时给出可见错误提示（包含阶段与错误详情）而非仅显示 -1
  await a.takePhoto()
  assert.equal(a.mediaNotice.get(), '', '运行中不能点选图/拍照')
  a.exit()
  await until(() => a.closed.get())
  assert.ok(unlinked.includes('imports/fallback.jpg'), '退出会话应清理降级导入的临时图片文件')
  await a.open(false)
  await a.takePhoto()
  assert.ok(a.mediaNotice.get().includes('暂不支持拍照'), '宿主不支持拍照时应明确提示')
  mock.filesImportFiles = async () => { throw Object.assign(new Error('file exceeds limit'), { code: -1 }) }
  await a.pickPhotos()
  assert.ok(a.mediaNotice.get().includes('import:-1: file exceeds limit'), '全部选图途径失败时应透出阶段与错误详情')
  a.unbindMedia()
  assert.equal(closedFallback, 1, '场景卸载时应关闭懒创建的 media.forTarget 客户端')
})
