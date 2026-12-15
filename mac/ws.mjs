import { createHash } from 'node:crypto'

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'

function encodeFrame(opcode, payload) {
  const body = Buffer.isBuffer(payload) ? payload : Buffer.from(payload ?? '', 'utf8')
  const len = body.length
  let header
  if (len < 126) {
    header = Buffer.from([0x80 | opcode, len])
  } else if (len <= 0xffff) {
    header = Buffer.alloc(4)
    header[0] = 0x80 | opcode
    header[1] = 126
    header.writeUInt16BE(len, 2)
  } else {
    header = Buffer.alloc(10)
    header[0] = 0x80 | opcode
    header[1] = 127
    header.writeBigUInt64BE(BigInt(len), 2)
  }
  return Buffer.concat([header, body])
}

function rejectUpgrade(socket, status, reason) {
  if (!socket.destroyed) {
    socket.end(`HTTP/1.1 ${status} ${reason}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`)
  }
}

export function splitSafeChunks(text, maxChars = 12000) {
  const out = []
  let i = 0
  while (i < text.length) {
    let end = Math.min(i + maxChars, text.length)
    if (end < text.length) {
      const code = text.charCodeAt(end - 1)
      if (code >= 0xd800 && code <= 0xdbff) end--
    }
    out.push(text.slice(i, end))
    i = end
  }
  return out
}

export function attachWebSocket(server, {
  path = '/ws',
  protocol = 'rayneo.hermes.v1',
  maxPayloadBytes = 65536,
  pingIntervalMs = 45000,
  allowRequest,
  onConnection
}) {
  server.on('upgrade', (req, socket, head) => {
    const urlPath = (req.url ?? '').split('?')[0]
    if (req.method !== 'GET' || urlPath !== path) return rejectUpgrade(socket, 404, 'Not Found')
    if (allowRequest && !allowRequest(req, socket)) return rejectUpgrade(socket, 403, 'Forbidden')
    const upgrade = String(req.headers.upgrade ?? '').toLowerCase()
    const key = typeof req.headers['sec-websocket-key'] === 'string' ? req.headers['sec-websocket-key'].trim() : ''
    if (upgrade !== 'websocket' || req.headers['sec-websocket-version'] !== '13' || !key) {
      return rejectUpgrade(socket, 400, 'Bad Request')
    }
    const offered = String(req.headers['sec-websocket-protocol'] ?? '')
      .split(',').map(s => s.trim()).filter(Boolean)
    const accept = createHash('sha1').update(key + WS_GUID).digest('base64')
    const headers = [
      'HTTP/1.1 101 Switching Protocols',
      'Upgrade: websocket',
      'Connection: Upgrade',
      `Sec-WebSocket-Accept: ${accept}`
    ]
    if (protocol && offered.includes(protocol)) headers.push(`Sec-WebSocket-Protocol: ${protocol}`)
    socket.setNoDelay(true)
    socket.write(headers.join('\r\n') + '\r\n\r\n')

    const decoder = new TextDecoder('utf-8', { fatal: true })
    let buffer = head?.length ? Buffer.from(head) : Buffer.alloc(0)
    let fragments = null
    let fragmentBytes = 0
    let closed = false
    let alive = true
    const listeners = { message: [], close: [] }

    const finish = () => {
      if (closed) return
      closed = true
      clearInterval(pingTimer)
      for (const fn of listeners.close) {
        try { fn() } catch { /* ignore */ }
      }
    }

    const sendFrame = (opcode, payload) => {
      if (closed || socket.destroyed || !socket.writable) return false
      socket.write(encodeFrame(opcode, payload))
      return true
    }

    const close = (code = 1000, reason = '') => {
      if (closed) return
      const text = Buffer.from(reason, 'utf8').subarray(0, 123)
      const payload = Buffer.alloc(2 + text.length)
      payload.writeUInt16BE(code, 0)
      text.copy(payload, 2)
      sendFrame(0x8, payload)
      finish()
      socket.end()
    }

    const pingTimer = setInterval(() => {
      if (closed || socket.destroyed) return
      if (!alive) {
        finish()
        socket.destroy()
        return
      }
      alive = false
      sendFrame(0x9, Buffer.alloc(0))
    }, pingIntervalMs)
    pingTimer.unref()

    const ws = {
      socket,
      get closed() { return closed },
      send(text) { return sendFrame(0x1, Buffer.from(String(text), 'utf8')) },
      close,
      onMessage(fn) { listeners.message.push(fn) },
      onClose(fn) { listeners.close.push(fn) }
    }

    const consume = () => {
      while (!closed && buffer.length >= 2) {
        const b0 = buffer[0]
        const b1 = buffer[1]
        const fin = (b0 & 0x80) !== 0
        const rsv = b0 & 0x70
        const opcode = b0 & 0x0f
        const masked = (b1 & 0x80) !== 0
        let length = b1 & 0x7f
        let offset = 2
        if (rsv !== 0 || !masked) return close(1002)
        if (length === 126) {
          if (buffer.length < 4) return
          length = buffer.readUInt16BE(2)
          offset = 4
        } else if (length === 127) {
          if (buffer.length < 10) return
          const big = buffer.readBigUInt64BE(2)
          if (big > BigInt(maxPayloadBytes)) return close(1009)
          length = Number(big)
          offset = 10
        }
        const isControl = (opcode & 0x08) !== 0
        if (isControl && (!fin || length > 125)) return close(1002)
        if (!isControl && length > maxPayloadBytes) return close(1009)
        if (buffer.length < offset + 4 + length) return
        const mask = buffer.subarray(offset, offset + 4)
        const payload = Buffer.allocUnsafe(length)
        for (let i = 0; i < length; i++) payload[i] = buffer[offset + 4 + i] ^ mask[i & 3]
        buffer = buffer.subarray(offset + 4 + length)
        alive = true

        if (opcode === 0x8) return close(1000)
        if (opcode === 0x9) { sendFrame(0xA, payload); continue }
        if (opcode === 0xA) continue

        if (opcode === 0x2) return close(1003)
        if (opcode === 0x1) {
          if (fragments) return close(1002)
          if (fin) {
            let text
            try { text = decoder.decode(payload) } catch { return close(1007) }
            for (const fn of listeners.message) fn(text)
          } else {
            fragments = [payload]
            fragmentBytes = payload.length
          }
        } else if (opcode === 0x0) {
          if (!fragments) return close(1002)
          fragmentBytes += payload.length
          if (fragmentBytes > maxPayloadBytes) return close(1009)
          fragments.push(payload)
          if (fin) {
            const full = Buffer.concat(fragments)
            fragments = null
            fragmentBytes = 0
            let text
            try { text = decoder.decode(full) } catch { return close(1007) }
            for (const fn of listeners.message) fn(text)
          }
        } else {
          return close(1002)
        }
      }
    }

    socket.on('data', chunk => {
      if (closed) return
      buffer = buffer.length ? Buffer.concat([buffer, chunk]) : chunk
      consume()
    })
    socket.on('close', finish)
    socket.on('error', finish)

    onConnection(ws, req)
    if (buffer.length) consume()
  })
}
