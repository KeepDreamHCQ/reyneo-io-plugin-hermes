import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { pairing, lanPairing, dataDir } from './access.mjs'
import { getKey } from './hermes.mjs'
import { createBridge, createLanBridge } from './bridge.mjs'
import { identifier } from './identity.mjs'
import { defaultLanPort, ensureLanCert, isLanOrTailscaleAddress } from './lan-tls.mjs'

const defaultDeps = {
  existsSync,
  readFileSync,
  pairing,
  lanPairing,
  dataDir,
  getKey,
  createBridge,
  createLanBridge,
  identifier,
  defaultLanPort,
  ensureLanCert,
  isLanOrTailscaleAddress,
  log: console.error
}

export function isLanEnabled(env = process.env) {
  return env?.RAYNEO_ENABLE_LAN === '1'
}

export function startServer({ env = process.env, deps = defaultDeps } = {}) {
  const d = deps === defaultDeps ? defaultDeps : { ...defaultDeps, ...deps }
  const key = d.getKey()
  const lanEnabled = isLanEnabled(env)
  let lanBridge = null

  // 1) 直连 WSS 服务默认关闭，仅在管理员显式设置 RAYNEO_ENABLE_LAN=1 时启用
  if (lanEnabled) {
    const lanPort = Number(env.RAYNEO_LAN_PORT || d.defaultLanPort)
    const lanOnly = env.RAYNEO_WSS_LAN_ONLY === '1'
    const { key: tlsKey, cert } = d.ensureLanCert(d.dataDir)
    lanBridge = d.createLanBridge({
      key,
      tlsKey,
      cert,
      lanAccess: d.lanPairing(d.dataDir),
      allowAddress: lanOnly ? d.isLanOrTailscaleAddress : undefined,
      onStage(stage, status) {
        d.log(new Date().toISOString(), 'lan', stage, status)
      }
    })
    lanBridge.listen(lanPort, '0.0.0.0')
  }

  // 2) 原有 Tailscale Serve 回环 HTTP 服务（仅在已配置 owner.json 时启用）
  let bridge = null
  const ownerFile = join(d.dataDir, 'owner.json')
  if (d.existsSync(ownerFile)) {
    const { owner } = JSON.parse(d.readFileSync(ownerFile, 'utf8'))
    if (owner) {
      const identify = d.identifier(owner)
      bridge = d.createBridge({ owner, key, access: d.pairing(d.dataDir), identify })
      // 只记连接阶段、时间与状态，不记录请求内容、设备地址或凭证。
      bridge.on('request', (req, res) => {
        const stage = req.url === '/ready' ? 'ready' : req.url === '/device' ? 'device' : ''
        if (stage) res.on('finish', () => d.log(new Date().toISOString(), 'ts', stage, res.statusCode))
      })
      bridge.listen(8787, '127.0.0.1')
    }
  }

  return { lanEnabled, lanBridge, bridge }
}

function isMainModule() {
  if (!process.argv[1]) return false
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))
  } catch {
    return resolve(process.argv[1]) === fileURLToPath(import.meta.url)
  }
}

if (isMainModule()) startServer()
