// 手动运行。真实 Hermes 做两次无工具问答，配对只在本次临时目录内生效。
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID, randomInt } from 'node:crypto'
import { pairing } from '../mac/access.mjs'
import { createBridge, parseStream } from '../mac/bridge.mjs'
import { getKey } from '../mac/hermes.mjs'

const dir = mkdtempSync(join(tmpdir(),'rayneo-smoke-'))
const access = pairing(dir)
const owner = 'local-test'
access.bind('local-test')
const bridge = createBridge({owner,access,key:getKey(),identify:async()=> 'local-test'})
const headers = {'Tailscale-User-Login':owner,'Content-Type':'application/json'}
const chat = randomUUID()
const word = '青竹' + randomInt(1000,10000)
await new Promise((resolve,reject)=>bridge.once('error',reject).listen(0,'127.0.0.1',resolve))
const endpoint = 'http://127.0.0.1:' + bridge.address().port
async function call(path,data,extra={}) {
  const r = await fetch(endpoint+path,{
    method:data?'POST':'GET', headers:{...headers,...extra},body:data?JSON.stringify(data):undefined,
    signal:AbortSignal.timeout(120000)
  })
  if (!r.ok) throw new Error('HTTP ' + r.status + ' ' + path.split('/')[1])
  return r
}

async function turn(text) {
  const request={chat,id:randomUUID(),text}
  const receipt = await (await call('/turns',request)).json()
  const second = await (await call('/turns',request)).json()
  assert.equal(receipt.id,second.id)
  const ticket = {'X-Rayneo-Ticket':receipt.ticket}
  const path = '/turns/' + receipt.id
  let deltas=0
  let completed=false
  try {
    const r=await call(path+'/events',null,ticket)
    for await (const e of parseStream(r.body)) {
      if (e.kind==='prompt' && e.prompt) throw new Error('意外的工具提示，停止测试')
      if (e.kind==='delta') deltas++
      if (e.kind==='done') {
        completed=true
        console.log({deduplicated:true,deltas,completed,expected:e.text.includes(word)})
        assert.ok(e.text.includes(word),'模型未返回约定的临时验证词')
      }
      if (['failed','stopped'].includes(e.kind)) throw new Error('Hermes ' + e.kind)
    }
    assert.ok(completed,'未收到终稿')
  } finally {
    if (!completed) await call(path+'/control',{action:'stop'},ticket).catch(()=>{})
  }
}
try {
  const {token}=await (await call('/device',{})).json()
  headers.Authorization='Bearer '+token
  await call('/ready')
  await turn('这是临时连通测试。不要调用工具、不要写入长期记忆，只回复这串文字：'+word)
  await turn('不要调用工具。只重复你刚才回答的两个汉字和四位数字。')
} finally {
  bridge.close()
  rmSync(dir,{recursive:true,force:true})
}
