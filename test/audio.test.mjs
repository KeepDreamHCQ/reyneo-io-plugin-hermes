import './host.mjs'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { setTimeout as wait } from 'node:timers/promises'
import { mock } from './rapp.mjs'
const { captureAudioUtterance, pcm16Rms, selectAudioSource } = await import('../src/audio.ts')

function pcmFrame(amplitude, sampleCount = 320) {
  const buf = new Uint8Array(sampleCount * 2)
  const view = new DataView(buf.buffer)
  for (let i = 0; i < sampleCount; i++) {
    view.setInt16(i * 2, i % 2 === 0 ? amplitude : -amplitude, true)
  }
  return buf
}

function makeCaptureHarness() {
  const listeners = { data: [], binary: [], sourceChanged: [], error: [], ended: [] }
  const calls = []
  let epoch = 0
  let currentPath = ''
  const source = {
    sourceId: 'glasses-1', channelId: 'microphone.24h', kind: 'glasses',
    label: '全天智记', provenance: 'real', sampleRate: 16000, channels: 1, format: 'pcm_s16le'
  }
  let nextSegments = null
  const capture = {
    async capabilities() { return { available: true, provenance: 'real', binaryFrames: true, sources: [source] } },
    async sources() { return [source] },
    async startRecording(opts) {
      epoch++
      currentPath = `${opts.destination.directory}/${opts.destination.stem}.wav`
      calls.push({ op: 'startRecording', opts })
      return { delivery: opts.delivery ?? 'json', deliveryFailed: false, streaming: true, mode: opts.mode, onSourceLoss: opts.onSourceLoss, epoch, active: opts.sources, terminal: null, slotCount: 1 }
    },
    async stopRecording() {
      calls.push({ op: 'stopRecording' })
      const segments = nextSegments ?? [{
        path: currentPath, sourceId: source.sourceId, channelId: source.channelId,
        format: 'wav', sampleRate: 16000, channels: 1, epoch, sampleCount: 8000, bytes: 16044, durationMicros: 500000
      }]
      nextSegments = null
      return { delivery: 'binary', deliveryFailed: false, streaming: true, mode: 'independent', onSourceLoss: 'stopAll', epoch, active: [source], terminal: null, segments }
    },
    async cancelRecording() {
      calls.push({ op: 'cancelRecording' })
      return { delivery: 'binary', deliveryFailed: false, streaming: true, mode: 'independent', onSourceLoss: 'stopAll', epoch, active: [source], terminal: null, cancelled: true }
    },
    async stopStream() {
      calls.push({ op: 'stopStream' })
      return { delivery: 'binary', deliveryFailed: false, streaming: false, mode: null, onSourceLoss: null, epoch, active: [], terminal: null }
    },
    onData(fn) { listeners.data.push(fn); return () => { const i = listeners.data.indexOf(fn); if (i >= 0) listeners.data.splice(i, 1) } },
    onBinaryData(fn) { listeners.binary.push(fn); return () => { const i = listeners.binary.indexOf(fn); if (i >= 0) listeners.binary.splice(i, 1) } },
    onSourceChanged(fn) { listeners.sourceChanged.push(fn); return () => { const i = listeners.sourceChanged.indexOf(fn); if (i >= 0) listeners.sourceChanged.splice(i, 1) } },
    onError(fn) { listeners.error.push(fn); return () => { const i = listeners.error.indexOf(fn); if (i >= 0) listeners.error.splice(i, 1) } },
    onRecordingEnded(fn) { listeners.ended.push(fn); return () => { const i = listeners.ended.indexOf(fn); if (i >= 0) listeners.ended.splice(i, 1) } }
  }
  return {
    capture, source, calls, listeners,
    setNextSegments(segs) { nextSegments = segs },
    emitBinary(bytes, override = {}) {
      const frame = {
        sourceId: source.sourceId, channelId: source.channelId, epoch,
        sequence: 1, sampleOffset: 0, timestampMicros: 0, sampleRate: 16000, channels: 1, bytes,
        ...override
      }
      for (const fn of [...listeners.binary]) fn(frame)
    },
    emitError(err) { for (const fn of [...listeners.error]) fn(err) },
    emitSourceChanged(chg) { for (const fn of [...listeners.sourceChanged]) fn(chg) }
  }
}

function makeAsrHarness({ startError = null, available = true } = {}) {
  const callbacks = {}
  const calls = []
  let seq = 0
  const asr = {
    async capabilities() { return { available, streaming: true, maxDurationMs: 20000, defaultSource: 'glasses', sources: available ? ['glasses', 'phone'] : [] } },
    async start(opts) {
      calls.push({ op: 'start', opts })
      if (startError) throw startError
      return { sessionId: 'asr-' + (++seq), source: opts.source, state: 'recording' }
    },
    async finish(id) { calls.push({ op: 'finish', id }); return { sessionId: id, source: 'glasses', state: 'completed', text: '' } },
    async cancel(id) { calls.push({ op: 'cancel', id }); return { sessionId: id, source: 'glasses', state: 'cancelled' } },
    async status() { return { state: 'idle' } },
    onResult(fn) { callbacks.onResult = fn; return () => { if (callbacks.onResult === fn) delete callbacks.onResult } },
    onState(fn) { callbacks.onState = fn; return () => { if (callbacks.onState === fn) delete callbacks.onState } },
    onError(fn) { callbacks.onError = fn; return () => { if (callbacks.onError === fn) delete callbacks.onError } }
  }
  return { asr, callbacks, calls }
}

test('selectAudioSource 优先全天智记 microphone.24h，pcm16Rms 准确计算归一化能量', () => {
  const fourMic = { sourceId: 'g4', channelId: 'microphone.4mic', kind: 'glasses', label: '四麦', provenance: 'real', sampleRate: 16000, channels: 1, format: 'pcm_s16le' }
  const h24 = { sourceId: 'g24', channelId: 'microphone.24h', kind: 'glasses', label: '全天智记', provenance: 'real', sampleRate: 16000, channels: 1, format: 'pcm_s16le' }
  const phone = { sourceId: 'p1', channelId: 'mic', kind: 'phone', label: '手机', provenance: 'real', sampleRate: 16000, channels: 1, format: 'pcm_s16le' }
  assert.equal(selectAudioSource([fourMic, h24, phone], 'glasses')?.sourceId, 'g24')
  assert.equal(selectAudioSource([fourMic, phone], 'glasses')?.sourceId, 'g4')
  assert.equal(selectAudioSource([fourMic, phone], 'phone')?.sourceId, 'p1')
  assert.equal(selectAudioSource([phone], 'glasses'), null)

  assert.equal(pcm16Rms(new Uint8Array(0)), 0)
  assert.equal(pcm16Rms(pcmFrame(0, 160)), 0)
  const rmsUint8 = pcm16Rms(pcmFrame(16384, 160))
  assert.ok(Math.abs(rmsUint8 - 0.5) < 0.01)
  const rmsArr = pcm16Rms(Array.from(pcmFrame(16384, 160)))
  assert.ok(Math.abs(rmsArr - 0.5) < 0.01)
})

test('VAD 检测到人声和停顿后自动结束录音并返回分段；无声超时取消不产出文件', async () => {
  const h = makeCaptureHarness()
  const timing = { noSpeechMs: 120, silenceAfterSpeechMs: 80, minSpeechMs: 60, speechOnsetMs: 40, maxUtteranceMs: 1000 }
  let speechStarted = 0

  const p1 = captureAudioUtterance(h.capture, h.source, 'glasses', new AbortController().signal, {
    delivery: 'binary',
    onSpeechStart: () => { speechStarted++ },
    timing
  })
  await wait(10)
  // 4 帧 20ms 说话 (80ms >= onset 40ms & minSpeech 60ms)
  for (let i = 0; i < 4; i++) h.emitBinary(pcmFrame(6000, 320))
  assert.equal(speechStarted, 1)
  // 4 帧 20ms 静音 (80ms >= silenceAfterSpeechMs)
  for (let i = 0; i < 4; i++) h.emitBinary(pcmFrame(20, 320))
  const res1 = await p1
  assert.equal(res1.kind, 'segments')
  assert.equal(res1.segments.length, 1)
  assert.deepEqual(h.calls.map(c => c.op), ['startRecording', 'stopRecording', 'stopStream'])

  // 无声超时走 cancelRecording + stopStream，返回 silence
  h.calls.length = 0
  const res2 = await captureAudioUtterance(h.capture, h.source, 'glasses', new AbortController().signal, {
    delivery: 'binary',
    timing: { ...timing, noSpeechMs: 40 }
  })
  assert.equal(res2.kind, 'silence')
  assert.deepEqual(h.calls.map(c => c.op), ['startRecording', 'cancelRecording', 'stopStream'])
})

test('并行雷鸟预览：支持时实时回传并取消预览会话；BUSY 时自动降级且不中断录音', async () => {
  // 1) 支持并行：实时预览 + 提前收尾提示
  const h1 = makeCaptureHarness()
  const asr1 = makeAsrHarness()
  const previewState1 = { mode: 'unknown' }
  const previews = []
  const timing = { noSpeechMs: 500, silenceAfterSpeechMs: 600, minSpeechMs: 40, speechOnsetMs: 40, maxUtteranceMs: 2000, earlyFinishDelayMs: 20 }
  const p1 = captureAudioUtterance(h1.capture, h1.source, 'glasses', new AbortController().signal, {
    delivery: 'binary',
    asr: asr1.asr,
    previewState: previewState1,
    preview: text => previews.push(text),
    timing
  })
  await wait(15)
  assert.equal(previewState1.mode, 'supported')
  for (let i = 0; i < 3; i++) h1.emitBinary(pcmFrame(6000, 320))
  asr1.callbacks.onResult({ sessionId: 'asr-1', source: 'glasses', segmentId: '1', revision: 1, text: '上海天气，发送', isFinal: true })
  const r1 = await p1
  assert.equal(r1.kind, 'segments')
  assert.deepEqual(previews, ['上海天气，发送'])
  assert.ok(asr1.calls.some(c => c.op === 'cancel' && c.id === 'asr-1'))

  // 2) 设备报 BUSY：自动标记 unsupported，当前录音不受影响
  const h2 = makeCaptureHarness()
  const asr2 = makeAsrHarness({ startError: { code: 'BUSY' } })
  const previewState2 = { mode: 'unknown' }
  const p2 = captureAudioUtterance(h2.capture, h2.source, 'glasses', new AbortController().signal, {
    delivery: 'binary',
    asr: asr2.asr,
    previewState: previewState2,
    preview: () => {},
    timing: { noSpeechMs: 500, silenceAfterSpeechMs: 60, minSpeechMs: 40, speechOnsetMs: 40, maxUtteranceMs: 2000 }
  })
  await wait(15)
  assert.equal(previewState2.mode, 'unsupported')
  for (let i = 0; i < 3; i++) h2.emitBinary(pcmFrame(6000, 320))
  for (let i = 0; i < 4; i++) h2.emitBinary(pcmFrame(10, 320))
  const r2 = await p2
  assert.equal(r2.kind, 'segments')
  assert.equal(asr2.calls.filter(c => c.op === 'start').length, 1)
})

test('并发预览抢占导致 audioCapture 中断或静默时自动降级自愈，取消时清理文件', async () => {
  // 1) 启动预览后 audioCapture 报错：自动标记 unsupported 并仅用 audioCapture 重试一次
  const h1 = makeCaptureHarness()
  const asr1 = makeAsrHarness()
  const previewState1 = { mode: 'unknown' }
  const timing = { noSpeechMs: 400, silenceAfterSpeechMs: 60, minSpeechMs: 40, speechOnsetMs: 40, maxUtteranceMs: 2000 }
  const p1 = captureAudioUtterance(h1.capture, h1.source, 'glasses', new AbortController().signal, {
    delivery: 'binary',
    asr: asr1.asr,
    previewState: previewState1,
    preview: () => {},
    timing
  })
  await wait(15)
  h1.emitError({ code: 'CONFLICT' })
  await wait(20)
  assert.equal(previewState1.mode, 'unsupported')
  assert.equal(h1.calls.filter(c => c.op === 'startRecording').length, 2)
  assert.equal(asr1.calls.filter(c => c.op === 'start').length, 1, '重试阶段不应再启动预览 ASR')
  for (let i = 0; i < 3; i++) h1.emitBinary(pcmFrame(6000, 320))
  for (let i = 0; i < 4; i++) h1.emitBinary(pcmFrame(10, 320))
  assert.equal((await p1).kind, 'segments')

  // 2) 预览产出文本但 audioCapture 始终静默超时：检测抢麦，保住当次话语并降级后续
  const h2 = makeCaptureHarness()
  const asr2 = makeAsrHarness()
  const previewState2 = { mode: 'unknown' }
  const p2 = captureAudioUtterance(h2.capture, h2.source, 'glasses', new AbortController().signal, {
    delivery: 'binary',
    asr: asr2.asr,
    previewState: previewState2,
    preview: () => {},
    timing: { ...timing, noSpeechMs: 60 }
  })
  await wait(15)
  asr2.callbacks.onResult({ sessionId: 'asr-1', source: 'glasses', segmentId: '1', revision: 1, text: '保底文本', isFinal: true })
  const r2 = await p2
  assert.deepEqual(r2, { kind: 'fallbackText', text: '保底文本' })
  assert.equal(previewState2.mode, 'unsupported')

  // 3) AbortSignal 取消时立即 cancelRecording + stopStream
  const h3 = makeCaptureHarness()
  const ac = new AbortController()
  const unlinked = []
  const origUnlink = mock.filesUnlink
  mock.filesUnlink = async p => { unlinked.push(p) }
  try {
    const p3 = captureAudioUtterance(h3.capture, h3.source, 'glasses', ac.signal, { delivery: 'binary', timing })
    await wait(10)
    ac.abort()
    assert.equal((await p3).kind, 'aborted')
    assert.deepEqual(h3.calls.map(c => c.op), ['startRecording', 'cancelRecording', 'stopStream'])
  } finally {
    mock.filesUnlink = origUnlink
  }
})
