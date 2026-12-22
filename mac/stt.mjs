import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { spawn } from 'node:child_process'
import { homedir, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

export const MAX_AUDIO_UPLOAD_BYTES = 10 * 1024 * 1024

const HEIC_BRANDS = new Set(['heic', 'heix', 'hevc', 'hevx', 'mif1', 'msf1'])

export function sniffAudio(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 4) return null
  if (buf.length >= 12 &&
      buf.subarray(0, 4).toString('ascii') === 'RIFF' &&
      buf.subarray(8, 12).toString('ascii') === 'WAVE') {
    return { mime: 'audio/wav', ext: '.wav' }
  }
  if (buf.subarray(0, 4).toString('ascii') === 'OggS') {
    return { mime: 'audio/ogg', ext: '.ogg' }
  }
  if (buf.subarray(0, 4).toString('ascii') === 'fLaC') {
    return { mime: 'audio/flac', ext: '.flac' }
  }
  if (buf.length >= 12 && buf.subarray(4, 8).toString('ascii') === 'ftyp') {
    const brand = buf.subarray(8, 12).toString('ascii').toLowerCase()
    if (!HEIC_BRANDS.has(brand)) return { mime: 'audio/mp4', ext: '.m4a' }
    return null
  }
  if (buf[0] === 0x1a && buf[1] === 0x45 && buf[2] === 0xdf && buf[3] === 0xa3) {
    return { mime: 'audio/webm', ext: '.webm' }
  }
  if (buf.subarray(0, 3).toString('ascii') === 'ID3') {
    return { mime: 'audio/mpeg', ext: '.mp3' }
  }
  if (buf[0] === 0xff && (buf[1] & 0xe0) === 0xe0 && (buf[1] & 0x06) !== 0) {
    return { mime: 'audio/mpeg', ext: '.mp3' }
  }
  return null
}

export function isSilentPcmWav(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 44) return false
  if (buf.subarray(0, 4).toString('ascii') !== 'RIFF' || buf.subarray(8, 12).toString('ascii') !== 'WAVE') {
    return false
  }
  let pos = 12
  let audioFormat = 0
  let bitsPerSample = 0
  let dataStart = -1
  let dataEnd = -1
  while (pos + 8 <= buf.length) {
    const id = buf.subarray(pos, pos + 4).toString('ascii')
    const size = buf.readUInt32LE(pos + 4)
    const bodyStart = pos + 8
    const bodyEnd = Math.min(buf.length, bodyStart + size)
    if (id === 'fmt ' && bodyStart + 16 <= buf.length) {
      audioFormat = buf.readUInt16LE(bodyStart)
      bitsPerSample = buf.readUInt16LE(bodyStart + 14)
    } else if (id === 'data') {
      dataStart = bodyStart
      dataEnd = bodyEnd
      break
    }
    pos = bodyStart + size + (size & 1)
  }
  if (audioFormat !== 1 || bitsPerSample !== 16 || dataStart < 0 || dataEnd - dataStart < 2) return false
  let peak = 0
  for (let i = dataStart; i + 1 < dataEnd; i += 2) {
    const v = Math.abs(buf.readInt16LE(i))
    if (v > peak) {
      peak = v
      if (peak >= 64) return false
    }
  }
  return true
}

function makeSttError(status, message) {
  const err = new Error(message)
  err.status = status
  return err
}

export function defaultHermesBin() {
  const managed = join(homedir(), '.hermes/hermes-agent/.hermes/bin/hermes')
  if (existsSync(managed)) return managed
  return join(homedir(), '.local/bin/hermes')
}

export function resolveHermesRuntime(hermesBin = defaultHermesBin()) {
  let current = hermesBin
  for (let hop = 0; hop < 4; hop++) {
    if (!existsSync(current)) return null
    let text
    try { text = readFileSync(current, 'utf8') } catch { return null }
    if (!text.startsWith('#!')) return null
    const execMatch = /^\s*exec\s+(?:"([^"]+)"|'([^']+)'|(\S+))/m.exec(text)
    if (!execMatch) return null
    const target = execMatch[1] || execMatch[2] || execMatch[3]
    const unescaped = text.replaceAll(`'"'"'`, `'`)
    const repoMatch = /sys\.path\.insert\(\s*0\s*,\s*['"]([^'"]+)['"]\s*\)/.exec(unescaped)
    if (/python/i.test(target)) {
      const repo = repoMatch?.[1] ?? dirname(dirname(dirname(current)))
      if (existsSync(target) && existsSync(repo)) {
        return { python: target, repo }
      }
      return null
    }
    if (target === current) return null
    current = target
  }
  return null
}

const WORKER_SCRIPT = [
  'import json, os, sys',
  'out = os.fdopen(os.dup(1), "w", encoding="utf-8", buffering=1)',
  'os.dup2(2, 1)',
  'sys.stdout = sys.stderr',
  'repo = sys.argv[1]',
  'os.environ.pop("PYTHONHOME", None)',
  'os.environ.pop("PYTHONPATH", None)',
  'os.environ.pop("HERMES_LOCAL_STT_LANGUAGE", None)',
  'sys.path.insert(0, repo)',
  'sys._hermes_pin_default_home = True',
  'import hermes_bootstrap',
  'if not os.environ.get("HERMES_HOME"):',
  '    from hermes_constants import get_default_hermes_root',
  '    os.environ["HERMES_HOME"] = str(get_default_hermes_root())',
  'if not os.environ.get("HERMES_LOCAL_STT_COMMAND"):',
  '    _envp = os.path.join(os.environ.get("HERMES_HOME") or os.path.expanduser("~/.hermes"), ".env")',
  '    try:',
  '        for _line in open(_envp, encoding="utf-8", errors="replace"):',
  '            _line = _line.strip()',
  '            if _line.startswith("HERMES_LOCAL_STT_COMMAND="):',
  '                _val = _line.split("=", 1)[1].strip()',
  '                if len(_val) >= 2 and _val[0] == _val[-1] and _val[0] in (chr(34), chr(39)):',
  '                    _val = _val[1:-1]',
  '                os.environ["HERMES_LOCAL_STT_COMMAND"] = _val',
  '                break',
  '    except OSError:',
  '        pass',
  'from speech.transcription import transcriber as _tr',
  '_orig_load = _tr._load_stt_config',
  '_DEFAULT_ZH_PROMPT = "以下是普通话简体中文语音，可能夹杂英文。常见口令：发送、发送消息、暂停、继续、上一页、下一页、清空草稿、结束、打开选项、插入对话、允许、over over。"',
  'def _auto_lang_stt_config():',
  '    raw = _orig_load()',
  '    if not isinstance(raw, dict):',
  '        return {}',
  '    cfg = dict(raw)',
  '    cfg["language"] = ""',
  '    if not (isinstance(cfg.get("prompt"), str) and cfg["prompt"].strip()):',
  '        cfg["prompt"] = _DEFAULT_ZH_PROMPT',
  '    for key, val in list(cfg.items()):',
  '        if isinstance(val, dict) and ("language" in val or "language_code" in val):',
  '            sub = dict(val)',
  '            if "language" in sub:',
  '                sub["language"] = ""',
  '            if "language_code" in sub:',
  '                sub["language_code"] = ""',
  '            cfg[key] = sub',
  '    return cfg',
  '_tr._load_stt_config = _auto_lang_stt_config',
  'from speech.voice.mode import transcribe_recording',
  'def _is_unavailable(err_text):',
  '    low = (err_text or "").lower()',
  '    return any(k in low for k in (',
  '        "stt is disabled",',
  '        "no stt provider available",',
  '        "not configured",',
  '        "not installed",',
  '        "api key",',
  '        "no xai credentials",',
  '        "not registered",',
  '        "disabled in config",',
  '        "transcription is disabled",',
  '    ))',
  'for line in sys.stdin:',
  '    line = line.strip()',
  '    if not line:',
  '        continue',
  '    try:',
  '        req = json.loads(line)',
  '        path = req.get("path", "")',
  '        res = transcribe_recording(path)',
  '        if res.get("success"):',
  '            out.write(json.dumps({"ok": True, "text": str(res.get("transcript") or "").strip()}, ensure_ascii=False) + "\\n")',
  '        else:',
  '            err = str(res.get("error") or "Transcription failed")',
  '            if "empty transcript" in err.lower():',
  '                out.write(json.dumps({"ok": True, "text": ""}, ensure_ascii=False) + "\\n")',
  '            else:',
  '                out.write(json.dumps({"ok": False, "unavailable": _is_unavailable(err)}, ensure_ascii=False) + "\\n")',
  '    except Exception:',
  '        out.write(json.dumps({"ok": False, "unavailable": False}, ensure_ascii=False) + "\\n")',
  '    out.flush()',
].join('\n')

export function createHermesTranscriber({
  hermesBin = defaultHermesBin(),
  timeoutMs = 45000
} = {}) {
  let child = null
  let buffer = ''
  let pending = null
  let closed = false
  let queue = Promise.resolve()

  function killChild(reason) {
    const proc = child
    child = null
    buffer = ''
    if (pending) {
      const current = pending
      pending = null
      clearTimeout(current.timer)
      current.reject(reason ?? makeSttError(502, 'STT worker exited'))
    }
    if (proc) {
      try { proc.stdin?.end() } catch { /* ignore */ }
      try { proc.kill('SIGTERM') } catch { /* ignore */ }
    }
  }

  function ensureWorker() {
    if (closed) throw makeSttError(503, 'STT closed')
    if (child && child.exitCode === null && !child.killed) return child
    const runtime = resolveHermesRuntime(hermesBin)
    if (!runtime) throw makeSttError(503, 'Hermes runtime unavailable')
    const env = { ...process.env }
    delete env.PYTHONHOME
    delete env.PYTHONPATH
    delete env.HERMES_LOCAL_STT_LANGUAGE
    if (!env.PATH) env.PATH = '/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin'
    const proc = spawn(runtime.python, ['-I', '-u', '-c', WORKER_SCRIPT, runtime.repo], {
      cwd: dirname(runtime.repo),
      env,
      stdio: ['pipe', 'pipe', 'ignore']
    })
    child = proc
    buffer = ''
    proc.stdout.setEncoding('utf8')
    proc.stdout.on('data', chunk => {
      if (child !== proc) return
      buffer += chunk
      let nl
      while ((nl = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, nl).trim()
        buffer = buffer.slice(nl + 1)
        if (!line || !pending) continue
        const current = pending
        pending = null
        clearTimeout(current.timer)
        try {
          current.resolve(JSON.parse(line))
        } catch {
          current.reject(makeSttError(502, 'Invalid STT worker response'))
        }
      }
      if (buffer.length > 262144) killChild(makeSttError(502, 'STT response overflow'))
    })
    proc.on('error', () => {
      if (child === proc) killChild(makeSttError(503, 'STT worker failed to start'))
    })
    proc.on('exit', () => {
      if (child === proc) killChild(makeSttError(502, 'STT worker exited'))
    })
    return proc
  }

  function runFile(filePath) {
    return new Promise((resolve, reject) => {
      let proc
      try { proc = ensureWorker() } catch (err) { reject(err); return }
      const timer = setTimeout(() => {
        killChild(makeSttError(502, 'STT timed out'))
      }, timeoutMs)
      pending = { resolve, reject, timer }
      try {
        proc.stdin.write(JSON.stringify({ path: filePath }) + '\n')
      } catch {
        killChild(makeSttError(502, 'STT write failed'))
      }
    })
  }

  async function transcribeOne(audio) {
    if (audio.mime === 'audio/wav' && isSilentPcmWav(audio.data)) return { text: '' }
    const dir = mkdtempSync(join(tmpdir(), 'rayneo-stt-'))
    try {
      const ext = typeof audio.ext === 'string' && /^\.[a-z0-9]{1,8}$/i.test(audio.ext) ? audio.ext : '.wav'
      const filePath = join(dir, 'clip' + ext)
      writeFileSync(filePath, audio.data, { mode: 0o600 })
      const res = await runFile(filePath)
      if (!res || typeof res !== 'object') throw makeSttError(502, 'Invalid STT response')
      if (!res.ok) throw makeSttError(res.unavailable ? 503 : 502, 'STT failed')
      return { text: typeof res.text === 'string' ? res.text.trim() : '' }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }

  return {
    transcribe(audio) {
      const task = queue.then(() => transcribeOne(audio))
      queue = task.catch(() => {})
      return task
    },
    close() {
      closed = true
      killChild(makeSttError(503, 'STT closed'))
    }
  }
}
