// 运行签名包内的真实入口和 UI 构建器。只替代 Host，不能证明光学显示或物理按键。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { runInNewContext } from 'node:vm'
import { execFileSync } from 'node:child_process'
import { setTimeout as wait } from 'node:timers/promises'
import * as host from './rapp.mjs'
import manifest from '../manifest.json' with {type:'json'}

const file = name => execFileSync('unzip',['-p',process.env.RAYNEO_TEST_RPK || 'build/rayneo-hermes.rpk',name],{encoding:'utf8'})
const get = x => x?.get ? x.get() : x

test('签名包入口、双端布局、按钮和绑定',async t=>{
  const packed=JSON.parse(file('manifest.json'))
  assert.equal(packed.version,manifest.version)
  assert.deepEqual(packed.networkHosts,manifest.networkHosts)
  assert.deepEqual(packed.permissions,['microphone','photos','camera'])
  const scenes={}, callbacks={}, calls=[]
  const uploads=[], downloads=[], previews=[], released=[]
  const frames=[]
  const moves=[]
  const renderCleanups=[]
  let session, visibility, parent, activeDeps=null, currentCleanups=null
  let transcript='测试打包，发送'
  let currentSceneEnv=null
  const phoneMedia={
    target:'phone',
    capabilities:async()=>({pickPhotos:true,takePhoto:true,preview:true,maxSelection:4}),
    pick:async()=>[{ref:'media://rpk/pick1',kind:'photo',mimeType:'image/jpeg',sizeBytes:320,width:640,height:480}],
    takePhoto:async()=>({ref:'media://rpk/cam1',kind:'photo',mimeType:'image/jpeg',sizeBytes:420,width:800,height:600}),
    preview:async ref=>{previews.push(ref)}
  }
  const {read,send:feed}=host.replies()
  function trackedState(initial) {
    const s=host.state(initial)
    return {
      get(){ activeDeps?.add(s); return s.get() },
      set(v){ s.set(v) },
      subscribe(fn){ return s.subscribe(fn) }
    }
  }
  function children(node,build) {
    if (!build) return
    const before=parent
    parent=node
    try { build() } finally { parent=before }
  }
  class UIScene {
    container={registerSceneCleanup(){}}
    setFocusWrapEnabled(wrap){this.wrap=wrap}
    onCreate(){}
    onResize(){}
    onInputEvent(){}
  }
  class InputEvent {
    constructor(type){this.type=type}
  }
  class KeyEvent extends InputEvent {
    constructor(code,key,modifiers,repeat=false){super('key');this.code=code;this.key=key;this.modifiers=modifiers;this.repeat=repeat}
  }
  class TouchEvent extends InputEvent {
    constructor(phase,x=0,y=0){super('touch');this.phase=phase;this.x=x;this.y=y}
  }
  const ui={
    UIScene,
    InputEvent,
    KeyEvent,
    TouchEvent,
    Env:{get scene(){return currentSceneEnv}},
    Color:{argb:v=>v},
    phoneShell:{async setPage(){}},
    scrollController:()=>({scrollToEnd:()=>moves.push('end'),scrollTo:y=>moves.push(y)}),
    ForEach(list,build){ get(list).forEach(build) },
    appContext:{
      async runScene(Scene,{on}){
        currentSceneEnv=on==='phone'?{target:'phone',media:phoneMedia}:{target:'glasses'}
        try { scenes[on]=new Scene(); scenes[on].onCreate() } finally { currentSceneEnv=null }
      },
      isSceneVisible:()=>true,
      onSceneVisibilityChanged(fn){visibility=fn}
    },
    withUIConfigure(component,args,style){
      const node=component(args[0])
      style(node)
      children(node,args[1])
      return node
    },
    observeConditional(select,branches){
      const owner=parent, parentCleanups=currentCleanups, subscribed=new Set()
      let branch=-1, roots=new Set(), childCleanups=[], anchor=frames.length
      const inBranch=f=>{ for(let p=f;p;p=p.parent) if(roots.has(p)) return true; return false }
      const mount=update=>{
        const deps=new Set(), prevDeps=activeDeps
        activeDeps=deps
        let next
        try { next=select() } finally { activeDeps=prevDeps }
        for (const dep of deps) if (!subscribed.has(dep)) {
          subscribed.add(dep)
          parentCleanups?.push(dep.subscribe(()=>mount(true)))
        }
        if (update && next===branch) return
        branch=next
        while (childCleanups.length) childCleanups.pop()()
        let insertAt=update ? frames.findIndex(inBranch) : frames.length
        if (insertAt<0) insertAt=Math.min(anchor,frames.length)
        for (let i=frames.length-1;i>=0;i--) if (inBranch(frames[i])) frames.splice(i,1)
        const before=frames.length, prevCleanups=currentCleanups
        childCleanups=[]
        currentCleanups=childCleanups
        try { children(owner,branches[branch]) } finally { currentCleanups=prevCleanups }
        const created=frames.splice(before)
        frames.splice(insertAt,0,...created)
        roots=new Set(created.filter(f=>f.parent===owner))
        anchor=insertAt
      }
      parentCleanups?.push(()=>{ while (childCleanups.length) childCleanups.pop()() })
      mount(false)
    }
  }
  for (const kind of ['Button','Text','TextField','Space','Column','Scroll','Row','Stack','Image','AsyncImage','Icon']) {
    ui[kind]=(props,builder)=>{
      const frame={kind,props,parent,events:{},
        onEvent(name,fn){this.events[name]=fn;return this},
        style(value){this.layout=value;return this},design(){return this},onClick(fn){this.click=fn;return this},
        popup(p){this.popupProps=p;if(get(p?.bind)&&typeof p.content==='function') children(this,p.content);return this},
        alert(p){this.alertProps=p;if(get(p?.bind)&&typeof p.content==='function') children(this,p.content);return this}}
      frames.push(frame)
      children(frame,builder)
      return frame
    }
  }
  const audioListeners={binary:[],ended:[]}
  const audioStarts=[]
  const glassesAudio={sourceId:'g24',channelId:'microphone.24h',kind:'glasses',label:'全天智记',provenance:'real',sampleRate:16000,channels:1,format:'pcm_s16le'}
  let audioEpoch=0, lastAudioPath=''
  Object.assign(host.audioCapture,{
    async capabilities(){return {available:true,provenance:'real',binaryFrames:true,sources:[glassesAudio]}},
    async sources(){return [glassesAudio]},
    async startRecording(opts){
      audioEpoch++
      lastAudioPath=opts.destination.directory+'/'+opts.destination.stem+'.wav'
      audioStarts.push(lastAudioPath)
      return {delivery:opts.delivery??'binary',deliveryFailed:false,streaming:true,mode:opts.mode,onSourceLoss:opts.onSourceLoss,epoch:audioEpoch,active:opts.sources,terminal:null,slotCount:1}
    },
    async stopRecording(){
      return {delivery:'binary',deliveryFailed:false,streaming:true,mode:'independent',onSourceLoss:'stopAll',epoch:audioEpoch,active:[glassesAudio],terminal:null,
        segments:[{path:lastAudioPath,sourceId:glassesAudio.sourceId,channelId:glassesAudio.channelId,format:'wav',sampleRate:16000,channels:1,epoch:audioEpoch,sampleCount:6400,bytes:12844,durationMicros:400000}]}
    },
    async cancelRecording(){return {delivery:'binary',deliveryFailed:false,streaming:true,mode:'independent',onSourceLoss:'stopAll',epoch:audioEpoch,active:[],terminal:null,cancelled:true}},
    async stopStream(){return {delivery:'binary',deliveryFailed:false,streaming:false,mode:null,onSourceLoss:null,epoch:audioEpoch,active:[],terminal:null}},
    onData(){return ()=>{}},
    onBinaryData(fn){audioListeners.binary.push(fn);return ()=>{const i=audioListeners.binary.indexOf(fn);if(i>=0)audioListeners.binary.splice(i,1)}},
    onSourceChanged(){return ()=>{}},
    onError(){return ()=>{}},
    onRecordingEnded(fn){audioListeners.ended.push(fn);return ()=>{const i=audioListeners.ended.indexOf(fn);if(i>=0)audioListeners.ended.splice(i,1)}}
  })
  let upSeq=0
  let sttText='直发语音草稿'
  host.mock.uploadFile=opts=>{
    uploads.push(opts)
    if (opts.url.endsWith('/audio/transcribe')) {
      return {
        done:Promise.resolve({statusCode:200,body:JSON.stringify({text:sttText})}),
        cancel:async()=>({cancelled:true})
      }
    }
    const id=String(++upSeq).padStart(32,'0')
    return {
      done:Promise.resolve({statusCode:200,body:JSON.stringify({id,mime:'image/jpeg',size:420})}),
      cancel:async()=>({cancelled:true})
    }
  }
  host.mock.downloadFile=opts=>{
    downloads.push(opts)
    return {
      done:Promise.resolve({statusCode:200,filePath:opts.path,size:200}),
      cancel:async()=>({cancelled:true})
    }
  }
  host.mock.mediaCopy=async path=>'media://rpk/copied/'+path
  host.mock.mediaRelease=async ref=>{released.push(ref)}
  host.mock.filesUnlink=async()=>{}
  host.mock.filesRm=async()=>{}
  host.mock.data.clear()
  host.mock.fsData.clear()
  const lanFp='a'.repeat(64)
  const lanWssCalls=[]
  host.mock.scan=async()=>({text:JSON.stringify({v:1,m:'lan',a:'192.168.1.10:8788',f:lanFp}),format:'qrCode'})
  host.mock.wsConnect=async(opts,{emitMessage})=>{
    lanWssCalls.push(opts)
    return {
      async send(raw){
        const msg=JSON.parse(raw)
        if(msg.path==='/device') emitMessage(JSON.stringify({rid:msg.rid,status:200,data:{token:'2'.repeat(64)}}))
        else if(msg.path==='/ready') emitMessage(JSON.stringify({rid:msg.rid,status:200,data:{ok:true}}))
      },
      async close(){}
    }
  }
  host.mock.fetch=async (url,opts)=>{
    const path=new URL(url).pathname
    if(path.endsWith('/updates')) return read(opts)
    calls.push({path,body:opts.body && JSON.parse(opts.body)})
    if(path==='/device') return calls.length===1 ? new Response('',{status:403}) : Response.json({token:'1'.repeat(64)})
    if(path==='/turns') return Response.json({id:'run_'+calls.length,ticket:'3'.repeat(64)})
    if(path.endsWith('/steer')) return Response.json({accepted:true})
    return Response.json({ok:true})
  }
  Object.assign(host.speechRecognition,{
    async capabilities(){return {available:true,sources:['glasses']}},
    async start(){session={source:'glasses',sessionId:crypto.randomUUID(),state:'recording'};return session},
    async finish(){return {...session,text:transcript}},
    async cancel(){}
  })
  for (const method of ['onState','onError','onResult']) {
    host.speechRecognition[method]=fn=>{callbacks[method]=fn;return ()=>delete callbacks[method]}
  }
  runInNewContext(file('main.js'),{rapp:{...host,...ui,state:trackedState},__appRuntimeMeta:{argv:[]}})
  const render = target=>{
    while (renderCleanups.length) renderCleanups.pop()()
    frames.length=0
    currentCleanups=renderCleanups
    try { scenes[target].buildContent() } finally { currentCleanups=null }
    return frames[0]
  }
  const find=label=>frames.find(f=>get(f.props?.label)===label || get(f.props?.str)===label)
  function click(label){
    let f=find(label)
    while (f && !f.click) f=f.parent
    assert.ok(f?.click && !get(f.props.disabled),'应可操作 '+label)
    f.click()
  }
  function clickGlassesKnob() {
    const trigger=frames.find(f=>f.kind==='Column' && get(f.layout?.focusable) && f.click)
    assert.ok(trigger,'按钮隐藏时外层容器应支持单击旋钮唤出指令面板')
    trigger.click()
  }
  function checkGlassesHidden(expectedPage='') {
    assert.equal(frames.filter(f=>f.kind==='Button').length,0,'默认镜上应隐藏全部按钮')
    const focusables=frames.filter(f=>get(f.layout?.focusable))
    assert.equal(focusables.length,1,'隐藏态仅外层容器可聚焦以响应单击旋钮')
    assert.equal(focusables[0].kind,'Column')
    assert.equal(focusables[0].layout.backgroundColor?.normal,0)
    assert.equal(focusables[0].layout.backgroundColor?.focused,0)
    if (expectedPage !== null) {
      checkGlassesHeader(expectedPage)
      const body=frames.find(f=>f.kind==='Text' && get(f.props?.maxLines)===6)
      assert.ok(body,'正文区域应支持最多6行')
      assert.equal(get(body.layout.width),508)
      assert.equal(get(body.layout.height),176,'正文区域应占满顶栏外的全部安全区高度')
      assert.equal(get(body.layout.fontSize),18)
    }
  }
  function checkGlassesMenuOpen(expectedPage='') {
    const outer=frames.find(f=>f.kind==='Column' && f.click)
    assert.ok(outer)
    assert.equal(get(outer.layout.focusable),false,'展开底部选项时外层容器不应抢占焦点')
    const barScroll=frames.find(f=>f.kind==='Scroll' && f.props?.axis==='horizontal')
    assert.ok(barScroll,'底部选项按钮栏应支持左右滑动')
    assert.equal(get(barScroll.layout.width),508)
    assert.equal(get(barScroll.layout.height),36)
    assert.equal(typeof barScroll.events.scroll,'function','水平滚动应重置自动隐藏计时')
    const isDescendant=(node,anc)=>{ for(let p=node?.parent;p;p=p.parent) if(p===anc) return true; return false }
    const btns=frames.filter(f=>f.kind==='Button')
    assert.ok(btns.length>0)
    for (const b of btns) assert.ok(isDescendant(b,barScroll),'所有选项按钮应位于底部横向滑动容器中')
    if (expectedPage === null) {
      const compactTexts=frames.filter(f=>f.kind==='Text' && get(f.props?.str))
      assert.equal(compactTexts.length,1,'极简思考态展开底部选项时应保留居中文字')
      assert.equal(get(compactTexts[0].parent.layout.height),164,'极简思考态高度应缩短按钮栏高度')
    } else {
      checkGlassesHeader(expectedPage)
      const body=frames.find(f=>f.kind==='Text' && get(f.props?.maxLines)===5)
      assert.ok(body,'展开底部选项时应保留正文并缩短显示行数避让按钮栏')
      assert.equal(get(body.layout.width),508)
      assert.equal(get(body.layout.height),136,'展开底部选项时正文高度应缩短40px以避让按钮栏')
      assert.equal(get(body.layout.fontSize),18)
    }
    checkGlassesFocus()
    return barScroll
  }
  const field = ()=>frames.find(f=>f.kind==='TextField')
  function checkGlassesFocus() {
    const token=scenes.glasses.designToken()
    assert.equal(token.colors.focusColor,0x44ff66,'焦点环应为亮绿色')
    assert.equal(token.colors.focusContainerColor,0,'焦点容器不应填充色')
    assert.equal(token.components.button.secondary.focusedContainerColor,0,'次按钮焦点不应填充色')
    assert.ok(token.components.button.radius>0,'按钮应有圆角')
    const btns=frames.filter(f=>f.kind==='Button')
    assert.ok(btns.length>0)
    for (const b of btns) {
      assert.equal(b.layout.backgroundColor?.normal,0,'未选中按钮应与黑底一致')
      assert.equal(b.layout.backgroundColor?.focused,0,'选中按钮无填充色，与黑底一致')
      assert.equal(b.layout.backgroundColor?.disabled,0,'禁用按钮应与黑底一致')
      assert.ok(b.layout.borderRadius>0,'按钮应有圆角以匹配亮绿圆角描边')
    }
  }
  function checkGlassesHeader(expectedPage='') {
    const topRow=frames.find(f=>f.kind==='Row')
    assert.ok(topRow)
    const rowChildren=frames.filter(f=>f.parent===topRow)
    const rowTexts=rowChildren.filter(f=>f.kind==='Text')
    assert.ok(rowTexts.length===2 || rowTexts.length===3,'顶栏仅包含标题、可选提示与页码')
    if (expectedPage) {
      assert.equal(get(rowTexts.at(-1).props.str),expectedPage)
      assert.equal(rowTexts.at(-1).props.align,'end')
    }
    const totalWidth=rowChildren.reduce((sum,n)=>sum+(n.kind==='Space'?get(n.props):get(n.layout?.width??0)),0)
    assert.equal(totalWidth,508,'顶栏总宽应匹配内容区')
  }
  function checkBubble(text) {
    const box=text.parent.layout
    assert.ok(box?.backgroundColor != null,'消息背景应由外层容器绘制')
    const p=box.padding
    assert.ok(p && p.left>=12 && p.right===p.left && p.top>=8 && p.bottom===p.top,
      '消息文字与背景四边应有内间距')
    assert.equal(text.layout.backgroundColor,undefined)
    if(box.width && text.layout.width) {
      assert.ok(get(text.layout.width)+p.left+p.right<=get(box.width))
    }
  }
  function checkHome(width,height) {
    scenes.phone.onResize({width,height})
    assert.equal(get(render('phone').layout.width),width)
    assert.ok(!find('配对'))
    assert.equal(field().props.imeAction,'send')
    const feed=frames.find(f=>f.kind==='Scroll')
    const composer=field().parent
    assert.equal(composer.parent,feed.parent)
    const blocks=frames.filter(f=>f.parent===feed.parent)
    assert.equal(blocks.at(-1),composer)
    assert.equal(blocks.reduce((sum,n)=>sum+get(n.layout?.height??0),0),height)
    assert.ok(get(feed.layout.height)>0)
    const attach=find('图片')
    assert.ok(attach,'底部输入栏应包含图片按钮')
    assert.equal(get(attach.layout.width)+8+get(field().layout.width)+8+get(find('发送').layout.width),get(composer.layout.width))
    for(const f of frames) if(f.layout?.width) assert.ok(get(f.layout.width)<=width)
  }
  await wait(10)
  assert.deepEqual(Object.keys(scenes),['phone','glasses'])
  assert.equal(scenes.glasses.wrap,false)
  // 首次启动停留连接页：IP 输入框、局域网/公网单选、扫码填入、已连接的列表，零越界且不误发请求
  for(const width of [320,375,760]){
    scenes.phone.onResize({width,height:720})
    assert.equal(get(render('phone').layout.width),width)
    for (const f of frames) if(f.layout?.width) assert.ok(get(f.layout.width)<=width)
  }
  assert.ok(!find('发送'))
  assert.ok(find('● 局域网') && find('○ 公网地址') && find('连接并绑定') && find('扫码填入') && find('还没部署本地中转服务？') && find('已连接的列表') && find('暂无已连接电脑'))
  assert.deepEqual(calls,[])

  // 0) 首次连接页「还没部署本地中转服务？」：复制仓库地址并提示用户打开，失败时支持展示地址与重试
  const repoUrl='https://github.com/KeepDreamHCQ/reyneo-io-plugin-hermes'
  const copied=[]
  host.mock.clipboardWrite=async text=>{ copied.push(text); host.mock.clipboardText=text }
  click('还没部署本地中转服务？')
  await wait(10)
  assert.deepEqual(copied,[repoUrl],'点击按钮应复制指定仓库地址到剪贴板')
  for (const width of [320,375,760]) {
    scenes.phone.onResize({width,height:720})
    render('phone')
    assert.ok(find('已复制项目地址') && find('请在浏览器中打开，查看中转服务部署说明') && find(repoUrl) && find('知道了'))
    for (const f of frames) if(f.layout?.width) assert.ok(get(f.layout.width)<=width,'部署地址弹窗不应超宽')
  }
  click('知道了')
  render('phone')
  assert.ok(!find('已复制项目地址'),'点击知道了应关闭部署地址弹窗')

  host.mock.clipboardWrite=async ()=>{ const e=new Error('denied'); e.code='PERMISSION_DENIED_BY_USER'; throw e }
  click('还没部署本地中转服务？')
  await wait(10)
  for (const width of [320,375,760]) {
    scenes.phone.onResize({width,height:720})
    render('phone')
    assert.ok(find('未能自动复制') && find(repoUrl) && find('重新复制') && find('知道了'))
    for (const f of frames) if(f.layout?.width) assert.ok(get(f.layout.width)<=width,'复制失败弹窗不应超宽')
  }
  host.mock.clipboardWrite=async text=>{ copied.push(text); host.mock.clipboardText=text }
  click('重新复制')
  await wait(10)
  assert.deepEqual(copied,[repoUrl,repoUrl],'点击重新复制应再次写入剪贴板')
  assert.ok(find('已复制项目地址') && !find('重新复制'),'重新复制成功后弹窗应切换为已复制状态')
  click('知道了')
  render('phone')
  assert.ok(!find('已复制项目地址'))

  // 1) 局域网扫码填入 + WSS 绑定，成功后进入聊天页并在顶栏提供「切换」
  click('扫码填入')
  await wait(10)
  render('phone')
  click('连接并绑定')
  await wait(15)
  assert.equal(lanWssCalls.length,1)
  assert.equal(lanWssCalls[0].url,'wss://192.168.1.10:8788/ws')
  assert.equal(lanWssCalls[0].certificateSha256,lanFp)
  render('phone')
  assert.ok(find('局域网') && find('切换'))

  // 2) 点「切换」回到连接页：可看到已保存的局域网地址及「返回」，切到「公网地址」绑定 Tailscale 域名
  click('切换')
  for(const width of [320,375,760]){
    scenes.phone.onResize({width,height:720})
    assert.equal(get(render('phone').layout.width),width)
    for (const f of frames) if(f.layout?.width) assert.ok(get(f.layout.width)<=width)
  }
  assert.ok(find('返回') && find('192.168.1.10') && find('局域网 · 已连接'))
  const fields=frames.filter(f=>f.kind==='TextField')
  fields[0].props.bind.set('')
  fields[1].props.bind.set('')
  click('○ 公网地址')
  render('phone')
  assert.ok(find('● 公网地址') && find('○ 局域网'))
  click('连接并绑定')
  await wait(15)
  assert.deepEqual(calls,[{path:'/device',body:{}}])
  click('连接并绑定')
  await wait(15)
  assert.deepEqual(calls.map(x=>x.path),['/device','/device','/ready'])
  for (const width of [320,375,760]) checkHome(width,720)
  assert.ok(find('公网') && find('切换'))
  assert.ok(!find('清空草稿'))
  const sendButton=find('发送')
  assert.equal(sendButton.kind,'Button')
  assert.equal(get(sendButton.props.disabled),true)
  const colors=sendButton.layout.backgroundColor
  assert.ok(Number.isInteger(colors?.disabled),'发送按钮需要明确可见的禁用背景')
  const gray=colors.disabled & 255
  assert.ok(gray>=128 && colors.disabled===gray*0x010101,'禁用背景应为可辨识的灰色')
  assert.equal(colors.normal,0x35e5aa)
  const draft=field().props.bind
  draft.set('   ')
  assert.equal(get(sendButton.props.disabled),true)
  field().events.submit()
  assert.ok(!calls.some(c=>c.path==='/turns'))
  draft.set('你好')
  assert.equal(get(sendButton.props.disabled),false)
  draft.set('')
  assert.equal(get(sendButton.props.disabled),true)
  callbacks.onResult({sessionId:session.sessionId,source:'glasses',segmentId:'1',text:'测试打包',revision:1,isFinal:false})
  render('phone')
  assert.ok(find('清空草稿').click)
  const canvas=render('glasses').layout
  assert.equal(canvas.width,540)
  assert.equal(canvas.height,220)
  assert.equal(canvas.backgroundColor,0)
  assert.ok(find('测试打包'))
  checkGlassesHidden('')
  callbacks.onState({...session,state:'completed'})
  await wait(15)
  assert.equal(calls.at(-1).body.text,'测试打包')
  const firstTurnId='run_'+calls.length
  // 语音问答思考时进入极简暗显态：居中 18px 暗绿「思考中…」，零按钮且默认关闭麦克风，单击旋钮恢复全亮并唤出指令面板。
  const thinkingRoot=render('glasses')
  const thinkingTexts=()=>frames.filter(f=>f.kind==='Text' && get(f.props?.str))
  assert.deepEqual(thinkingTexts().map(f=>get(f.props.str)),['思考中…'],'语音思考态仅渲染「思考中…」')
  assert.equal(thinkingTexts()[0].layout.fontSize,18,'思考中应使用低发光面积的 18px 字号')
  assert.equal(get(thinkingTexts()[0].layout.opacity),0.4,'思考态默认应降亮省电')
  assert.equal(thinkingTexts()[0].props.align,'center')
  assert.equal(thinkingTexts()[0].parent.props.align,'center')
  assert.equal(thinkingTexts()[0].parent.props.justify,'center')
  checkGlassesHidden(null)
  // 思考态下，返回键和重复键不打开面板；未知键仅恢复亮度；滑动旋钮或确认键直接唤出底部按钮栏且保留「思考中…」。
  scenes.glasses.onInputEvent(new KeyEvent(27,'Escape'))
  assert.equal(frames.filter(f=>f.kind==='Button').length,0,'返回键不应打开指令面板')
  scenes.glasses.onInputEvent(new KeyEvent(10,'Enter',undefined,true))
  assert.equal(frames.filter(f=>f.kind==='Button').length,0,'重复按键不应打开指令面板')
  scenes.glasses.onInputEvent(new KeyEvent(999))
  assert.equal(frames.filter(f=>f.kind==='Button').length,0,'未知键不应直接打开指令面板')
  assert.equal(get(thinkingTexts()[0].layout.opacity),1,'按键活动应立即恢复全亮')
  scenes.glasses.onInputEvent(new KeyEvent(20,'ArrowLeft'))
  assert.equal(frames[0],thinkingRoot,'同一已建树应随 menuOpen 动态展开底部按钮栏')
  assert.deepEqual(thinkingTexts().map(f=>get(f.props.str)),['思考中…'],'展开底部按钮时不应隐藏「思考中…」')
  assert.ok(find('停止') && find('插入对话') && find('显示界面') && find('结束') && find('返回'),'思考态底部按钮栏应展示已有指令与插入对话')
  checkGlassesMenuOpen(null)
  click('返回')
  assert.equal(frames.filter(f=>f.kind==='Button').length,0,'点击返回后应立即隐藏底部按钮栏')
  assert.deepEqual(thinkingTexts().map(f=>get(f.props.str)),['思考中…'],'关闭面板后回到思考中极简态')
  assert.equal(get(thinkingTexts()[0].parent.layout.height),204,'关闭按钮栏后思考态恢复全高')
  assert.equal(get(thinkingTexts()[0].layout.opacity),1,'刚关闭面板后宽限期内保持全亮')
  scenes.glasses.onInputEvent(new KeyEvent(10))
  assert.ok(find('停止') && find('显示界面'),'单击确认键也可打开底部按钮栏')
  checkGlassesMenuOpen(null)
  click('返回')
  assert.equal(frames.filter(f=>f.kind==='Button').length,0)
  // 手机输入框可直接继续发送消息，不打断原任务；思考期间默认关麦（不显示眼镜·仅口令）
  render('phone')
  assert.ok(!find('眼镜·仅口令'),'思考期省电关麦时手机端不应显示眼镜·仅口令')
  field().props.bind.set('手机直接补充')
  click('发送')
  for(let n=0;n<80 && !calls.some(c=>c.path===`/turns/${firstTurnId}/steer`);n++) await wait(5)
  assert.deepEqual(calls.find(c=>c.path===`/turns/${firstTurnId}/steer`).body,{text:'手机直接补充'})
  assert.ok(!calls.some(c=>c.path.endsWith('/control') && c.body?.action==='stop'),'续发不应触发 stop')
  assert.equal(calls.filter(c=>c.path==='/turns').length,1,'续发不应新建任务')
  // 思考阶段通过旋钮打开指令面板并执行「插入对话」：实时预览 + 跨句发送走同一任务 /steer，发完自动关麦退回思考中
  const thinkingRoot2=render('glasses')
  const knobBeforeSession=session.sessionId
  scenes.glasses.onInputEvent(new KeyEvent(10))
  assert.ok(find('插入对话'))
  click('插入对话')
  for(let n=0;n<80 && session.sessionId===knobBeforeSession;n++) await wait(5)
  assert.equal(frames[0],thinkingRoot2,'同一已建树应随 inserting 动态切出思考中')
  assert.ok(find('插入对话 · 正在聆听') && find('说出补充内容，最后说「发送」'))
  const insertSpeakSession=session.sessionId
  callbacks.onResult({sessionId:insertSpeakSession,source:'glasses',segmentId:'1',revision:1,text:'再加个',isFinal:false})
  for(let n=0;n<100 && !find('再加个');n++) await wait(10)
  assert.ok(find('再加个'),'插入对话期间镜上应实时预览')
  render('phone')
  assert.ok(find('眼镜·插入对话') && find('插入对话草稿') && find('再加个'))
  render('glasses')
  clickGlassesKnob()
  assert.ok(find('停止') && find('取消插入') && find('结束') && find('返回'))
  checkGlassesMenuOpen('')
  click('返回')
  transcript='再加个例子，发送'
  callbacks.onResult({sessionId:insertSpeakSession,source:'glasses',segmentId:'1',revision:2,text:'再加个例子，发送',isFinal:true})
  for(let n=0;n<80 && calls.filter(c=>c.path===`/turns/${firstTurnId}/steer`).length<2;n++) await wait(5)
  const steerCalls=calls.filter(c=>c.path===`/turns/${firstTurnId}/steer`)
  assert.deepEqual(steerCalls[1].body,{text:'再加个例子'})
  assert.ok(!calls.some(c=>c.path.endsWith('/control') && c.body?.action==='stop'),'续发不应触发 stop')
  assert.equal(calls.filter(c=>c.path==='/turns').length,1,'续发不应新建任务')
  await wait(15)
  assert.equal(session.sessionId,insertSpeakSession,'发完插入对话后应立即关麦，不再开启持续口令监听')
  assert.deepEqual(thinkingTexts().map(f=>get(f.props.str)),['思考中…'],'发完后自动退回思考中极简态')
  // 通过旋钮打开面板并选「显示界面」唤醒常规界面并隐藏面板（不重建 buildContent）。
  scenes.glasses.onInputEvent(new KeyEvent(10))
  assert.ok(find('停止') && find('插入对话') && find('显示界面') && find('结束'),'旋钮打开选项应显示指令面板')
  click('显示界面')
  assert.ok(!find('思考中…'),'点击「显示界面」后应恢复常规界面')
  assert.ok(find('测试打包'))
  assert.ok(!find('眼镜麦克风') && !find('眼镜·仅口令') && !find('眼镜·插入对话'),'镜上不应显示收音来源')
  assert.ok(!frames.some(f=>f.kind==='Text' && get(f.props?.str)==='Hermes'),'镜上不应显示无意义的纯 Hermes 文字')
  checkGlassesHidden('')
  // 常规界面单击旋钮显示底部指令按钮（包含插入对话）且保留正文不隐藏，并校验焦点和样式。
  clickGlassesKnob()
  assert.ok(find('测试打包'),'展开底部按钮栏时正文信息必须保留')
  assert.ok(find('停止') && find('插入对话') && find('结束') && find('返回'))
  checkGlassesMenuOpen('')
  click('返回')
  checkGlassesHidden('')
  const preApprovalSession=session.sessionId
  await feed({kind:'prompt',prompt:{id:'p',generation:4,form:'approval',text:'待确认操作',canApprove:true}})
  for(let n=0;n<80 && session.sessionId===preApprovalSession;n++) await wait(5)
  assert.notEqual(session.sessionId,preApprovalSession,'语音轮次审批上镜应开启限时审批识别会话')
  render('glasses')
  assert.ok(find('待确认操作'))
  render('phone')
  assert.ok(find('待确认操作'))
  transcript='允许。'
  callbacks.onResult({sessionId:session.sessionId,source:'glasses',segmentId:'1',revision:1,text:'允许。',isFinal:true})
  for(let n=0;n<80 && !calls.at(-1)?.path?.endsWith('/control');n++) await wait(5)
  assert.deepEqual(calls.at(-1).body,{action:'once',id:'p',generation:4})
  await feed({kind:'prompt',prompt:{id:'p2',generation:5,form:'approval',text:'待拒绝操作',canApprove:true}})
  render('phone')
  assert.ok(find('待拒绝操作'))
  click('拒绝')
  await wait(10)
  assert.equal(calls.at(-1).body.action,'deny')
  const reply='甲'.repeat(150)+'乙'.repeat(150)+'丙'.repeat(25)
  await feed({kind:'done',text:reply})
  await wait(10)
  render('glasses')
  assert.ok(find('3 / 3') && find('丙'.repeat(25)))
  checkGlassesHidden('3 / 3')
  // 单击旋钮打开多页指令面板，校验翻页按钮边界，单击执行后自动隐藏指令面板。
  function checkHiddenPage(n) {
    const char='甲乙丙'[n-1]
    assert.ok(find(n+' / 3') && find(Array(n===3?1:6).fill(char.repeat(25)).join('\n')))
    checkGlassesHidden(n+' / 3')
  }
  function openAndCheckPageMenu(n) {
    clickGlassesKnob()
    const char='甲乙丙'[n-1]
    assert.ok(find(Array(n===3?1:6).fill(char.repeat(25)).join('\n')),'展开底部按钮时多页正文内容不应被隐藏')
    checkGlassesMenuOpen(n+' / 3')
    assert.ok(find('暂停') && find('结束') && find('上一页') && find('下一页') && find('返回'))
    const prevBtn=find('上一页'), nextBtn=find('下一页')
    assert.equal(get(prevBtn.props.disabled),n===1,'首页上一页应禁用')
    assert.equal(get(nextBtn.props.disabled),n===3,'末页下一页应禁用')
    assert.equal(get(prevBtn.layout.focusable),n>1,'表冠可聚焦状态')
    assert.equal(get(nextBtn.layout.focusable),n<3,'表冠可聚焦状态')
  }
  openAndCheckPageMenu(3)
  click('上一页')
  checkHiddenPage(2)
  openAndCheckPageMenu(2)
  click('上一页')
  checkHiddenPage(1)
  openAndCheckPageMenu(1)
  find('上一页').click()
  assert.ok(find('上一页'),'点击禁用按钮不应关闭面板')
  click('下一页')
  checkHiddenPage(2)
  openAndCheckPageMenu(2)
  click('下一页')
  checkHiddenPage(3)
  openAndCheckPageMenu(3)
  find('下一页').click()
  assert.ok(find('下一页'),'点击禁用按钮不应关闭面板')
  click('上一页')
  checkHiddenPage(2)

  // 模拟主机发出分段终稿，真实包读取整句后应就地执行；语音指令可直接操作，也可在面板打开时操作并隐藏面板。
  async function say(text) {
    transcript=text
    const id=session.sessionId
    callbacks.onResult({sessionId:id,source:'glasses',segmentId:'1',revision:1,text,isFinal:true})
    for(let n=0;n<80 && id===session.sessionId;n++) await wait(5)
    assert.notEqual(session.sessionId,id,'应开始下一次识别：'+text)
    render('glasses')
  }
  await say('上一页。')
  checkHiddenPage(1)
  await say('打开选项')
  assert.ok(find('暂停') && find('下一页') && find('结束'))
  checkGlassesMenuOpen('1 / 3')
  await say('暂停')
  assert.equal(frames.filter(f=>f.kind==='Button').length,0,'语音执行暂停后应隐藏指令面板')
  assert.ok(find('说「继续」恢复') && !find('眼镜·仅口令'),'镜上暂停不显示收音来源')
  render('phone')
  assert.ok(find('眼镜·仅口令'),'手机端保留收音来源')
  render('glasses')
  await say('下一页')
  checkHiddenPage(2)
  await say('继续')
  checkHiddenPage(2)
  assert.equal(calls.filter(c=>c.path==='/turns').length,1)

  // 真正打包后的按钮与键盘提交共用入口，两端绑定同一次回复。
  checkHome(320,320)
  const typed=field()
  typed.props.bind.set('手机问题')
  click('发送')
  typed.events.submit()
  await wait(10)
  assert.equal(typed.props.bind.get(),'')
  const posts=()=>calls.filter(c=>c.path==='/turns')
  assert.deepEqual(posts().map(c=>c.body.text),['测试打包','手机问题'])
  assert.equal(posts()[0].body.chat,posts()[1].body.chat)
  checkHome(320,320)
  const preview=()=>frames.find(f=>f.props?.maxLines===3)
  const handle=()=>find('聊天记录').parent
  assert.ok(get(preview().props.str).includes('测试打包'))
  assert.ok(find('手机问题'))
  checkBubble(find('手机问题'))
  checkBubble(preview())
  assert.ok(!find(reply))
  assert.ok(get(find('发送').props.disabled))
  // 同一棵已建镜上树：思考中 -> activity 兜底 -> interim 阶段简报（不被后续 activity 冲掉）-> 真实正文恢复完整视图。
  const progressRoot=render('glasses')
  const progressTexts=()=>frames.filter(f=>f.kind==='Text' && get(f.props?.str)).map(f=>get(f.props.str))
  assert.deepEqual(progressTexts(),['思考中…'])
  checkGlassesHidden(null)
  await feed({kind:'activity',text:'正在检索资料',seq:1})
  assert.equal(frames[0],progressRoot,'同一已建树应随 activity 更新居中阶段')
  assert.deepEqual(progressTexts(),['正在检索资料'])
  checkGlassesHidden(null)
  const longPhase='正在比对多个模块的运行日志并汇总异常原因与影响范围'
  await feed({kind:'interim',text:longPhase,alreadyStreamed:false,seq:2})
  assert.equal(frames[0],progressRoot,'同一已建树应随 interim 更新居中简短阶段')
  const briefPhase=progressTexts()[0]
  assert.ok(briefPhase && briefPhase.length < longPhase.length && briefPhase.endsWith('…'))
  checkGlassesHidden(null)
  await feed({kind:'activity',text:'正在读取文件',seq:3})
  assert.deepEqual(progressTexts(),[briefPhase],'activity 不得冲掉有效 interim')
  await feed({kind:'delta',seq:4,text:'收到文字。'})
  assert.equal(frames[0],progressRoot,'真实正文到达后同一已建树应恢复完整 HUD 视图')
  assert.ok(find('收到文字。'))
  checkGlassesHidden('')
  render('phone')
  assert.ok(find('收到文字。'))
  assert.ok(!find(longPhase),'真实正文到达后手机应隐藏阶段进度')
  checkBubble(find('收到文字。'))
  render('glasses')
  assert.ok(find('收到文字。'))
  const final='送达眼镜。\n第二行\n第三行\n第四行\n第五行\n第六行'
  await feed({kind:'done',text:final})
  await wait(10)
  for (const target of ['phone','glasses']) {
    render(target)
    assert.ok(find(final))
  }

  // 从未连接眼镜的手机上用输入法发下一问。补充信息不应误发为新问题。
  visibility({target:'glasses',visible:false})
  render('phone')
  assert.ok(find('继续'))
  field().props.bind.set('下一问')
  field().events.submit()
  await wait(10)
  assert.equal(posts().at(-1).body.text,'下一问')
  field().props.bind.set('下一条草稿')
  const phonePhase='正在核对发布参数与依赖清单'
  await feed({kind:'interim',text:phonePhase,alreadyStreamed:false,seq:1})
  render('phone')
  assert.ok(find(phonePhase),'手机应独立展示完整阶段进度')
  await feed({kind:'prompt',prompt:{id:'q',generation:5,form:'clarify',text:'用什么语言？'}})
  render('phone')
  assert.ok(!find(phonePhase),'澄清提示应优先于阶段进度')
  assert.equal(field().props.placeholder,'补充回答')
  assert.equal(frames.filter(f=>f.kind==='TextField').length,1)
  field().props.bind.set('中文')
  field().events.submit()
  await wait(10)
  assert.equal(calls.at(-1).body.action,'clarify')
  assert.equal(calls.at(-1).body.answer,'中文')
  assert.equal(posts().length,3)
  await feed({kind:'done',text:'中文回复'})
  await wait(10)
  for (const width of [320,375,760]) checkHome(width,360)
  assert.equal(field().props.bind.get(),'下一条草稿')
  assert.ok(find('中文回复'))
  assert.ok(get(preview().props.str).includes(final))
  assert.ok(!find('测试打包'))

  // 手势取消不展开，完成下拉后按时间显示全部消息，点按可收起。
  const drag=handle().events
  drag.panStart()
  drag.panUpdate({deltaY:40})
  drag.panCancel()
  drag.panEnd()
  render('phone')
  assert.ok(preview())
  drag.panStart()
  drag.panUpdate({deltaY:20})
  drag.panUpdate({deltaY:26})
  drag.panEnd()
  render('phone')
  assert.equal(moves.at(-1),0)
  assert.ok(!preview())
  const ordered=['测试打包',reply,'手机问题',final,'下一问','中文回复']
  assert.deepEqual(frames.map(f=>get(f.props?.str)).filter(s=>ordered.includes(s)),ordered)
  for(const width of [320,375,760]) {
    checkHome(width,360)
    for(const message of ordered) checkBubble(find(message))
  }
  click('收起 ↑')
  render('phone')
  assert.equal(moves.at(-1),'end')
  assert.ok(preview())
  click('下拉显示全部 ↓')
  render('phone')
  assert.ok(find(final))

  // 传图与接收图片：alert 选图/预览/移除、拍照纯图发送、接收图片渲染与预览、历史折叠与展开
  assert.equal(find('图片').popupProps,undefined,'图片按钮不应挂载易失效的 .popup 浮层')
  click('图片')
  for (const width of [320,375,760]) {
    scenes.phone.onResize({width,height:640})
    render('phone')
    assert.ok(find('相册选图') && find('拍照') && find('取消'),'点击图片按钮应以 alert 展示相册、拍照与取消')
    for(const f of frames) if(f.layout?.width) assert.ok(get(f.layout.width)<=width,'图片选择弹窗节点不应超宽')
  }
  click('取消')
  render('phone')
  assert.ok(!find('相册选图'),'点击取消应关闭图片选择弹窗')
  click('图片')
  render('phone')
  click('相册选图')
  await wait(10)
  for (const width of [320,375,760]) checkHome(width,420)
  const pickedImg=frames.find(f=>f.kind==='Image' && get(f.props?.ref)==='media://rpk/pick1')
  assert.ok(pickedImg,'选中图片后应在底栏上方显示缩略图')
  pickedImg.click()
  assert.deepEqual(previews,['media://rpk/pick1'])
  click('×')
  render('phone')
  assert.ok(!frames.some(f=>f.kind==='Image' && get(f.props?.ref)==='media://rpk/pick1'))
  assert.ok(released.includes('media://rpk/pick1'))

  click('图片')
  render('phone')
  click('拍照')
  await wait(10)
  render('phone')
  assert.equal(get(find('发送').props.disabled),false,'仅附带图片时可直接发送')
  click('发送')
  await wait(15)
  assert.equal(uploads.length,1)
  assert.equal(uploads[0].ref,'media://rpk/cam1')
  assert.deepEqual(posts().at(-1).body.images,['0'.repeat(31)+'1'])
  render('phone')
  assert.ok(frames.some(f=>f.kind==='Image' && get(f.props?.ref)==='media://rpk/cam1'),'消息列表应展示发出的图片')

  const rxMediaId='a'.repeat(32)
  await feed({kind:'done',text:'这是你要的图',images:[{id:rxMediaId,mime:'image/png',size:200,alt:'结果'}]})
  await wait(20)
  render('phone')
  assert.ok(find('这是你要的图'))
  assert.equal(downloads.length,1)
  assert.ok(downloads[0].url.endsWith('/media/'+rxMediaId))
  const rxImg=frames.find(f=>f.kind==='Image' && String(get(f.props?.ref)??'').startsWith('media://rpk/copied/'))
  assert.ok(rxImg,'消息列表应渲染接收到的图片')
  rxImg.click()
  assert.equal(previews.at(-1),get(rxImg.props.ref))

  field().props.bind.set('谢谢')
  click('发送')
  await wait(10)
  await feed({kind:'done',text:'不客气'})
  await wait(10)
  render('phone')
  assert.ok(get(preview().props.str).includes('[图片]'),'折叠预览应标注图片消息')
  click('下拉显示全部 ↓')
  render('phone')
  assert.ok(frames.some(f=>f.kind==='Image' && get(f.props?.ref)==='media://rpk/cam1'))
  assert.ok(frames.some(f=>f.kind==='Image' && String(get(f.props?.ref)??'').startsWith('media://rpk/copied/')))

  // 手机聊天页右上角设置按钮与设置面板：默认雷鸟转文字，管理已有语音指令（新增/删除/恢复默认），切换直发语音给 Hermes
  const settingsIcon=frames.find(f=>f.kind==='Icon' && f.props?.name==='settings')
  assert.ok(settingsIcon && settingsIcon.parent?.click,'手机聊天页右上角应有设置按钮')
  settingsIcon.parent.click()
  for (const width of [320,375,760]) {
    scenes.phone.onResize({width,height:640})
    render('phone')
    assert.ok(find('设置') && find('语音输入方式') && find('雷鸟转文字（默认）') && find('直接发送语音给 Hermes'))
    assert.ok(!find('眼镜省电模式') && !find('● 免提省电') && !find('○ 极致省电') && !find('○ 手机麦（省电）'))
    assert.ok(find('默认麦克风') && find('● 眼镜麦') && find('○ 手机麦'))
    assert.ok(find('眼镜交互开关') && find('自动开麦') && find('暂停/断线口令窗口') && find('语音审批「允许」') && find('说话预览上镜') && find('流式回复上镜'))
    assert.ok(find('语音指令') && find('新增') && find('暂停 / 暂停聆听') && find('结束 / 结束对话'))
    for(const f of frames) if(f.layout?.width) assert.ok(get(f.layout.width)<=width,'设置面板打开时节点不应超宽')
  }
  assert.equal(frames.filter(f=>f.kind==='Icon' && f.props?.name==='check').length,1,'默认应只勾选雷鸟转文字')
  const helpIcons = () => frames.filter(f=>f.kind==='Icon' && f.props?.name==='help')
  assert.equal(helpIcons().length,5,'每个独立开关后面都应有 ? 帮助图标')
  const countText = label => frames.filter(f=>f.kind==='Text' && get(f.props?.str)===label).length
  assert.equal(countText('已开'),5,'5 个独立开关默认应全部开启')
  assert.equal(countText('已关'),0)

  // 点击第 1 个与第 5 个开关的 ? 图标：弹出简短介绍且不误切换开关，关闭后返回设置面板
  helpIcons()[0].parent.click()
  for (const width of [320,375,760]) {
    scenes.phone.onResize({width,height:640})
    render('phone')
    assert.ok(find('自动开麦') && find('连接成功、亮屏或答完后自动开麦；关闭则需按旋钮说话。') && find('知道了'))
    for(const f of frames) if(f.layout?.width) assert.ok(get(f.layout.width)<=width,'开关说明弹窗节点不应超宽')
  }
  click('知道了')
  render('phone')
  assert.equal(countText('已开'),5,'点击 ? 图标不应误触发开关切换')
  helpIcons()[4].parent.click()
  render('phone')
  assert.ok(find('流式回复上镜') && find('回答时分批把新字刷上眼镜；关闭则等答完再一次显示。') && find('知道了'))
  click('知道了')
  render('phone')
  assert.equal(helpIcons().length,5,'关闭开关说明后应返回设置面板')
  const switchSpecs = [
    ['自动开麦', 'autoListen'],
    ['暂停/断线口令窗口', 'commandWindow'],
    ['语音审批「允许」', 'voiceApproval'],
    ['说话预览上镜', 'glassesPreview'],
    ['流式回复上镜', 'glassesStream']
  ]
  for (let i = 0; i < switchSpecs.length; i++) {
    const [label, key] = switchSpecs[i]
    click(label)
    render('phone')
    assert.equal(host.mock.data.get('glassesSwitches')?.[key], false, '关闭 ' + label + ' 应持久化')
    assert.equal(countText('已关'), i + 1)
    assert.equal(countText('已开'), switchSpecs.length - i - 1)
  }
  for (let i = 0; i < switchSpecs.length; i++) {
    const [label, key] = switchSpecs[i]
    click(label)
    render('phone')
    assert.equal(host.mock.data.get('glassesSwitches')?.[key], true, '重新开启 ' + label + ' 应持久化')
    assert.equal(countText('已开'), i + 1)
  }
  click('○ 手机麦')
  render('phone')
  assert.equal(host.mock.data.get('micPref'),'phone','切换默认麦克风应持久化')
  assert.ok(find('● 手机麦') && find('○ 眼镜麦'))
  click('○ 眼镜麦')
  render('phone')
  assert.equal(host.mock.data.get('micPref'),'glasses')

  // 点击「新增」弹出新增指令弹窗：空值校验 -> 填写触发词与发送内容 -> 保存并持久化
  click('新增')
  for (const width of [320,375,760]) {
    scenes.phone.onResize({width,height:640})
    render('phone')
    assert.ok(!find('语音输入方式') && find('新增指令') && find('触发词') && find('发送给 Hermes 的内容'))
    for(const f of frames) if(f.layout?.width) assert.ok(get(f.layout.width)<=width,'新增指令弹窗节点不应超宽')
  }
  click('保存')
  render('phone')
  assert.ok(find('请输入触发词'),'未填触发词应提示校验信息')
  const triggerField=frames.find(f=>f.kind==='TextField' && get(f.props?.placeholder)==='例如：新建会话')
  const contentField=frames.find(f=>f.kind==='TextField' && get(f.props?.placeholder)==='例如：/new')
  assert.ok(triggerField && contentField,'新增指令弹窗应包含触发词与发送内容两个输入框')
  triggerField.props.bind.set('新建会话')
  contentField.props.bind.set('/new')
  click('保存')
  render('phone')
  assert.ok(find('语音指令') && find('新建会话') && find('发送：/new'),'保存后应返回设置面板并展示新增指令')
  assert.equal(host.mock.data.get('voiceCommands')?.custom?.[0]?.trigger,'新建会话')
  assert.equal(host.mock.data.get('voiceCommands')?.custom?.[0]?.content,'/new')

  // 删除已有内置指令后出现「恢复默认」，点击「恢复默认」可恢复
  function deleteCommandRow(triggerText) {
    const label=find(triggerText)
    assert.ok(label,'应找到指令行 '+triggerText)
    const row=label.parent.parent
    const delBtn=frames.find(f=>f.parent===row && f.kind==='Button' && get(f.props?.label)==='删除')
    assert.ok(delBtn?.click,'指令行应包含删除按钮 '+triggerText)
    delBtn.click()
  }
  deleteCommandRow('暂停 / 暂停聆听')
  render('phone')
  assert.ok(!find('暂停 / 暂停聆听') && find('恢复默认'),'删除内置指令后应移除该行并显示恢复默认')
  click('恢复默认')
  render('phone')
  assert.ok(find('暂停 / 暂停聆听') && !find('恢复默认'),'点击恢复默认应恢复内置指令')

  click('直接发送语音给 Hermes')
  assert.equal(host.mock.data.get('voiceMode'),'hermes','切换语音输入方式应持久化')
  click('关闭')
  render('phone')
  assert.ok(!find('语音输入方式'),'点击关闭应隐藏设置面板')
  // 打开眼镜画面，在直发语音模式下模拟一次完整录音并校验眼镜端显示 Hermes 转换后的文字
  visibility({target:'glasses',visible:true})
  render('phone')
  click('继续')
  for(let n=0;n<80 && audioStarts.length===0;n++) await wait(5)
  assert.equal(audioStarts.length,1,'直发语音模式应启动 audioCapture 录音')
  const loud=new Uint8Array(640)
  const lv=new DataView(loud.buffer)
  for(let i=0;i<320;i++) lv.setInt16(i*2,i%2===0?6000:-6000,true)
  for(let i=0;i<10;i++) for(const fn of [...audioListeners.binary]) fn({sourceId:glassesAudio.sourceId,channelId:glassesAudio.channelId,epoch:audioEpoch,sequence:i,sampleOffset:i*320,timestampMicros:i*20000,sampleRate:16000,channels:1,bytes:loud})
  for(const fn of [...audioListeners.ended]) fn({reason:'manual',published:true,segments:[{path:lastAudioPath,sourceId:glassesAudio.sourceId,channelId:glassesAudio.channelId,format:'wav',sampleRate:16000,channels:1,epoch:audioEpoch,sampleCount:6400,bytes:12844,durationMicros:400000}]})
  for(let n=0;n<80 && !uploads.some(u=>u.url.endsWith('/audio/transcribe'));n++) await wait(5)
  assert.ok(uploads.some(u=>u.url.endsWith('/audio/transcribe') && u.path===lastAudioPath))
  await wait(15)
  render('glasses')
  assert.ok(find('直发语音草稿'),'直发语音模式下眼镜端应显示 Hermes 转换后的文字')
  // 切回默认模式并关闭，随后语音说「新建会话。」验证直接将 /new 发给 Hermes
  const prevAsrSession=session?.sessionId
  render('phone')
  frames.find(f=>f.kind==='Icon' && f.props?.name==='settings').parent.click()
  render('phone')
  click('雷鸟转文字（默认）')
  click('关闭')
  for(let n=0;n<80 && session?.sessionId===prevAsrSession;n++) await wait(5)
  assert.notEqual(session?.sessionId,prevAsrSession,'切回雷鸟转文字后应开启语音识别会话')
  const turnsBeforeCustom=posts().length
  transcript='新建会话。'
  callbacks.onResult({sessionId:session.sessionId,source:'glasses',segmentId:'1',revision:1,text:'新建会话。',isFinal:true})
  for(let n=0;n<80 && posts().length<=turnsBeforeCustom;n++) await wait(5)
  assert.equal(posts().at(-1).body.text,'/new','语音触发自定义指令应直接将 /new 发送给 Hermes')
  await feed({kind:'done',text:'已新建会话'})
  await wait(15)
  render('glasses')
  assert.ok(find('已新建会话'))
  // 再次打开设置面板删除刚新增的自定义指令并关闭
  render('phone')
  frames.find(f=>f.kind==='Icon' && f.props?.name==='settings').parent.click()
  render('phone')
  deleteCommandRow('新建会话')
  render('phone')
  assert.ok(!find('新建会话'),'删除自定义指令后列表应移除该行')
  click('关闭')

  click('结束')
  render('phone')
  assert.ok(!field() && !find('聊天记录'))
  assert.ok(released.includes('media://rpk/cam1'),'结束会话应释放已发图片句柄')
  assert.ok(released.some(r=>r.startsWith('media://rpk/copied/')),'结束会话应释放已收图片句柄')
  visibility({target:'glasses',visible:true})
  render('glasses')
  checkGlassesHidden('')
  assert.ok(find('对话已结束'))
  t.mock.timers.enable({apis:['setTimeout']})
  scenes.glasses.onInputEvent(new KeyEvent(19,'ArrowRight'))
  assert.ok(find('对话已结束') && find('重新开始') && find('返回'),'滑动旋钮应直接唤醒底部菜单并保留正文')
  const bottomScroll=checkGlassesMenuOpen('')
  t.mock.timers.tick(2000)
  assert.ok(find('重新开始'),'未满3秒不应隐藏指令面板')
  bottomScroll.events.scroll()
  t.mock.timers.tick(2000)
  assert.ok(find('重新开始'),'左右滑动按钮栏应续期3秒计时')
  scenes.glasses.onInputEvent(new KeyEvent(19,'ArrowRight'))
  t.mock.timers.tick(2000)
  assert.ok(find('重新开始'),'旋钮/按键操作应续期3秒计时')
  t.mock.timers.tick(1000)
  checkGlassesHidden('')
  t.mock.timers.reset()
})

test('重新打开签名包时：首帧即展示已连接列表，且不等眼镜场景即发起重连', async () => {
  const fp = 'b'.repeat(64)
  const token = 'c'.repeat(64)
  host.mock.data.clear()
  host.mock.data.set('connections', {
    version: 1,
    activeId: 'lan:192.168.1.10:8788',
    items: [{
      id: 'lan:192.168.1.10:8788',
      mode: 'lan',
      transport: 'wss',
      address: '192.168.1.10',
      host: '192.168.1.10',
      port: 8788,
      fingerprint: fp,
      token,
      lastConnectedAt: Date.now()
    }]
  })

  const scenes = {}
  const frames = []
  const renderCleanups = []
  let parent = null, activeDeps = null, currentCleanups = null
  let glassesVisible = false
  let releaseGlasses, releaseWsConfirm
  const glassesGate = new Promise(resolve => { releaseGlasses = resolve })
  const wsConfirmGate = new Promise(resolve => { releaseWsConfirm = resolve })
  const wsCalls = []

  // 模拟真实宿主中 observeConditional 仅追踪标量 State（非 ListState）的行为，验证 hasProfiles 可可靠刷新。
  function trackedState(initial) {
    const s = host.state(initial)
    const isList = Array.isArray(initial)
    return {
      get() { if (!isList) activeDeps?.add(s); return s.get() },
      set(v) { s.set(v) },
      subscribe(fn) { return s.subscribe(fn) }
    }
  }
  function children(node, build) {
    if (!build) return
    const before = parent
    parent = node
    try { build() } finally { parent = before }
  }
  class UIScene {
    container = { registerSceneCleanup() {} }
    setFocusWrapEnabled() {}
    onCreate() {}
    onResize() {}
    onInputEvent() {}
  }
  class InputEvent { constructor(type) { this.type = type } }
  class KeyEvent extends InputEvent {}
  class TouchEvent extends InputEvent {}
  const ui = {
    UIScene, InputEvent, KeyEvent, TouchEvent,
    Env: { scene: null },
    Color: { argb: v => v },
    phoneShell: { async setPage() {} },
    scrollController: () => ({ scrollToEnd() {}, scrollTo() {} }),
    ForEach(list, build) { get(list).forEach(build) },
    appContext: {
      async runScene(Scene, { on }) {
        if (on === 'glasses') {
          await glassesGate
          glassesVisible = true
        }
        scenes[on] = new Scene()
        scenes[on].onCreate()
      },
      isSceneVisible: target => target === 'glasses' ? glassesVisible : Boolean(scenes.phone),
      onSceneVisibilityChanged() { return () => {} }
    },
    withUIConfigure(component, args, style) {
      const node = component(args[0])
      style(node)
      children(node, args[1])
      return node
    },
    observeConditional(select, branches) {
      const owner = parent, parentCleanups = currentCleanups, subscribed = new Set()
      let branch = -1, roots = new Set(), childCleanups = [], anchor = frames.length
      const inBranch = f => { for (let p = f; p; p = p.parent) if (roots.has(p)) return true; return false }
      const mount = update => {
        const deps = new Set(), prevDeps = activeDeps
        activeDeps = deps
        let next
        try { next = select() } finally { activeDeps = prevDeps }
        for (const dep of deps) if (!subscribed.has(dep)) {
          subscribed.add(dep)
          parentCleanups?.push(dep.subscribe(() => mount(true)))
        }
        if (update && next === branch) return
        branch = next
        while (childCleanups.length) childCleanups.pop()()
        let insertAt = update ? frames.findIndex(inBranch) : frames.length
        if (insertAt < 0) insertAt = Math.min(anchor, frames.length)
        for (let i = frames.length - 1; i >= 0; i--) if (inBranch(frames[i])) frames.splice(i, 1)
        const before = frames.length, prevCleanups = currentCleanups
        childCleanups = []
        currentCleanups = childCleanups
        try { children(owner, branches[branch]) } finally { currentCleanups = prevCleanups }
        const created = frames.splice(before)
        frames.splice(insertAt, 0, ...created)
        roots = new Set(created.filter(f => f.parent === owner))
        anchor = insertAt
      }
      parentCleanups?.push(() => { while (childCleanups.length) childCleanups.pop()() })
      mount(false)
    }
  }
  for (const kind of ['Button','Text','TextField','Space','Column','Scroll','Row','Stack','Image','AsyncImage','Icon']) {
    ui[kind] = (props, builder) => {
      const frame = { kind, props, parent, events: {},
        onEvent(n, fn) { this.events[n] = fn; return this },
        style(v) { this.layout = v; return this }, design() { return this },
        onClick(fn) { this.click = fn; return this },
        popup() { return this }, alert() { return this } }
      frames.push(frame)
      children(frame, builder)
      return frame
    }
  }

  let asrStarts = 0
  Object.assign(host.speechRecognition, {
    async capabilities() { return { available: true, sources: ['glasses'] } },
    async start() { asrStarts++; return { source: 'glasses', sessionId: 's' + asrStarts, state: 'recording' } },
    async finish() { return { source: 'glasses', sessionId: 's' + asrStarts, state: 'completed', text: '' } },
    async cancel() {}
  })
  for (const method of ['onState', 'onError', 'onResult']) host.speechRecognition[method] = () => () => {}

  host.mock.wsConnect = async (opts, { emitMessage }) => {
    wsCalls.push(opts)
    await wsConfirmGate
    return {
      async send(raw) {
        const msg = JSON.parse(raw)
        if (msg.path === '/ready') emitMessage(JSON.stringify({ rid: msg.rid, status: 200, data: { ok: true } }))
      },
      async close() {}
    }
  }

  runInNewContext(file('main.js'), { rapp: { ...host, ...ui, state: trackedState }, __appRuntimeMeta: { argv: [] } })
  for (let i = 0; i < 40 && (!scenes.phone || wsCalls.length === 0); i++) await wait(5)

  assert.ok(scenes.phone, '手机场景应立即启动')
  assert.equal(scenes.glasses, undefined, '眼镜场景尚未完成时不应阻塞手机重连')
  assert.equal(wsCalls.length, 1, '不等眼镜场景就绪就应立即发起 WSS 重连（触发宿主弹窗）')
  assert.equal(wsCalls[0].url, 'wss://192.168.1.10:8788/ws')
  assert.equal(wsCalls[0].certificateSha256, fp)

  const renderPhone = () => {
    while (renderCleanups.length) renderCleanups.pop()()
    frames.length = 0
    currentCleanups = renderCleanups
    try { scenes.phone.buildContent() } finally { currentCleanups = null }
  }
  const find = label => frames.find(f => get(f.props?.label) === label || get(f.props?.str) === label)
  renderPhone()
  assert.ok(find('192.168.1.10'), '首帧已连接列表应立即显示已保存的 Mac')
  assert.ok(find('局域网 · 连接中…'), '自动重连过程中该设备应标示连接中')
  assert.ok(!find('暂无已连接电脑'), '已有连接记录时不得闪现暂无已连接电脑')

  // 用户在弹窗点确认 -> 立即进入聊天页；随后眼镜场景就绪 -> 自动恢复眼镜语音聆听
  releaseWsConfirm()
  for (let i = 0; i < 40; i++) {
    renderPhone()
    if (find('切换')) break
    await wait(5)
  }
  assert.ok(find('切换') && find('局域网'), '确认后应直接进入聊天页')
  assert.equal(asrStarts, 0, '眼镜尚未就绪时不应提前收音')

  releaseGlasses()
  for (let i = 0; i < 40 && asrStarts === 0; i++) await wait(5)
  assert.ok(scenes.glasses, '眼镜场景应在后台完成加载')
  assert.equal(asrStarts, 1, '眼镜场景就绪且可见后应自动恢复语音聆听')
  host.mock.wsConnect = null
})
