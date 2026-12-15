import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { isIP } from 'node:net'

const run = promisify(execFile)
async function output(file,args) {
  const {stdout}=await run(file,args,{timeout:3500,maxBuffer:4*1024*1024,encoding:'utf8'})
  return stdout
}

// 只接受系统扩展持有的回环连接；不能仅凭 HTTP 请求头信任任意本机进程。
export function ownsSocket(socket,pid,text) {
  const tuple=`tcp4 127.0.0.1:${socket.remotePort}<->127.0.0.1:${socket.localPort}`
  let selected=false
  for(const line of text.split('\n')) {
    if (/^\S+\.\d+\s*$/.test(line)) selected=line.trim().endsWith('.'+pid)
    if(selected && line.trim().replace(/\s+/g,' ')===tuple+' Established') return true
  }
  return false
}

export async function fromServe(socket) {
  if(socket.localAddress!=='127.0.0.1'||socket.remoteAddress!=='127.0.0.1'||socket.localPort!==8787) return false
  const list=await output('/bin/ps',['-axo','uid=,pid=,comm='])
  const match=list.match(/^\s*0\s+(\d+)\s+\/Library\/SystemExtensions\/[0-9a-f-]+\/io\.tailscale\.ipn\.macsys\.network-extension\.systemextension\/Contents\/MacOS\/io\.tailscale\.ipn\.macsys\.network-extension\s*$/im)
  if(!match) return false
  const text=await output('/usr/bin/nettop',['-n','-m','tcp','-l','1','-x','-J','state','-p',match[1]])
  return !socket.destroyed && ownsSocket(socket,match[1],text)
}

export async function lookup(ip) {
  if(!isIP(ip)) throw new Error('无效的节点地址')
  return JSON.parse(await output('/usr/local/bin/tailscale',['whois','--json',ip]))
}

export function nodeId(owner,ip,{Node:n,UserProfile:u}) {
  const address=ip+(isIP(ip)===4?'/32':'/128')
  if(!n?.StableID || !u?.ID || u.LoginName!==owner || n.User!==u.ID || n.Hostinfo?.OS!=='android' ||
     n.Expired || n.Tags?.length || !n.Addresses?.includes(address)) return null
  return n.StableID
}

export function identifier(owner,check=fromServe,who=lookup) {
  const verified=new WeakSet()
  return async ({socket,headers:h})=>{
    const ip=h['x-forwarded-for']
    if(h['tailscale-user-login']!==owner || h['tailscale-funnel-request']!==undefined ||
       h['x-forwarded-proto']!=='https' || !isIP(ip)) return null
    if(!verified.has(socket)) {
      if(!await check(socket)) return null
      verified.add(socket)
    }
    // 代理可在同一回环连接上转发多部设备的请求，不缓存设备身份。
    const result=await who(ip)
    return socket.destroyed ? null : nodeId(owner,ip,result)
  }
}
