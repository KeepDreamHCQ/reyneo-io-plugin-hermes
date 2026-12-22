// Linux 适配层：systemd --user 常驻 + 局域网/Tailscale IP 直连 WSS。
// 对应 manage-macos.mjs 的 start / stop / info / pair（直连模式无需 pair）。
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { homedir } from 'node:os'
import { spawnSync } from 'node:child_process'
import { setTimeout as wait } from 'node:timers/promises'
import { ensureHermes } from './hermes.mjs'
import { dataDir } from './access.mjs'
import { defaultLanPort, ensureLanCert } from './lan-tls.mjs'
import { connectionInfo, probeLanTls } from './manage-shared.mjs'

export const service = 'rayneo-hermes-bridge.service'
const unitDir = join(homedir(), '.config/systemd/user')
const unitFile = join(unitDir, service)
const server = fileURLToPath(new URL('./server.mjs', import.meta.url))
const projectRoot = fileURLToPath(new URL('..', import.meta.url))
const lanPort = Number(process.env.RAYNEO_LAN_PORT || defaultLanPort)
const logFile = join(dataDir, 'error.log')

function systemctl(...args) {
  return spawnSync('systemctl', ['--user', ...args], { encoding: 'utf8', timeout: 30000 })
}

function portBusy(port) {
  const res = spawnSync('ss', ['-ltnH', `sport = :${port}`], { encoding: 'utf8', timeout: 10000 })
  return Boolean(res.stdout && res.stdout.trim())
}

// 纯函数便于单测：与 macOS LaunchAgent 的 EnvironmentVariables 一一对应。
export function renderUnit({ nodePath, serverPath, workDir, logPath, port = defaultLanPort, lanOnly = true }) {
  return [
    '[Unit]',
    'Description=RayNeo iO Hermes bridge (LAN WSS ' + port + ')',
    'Wants=network-online.target',
    'After=network-online.target hermes-gateway.service',
    '',
    '[Service]',
    'Type=simple',
    'ExecStart=' + nodePath + ' ' + serverPath,
    'WorkingDirectory=' + workDir,
    'Environment=RAYNEO_ENABLE_LAN=1',
    ...(lanOnly ? ['Environment=RAYNEO_WSS_LAN_ONLY=1'] : []),
    ...(port === defaultLanPort ? [] : ['Environment=RAYNEO_LAN_PORT=' + port]),
    'Restart=always',
    'RestartSec=5',
    'StandardOutput=append:' + logPath,
    'StandardError=append:' + logPath,
    '',
    '[Install]',
    'WantedBy=default.target',
    ''
  ].join('\n')
}

function unitText() {
  return renderUnit({
    nodePath: process.execPath,
    serverPath: server,
    workDir: projectRoot,
    logPath: logFile,
    port: lanPort,
    lanOnly: process.env.RAYNEO_WSS_LAN_ONLY !== '0'
  })
}

async function renderQr(payload) {
  try {
    const { default: QRCode } = await import('qrcode')
    const target = join(dataDir, 'pair-qr.png')
    await QRCode.toFile(target, payload, { errorCorrectionLevel: 'L', width: 720, margin: 4 })
    return target
  } catch { return null }
}

async function printConnectionInfo(fingerprint) {
  const info = connectionInfo(fingerprint, lanPort)
  console.log('')
  console.log('=== 手机端直连信息（局域网 / Tailscale IP）===')
  console.log('局域网地址  ' + (info.lans.length ? info.lans.map(ip => `${ip}:${lanPort}`).join('  /  ') : '未检测到'))
  if (info.tsIps.length) console.log('Tailscale IP  ' + info.tsIps.map(ip => `${ip}:${lanPort}`).join('  /  '))
  console.log('证书指纹    ' + fingerprint)
  if (!info.address) return
  console.log('快捷粘贴    ' + info.paste)
  const qr = await renderQr(info.qrPayload)
  if (qr) console.log('二维码图片  ' + qr)
}

async function start() {
  await ensureHermes()
  mkdirSync(dataDir, { recursive: true, mode: 0o700 })
  mkdirSync(unitDir, { recursive: true, mode: 0o755 })
  const fingerprint = ensureLanCert(dataDir).fingerprint
  const running = systemctl('is-active', service).stdout?.trim() === 'active'
  if (!running && portBusy(lanPort)) throw new Error(`本机 ${lanPort} 端口已被占用`)
  const desired = unitText()
  const changed = !existsSync(unitFile) || readFileSync(unitFile, 'utf8') !== desired
  if (changed) writeFileSync(unitFile, desired, { mode: 0o644 })
  if (changed || !running) {
    systemctl('daemon-reload')
    const res = systemctl('enable', '--now', service)
    if (res.status !== 0) throw new Error('无法启动 systemd 单元：' + (res.stderr || res.stdout || '').trim())
  } else if (!await probeLanTls(lanPort, fingerprint)) {
    systemctl('restart', service)
  }
  let ok = false
  for (let i = 0; i < 30; i++) {
    if (await probeLanTls(lanPort, fingerprint)) { ok = true; break }
    await wait(400)
  }
  if (!ok) throw new Error('本机中转启动失败，请查看 ' + logFile)
  console.log('Hermes 与本机中转已就绪（局域网直连 WSS 模式）')
  await printConnectionInfo(fingerprint)
}

async function info() {
  const fingerprint = ensureLanCert(dataDir).fingerprint
  const active = systemctl('is-active', service).stdout?.trim()
  console.log('服务状态    ' + (active || 'unknown'))
  await printConnectionInfo(fingerprint)
}

function stop() {
  const res = systemctl('disable', '--now', service)
  if (res.status !== 0) throw new Error('无法停止中转：' + (res.stderr || res.stdout || '').trim())
  console.log('中转已停止，原 Hermes 网关继续运行')
}

export async function main(argv) {
  try {
    switch (argv[2]) {
      case 'start': await start(); break
      case 'stop': stop(); break
      case 'info': await info(); break
      case 'pair': console.log('直连 WSS 模式无需配对：打开插件扫码或粘贴 IP:8788#指纹 即可绑定。'); break
      default: throw new Error('可用命令为 start、stop、pair、info')
    }
  } catch (err) {
    console.error(err.message)
    process.exitCode = 1
  }
}
