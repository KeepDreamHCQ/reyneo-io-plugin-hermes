import { existsSync, mkdirSync, readFileSync, renameSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { homedir } from 'node:os'
import { spawnSync } from 'node:child_process'
import { setTimeout as wait } from 'node:timers/promises'
import { connect as tlsConnect } from 'node:tls'
import manifest from '../manifest.json' with { type:'json' }
import { pairing, dataDir, writePrivate } from './access.mjs'
import { ensureHermes } from './hermes.mjs'
import { lookup, nodeId } from './identity.mjs'
import { certFingerprint, defaultLanPort, ensureLanCert, lanAddresses, tailscaleAddresses } from './lan-tls.mjs'
import { isLanEnabled } from './server.mjs'
import { createInterface } from 'node:readline/promises'

const placeholderDomain = 'your-mac.tailnet.ts.net'
const domain = (process.env.RAYNEO_TAILSCALE_DOMAIN || manifest.networkHosts?.[0] || '').trim().replace(/\.$/, '')
const local = 'http://127.0.0.1:8787'
const lanPort = Number(process.env.RAYNEO_LAN_PORT || defaultLanPort)
const server = fileURLToPath(new URL('./server.mjs',import.meta.url))
const label = 'com.suixin.hermes.bridge'
const agents = join(homedir(),'Library/LaunchAgents')
const file = join(agents,label+'.plist')
const ownerFile = join(dataDir,'owner.json')
const gui = 'gui/' + process.getuid()
const target = gui + '/' + label

function tailscale(...args) {
  const result = spawnSync('tailscale',[...args,'--json'],{encoding:'utf8',timeout:15000})
  if (result.status !== 0) throw new Error('请检查 Tailscale 是否正在运行且已登录')
  return JSON.parse(result.stdout)
}

function ownerLogin() {
  if (!domain || domain === placeholderDomain) {
    throw new Error('未在 manifest.json 的 networkHosts（或环境变量 RAYNEO_TAILSCALE_DOMAIN）中配置 Tailscale 域名')
  }
  const status = tailscale('status')
  const me = status.Self
  const owner = status.User?.[me?.UserID]?.LoginName
  if (status.BackendState !== 'Running' || !owner || me.DNSName.replace(/\.$/,'') !== domain) {
    throw new Error('Tailscale 账号或 Mac 域名与插件不匹配')
  }
  if (existsSync(ownerFile) && JSON.parse(readFileSync(ownerFile,'utf8')).owner !== owner) {
    throw new Error('Tailscale 已更换账号，停止绑定')
  }
  return owner
}

function hasRoute() {
  const s = tailscale('serve','status')
  if (Object.entries(s.AllowFunnel ?? {}).some(([name,on]) => name.endsWith(':443') && on)) {
    throw new Error('443 已开启公网 Funnel，拒绝接入')
  }
  const sites = Object.entries(s.Web ?? {}).filter(([name]) => name.endsWith(':443'))
  if (!s.TCP?.[443] && !sites.length) return false
  const handlers = sites[0]?.[1]?.Handlers ?? {}
  if (sites.length === 1 && sites[0][0] === domain+':443' && Object.keys(handlers).length === 1 &&
      handlers['/']?.Proxy?.replace(/\/$/,'') === local && s.TCP?.[443]?.HTTPS) return true
  throw new Error('Tailscale 443 已用于其他服务，原配置已保留')
}

function serve(...args) {
  const result = spawnSync('tailscale',['serve',...args],{stdio:'inherit'})
  if (result.status !== 0) throw new Error('私网 HTTPS 尚未完成配置，请完成 Tailscale 授权再启动')
}

function launch(...args) {
  return spawnSync('/bin/launchctl',args,{stdio:'ignore',timeout:15000}).status === 0
}
function escapeXml(value) {
  return value.replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;')
}

function agent(lanEnabled = false) {
  const envEntries = []
  if (lanEnabled) {
    envEntries.push(['RAYNEO_ENABLE_LAN', '1'])
    if (process.env.RAYNEO_LAN_PORT) envEntries.push(['RAYNEO_LAN_PORT', String(lanPort)])
    if (process.env.RAYNEO_WSS_LAN_ONLY === '1') envEntries.push(['RAYNEO_WSS_LAN_ONLY', '1'])
  }
  const envXml = envEntries.length
    ? '<key>EnvironmentVariables</key><dict>' +
      envEntries.map(([k, v]) => `<key>${escapeXml(k)}</key><string>${escapeXml(v)}</string>`).join('') +
      '</dict>\n'
    : ''
  return '<?xml version="1.0" encoding="UTF-8"?>\n' +
    '<plist version="1.0"><dict>\n' +
    '<key>Label</key><string>' + label + '</string>\n' +
    '<key>ProgramArguments</key><array><string>' + escapeXml(process.execPath) +
    '</string><string>' + escapeXml(server) + '</string></array>\n' +
    envXml +
    '<key>RunAtLoad</key><true/><key>KeepAlive</key><true/>\n' +
    '<key>ThrottleInterval</key><integer>10</integer>\n' +
    '<key>StandardErrorPath</key><string>' + escapeXml(join(dataDir,'error.log')) + '</string>\n' +
    '</dict></plist>\n'
}

function checkAgent() {
  const loaded = launch('print',target)
  if (existsSync(file) ? !readFileSync(file,'utf8').includes('<string>'+escapeXml(server)+'</string>') : loaded) {
    throw new Error('已有其他同名启动项，未覆盖')
  }
  return loaded
}

async function probeLanTls(port, expectedFingerprint) {
  return new Promise(resolve => {
    const socket = tlsConnect({ host: '127.0.0.1', port, rejectUnauthorized: false, timeout: 1000 })
    const done = ok => { socket.destroy(); resolve(ok) }
    socket.once('secureConnect', () => {
      try {
        const peer = socket.getPeerCertificate()
        if (!peer?.raw) return done(false)
        const pem = '-----BEGIN CERTIFICATE-----\n' + peer.raw.toString('base64').replace(/.{1,64}/g, '$&\n') + '-----END CERTIFICATE-----\n'
        done(certFingerprint(pem) === expectedFingerprint)
      } catch { done(false) }
    })
    socket.once('error', () => done(false))
    socket.once('timeout', () => done(false))
  })
}

async function renderQrLines(payload) {
  try {
    const { default: QRCode } = await import('qrcode')
    const { modules } = QRCode.create(payload, { errorCorrectionLevel: 'L' })
    const margin = 2
    const width = modules.size + margin * 2
    const cols = process.stdout.columns
    if (cols && cols < width) return []
    const dark = (x, y) => x >= 0 && y >= 0 && x < modules.size && y < modules.size && modules.get(y, x)
    const lines = []
    for (let y = -margin; y < modules.size + margin; y += 2) {
      let line = '\x1b[47m\x1b[30m'
      for (let x = -margin; x < modules.size + margin; x++) {
        line += [' ', '▄', '▀', '█'][(dark(x, y) ? 2 : 0) + (dark(x, y + 1) ? 1 : 0)]
      }
      lines.push(line + '\x1b[0m')
    }
    return lines
  } catch { return [] }
}

async function printConnectionInfo(fingerprint, hasTailscaleServe) {
  if (fingerprint) {
    const lans = lanAddresses()
    const tsIps = tailscaleAddresses()
    const primaryLan = lans[0]
    const qrAddress = primaryLan ? `${primaryLan}:${lanPort}` : tsIps[0] ? `${tsIps[0]}:${lanPort}` : ''
    const qrMode = primaryLan ? 'lan' : 'public'

    console.log('')
    console.log('=== 手机端直连信息（局域网 / Tailscale IP）===')
    if (lans.length) console.log('局域网地址  ' + lans.map(ip => `${ip}:${lanPort}`).join('  /  '))
    else console.log('局域网地址  未检测到私有局域网 IPv4（请检查 Wi-Fi / 有线网络）')
    if (tsIps.length) console.log('Tailscale IP  ' + tsIps.map(ip => `${ip}:${lanPort}`).join('  /  '))
    console.log('证书指纹    ' + fingerprint)
    if (qrAddress) {
      console.log('快捷粘贴    ' + `${qrAddress}#${fingerprint}`)
      const qrPayload = JSON.stringify({ v: 1, m: qrMode, a: qrAddress, f: fingerprint })
      const qrLines = await renderQrLines(qrPayload)
      if (qrLines.length) {
        console.log('')
        console.log('手机插件点「扫码填入」扫描下方二维码即可自动填好地址与指纹：')
        for (const line of qrLines) console.log(line)
      }
    }
  }
  if (hasTailscaleServe && domain) {
    console.log('')
    console.log('Tailscale 域名  ' + domain)
    console.log('私网安装包      https://' + domain + '/rayneo-hermes.rpk')
    console.log('使用 Tailscale 域名首次绑定或换机请双击「配对.command」。')
  }
}

async function start() {
  const lanEnabled = isLanEnabled(process.env)
  let owner = null
  let active = false
  let tsNotice = ''
  try {
    owner = ownerLogin()
    active = hasRoute()
  } catch (err) {
    tsNotice = err.message
  }
  if (!owner && !lanEnabled) {
    throw new Error((tsNotice || '未检测到可用的 Tailscale 登录状态') + '（默认仅启用 Tailscale 私网，如需局域网直连请设置 RAYNEO_ENABLE_LAN=1）')
  }
  const loaded = checkAgent()
  if (!loaded) {
    if (owner && spawnSync('/usr/sbin/lsof',['-nP','-iTCP:8787','-sTCP:LISTEN']).status !== 1) {
      throw new Error('本机 8787 端口不可用')
    }
    if (lanEnabled && spawnSync('/usr/sbin/lsof',['-nP',`-iTCP:${lanPort}`,'-sTCP:LISTEN']).status !== 1) {
      throw new Error(`本机 ${lanPort} 端口不可用`)
    }
  }
  await ensureHermes()
  mkdirSync(dataDir,{ recursive:true, mode:0o700 })
  mkdirSync(agents,{ recursive:true, mode:0o700 })
  const fingerprint = lanEnabled ? ensureLanCert(dataDir).fingerprint : ''
  if (owner) writePrivate(ownerFile,JSON.stringify({owner}))
  const desiredAgent = agent(lanEnabled)
  let unloaded = false
  if (!existsSync(file) || readFileSync(file,'utf8') !== desiredAgent) {
    if (loaded) {
      if (!launch('bootout',target)) throw new Error('无法更新启动项')
      unloaded = true
    }
    writePrivate(file,desiredAgent)
  } else if (loaded && lanEnabled && !await probeLanTls(lanPort, fingerprint)) {
    // 兼容旧版常驻中转升级：若旧进程未监听直连 WSS 端口，重启启动项使其加载新代码。
    if (!launch('bootout',target)) throw new Error('无法重启旧版中转')
    unloaded = true
  }
  if (unloaded) {
    for (let i = 0; i < 30 && launch('print', target); i++) await wait(100)
  }
  if (!launch('print',target) && !launch('bootstrap',gui,file)) throw new Error('无法加载中转启动项')
  for (let i=0; i<30; i++) {
    const lanOk = !lanEnabled || await probeLanTls(lanPort, fingerprint)
    let tsOk = !owner
    if (owner && lanOk) {
      try {
        const r = await fetch(local+'/health',{headers:{'Tailscale-User-Login':owner},signal:AbortSignal.timeout(1000)})
        tsOk = Boolean(r.ok && (await r.json()).ok)
      } catch { tsOk = false }
    }
    if (lanOk && tsOk) break
    if (i===29) throw new Error('本机中转启动失败，请查看 ' + join(dataDir,'error.log'))
    await wait(400)
  }
  console.log('Hermes 与本机中转已就绪' + (lanEnabled ? '（Tailscale + 局域网直连）' : '（Tailscale 私网模式）'))
  let serveReady = false
  if (owner) {
    if (!active) {
      console.log('若网页要求开通 Serve，请取消勾选 Tailscale Funnel，确认按钮只写着 Enable HTTPS。')
      serve('--bg','--https=443',local)
    }
    serveReady = hasRoute()
    if (!serveReady) throw new Error('尚未开通私网 HTTPS')
  } else if (tsNotice) {
    console.log('未启用 Tailscale Serve HTTPS（' + tsNotice + '），已启动直连 WSS 模式。')
  }
  await printConnectionInfo(fingerprint, serveReady)
}

async function info() {
  const fingerprint = isLanEnabled(process.env) ? ensureLanCert(dataDir).fingerprint : ''
  let serveReady = false
  try { ownerLogin(); serveReady = hasRoute() } catch { /* 仅展示本地直连信息 */ }
  if (!fingerprint && !serveReady) {
    console.log('未启用局域网直连，且未检测到 Tailscale Serve 路由。')
    console.log('如需查看局域网直连地址与二维码，请运行：npm run info:lan')
    return
  }
  await printConnectionInfo(fingerprint, serveReady)
}

async function bindPhone(name) {
  if (!existsSync(ownerFile) || !launch('print',target)) throw new Error('请先启动本机中转')
  const owner=ownerLogin()
  if (!hasRoute()) throw new Error('请先启动私网 HTTPS')
  const status=tailscale('status')
  const devices=Object.values(status.Peer ?? {}).filter(p=>p.UserID===status.Self.UserID &&
    p.OS==='android' && p.ID && !p.Expired && !p.Tags?.length && p.TailscaleIPs?.length)
  let phone
  if (name) {
    const matches=devices.filter(p=>p.HostName===name)
    if (matches.length!==1) throw new Error('无法唯一确定手机，请使用本机菜单选择')
    phone=matches[0]
  } else {
    if (!process.stdin.isTTY || !devices.length) throw new Error('请检查手机是否已加入当前 Tailscale 账号')
    const ui=createInterface({input:process.stdin,output:process.stdout})
    try {
      devices.forEach((p,i)=>console.log(`${i+1}. ${p.HostName.replace(/[\x00-\x1f\x7f]/g,'')}  ${p.TailscaleIPs[0]}  ${p.Online?'在线':'离线'}`))
      const n=await ui.question('核对手机 Tailscale 地址。输入要绑定的序号（原手机将失效，回车取消）：')
      phone=devices[Number(n)-1]
      if (!phone) return console.log('已取消，原绑定未更改')
    } finally { ui.close() }
  }
  const ip=phone.TailscaleIPs[0]
  const id=nodeId(owner,ip,await lookup(ip))
  if(!id || id!==phone.ID) throw new Error('无法验证手机身份，原绑定未更改')
  const access=pairing()
  if (!access.allows(id)) access.bind(id)
  if (!access.allows(id)) throw new Error('未能保存手机绑定')
  console.log('已绑定这台手机，打开新版插件即可自动连接。')
}

function stop() {
  const loaded = checkAgent()
  let routeError
  try {
    if (hasRoute()) serve('--https=443','off')
  } catch (e) { routeError=e }
  if (loaded && !launch('bootout',target)) throw new Error('无法停止中转')
  if (existsSync(file)) {
    const archived = join(dataDir,'disabled.plist')
    renameSync(file,archived)
  }
  console.log('中转已停止，原 Hermes 网关继续运行')
  if (routeError) throw routeError
}

try {
  switch (process.argv[2]) {
    case 'start': await start(); break
    case 'stop': stop(); break
    case 'pair': await bindPhone(process.argv[3]); break
    case 'info': await info(); break
    default: throw new Error('可用命令为 start、stop、pair、info')
  }
} catch (err) {
  console.error(err.message)
  process.exitCode = 1
}
