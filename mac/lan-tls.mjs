import { createHash, randomBytes, X509Certificate } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { isIP } from 'node:net'
import { networkInterfaces } from 'node:os'
import { join } from 'node:path'
import { dataDir, writePrivate } from './access.mjs'

export const defaultLanPort = 8788

export function normalizeIp(address) {
  if (typeof address !== 'string') return ''
  const trimmed = address.trim()
  if (trimmed.startsWith('::ffff:')) {
    const mapped = trimmed.slice(7)
    if (isIP(mapped) === 4) return mapped
  }
  return trimmed
}

export function isPrivateIpv4(address) {
  const ip = normalizeIp(address)
  if (isIP(ip) !== 4) return false
  const [a, b] = ip.split('.').map(Number)
  return a === 10 || a === 127 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)
}

export function isTailscaleIpv4(address) {
  const ip = normalizeIp(address)
  if (isIP(ip) !== 4) return false
  const [a, b] = ip.split('.').map(Number)
  return a === 100 && b >= 64 && b <= 127
}

export function isLanOrTailscaleAddress(address) {
  const ip = normalizeIp(address)
  return ip === '::1' || isPrivateIpv4(ip) || isTailscaleIpv4(ip)
}

export function lanAddresses() {
  const found = new Set()
  for (const entries of Object.values(networkInterfaces())) {
    for (const entry of entries ?? []) {
      if (entry.family === 'IPv4' && !entry.internal && isPrivateIpv4(entry.address)) {
        found.add(entry.address)
      }
    }
  }
  const rank = ip => ip.startsWith('192.168.') ? 0 : ip.startsWith('10.') ? 1 : 2
  return [...found].sort((a, b) => rank(a) - rank(b) || a.localeCompare(b))
}

export function tailscaleAddresses() {
  const found = new Set()
  for (const entries of Object.values(networkInterfaces())) {
    for (const entry of entries ?? []) {
      if (entry.family === 'IPv4' && !entry.internal && isTailscaleIpv4(entry.address)) {
        found.add(entry.address)
      }
    }
  }
  return [...found].sort()
}

export function certFingerprint(certPem) {
  return createHash('sha256').update(new X509Certificate(certPem).raw).digest('hex')
}

function hasNamedCurveSpki(x509) {
  if (x509.publicKey.asymmetricKeyType !== 'ec') return true
  // RFC 5480 命名曲线 P-256 SPKI DER 为 91 字节；macOS LibreSSL 默认生成的显式曲线参数超过 300 字节，会被 Android BoringSSL/Conscrypt 拒绝对话。
  return x509.publicKey.export({ type: 'spki', format: 'der' }).length <= 128
}

function validCert(certPem) {
  try {
    const x509 = new X509Certificate(certPem)
    const expires = Date.parse(x509.validTo)
    return Number.isFinite(expires) && expires - Date.now() > 30 * 24 * 3600 * 1000 && hasNamedCurveSpki(x509)
  } catch { return false }
}

function buildOpensslConfig(ips) {
  const uniqueIps = [...new Set(['127.0.0.1', ...ips.filter(ip => isIP(ip) === 4)])]
  const altLines = ['DNS.1 = localhost', ...uniqueIps.map((ip, i) => `IP.${i + 1} = ${ip}`)]
  return [
    '[req]',
    'distinguished_name = dn',
    'x509_extensions = v3_req',
    'prompt = no',
    '[dn]',
    'CN = RayNeo Hermes Bridge',
    '[v3_req]',
    'basicConstraints = CA:FALSE',
    'keyUsage = digitalSignature',
    'extendedKeyUsage = serverAuth',
    'subjectAltName = @alt_names',
    '[alt_names]',
    ...altLines,
    ''
  ].join('\n')
}

export function ensureLanCert(dir = dataDir, extraIps = []) {
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const keyFile = join(dir, 'lan-key.pem')
  const certFile = join(dir, 'lan-cert.pem')
  if (existsSync(keyFile) && existsSync(certFile)) {
    const key = readFileSync(keyFile, 'utf8')
    const cert = readFileSync(certFile, 'utf8')
    if (key.includes('PRIVATE KEY') && validCert(cert)) {
      return { key, cert, fingerprint: certFingerprint(cert) }
    }
  }
  const suffix = randomBytes(8).toString('hex')
  const cnfFile = join(dir, `lan-openssl.${suffix}.cnf`)
  const tmpKey = join(dir, `lan-key.${suffix}.pem`)
  const tmpCert = join(dir, `lan-cert.${suffix}.pem`)
  try {
    const ips = [...lanAddresses(), ...tailscaleAddresses(), ...extraIps]
    writeFileSync(cnfFile, buildOpensslConfig(ips), { flag: 'wx', mode: 0o600 })
    const openssl = existsSync('/usr/bin/openssl') ? '/usr/bin/openssl' : 'openssl'
    execFileSync(openssl, [
      'req', '-x509', '-newkey', 'ec',
      '-pkeyopt', 'ec_paramgen_curve:prime256v1',
      '-pkeyopt', 'ec_param_enc:named_curve',
      '-nodes', '-days', '825', '-sha256', '-config', cnfFile, '-extensions', 'v3_req',
      '-keyout', tmpKey, '-out', tmpCert
    ], { stdio: 'ignore', timeout: 15000 })
    const key = readFileSync(tmpKey, 'utf8')
    const cert = readFileSync(tmpCert, 'utf8')
    writePrivate(keyFile, key)
    writePrivate(certFile, cert)
    return { key, cert, fingerprint: certFingerprint(cert) }
  } finally {
    for (const file of [cnfFile, tmpKey, tmpCert]) {
      try { rmSync(file, { force: true }) } catch { /* 清理临时文件失败不影响结果 */ }
    }
  }
}
