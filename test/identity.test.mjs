import {test} from 'node:test'
import assert from 'node:assert/strict'
const owner='owner@example.invalid'
const ip='100.72.16.7'
const socket={remoteAddress:'127.0.0.1',localAddress:'127.0.0.1',localPort:8787,remotePort:34200}
const headers={'x-forwarded-proto':'https','x-forwarded-for':ip,'tailscale-user-login':owner}
const user={ID:33,LoginName:owner}
const phone={User:33,StableID:'key-a',Addresses:[ip+'/32'],Hostinfo:{OS:'android'}}

test('须由本机 Tailscale 系统扩展真实转发，连接端口精确匹配',async()=>{
  const {ownsSocket}=await import('../mac/identity.mjs')
  const text='io.tailscale.ip.123\n   tcp4 127.0.0.1:34200<->127.0.0.1:8787      Established\n'
  assert.ok(ownsSocket(socket,'123',text))
  assert.ok(!ownsSocket(socket,'12',text))
  assert.ok(!ownsSocket(socket,'123',text.replace(':34200',':34201')))
  assert.ok(!ownsSocket(socket,'123',text.replace('Established','Closed')))
})

test('同一代理连接换来源必须重新核对身份',async()=>{
  const {identifier}=await import('../mac/identity.mjs')
  const ids=identifier(owner,async()=>true,async addr=>({Node:{...phone,StableID:addr===ip?'one':'two',Addresses:[addr+'/32']},UserProfile:user}))
  assert.equal(await ids({socket,headers}),'one')
  assert.equal(await ids({socket,headers:{...headers,'x-forwarded-for':'100.72.16.8'}}),'two')
})

test('身份按来源查节点而不是按自报名称；拒绝回环直连、来源链、错误账号或已过期节点',async()=>{
  const {identifier}=await import('../mac/identity.mjs')
  const verify=(trusted=true,Node=phone,UserProfile=user,headersIn=headers)=>identifier(owner,async()=>trusted,async()=>({Node,UserProfile}))({socket,headers:headersIn})
  assert.equal(await verify(),'key-a')
  assert.equal(await verify(false),null)
  for(const patch of [{Expired:true},{User:55},{StableID:''},{Tags:['tag:server']},{Addresses:[]},{Hostinfo:{OS:'linux'}}])
    assert.equal(await verify(true,{...phone,...patch}),null)
  assert.equal(await verify(true,phone,{...user,LoginName:'other'}),null)
  for(const h of [{'x-forwarded-for':ip+', '+ip},{'x-forwarded-for':'localhost'},{'x-forwarded-proto':'http'},{'tailscale-funnel-request':'?1'}])
    assert.equal(await verify(true,phone,user,{...headers,...h}),null)
})
