import { createHash, randomBytes } from 'node:crypto'
import { lookup as dnsLookup } from 'node:dns/promises'
import { mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { isIP } from 'node:net'
import { homedir, tmpdir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

export const MAX_UPLOAD_BYTES = 16 * 1024 * 1024
export const MAX_INBOUND_IMAGES = 4
export const MAX_INBOUND_BATCH_BYTES = 6_500_000
export const MAX_OUTBOUND_IMAGES = 8
export const MAX_OUTBOUND_IMAGE_BYTES = 16 * 1024 * 1024
const TARGET_INBOUND_BYTES = 1_500_000
const PREVIEW_MAX_BYTES = 115_000
const PREVIEW_MAX_PIXELS = 1_048_576

const HERMES_INBOUND_MIMES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp'])
const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp'])
const HEIC_BRANDS = new Set(['heic', 'heix', 'hevc', 'hevx', 'mif1', 'msf1'])

export function sniffImage(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 4) return null
  if (buf.length >= 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47 &&
      buf[4] === 0x0d && buf[5] === 0x0a && buf[6] === 0x1a && buf[7] === 0x0a) {
    return { mime: 'image/png', ext: '.png' }
  }
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return { mime: 'image/jpeg', ext: '.jpg' }
  }
  if (buf.length >= 6) {
    const head6 = buf.subarray(0, 6).toString('ascii')
    if (head6 === 'GIF87a' || head6 === 'GIF89a') return { mime: 'image/gif', ext: '.gif' }
  }
  if (buf.length >= 12 && buf.subarray(0, 4).toString('ascii') === 'RIFF' &&
      buf.subarray(8, 12).toString('ascii') === 'WEBP') {
    return { mime: 'image/webp', ext: '.webp' }
  }
  if (buf[0] === 0x42 && buf[1] === 0x4d) {
    return { mime: 'image/bmp', ext: '.bmp' }
  }
  if (buf.length >= 12 && buf.subarray(4, 8).toString('ascii') === 'ftyp') {
    const brand = buf.subarray(8, 12).toString('ascii')
    if (HEIC_BRANDS.has(brand)) return { mime: 'image/heic', ext: '.heic' }
  }
  return null
}

export function imageDimensions(buf, mime) {
  if (!Buffer.isBuffer(buf)) return null
  if (mime === 'image/png' && buf.length >= 24) {
    const width = buf.readUInt32BE(16)
    const height = buf.readUInt32BE(20)
    return width > 0 && height > 0 ? { width, height } : null
  }
  if (mime === 'image/jpeg' && buf.length >= 4) {
    let i = 2
    while (i + 3 < buf.length) {
      if (buf[i] !== 0xff) break
      while (i < buf.length && buf[i] === 0xff) i++
      if (i >= buf.length) break
      const marker = buf[i++]
      if (marker === 0xd8 || marker === 0xd9 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue
      if (i + 1 >= buf.length) break
      const len = buf.readUInt16BE(i)
      if (len < 2 || i + len > buf.length) break
      if ((marker >= 0xc0 && marker <= 0xc3) || (marker >= 0xc5 && marker <= 0xc7) ||
          (marker >= 0xc9 && marker <= 0xcb) || (marker >= 0xcd && marker <= 0xcf)) {
        if (len >= 7) {
          const height = buf.readUInt16BE(i + 3)
          const width = buf.readUInt16BE(i + 5)
          return width > 0 && height > 0 ? { width, height } : null
        }
        break
      }
      i += len
    }
  }
  return null
}

const CONVERT_SCRIPT = [
  'import sys',
  'from PIL import Image, ImageOps',
  'try:',
  '    import pillow_heif',
  '    pillow_heif.register_heif_opener()',
  'except Exception:',
  '    pass',
  'src, dst, max_dim, quality = sys.argv[1], sys.argv[2], int(sys.argv[3] or 0), int(sys.argv[4] or 82)',
  'im = Image.open(src)',
  'im = ImageOps.exif_transpose(im)',
  'if max_dim and max(im.size) > max_dim:',
  '    im.thumbnail((max_dim, max_dim))',
  'if im.mode in ("RGBA", "LA", "P"):',
  '    bg = Image.new("RGB", im.size, (255, 255, 255))',
  '    rgba = im.convert("RGBA")',
  '    bg.paste(rgba, mask=rgba.split()[-1])',
  '    im = bg',
  'elif im.mode != "RGB":',
  '    im = im.convert("RGB")',
  'im.save(dst, "JPEG", quality=quality, optimize=True)',
  ''
].join('\n')

// macOS 用系统 sips；其他平台用 Pillow（含 pillow-heif，支持 HEIC）转码为 JPEG。
function sipsConvert(buf, ext, { maxDim, quality }) {
  const dir = mkdtempSync(join(tmpdir(), 'rayneo-img-'))
  try {
    const src = join(dir, 'in' + (ext || '.img'))
    const dst = join(dir, 'out.jpg')
    writeFileSync(src, buf, { mode: 0o600 })
    if (process.platform === 'darwin') {
      const args = ['-s', 'format', 'jpeg', '-s', 'formatOptions', String(quality)]
      if (maxDim) args.push('-Z', String(maxDim))
      args.push(src, '--out', dst)
      const res = spawnSync('/usr/bin/sips', args, { stdio: 'ignore', timeout: 15000 })
      if (res.status !== 0) return null
    } else {
      const script = join(dir, 'convert.py')
      writeFileSync(script, CONVERT_SCRIPT, { mode: 0o600 })
      const pydeps = fileURLToPath(new URL('../.pydeps', import.meta.url))
      const env = { ...process.env }
      delete env.PYTHONHOME
      env.PYTHONPATH = pydeps
      const python = process.env.RAYNEO_PYTHON || '/usr/bin/python3'
      const res = spawnSync(python, [script, src, dst, String(maxDim || 0), String(quality || 82)], {
        stdio: 'ignore', timeout: 20000, env
      })
      if (res.status !== 0) return null
    }
    const out = readFileSync(dst)
    const info = sniffImage(out)
    return info ? { data: out, mime: info.mime } : null
  } catch {
    return null
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

export function normalizeInboundImage(buf, { convert = sipsConvert } = {}) {
  const detected = sniffImage(buf)
  if (!detected) return null
  if (HERMES_INBOUND_MIMES.has(detected.mime) && buf.length <= TARGET_INBOUND_BYTES) {
    return { data: buf, mime: detected.mime, size: buf.length }
  }
  for (const [maxDim, quality] of [[2048, 82], [1280, 72], [960, 62]]) {
    const converted = convert(buf, detected.ext, { maxDim, quality })
    if (converted && HERMES_INBOUND_MIMES.has(converted.mime) && converted.data.length <= 2_500_000) {
      return { data: converted.data, mime: converted.mime, size: converted.data.length }
    }
  }
  if (HERMES_INBOUND_MIMES.has(detected.mime) && buf.length <= 4_500_000) {
    return { data: buf, mime: detected.mime, size: buf.length }
  }
  return null
}

export function makePreviewVariant(buf, mime, { convert = sipsConvert } = {}) {
  const detected = sniffImage(buf)
  const realMime = detected?.mime ?? mime
  const dims = imageDimensions(buf, realMime)
  if ((realMime === 'image/png' || realMime === 'image/jpeg') &&
      buf.length <= PREVIEW_MAX_BYTES && dims && dims.width * dims.height <= PREVIEW_MAX_PIXELS) {
    return { data: buf, mime: realMime }
  }
  for (const [maxDim, quality] of [[720, 70], [512, 55], [384, 45]]) {
    const converted = convert(buf, detected?.ext ?? '.img', { maxDim, quality })
    if (converted && converted.data.length <= PREVIEW_MAX_BYTES) return converted
  }
  return null
}

function makeError(status) {
  const err = new Error('Media request rejected')
  err.status = status
  return err
}

function parseBoundary(contentType) {
  if (typeof contentType !== 'string') return null
  const [type, ...params] = contentType.split(';')
  if (type.trim().toLowerCase() !== 'multipart/form-data') return null
  for (const param of params) {
    const eq = param.indexOf('=')
    if (eq < 0) continue
    if (param.slice(0, eq).trim().toLowerCase() !== 'boundary') continue
    let value = param.slice(eq + 1).trim()
    if (value.startsWith('"') && value.endsWith('"') && value.length >= 2) value = value.slice(1, -1)
    if (value && value.length <= 200 && !/[\r\n]/.test(value)) return value
  }
  return null
}

export async function parseMultipartFile(req, maxBytes = MAX_UPLOAD_BYTES) {
  const boundary = parseBoundary(req.headers['content-type'])
  if (!boundary) throw makeError(415)
  const rawLimit = maxBytes + 65536
  const chunks = []
  let total = 0
  for await (const chunk of req) {
    total += chunk.length
    if (total > rawLimit) throw makeError(413)
    chunks.push(chunk)
  }
  const body = Buffer.concat(chunks)
  const delim = Buffer.from('--' + boundary)
  let pos = body.indexOf(delim)
  if (pos < 0) throw makeError(400)
  let firstFile = null
  while (pos >= 0) {
    pos += delim.length
    if (body.subarray(pos, pos + 2).toString('ascii') === '--') break
    if (body[pos] === 0x0d && body[pos + 1] === 0x0a) pos += 2
    else if (body[pos] === 0x0a) pos += 1
    else throw makeError(400)
    const next = body.indexOf(delim, pos)
    if (next < 0) throw makeError(400)
    const part = body.subarray(pos, next)
    let headerEnd = part.indexOf('\r\n\r\n')
    let sepLen = 4
    if (headerEnd < 0) {
      headerEnd = part.indexOf('\n\n')
      sepLen = 2
    }
    if (headerEnd >= 0) {
      const headerText = part.subarray(0, headerEnd).toString('utf8')
      let data = part.subarray(headerEnd + sepLen)
      if (data.length >= 2 && data[data.length - 2] === 0x0d && data[data.length - 1] === 0x0a) {
        data = data.subarray(0, data.length - 2)
      } else if (data.length >= 1 && data[data.length - 1] === 0x0a) {
        data = data.subarray(0, data.length - 1)
      }
      const disp = headerText.split(/\r?\n/).find(line => /^content-disposition:/i.test(line)) ?? ''
      const nameMatch = /\bname="([^"]*)"/i.exec(disp)
      const hasFilename = /\bfilename=/i.test(disp)
      if (nameMatch?.[1] === 'file') {
        if (data.length === 0) throw makeError(400)
        if (data.length > maxBytes) throw makeError(413)
        return Buffer.from(data)
      }
      if (hasFilename && !firstFile && data.length > 0) {
        if (data.length > maxBytes) throw makeError(413)
        firstFile = Buffer.from(data)
      }
    }
    pos = next
  }
  if (firstFile) return firstFile
  throw makeError(400)
}

function resolveOptional(path) {
  try { return realpathSync(path) } catch { return resolve(path) }
}

function deniedPrefixes() {
  const home = homedir()
  const hermes = join(home, '.hermes')
  const raw = [
    '/etc', '/private/etc', '/var/db', '/System', '/Library', '/dev', '/proc',
    join(home, '.ssh'), join(home, '.gnupg'), join(home, '.aws'), join(home, '.kube'),
    join(home, '.docker'), join(home, '.config'), join(home, '.netrc'), join(home, '.npmrc'),
    join(home, '.pypirc'), join(home, 'Library/Keychains'),
    join(home, 'Library/Application Support/RayNeoHermes'),
    join(home, 'Library/Cookies'), join(home, 'Library/Mail'), join(home, 'Library/Messages'),
    join(hermes, '.env'), join(hermes, 'auth.json'), join(hermes, 'state.db'),
    join(hermes, 'pairing'), join(hermes, 'sessions')
  ]
  return raw.map(resolveOptional)
}

function isUnder(target, prefix) {
  return target === prefix || target.startsWith(prefix.endsWith('/') ? prefix : prefix + '/')
}

function normalizeLocalPath(raw) {
  if (typeof raw !== 'string' || !raw || raw.includes('\0')) return null
  let value = raw.trim()
  if ((value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'")) ||
      (value.startsWith('`') && value.endsWith('`'))) {
    value = value.slice(1, -1).trim()
  }
  if (value.startsWith('file://')) {
    if (!value.startsWith('file:///')) return null
    try { value = decodeURIComponent(value.slice(7)) } catch { return null }
  }
  if (value.startsWith('~/')) value = join(homedir(), value.slice(2))
  if (!value.startsWith('/') || value.includes('\0')) return null
  return value
}

export function readSafeLocalImage(rawPath, { maxBytes = MAX_OUTBOUND_IMAGE_BYTES } = {}) {
  const normalized = normalizeLocalPath(rawPath)
  if (!normalized) return null
  const lower = normalized.toLowerCase()
  const dot = lower.lastIndexOf('.')
  if (dot < 0 || !IMAGE_EXTS.has(lower.slice(dot))) return null
  let real
  try {
    real = realpathSync(normalized)
    const info = statSync(real)
    if (!info.isFile() || info.size <= 0 || info.size > maxBytes) return null
  } catch {
    return null
  }
  const name = basename(real).toLowerCase()
  if (name === '.env' || name.startsWith('.env.')) return null
  for (const denied of deniedPrefixes()) {
    if (isUnder(real, denied)) return null
  }
  let data
  try { data = readFileSync(real) } catch { return null }
  const sniffed = sniffImage(data)
  if (!sniffed) return null
  if (sniffed.mime === 'image/bmp') {
    const converted = sipsConvert(data, '.bmp', { maxDim: 2048, quality: 88 })
    if (!converted) return null
    return { data: converted.data, mime: converted.mime, size: converted.data.length }
  }
  return { data, mime: sniffed.mime, size: data.length }
}

function isPrivateIPv4(ip) {
  const parts = ip.split('.').map(Number)
  if (parts.length !== 4 || parts.some(n => !Number.isInteger(n) || n < 0 || n > 255)) return true
  const [a, b] = parts
  if (a === 0 || a === 10 || a === 127) return true
  if (a === 100 && b >= 64 && b <= 127) return true // CGNAT / Tailscale
  if (a === 169 && b === 254) return true
  if (a === 172 && b >= 16 && b <= 31) return true
  if (a === 192 && b === 168) return true
  if (a === 192 && b === 0 && (parts[2] === 0 || parts[2] === 2)) return true
  if (a === 198 && (b === 18 || b === 19)) return true
  if (a >= 224) return true
  return false
}

export function isBlockedIp(ip) {
  const version = isIP(ip)
  if (version === 4) return isPrivateIPv4(ip)
  if (version === 6) {
    const lower = ip.toLowerCase()
    if (lower === '::' || lower === '::1') return true
    if (lower.startsWith('::ffff:')) {
      const mapped = lower.slice(7)
      if (isIP(mapped) === 4) return isPrivateIPv4(mapped)
      const hex = /^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(mapped)
      if (hex) {
        const hi = parseInt(hex[1], 16)
        const lo = parseInt(hex[2], 16)
        return isPrivateIPv4(`${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`)
      }
      return true
    }
    const first = parseInt(lower.split(':')[0] || '0', 16)
    if ((first & 0xfe00) === 0xfc00) return true // fc00::/7 ULA
    if ((first & 0xffc0) === 0xfe80) return true // fe80::/10 link-local
    if ((first & 0xff00) === 0xff00) return true // ff00::/8 multicast
    return false
  }
  return true
}

function isBlockedHostname(host) {
  const lower = host.toLowerCase().replace(/\.$/, '')
  return !lower || lower === 'localhost' || lower.endsWith('.localhost') ||
    lower.endsWith('.local') || lower.endsWith('.internal') || lower.endsWith('.ts.net')
}

export async function fetchSafeRemoteImage(rawUrl, {
  send = fetch,
  lookup = host => dnsLookup(host, { all: true }),
  maxBytes = MAX_OUTBOUND_IMAGE_BYTES
} = {}) {
  let current = rawUrl
  for (let hop = 0; hop < 4; hop++) {
    let parsed
    try { parsed = new URL(current) } catch { return null }
    if (parsed.protocol !== 'https:' || parsed.username || parsed.password) return null
    const host = parsed.hostname
    if (isIP(host)) {
      if (isBlockedIp(host)) return null
    } else {
      if (isBlockedHostname(host)) return null
      let records
      try { records = await lookup(host) } catch { return null }
      if (!Array.isArray(records) || !records.length) return null
      if (records.some(rec => isBlockedIp(rec.address))) return null
    }
    let response
    try {
      response = await send(parsed.href, {
        method: 'GET',
        redirect: 'manual',
        signal: AbortSignal.timeout(10000)
      })
    } catch { return null }
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers?.get?.('location')
      await response.body?.cancel?.().catch?.(() => {})
      if (!location) return null
      try { current = new URL(location, parsed).href } catch { return null }
      continue
    }
    if (!response.ok) {
      await response.body?.cancel?.().catch?.(() => {})
      return null
    }
    const declared = Number(response.headers?.get?.('content-length') ?? 0)
    if (Number.isFinite(declared) && declared > maxBytes) {
      await response.body?.cancel?.().catch?.(() => {})
      return null
    }
    let data
    try {
      if (response.body && typeof response.body[Symbol.asyncIterator] === 'function') {
        const chunks = []
        let size = 0
        for await (const chunk of response.body) {
          size += chunk.length
          if (size > maxBytes) {
            await response.body.cancel?.().catch?.(() => {})
            return null
          }
          chunks.push(Buffer.from(chunk))
        }
        data = Buffer.concat(chunks)
      } else {
        const arr = new Uint8Array(await response.arrayBuffer())
        if (arr.length > maxBytes) return null
        data = Buffer.from(arr)
      }
    } catch { return null }
    const sniffed = sniffImage(data)
    if (!sniffed || !HERMES_INBOUND_MIMES.has(sniffed.mime)) return null
    return { data, mime: sniffed.mime, size: data.length }
  }
  return null
}

function blankSpans(text, spans) {
  if (!spans.length) return text
  const out = text.split('')
  for (const [start, end] of spans) {
    for (let i = start; i < end && i < out.length; i++) {
      if (out[i] !== '\n') out[i] = ' '
    }
  }
  return out.join('')
}

function maskProtectedText(content) {
  const spans = []
  for (const m of content.matchAll(/```[\s\S]*?```/g)) spans.push([m.index, m.index + m[0].length])
  for (const m of content.matchAll(/^>.*$/gm)) spans.push([m.index, m.index + m[0].length])
  for (const m of content.matchAll(/`[^`\n]+`/g)) {
    const start = m.index
    const before = content.slice(Math.max(0, start - 20), start)
    if (/MEDIA:\s*$/i.test(before)) continue
    const inner = m[0].slice(1, -1).trim()
    if (/^MEDIA:/i.test(inner)) continue
    spans.push([start, start + m[0].length])
  }
  if (content.includes('"') && content.includes('MEDIA:')) {
    for (const m of content.matchAll(/(?<=[:,{\[])\s*"((?:[^"\\\n]|\\.)*)"/g)) {
      if (/MEDIA:\s*(?:~\/|\/)/i.test(m[1])) {
        const quoteStart = m.index + m[0].indexOf('"') + 1
        spans.push([quoteStart, quoteStart + m[1].length])
      }
    }
  }
  return blankSpans(content, spans)
}

function decodeDataImageUrl(url, maxBytes = MAX_OUTBOUND_IMAGE_BYTES) {
  const match = /^data:image\/(?:png|jpeg|jpg|gif|webp|bmp);base64,([A-Za-z0-9+/=\s]+)$/i.exec(url.trim())
  if (!match) return null
  const b64 = match[1].replace(/\s+/g, '')
  if (b64.length * 0.75 > maxBytes + 16) return null
  const data = Buffer.from(b64, 'base64')
  if (!data.length || data.length > maxBytes) return null
  const sniffed = sniffImage(data)
  if (!sniffed) return null
  if (sniffed.mime === 'image/bmp') {
    const converted = sipsConvert(data, '.bmp', { maxDim: 2048, quality: 88 })
    if (!converted) return null
    return { data: converted.data, mime: converted.mime, size: converted.data.length }
  }
  return { data, mime: sniffed.mime, size: data.length }
}

const CJK_STOP = '（）〈〉《》：，。；！？、\u201c\u201d\u2018\u2019【】'
const MEDIA_IMAGE_RE = new RegExp(
  '[`"\'*_]{0,3}MEDIA:\\s*(?<path>`[^`\\n]+?`|"[^"\\n]+?"|\'[^\'\\n]+?\'|' +
  '(?:~\\/|\\/)\\S+?(?:[^\\S\\n]+\\S+?)*?\\.(?:jpeg|webp|png|jpg|gif|bmp))' +
  '(?=[\\s`"\'*_,;:)\\]}\\[' + CJK_STOP + '<]|MEDIA:|\\.(?:\\s|$)|$)[`"\'*_]{0,3}\\.?',
  'gi'
)
const MD_IMAGE_RE = /!\[([^\]]*)\]\(([^)\n]+)\)/g
const HTML_IMAGE_RE = /<img\s+[^>]*src=(?:"([^"\n]+)"|'([^'\n]+)'|([^\s"'<>]+))[^>]*\/?>\s*(?:<\/img>)?/gi

export async function extractOutboundImages(rawText, {
  readLocal = readSafeLocalImage,
  fetchRemote = fetchSafeRemoteImage,
  maxImages = MAX_OUTBOUND_IMAGES
} = {}) {
  if (typeof rawText !== 'string' || !rawText) return { text: '', images: [] }
  const scan = maskProtectedText(rawText)
  const candidates = []

  for (const m of scan.matchAll(MD_IMAGE_RE)) {
    candidates.push({ start: m.index, end: m.index + m[0].length, kind: 'md', alt: m[1].trim(), target: m[2].trim() })
  }
  for (const m of scan.matchAll(HTML_IMAGE_RE)) {
    const target = (m[1] ?? m[2] ?? m[3] ?? '').trim()
    candidates.push({ start: m.index, end: m.index + m[0].length, kind: 'html', alt: '', target })
  }
  for (const m of scan.matchAll(MEDIA_IMAGE_RE)) {
    const target = m.groups?.path ?? ''
    candidates.push({ start: m.index, end: m.index + m[0].length, kind: 'media', alt: '', target })
  }
  if (!candidates.length) return { text: rawText, images: [] }

  candidates.sort((a, b) => a.start - b.start || (b.end - b.start) - (a.end - a.start))
  const nonOverlapping = []
  let cursor = 0
  for (const c of candidates) {
    if (c.start < cursor) continue
    nonOverlapping.push(c)
    cursor = c.end
  }

  const images = []
  const seenHash = new Set()
  const removeSpans = []

  for (const c of nonOverlapping) {
    if (images.length >= maxImages) break
    let resolved = null
    if (c.kind === 'media') {
      resolved = readLocal(c.target)
    } else if (/^data:image\//i.test(c.target)) {
      resolved = decodeDataImageUrl(c.target)
    } else if (/^https:\/\//i.test(c.target)) {
      resolved = await fetchRemote(c.target)
    } else if (/^(?:file:\/\/\/|~\/|\/)/.test(c.target)) {
      resolved = readLocal(c.target)
    }
    if (!resolved) continue
    removeSpans.push([c.start, c.end])
    const sha256 = createHash('sha256').update(resolved.data).digest('hex')
    if (seenHash.has(sha256)) continue
    seenHash.add(sha256)
    images.push({
      data: resolved.data,
      mime: resolved.mime,
      size: resolved.size,
      sha256,
      ...(c.alt ? { alt: c.alt.slice(0, 120) } : {})
    })
  }

  if (!removeSpans.length) return { text: rawText, images: [] }
  let cleaned = ''
  let prev = 0
  for (const [start, end] of removeSpans) {
    cleaned += rawText.slice(prev, start)
    prev = end
  }
  cleaned += rawText.slice(prev)
  cleaned = cleaned.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim()
  return { text: cleaned, images }
}

export function createMediaStore({
  uploadTtlMs = 15 * 60 * 1000,
  outboundTtlMs = 30 * 60 * 1000,
  maxUploads = 40,
  maxUploadBytesTotal = 64 * 1024 * 1024,
  maxOutboundTurns = 32,
  maxOutboundBytesTotal = 64 * 1024 * 1024
} = {}) {
  const uploads = new Map()
  let uploadBytes = 0
  const outbound = new Map()
  let outboundBytes = 0

  function pruneUploads(now = Date.now()) {
    for (const [id, entry] of uploads) {
      if (now - entry.createdAt > uploadTtlMs) {
        uploadBytes -= entry.size
        uploads.delete(id)
      }
    }
    while (uploads.size > maxUploads || uploadBytes > maxUploadBytesTotal) {
      const oldest = uploads.keys().next().value
      if (!oldest) break
      const entry = uploads.get(oldest)
      uploadBytes -= entry.size
      uploads.delete(oldest)
    }
  }

  function pruneOutbound(now = Date.now()) {
    for (const [key, entry] of outbound) {
      if (now - entry.createdAt > outboundTtlMs) {
        outboundBytes -= entry.totalBytes
        outbound.delete(key)
      }
    }
    while (outbound.size > maxOutboundTurns || outboundBytes > maxOutboundBytesTotal) {
      const oldest = outbound.keys().next().value
      if (!oldest) break
      const entry = outbound.get(oldest)
      outboundBytes -= entry.totalBytes
      outbound.delete(oldest)
    }
  }

  return {
    saveUpload(device, item) {
      pruneUploads()
      const id = randomBytes(16).toString('hex')
      const entry = { device, mime: item.mime, data: item.data, size: item.size, createdAt: Date.now() }
      uploads.set(id, entry)
      uploadBytes += entry.size
      pruneUploads()
      return { id, mime: entry.mime, size: entry.size }
    },
    getUpload(device, id) {
      pruneUploads()
      const entry = uploads.get(id)
      if (!entry || entry.device !== device) return null
      return entry
    },
    async resolveOutbound(device, runId, rawOutput, extractOpts) {
      pruneOutbound()
      const output = typeof rawOutput === 'string' ? rawOutput : ''
      const outputHash = createHash('sha256').update(output).digest('hex')
      const key = device + '\0' + runId
      const cached = outbound.get(key)
      if (cached && cached.outputHash === outputHash) {
        return { text: cached.text, images: cached.meta }
      }
      const extracted = await extractOutboundImages(output, extractOpts)
      if (!extracted.images.length) {
        return { text: extracted.text, images: [] }
      }
      if (cached) {
        outboundBytes -= cached.totalBytes
        outbound.delete(key)
      }
      const items = new Map()
      const meta = []
      let totalBytes = 0
      extracted.images.forEach((img, index) => {
        const id = createHash('sha256')
          .update(device + '\0' + runId + '\0' + index + '\0' + img.sha256)
          .digest('hex').slice(0, 32)
        items.set(id, { id, mime: img.mime, size: img.size, alt: img.alt, data: img.data, preview: null })
        meta.push({ id, mime: img.mime, size: img.size, ...(img.alt ? { alt: img.alt } : {}) })
        totalBytes += img.size
      })
      outbound.set(key, { outputHash, text: extracted.text, items, meta, totalBytes, createdAt: Date.now() })
      outboundBytes += totalBytes
      pruneOutbound()
      return { text: extracted.text, images: meta }
    },
    getOutboundImage(device, runId, mediaId) {
      pruneOutbound()
      const entry = outbound.get(device + '\0' + runId)
      return entry?.items.get(mediaId) ?? null
    }
  }
}
