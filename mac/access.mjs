import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync, renameSync } from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'

export const dataDir = process.platform === 'darwin'
  ? join(homedir(), 'Library/Application Support/RayNeoHermes')
  : join(process.env.XDG_DATA_HOME || join(homedir(), '.local/share'), 'RayNeoHermes')
export const digest = value => createHash('sha256').update(value).digest('hex')
export function matches(a, b) {
  return typeof a === 'string' && typeof b === 'string' &&
    a.length === 64 && /^[0-9a-f]{64}$/.test(b) && timingSafeEqual(Buffer.from(a), Buffer.from(b))
}

export function writePrivate(path, data) {
  const temp = path + '.' + randomBytes(8).toString('hex')
  writeFileSync(temp, data, { flag: 'wx', mode: 0o600 })
  renameSync(temp, path)
}

// 仅由本机主动选择节点。节点重新注册或换机都须重新绑定。
export function pairing(dir = dataDir) {
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const path = join(dir, 'trusted-phone.json')
  function read() {
    try { return JSON.parse(readFileSync(path, 'utf8')) }
    catch (e) { if (e.code !== 'ENOENT') throw e; return {} }
  }
  const save = data => writePrivate(path, JSON.stringify(data))
  return {
    bind(node) {
      if (typeof node !== 'string' || !node.trim()) throw new Error('缺少设备标识')
      save({node})
    },
    allows(node) { return !!node && node === read().node },
    issueFor(node) {
      if (!this.allows(node)) return null
      const token = randomBytes(32).toString('hex')
      save({node,device:digest(token)})
      return token
    },
    verifyFor(node,header) {
      if (!node || !/^Bearer [0-9a-f]{64}$/.test(header ?? '')) return null
      const state = read()
      const hash = digest(header.slice(7))
      return node === state.node && matches(hash,state.device) ? hash : null
    }
  }
}

// 直连 WSS 模式（局域网 / 自定义 IP）独立保存设备令牌摘要，与 Tailscale 绑定互不影响。
export function lanPairing(dir = dataDir, maxDevices = 32) {
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const path = join(dir, 'lan-devices.json')
  function read() {
    try {
      const parsed = JSON.parse(readFileSync(path, 'utf8'))
      return Array.isArray(parsed?.devices) ? parsed.devices.filter(d => typeof d?.hash === 'string' && d.hash.length === 64) : []
    } catch (e) { if (e.code !== 'ENOENT') throw e; return [] }
  }
  const save = devices => writePrivate(path, JSON.stringify({ devices }))
  return {
    issue() {
      const token = randomBytes(32).toString('hex')
      const hash = digest(token)
      const list = read().filter(d => d.hash !== hash)
      list.unshift({ hash, usedAt: Date.now() })
      save(list.slice(0, maxDevices))
      return token
    },
    verify(headerOrToken) {
      const raw = typeof headerOrToken === 'string'
        ? (headerOrToken.startsWith('Bearer ') ? headerOrToken.slice(7) : headerOrToken)
        : ''
      if (!/^[0-9a-f]{64}$/.test(raw)) return null
      const hash = digest(raw)
      const list = read()
      return list.some(entry => matches(hash, entry.hash)) ? hash : null
    },
    revokeAll() {
      save([])
    }
  }
}
