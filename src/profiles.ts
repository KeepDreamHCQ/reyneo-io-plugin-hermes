import { storage } from 'rapp'
import manifest from '../manifest.json' with { type: 'json' }

export const DEFAULT_WSS_PORT = 8788
const STORAGE_KEY = 'connections'
const LEGACY_TOKEN_KEY = 'device'
const MAX_PROFILES = 20
const TOKEN_RE = /^[a-f0-9]{64}$/
const FINGERPRINT_RE = /^[a-f0-9]{64}$/
const IPV4_RE = /^(0|[1-9]\d{0,2})(\.(0|[1-9]\d{0,2})){3}$/
const HOSTNAME_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/

export type HostMode = 'lan' | 'public'
export type HostTransport = 'wss' | 'https'

export type HostProfile = {
  id: string
  mode: HostMode
  transport: HostTransport
  address: string
  host: string
  port?: number
  fingerprint?: string
  token: string
  lastConnectedAt: number
}

export type ParsedTarget = {
  id: string
  mode: HostMode
  transport: HostTransport
  address: string
  host: string
  port?: number
  fingerprint?: string
}

export type SavedConnections = {
  version: 1
  activeId: string
  items: HostProfile[]
}

export type ScanPayload = {
  address?: string
  mode?: HostMode
  fingerprint?: string
}

export class ProfileInputError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ProfileInputError'
  }
}

export function defaultPublicHost(): string {
  const first = manifest.networkHosts?.[0]
  return typeof first === 'string' ? first.trim().toLowerCase() : ''
}

export function isDeclaredNetworkHost(host: string): boolean {
  const normalized = host.trim().toLowerCase()
  return Array.isArray(manifest.networkHosts) && manifest.networkHosts.some(h => h.toLowerCase() === normalized)
}

export function isValidIpv4(host: string): boolean {
  return IPV4_RE.test(host) && host.split('.').every(part => Number(part) <= 255)
}

export function isValidHost(host: string): boolean {
  if (!host || host.length > 253) return false
  return isValidIpv4(host) || HOSTNAME_RE.test(host)
}

export function normalizeFingerprint(raw: string): string {
  return raw.trim().replace(/[:\s-]+/g, '').toLowerCase()
}

function stripAddressHostPort(raw: string): { host: string; port?: number } | null {
  let cleaned = raw.trim()
  if (!cleaned) return null
  cleaned = cleaned.replace(/^(?:https?|wss?|hermes):\/\//i, '')
  const slash = cleaned.search(/[/?]/)
  if (slash >= 0) cleaned = cleaned.slice(0, slash)
  if (!cleaned || cleaned.includes('@') || cleaned.includes('[') || cleaned.includes(']')) return null
  const colon = cleaned.indexOf(':')
  let host = cleaned
  let port: number | undefined
  if (colon >= 0) {
    if (cleaned.indexOf(':', colon + 1) >= 0) return null
    host = cleaned.slice(0, colon)
    const portStr = cleaned.slice(colon + 1)
    if (!/^\d{1,5}$/.test(portStr)) return null
    const parsedPort = Number(portStr)
    if (!Number.isInteger(parsedPort) || parsedPort < 1 || parsedPort > 65535) return null
    port = parsedPort
  }
  host = host.trim().toLowerCase().replace(/\.$/, '')
  if (!isValidHost(host)) return null
  return port === undefined ? { host } : { host, port }
}

export function parseScanPayload(raw: string): ScanPayload | null {
  const text = raw.trim()
  if (!text) return null
  if (text.startsWith('{') && text.endsWith('}')) {
    try {
      const obj = JSON.parse(text) as Record<string, unknown>
      if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
        const rawMode = obj.m ?? obj.mode
        const mode: HostMode | undefined = rawMode === 'lan' || rawMode === 'public' ? rawMode : undefined
        const rawAddr = obj.a ?? obj.address ?? obj.host
        const rawPort = obj.p ?? obj.port
        const rawFp = obj.f ?? obj.fingerprint ?? obj.certificateSha256
        let address = typeof rawAddr === 'string' ? rawAddr.trim() : undefined
        if (address && typeof rawPort === 'number' && Number.isInteger(rawPort) && !address.includes(':')) {
          address = `${address}:${rawPort}`
        }
        const fp = typeof rawFp === 'string' ? normalizeFingerprint(rawFp) : ''
        const fingerprint = FINGERPRINT_RE.test(fp) ? fp : undefined
        if (address || fingerprint || mode) return { ...(address ? { address } : {}), ...(mode ? { mode } : {}), ...(fingerprint ? { fingerprint } : {}) }
      }
    } catch { /* 回退到非 JSON 格式解析 */ }
  }
  const pureFp = normalizeFingerprint(text)
  if (FINGERPRINT_RE.test(pureFp)) return { fingerprint: pureFp }

  const hermesMatch = /^hermes:\/\/(lan|public)\/([^#?\s]+)(?:#([^\s]+))?$/i.exec(text)
  if (hermesMatch) {
    const mode = hermesMatch[1].toLowerCase() as HostMode
    const address = hermesMatch[2].replace(/\/.*$/, '')
    const fp = hermesMatch[3] ? normalizeFingerprint(hermesMatch[3]) : ''
    const fingerprint = FINGERPRINT_RE.test(fp) ? fp : undefined
    return { mode, address, ...(fingerprint ? { fingerprint } : {}) }
  }

  const hash = text.indexOf('#')
  if (hash >= 0) {
    const left = text.slice(0, hash).trim()
    const right = normalizeFingerprint(text.slice(hash + 1))
    const fingerprint = FINGERPRINT_RE.test(right) ? right : undefined
    const parsed = stripAddressHostPort(left)
    if (parsed) {
      const address = parsed.port ? `${parsed.host}:${parsed.port}` : parsed.host
      return { address, ...(fingerprint ? { fingerprint } : {}) }
    }
    if (fingerprint) return { fingerprint }
    return null
  }

  const parsed = stripAddressHostPort(text)
  if (!parsed) return null
  const address = parsed.port ? `${parsed.host}:${parsed.port}` : parsed.host
  const mode: HostMode | undefined = /^https:\/\//i.test(text) ? 'public' : undefined
  return { address, ...(mode ? { mode } : {}) }
}

export function addressNeedsFingerprint(rawAddress: string, mode: HostMode): boolean {
  if (mode === 'lan') return true
  const trimmed = rawAddress.trim()
  if (!trimmed) return false
  if (trimmed.includes('#')) return true
  const parsed = stripAddressHostPort(trimmed)
  if (!parsed) return false
  if (parsed.port !== undefined && parsed.port !== 443) return true
  if (isValidIpv4(parsed.host) && !isDeclaredNetworkHost(parsed.host)) return true
  return false
}

export function parseHostInput(rawAddress: string, mode: HostMode, rawFingerprint = ''): ParsedTarget {
  const trimmedAddr = rawAddress.trim()
  if (!trimmedAddr) {
    throw new ProfileInputError(mode === 'lan' ? '请输入电脑局域网 IP' : '请输入公网或 Tailscale 地址')
  }
  let effectiveAddr = trimmedAddr
  let embeddedFp = ''
  if (trimmedAddr.startsWith('{') || trimmedAddr.startsWith('hermes://') || trimmedAddr.includes('#')) {
    const scanned = parseScanPayload(trimmedAddr)
    if (scanned?.address) effectiveAddr = scanned.address
    if (scanned?.fingerprint) embeddedFp = scanned.fingerprint
  }
  const parsed = stripAddressHostPort(effectiveAddr)
  if (!parsed) {
    throw new ProfileInputError(mode === 'lan' ? 'IP 格式不正确，例如 192.168.1.10' : '地址格式不正确')
  }
  const fpSource = rawFingerprint.trim() || embeddedFp
  const fingerprint = fpSource ? normalizeFingerprint(fpSource) : ''
  if (fingerprint && !FINGERPRINT_RE.test(fingerprint)) {
    throw new ProfileInputError('证书指纹需为 64 位十六进制字符')
  }

  if (mode === 'lan') {
    const port = parsed.port ?? DEFAULT_WSS_PORT
    if (!fingerprint) {
      throw new ProfileInputError('局域网直连需要证书指纹，可点「扫码填入」或粘贴电脑端指纹')
    }
    const address = port === DEFAULT_WSS_PORT ? parsed.host : `${parsed.host}:${port}`
    return {
      id: `lan:${parsed.host}:${port}`,
      mode: 'lan',
      transport: 'wss',
      address,
      host: parsed.host,
      port,
      fingerprint
    }
  }

  const useWss = Boolean(fingerprint) || (parsed.port !== undefined && parsed.port !== 443) ||
    (isValidIpv4(parsed.host) && !isDeclaredNetworkHost(parsed.host))
  if (useWss) {
    const port = parsed.port ?? DEFAULT_WSS_PORT
    if (!fingerprint) {
      throw new ProfileInputError('直连 Tailscale/公网 IP 需填证书指纹；用 Tailscale 域名请填域名')
    }
    const address = port === DEFAULT_WSS_PORT ? parsed.host : `${parsed.host}:${port}`
    return {
      id: `public:wss:${parsed.host}:${port}`,
      mode: 'public',
      transport: 'wss',
      address,
      host: parsed.host,
      port,
      fingerprint
    }
  }

  return {
    id: `public:https:${parsed.host}`,
    mode: 'public',
    transport: 'https',
    address: parsed.host,
    host: parsed.host
  }
}

function sanitizeProfile(raw: unknown): HostProfile | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const r = raw as Record<string, unknown>
  const mode = r.mode === 'lan' || r.mode === 'public' ? r.mode : null
  const transport = r.transport === 'wss' || r.transport === 'https' ? r.transport : null
  const host = typeof r.host === 'string' ? r.host.trim().toLowerCase() : ''
  const token = typeof r.token === 'string' ? r.token.trim().toLowerCase() : ''
  if (!mode || !transport || !isValidHost(host) || !TOKEN_RE.test(token)) return null
  if (transport === 'wss') {
    const port = typeof r.port === 'number' && Number.isInteger(r.port) && r.port >= 1 && r.port <= 65535
      ? r.port : DEFAULT_WSS_PORT
    const fp = typeof r.fingerprint === 'string' ? normalizeFingerprint(r.fingerprint) : ''
    if (!FINGERPRINT_RE.test(fp)) return null
    const id = mode === 'lan' ? `lan:${host}:${port}` : `public:wss:${host}:${port}`
    const address = port === DEFAULT_WSS_PORT ? host : `${host}:${port}`
    return {
      id,
      mode,
      transport: 'wss',
      address,
      host,
      port,
      fingerprint: fp,
      token,
      lastConnectedAt: typeof r.lastConnectedAt === 'number' && Number.isFinite(r.lastConnectedAt) ? r.lastConnectedAt : 0
    }
  }
  return {
    id: `public:https:${host}`,
    mode: 'public',
    transport: 'https',
    address: host,
    host,
    token,
    lastConnectedAt: typeof r.lastConnectedAt === 'number' && Number.isFinite(r.lastConnectedAt) ? r.lastConnectedAt : 0
  }
}

export async function loadConnections(): Promise<SavedConnections> {
  const raw = await storage.get(STORAGE_KEY).catch(() => null)
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    const obj = raw as { activeId?: unknown; items?: unknown }
    const items: HostProfile[] = []
    const seen = new Set<string>()
    if (Array.isArray(obj.items)) {
      for (const item of obj.items) {
        const clean = sanitizeProfile(item)
        if (clean && !seen.has(clean.id)) {
          seen.add(clean.id)
          items.push(clean)
        }
      }
    }
    items.sort((a, b) => b.lastConnectedAt - a.lastConnectedAt)
    const activeId = typeof obj.activeId === 'string' && seen.has(obj.activeId)
      ? obj.activeId : (items[0]?.id ?? '')
    return { version: 1, activeId, items: items.slice(0, MAX_PROFILES) }
  }
  // 兼容旧版单令牌存储：自动迁移为已保存的 Tailscale 公网连接记录。
  const legacy = await storage.get(LEGACY_TOKEN_KEY).catch(() => null)
  const fallbackHost = defaultPublicHost()
  if (typeof legacy === 'string' && TOKEN_RE.test(legacy) && fallbackHost) {
    const migrated: HostProfile = {
      id: `public:https:${fallbackHost}`,
      mode: 'public',
      transport: 'https',
      address: fallbackHost,
      host: fallbackHost,
      token: legacy,
      lastConnectedAt: Date.now()
    }
    return { version: 1, activeId: migrated.id, items: [migrated] }
  }
  return { version: 1, activeId: '', items: [] }
}

export async function saveConnections(data: SavedConnections): Promise<void> {
  const trimmed: SavedConnections = {
    version: 1,
    activeId: data.activeId,
    items: data.items.slice(0, MAX_PROFILES)
  }
  await storage.set(STORAGE_KEY, trimmed)
}

export function upsertProfile(items: readonly HostProfile[], profile: HostProfile): HostProfile[] {
  return [profile, ...items.filter(item => item.id !== profile.id)].slice(0, MAX_PROFILES)
}
