import { randomUUID } from 'node:crypto'
import timers from 'node:timers'
export { timers }
export const crypto = { randomUUID }
export const { Buffer, TextDecoder, AbortSignal, AbortController } = globalThis
export const mock = {
  data:new Map(),
  fsData:new Map(),
  fetch:async ()=>{throw new Error('missing mock')},
  wsConnect:null,
  scan:async ()=>null,
  clipboardText:null,
  clipboardWrite:async text=>{ mock.clipboardText = text },
  clipboardRead:async ()=>mock.clipboardText,
  uploadFile:()=>{throw new Error('missing uploadFile mock')},
  downloadFile:()=>{throw new Error('missing downloadFile mock')},
  mediaCopy:async source=>'media://test/copied/' + source,
  mediaRelease:async ()=>{},
  mediaForTarget:null,
  filesImportFiles:async ()=>[],
  filesCopy:async (src,dst)=>{ mock.fsData.set(dst, mock.fsData.get(src) ?? Buffer.from('mock-bytes')) },
  filesReadFile:async path=>mock.fsData.get(path) ?? Buffer.from('mock-bytes'),
  filesWriteFile:async (path,data)=>{ mock.fsData.set(path, Buffer.from(data)) },
  filesMkdir:async ()=>{},
  filesUnlink:async path=>{ mock.fsData.delete(path) },
  filesRm:async ()=>{},
  visible:true
}
export const fetch=(url,init)=>mock.fetch(url,init)
export const http={
  uploadFile:options=>mock.uploadFile(options),
  downloadFile:options=>mock.downloadFile(options)
}
export const scanner={
  capabilities:async()=>({available:true,formats:['qrCode']}),
  scan:options=>mock.scan(options)
}
export const clipboard={
  read:()=>mock.clipboardRead(),
  write:text=>mock.clipboardWrite(text)
}
export const media={
  copy:(source,options)=>mock.mediaCopy(source,options),
  release:ref=>mock.mediaRelease(ref),
  forTarget:target=>mock.mediaForTarget ? mock.mediaForTarget(target) : null
}
export const files={
  importFiles:opts=>mock.filesImportFiles(opts),
  copy:(src,dst,opts)=>mock.filesCopy(src,dst,opts),
  promises:{
    readFile:(path,opts)=>mock.filesReadFile(path,opts),
    writeFile:(path,data,opts)=>mock.filesWriteFile(path,data,opts),
    mkdir:(path,opts)=>mock.filesMkdir(path,opts),
    readdir:async()=>[],
    unlink:path=>mock.filesUnlink(path),
    rm:(path,options)=>mock.filesRm(path,options)
  }
}
export class WebSocketClient {
  static nextId = 1
  socketId = WebSocketClient.nextId++
  #state = 'idle'
  #msg = new Set()
  #err = new Set()
  #close = new Set()
  #handler = null
  get state() { return this.#state }
  onMessage(fn) { this.#msg.add(fn); return () => this.#msg.delete(fn) }
  onError(fn) { this.#err.add(fn); return () => this.#err.delete(fn) }
  onClose(fn) { this.#close.add(fn); return () => this.#close.delete(fn) }
  async connect(options) {
    if (!mock.wsConnect) {
      const err = new Error('missing wsConnect mock')
      err.code = 'NETWORK_ERROR'
      throw err
    }
    this.#state = 'connecting'
    const emitMessage = data => { for (const fn of this.#msg) fn(data) }
    const emitError = err => { for (const fn of this.#err) fn(err) }
    const emitClose = evt => {
      if (this.#state === 'closed') return
      this.#state = 'closed'
      for (const fn of this.#close) fn({ socketId: this.socketId, reason: 'remote', ...evt })
    }
    try {
      this.#handler = await mock.wsConnect(options, { emitMessage, emitError, emitClose })
      this.#state = 'open'
    } catch (err) {
      this.#state = 'closed'
      throw err
    }
  }
  async send(message) {
    if (this.#state !== 'open' || !this.#handler) {
      const err = new Error('not open')
      err.code = 'INVALID_STATE'
      throw err
    }
    await this.#handler.send(message)
  }
  async close(options) {
    if (this.#state === 'closed') return
    this.#state = 'closed'
    await this.#handler?.close?.(options)
    for (const fn of this.#close) fn({ socketId: this.socketId, reason: 'local' })
  }
}
export function state(value) {
  const handlers=new Set()
  return { get:()=>value,
    set(next){if(next!==value){value=next;for(const fn of handlers) fn(value)}},
    subscribe(fn){handlers.add(fn);return ()=>handlers.delete(fn)}
  }
}
export const storage={
  async get(key){return mock.data.get(key) ?? null},
  async set(key,value){mock.data.set(key,value)},
  async remove(key){mock.data.delete(key)}
}
export const speechRecognition={}
export const audioCapture={}
export const appContext={isSceneVisible(){return mock.visible}}
export const Env={scene:null}
export const Color={argb:v=>v}
export const phoneShell={async setPage(){}}
export const scrollController=()=>({scrollToEnd(){},scrollTo(){}})
export class InputEvent { constructor(type){this.type=type} }
export class KeyEvent extends InputEvent {
  constructor(code,key,modifiers,repeat=false){super('key');this.code=code;this.key=key;this.modifiers=modifiers;this.repeat=repeat}
}
export class TouchEvent extends InputEvent {
  constructor(phase,x=0,y=0){super('touch');this.phase=phase;this.x=x;this.y=y}
}
export class UIScene {
  container={registerSceneCleanup(){}}
  setFocusWrapEnabled(wrap){this.wrap=wrap}
  onCreate(){}
  onResize(){}
  onInputEvent(){}
}
function uiNode(kind,props,children){
  const node={kind,props,children:Array.isArray(children)?children:[],events:{},
    style(value){this.layout=value;return this},design(){return this},
    onClick(fn){this.click=fn;return this},onEvent(name,fn){this.events[name]=fn;return this},
    popup(p){this.popupProps=p;return this},alert(p){this.alertProps=p;return this}}
  return node
}
export const AsyncImage=(p,c)=>uiNode('AsyncImage',p,c)
export const Button=(p,c)=>uiNode('Button',p,c)
export const Column=(p,c)=>uiNode('Column',p,c)
export const Row=(p,c)=>uiNode('Row',p,c)
export const Scroll=(p,c)=>uiNode('Scroll',p,c)
export const Space=size=>uiNode('Space',size)
export const Stack=(p,c)=>uiNode('Stack',p,c)
export const Text=(p,c)=>uiNode('Text',p,c)
export const TextField=(p,c)=>uiNode('TextField',p,c)
export const Image=(p,c)=>uiNode('Image',p,c)
export function ForEach(list,build){
  const arr=list?.get ? list.get() : list
  return uiNode('ForEach',{items:arr},arr.map((item,i)=>build(item,i)))
}

// 每次普通请求交付一批，刻意不提供 http.stream。
export function replies() {
  const reads=[]
  let sent=0
  function read(options) {
    const {promise,resolve,reject}=Promise.withResolvers()
    const signal=options.signal
    const abort=()=>reject(signal.reason)
    signal.addEventListener('abort',abort,{once:true})
    reads.push({signal,after:JSON.parse(options.body).after,resolve,reject})
    return promise.finally(()=>signal.removeEventListener('abort',abort))
  }
  async function send(event) {
    for(let i=0;i<250&&!reads[sent];i++) await timers.promises.setTimeout(5)
    if (!reads[sent]) throw new Error('没有收到取回复请求')
    const r=reads[sent++]
    if (event instanceof Error) r.reject(event)
    else r.resolve(event instanceof Response ? event : Response.json([event]))
    await timers.promises.setImmediate()
  }
  return {read,reads,send}
}
