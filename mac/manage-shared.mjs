// manage-macos.mjs / manage-linux.mjs 共用的探测与连接信息打印。
import { connect as tlsConnect } from 'node:tls'
import { certFingerprint, defaultLanPort, lanAddresses, tailscaleAddresses } from './lan-tls.mjs'

export { defaultLanPort }

/** 把 DER 证书字节拼成 PEM，用于 certFingerprint。 */
export function certPem(raw) {
  const lines = raw.toString('base64').match(/.{1,64}/g) ?? []
  return ['-----BEGIN CERTIFICATE-----', ...lines, '-----END CERTIFICATE-----', ''].join('\n')
}

/** 用真实 TLS 握手核验本机 8788 上的证书指纹，兼作「服务已就绪」探针。 */
export function probeLanTls(port, expectedFingerprint) {
  return new Promise(resolve => {
    const socket = tlsConnect({ host: '127.0.0.1', port, rejectUnauthorized: false, timeout: 1000 })
    const done = ok => { socket.destroy(); resolve(ok) }
    socket.once('secureConnect', () => {
      try {
        const peer = socket.getPeerCertificate()
        if (!peer?.raw) return done(false)
        done(certFingerprint(certPem(peer.raw)) === expectedFingerprint)
      } catch { done(false) }
    })
    socket.once('error', () => done(false))
    socket.once('timeout', () => done(false))
  })
}

/** 手机端直连所需信息：局域网/Tailscale 地址、指纹、快捷粘贴串、二维码 payload。 */
export function connectionInfo(fingerprint, port = defaultLanPort) {
  // 172.16/12 里常混着 docker0/br-* 网桥地址，手机连不上；有别的地址时把它们排掉。
  const all = lanAddresses()
  const preferred = all.filter(ip => !ip.startsWith('172.'))
  const lans = preferred.length ? preferred : all
  const tsIps = tailscaleAddresses()
  const primary = lans[0] || tsIps[0] || ''
  const address = primary ? `${primary}:${port}` : ''
  return {
    lans,
    tsIps,
    fingerprint,
    address,
    paste: address ? `${address}#${fingerprint}` : '',
    qrPayload: address ? JSON.stringify({ v: 1, m: lans.length ? 'lan' : 'public', a: address, f: fingerprint }) : ''
  }
}
