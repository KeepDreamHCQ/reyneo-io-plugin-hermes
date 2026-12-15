import {
  files, timers,
  type AbortSignal, type AudioCapture, type AudioSource, type RecordingSegment,
  type SpeechError, type SpeechRecognition, type SpeechResult, type SpeechSession, type Timeout
} from 'rapp'
import { allowAction, cutCommand, joinWords, voiceAction, type Mic } from './speech.ts'

export const VOICE_TMP_DIR = 'voice_tmp'

export type ConcurrentPreviewState = {
  mode: 'unknown' | 'supported' | 'unsupported'
}

export type AudioCaptureTiming = {
  noSpeechMs?: number
  silenceAfterSpeechMs?: number
  minSpeechMs?: number
  speechOnsetMs?: number
  maxUtteranceMs?: number
  earlyFinishDelayMs?: number
}

export type AudioUtteranceResult =
  | { kind: 'aborted' }
  | { kind: 'silence' }
  | { kind: 'fallbackText'; text: string }
  | { kind: 'segments'; segments: readonly RecordingSegment[] }

export type CaptureAudioOptions = {
  delivery: 'binary' | 'json'
  asr?: SpeechRecognition
  previewState?: ConcurrentPreviewState
  preview?: (text: string) => void
  onSpeechStart?: () => void
  onFlush?: (flush: () => void) => void
  allowEarlyFinish?: () => boolean
  isCommand?: (text: string) => boolean
  timing?: AudioCaptureTiming
}

let clipSeq = 0

function errorCode(error: unknown): string {
  const err = error as { code?: string; data?: string | { code?: string } }
  try {
    const data = typeof err?.data === 'string' ? JSON.parse(err.data) : err?.data
    return String(data?.code ?? err?.code ?? '')
  } catch { return String(err?.code ?? '') }
}

/** 眼镜优先选择全天智记增强语音通道（microphone.24h），其余回退到同端任意来源。 */
export function selectAudioSource(sources: readonly AudioSource[], mic: Mic): AudioSource | null {
  if (mic === 'glasses') {
    return sources.find(s => s.kind === 'glasses' && s.channelId === 'microphone.24h')
      ?? sources.find(s => s.kind === 'glasses')
      ?? null
  }
  return sources.find(s => s.kind === 'phone') ?? null
}

/** 计算 16-bit little-endian PCM 帧的归一化 RMS 能量（0..1）。 */
export function pcm16Rms(bytes: Uint8Array | readonly number[]): number {
  const len = bytes.length
  const sampleCount = Math.floor(len / 2)
  if (sampleCount <= 0) return 0
  let sumSq = 0
  if (bytes instanceof Uint8Array) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, sampleCount * 2)
    for (let i = 0; i < sampleCount; i++) {
      const sample = view.getInt16(i * 2, true) / 32768
      sumSq += sample * sample
    }
  } else {
    for (let i = 0; i < sampleCount; i++) {
      const lo = bytes[i * 2] & 0xff
      const hi = bytes[i * 2 + 1] & 0xff
      let val = lo | (hi << 8)
      if (val >= 0x8000) val -= 0x10000
      const sample = val / 32768
      sumSq += sample * sample
    }
  }
  return Math.sqrt(sumSq / sampleCount)
}

function frameDurationMs(frame: { sampleRate: number; channels: number; bytes: Uint8Array | readonly number[] }): number {
  const sr = frame.sampleRate > 0 ? frame.sampleRate : 16000
  const ch = frame.channels > 0 ? frame.channels : 1
  const samples = Math.floor(frame.bytes.length / (2 * ch))
  if (samples <= 0) return 20
  return Math.max(1, (samples / sr) * 1000)
}

export async function unlinkSegments(segments: readonly Pick<RecordingSegment, 'path'>[]): Promise<void> {
  for (const seg of segments) {
    if (seg?.path) {
      try { await files.promises.unlink(seg.path) } catch { /* 忽略已删除或不存在 */ }
    }
  }
}

export async function cleanupTempRecordings(): Promise<void> {
  try { await files.promises.rm(VOICE_TMP_DIR, { recursive: true, force: true }) } catch { /* 忽略 */ }
}

type SinglePassOutcome = AudioUtteranceResult | { kind: 'retrySolo' }

function recordSinglePass(
  capture: AudioCapture,
  source: AudioSource,
  mic: Mic,
  signal: AbortSignal,
  opts: CaptureAudioOptions,
  allowPreview: boolean
): Promise<SinglePassOutcome> {
  const timing = opts.timing ?? {}
  const noSpeechMs = timing.noSpeechMs ?? 5000
  const silenceAfterSpeechMs = timing.silenceAfterSpeechMs ?? 950
  const minSpeechMs = timing.minSpeechMs ?? 350
  const speechOnsetMs = timing.speechOnsetMs ?? 160
  const maxUtteranceMs = timing.maxUtteranceMs ?? 20000
  const earlyFinishDelayMs = timing.earlyFinishDelayMs ?? 250

  return new Promise((resolve, reject) => {
    if (signal.aborted) return resolve({ kind: 'aborted' })

    let settled = false
    let finishing = false
    let started = false
    let epoch: number | null = null
    let noiseFloor = 0.008
    let onsetMs = 0
    let speechMs = 0
    let silentMs = 0
    let speaking = false
    let noSpeechTimer: Timeout | undefined
    let maxTimer: Timeout | undefined
    let earlyTimer: Timeout | undefined

    let previewId = ''
    let previewStarted = false
    let previewText = ''
    type PreviewNotice = SpeechResult | SpeechSession | SpeechError
    const previewEarly: PreviewNotice[] = []
    const previewParts = new Map<string, SpeechResult>()
    let previewUnsubs: Array<() => void> = []

    const captureUnsubs: Array<() => void> = []

    function detachPreview() {
      for (const off of previewUnsubs) off()
      previewUnsubs = []
    }

    async function cancelPreview() {
      detachPreview()
      const id = previewId
      previewId = ''
      if (id && opts.asr) {
        try { await opts.asr.cancel(id) } catch { /* 忽略 */ }
      }
    }

    function detachAll() {
      opts.onFlush?.(() => {})
      if (noSpeechTimer !== undefined) { timers.clearTimeout(noSpeechTimer); noSpeechTimer = undefined }
      if (maxTimer !== undefined) { timers.clearTimeout(maxTimer); maxTimer = undefined }
      if (earlyTimer !== undefined) { timers.clearTimeout(earlyTimer); earlyTimer = undefined }
      for (const off of captureUnsubs) off()
      captureUnsubs.length = 0
      detachPreview()
      signal.removeEventListener('abort', onAbort)
    }

    function done(outcome: SinglePassOutcome) {
      if (settled) return
      settled = true
      detachAll()
      resolve(outcome)
    }

    function fail(err: unknown) {
      if (settled) return
      settled = true
      detachAll()
      if (signal.aborted) resolve({ kind: 'aborted' })
      else reject(err)
    }

    async function stopStreamQuietly() {
      try { await capture.stopStream() } catch { /* 忽略 */ }
    }

    async function finishRecording() {
      if (settled || finishing) return
      finishing = true
      detachAll()
      await cancelPreview()
      if (!started) return done(signal.aborted ? { kind: 'aborted' } : { kind: 'silence' })
      let segments: readonly RecordingSegment[] = []
      try {
        const res = await capture.stopRecording()
        segments = res.segments ?? []
      } catch (err) {
        await stopStreamQuietly()
        if (signal.aborted) return done({ kind: 'aborted' })
        return fail(err)
      }
      await stopStreamQuietly()
      if (signal.aborted) {
        await unlinkSegments(segments)
        return done({ kind: 'aborted' })
      }
      const hasAudio = segments.some(seg => seg.bytes > 44 || seg.sampleCount > 0)
      if ((!speaking || !hasAudio) && previewText.trim()) {
        await unlinkSegments(segments)
        if (opts.previewState) opts.previewState.mode = 'unsupported'
        return done({ kind: 'fallbackText', text: previewText.trim() })
      }
      if (!speaking || !segments.length || !hasAudio) {
        await unlinkSegments(segments)
        return done({ kind: 'silence' })
      }
      return done({ kind: 'segments', segments })
    }

    async function cancelAll(reason?: unknown, isSilence = false, retrySolo = false) {
      if (settled || finishing) return
      finishing = true
      detachAll()
      await cancelPreview()
      if (started) {
        let cancelled = false
        try {
          await capture.cancelRecording()
          cancelled = true
        } catch { /* 取消失败时不直接用 stopStream 兜底发布，除非后续不再录音 */ }
        if (cancelled) await stopStreamQuietly()
      }
      if (signal.aborted) return done({ kind: 'aborted' })
      if (retrySolo) return done({ kind: 'retrySolo' })
      if (isSilence) {
        if (previewText.trim()) {
          if (opts.previewState) opts.previewState.mode = 'unsupported'
          return done({ kind: 'fallbackText', text: previewText.trim() })
        }
        return done({ kind: 'silence' })
      }
      if (reason !== undefined) return fail(reason)
      return done({ kind: 'aborted' })
    }

    function onAbort() {
      void cancelAll(undefined, false)
    }

    function handleFrame(frame: {
      sourceId: string; epoch: number; sampleRate: number; channels: number; bytes: Uint8Array | readonly number[]
    }) {
      if (settled || finishing || !started) return
      if (epoch !== null && frame.epoch !== epoch) return
      if (frame.sourceId !== source.sourceId) return
      const ms = frameDurationMs(frame)
      const rms = pcm16Rms(frame.bytes)
      const threshold = Math.max(0.015, noiseFloor * 2.5)
      if (rms >= threshold) {
        silentMs = 0
        onsetMs += ms
        speechMs += ms
        if (!speaking && onsetMs >= speechOnsetMs) {
          speaking = true
          if (noSpeechTimer !== undefined) { timers.clearTimeout(noSpeechTimer); noSpeechTimer = undefined }
          opts.onSpeechStart?.()
        }
      } else if (!speaking) {
        onsetMs = Math.max(0, onsetMs - ms)
        noiseFloor = Math.min(0.03, Math.max(0.005, noiseFloor * 0.92 + rms * 0.08))
      } else {
        silentMs += ms
        if (speechMs >= minSpeechMs && silentMs >= silenceAfterSpeechMs) {
          void finishRecording()
        }
      }
    }

    function handlePreviewNotice(event: PreviewNotice) {
      if (settled || finishing) return
      if (!previewId) { previewEarly.push(event); return }
      if (event.sessionId !== previewId) return
      if ('code' in event) {
        const code = errorCode(event)
        if (opts.previewState && /BUSY|UNSUPPORTED|UNAVAILABLE|UNCONFIGURED|NOT_CONNECTED/.test(code)) {
          opts.previewState.mode = 'unsupported'
        }
        void cancelPreview()
        return
      }
      if ('state' in event) {
        if (event.state === 'completed' || event.state === 'cancelled') detachPreview()
        return
      }
      if (event.source !== mic) return
      const old = previewParts.get(event.segmentId)
      if (old && (old.revision > event.revision ||
        (old.revision === event.revision && (old.isFinal || !event.isFinal)))) return
      previewParts.set(event.segmentId, event)
      previewText = Array.from(previewParts.values()).reduce((s, p) => joinWords(s, p.text), '')
      opts.preview?.(previewText)
      const matchesCmd = opts.isCommand ? opts.isCommand(previewText) : voiceAction(previewText) !== null
      if (event.isFinal && speaking && speechMs >= minSpeechMs && earlyTimer === undefined &&
          (cutCommand(previewText) !== null || matchesCmd ||
            (opts.allowEarlyFinish?.() && allowAction(previewText)))) {
        earlyTimer = timers.setTimeout(() => {
          earlyTimer = undefined
          void finishRecording()
        }, earlyFinishDelayMs)
      }
    }

    async function maybeStartPreview() {
      if (!allowPreview || !opts.asr || !opts.preview) return
      if (opts.previewState?.mode === 'unsupported') return
      const asr = opts.asr
      const caps = await asr.capabilities().catch(() => null)
      if (settled || finishing || signal.aborted) return
      if (!caps?.available || !caps.sources.includes(mic)) {
        if (opts.previewState) opts.previewState.mode = 'unsupported'
        return
      }
      previewUnsubs = [
        asr.onResult(handlePreviewNotice),
        asr.onState(handlePreviewNotice),
        asr.onError(handlePreviewNotice)
      ]
      previewStarted = true
      try {
        const session = await asr.start({ source: mic, language: 'zh-CN' })
        previewId = session.sessionId
        if (settled || finishing || signal.aborted || session.source !== mic) {
          void cancelPreview()
          return
        }
        if (opts.previewState?.mode === 'unknown') opts.previewState.mode = 'supported'
        for (const ev of previewEarly) handlePreviewNotice(ev)
        previewEarly.length = 0
        handlePreviewNotice(session)
      } catch (err) {
        detachPreview()
        previewEarly.length = 0
        const code = errorCode(err)
        if (opts.previewState && /BUSY|UNSUPPORTED|UNAVAILABLE|UNCONFIGURED|NOT_CONNECTED/.test(code)) {
          opts.previewState.mode = 'unsupported'
        }
      }
    }

    if (opts.delivery === 'binary') {
      captureUnsubs.push(capture.onBinaryData(handleFrame))
    } else {
      captureUnsubs.push(capture.onData(handleFrame))
    }
    captureUnsubs.push(capture.onSourceChanged(change => {
      if (settled || finishing) return
      if (change.stopped || change.lost?.includes(source.sourceId)) {
        if (previewStarted && opts.previewState && opts.previewState.mode !== 'unsupported') {
          opts.previewState.mode = 'unsupported'
          void cancelAll(undefined, false, true)
        } else {
          void cancelAll({ code: 'SOURCE_LOST' })
        }
      }
    }))
    captureUnsubs.push(capture.onError(err => {
      if (settled || finishing) return
      if (previewStarted && opts.previewState && opts.previewState.mode !== 'unsupported') {
        opts.previewState.mode = 'unsupported'
        void cancelAll(undefined, false, true)
      } else {
        void cancelAll(err)
      }
    }))
    captureUnsubs.push(capture.onRecordingEnded(evt => {
      if (settled || finishing) return
      finishing = true
      detachAll()
      void (async () => {
        await cancelPreview()
        await stopStreamQuietly()
        const segments = evt.segments ?? []
        if (signal.aborted) {
          await unlinkSegments(segments)
          return done({ kind: 'aborted' })
        }
        const hasAudio = segments.some(seg => seg.bytes > 44 || seg.sampleCount > 0)
        if (evt.published && segments.length && speaking && hasAudio) {
          return done({ kind: 'segments', segments })
        }
        await unlinkSegments(segments)
        if (previewText.trim()) {
          if (opts.previewState) opts.previewState.mode = 'unsupported'
          return done({ kind: 'fallbackText', text: previewText.trim() })
        }
        return done({ kind: 'silence' })
      })()
    }))

    signal.addEventListener('abort', onAbort)
    opts.onFlush?.(() => {
      if (settled || finishing) return
      if (speaking) void finishRecording()
      else void cancelAll(undefined, true)
    })

    const stem = 'clip_' + Date.now() + '_' + (++clipSeq)
    capture.startRecording({
      sources: [source],
      mode: 'independent',
      onSourceLoss: 'stopAll',
      delivery: opts.delivery,
      destination: { directory: VOICE_TMP_DIR, stem }
    }).then(status => {
      if (settled || finishing) {
        if (!signal.aborted) void stopStreamQuietly()
        return
      }
      started = true
      epoch = status.epoch
      if (signal.aborted) {
        void cancelAll(undefined, false)
        return
      }
      noSpeechTimer = timers.setTimeout(() => {
        noSpeechTimer = undefined
        void cancelAll(undefined, true)
      }, noSpeechMs)
      maxTimer = timers.setTimeout(() => {
        maxTimer = undefined
        if (speaking) void finishRecording()
        else void cancelAll(undefined, true)
      }, maxUtteranceMs)
      void maybeStartPreview()
    }).catch(err => {
      fail(err)
    })
  })
}

export async function captureAudioUtterance(
  capture: AudioCapture,
  source: AudioSource,
  mic: Mic,
  signal: AbortSignal,
  opts: CaptureAudioOptions
): Promise<AudioUtteranceResult> {
  const first = await recordSinglePass(capture, source, mic, signal, opts, true)
  if (first.kind === 'retrySolo') {
    if (signal.aborted) return { kind: 'aborted' }
    const retry = await recordSinglePass(capture, source, mic, signal, opts, false)
    return retry.kind === 'retrySolo' ? { kind: 'silence' } : retry
  }
  return first
}
