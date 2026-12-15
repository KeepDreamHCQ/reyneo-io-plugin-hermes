import { AbortController, audioCapture, crypto, files, media, scanner, speechRecognition, state, storage, timers,
  type AbortSignal, type AudioSource, type MediaAsset, type MediaClient, type State, type Timeout } from 'rapp'
import { control, disconnectClient, downloadTurnImage, HttpError, observe, pairDevice, ready,
  setEndpoint, steer, submit, transcribeAudio, TransportError, uploadImage,
  type Action, type Endpoint, type Prompt, type Question, type Receipt } from './client.ts'
import { captureAudioUtterance, cleanupTempRecordings, selectAudioSource, unlinkSegments,
  type AudioCaptureTiming, type ConcurrentPreviewState } from './audio.ts'
import { addressNeedsFingerprint, defaultPublicHost, isDeclaredNetworkHost, loadConnections,
  parseHostInput, parseScanPayload, ProfileInputError, saveConnections, upsertProfile,
  type HostMode, type HostProfile, type ParsedTarget, type SavedConnections } from './profiles.ts'
import { batchReady, glassesBatchReady, pages } from './display.ts'
import { allowAction, BUILTIN_COMMANDS, dismissMenuAction, joinWords, listenOnce, matchCustomCommand,
  normalizeVoiceTrigger, Transcript, voiceAction,
  type CustomVoiceCommand, type Mic, type VoiceAction } from './speech.ts'

export type { HostMode, HostProfile } from './profiles.ts'
export type VoiceMode = 'rayneo' | 'hermes'
export type PowerMode = 'handsfree' | 'ultra'
export type MicPreference = 'glasses' | 'phone'
export type PowerTiming = {
  previewThrottleMs?: number
  streamMinGapMs?: number
  streamMaxWaitMs?: number
  thinkingMinDimMs?: number
  thinkingBrightGraceMs?: number
  ultraThinkingMinDimMs?: number
  readDimMs?: number
  readMinDimMs?: number
  idleDimMs?: number
  idleMinDimMs?: number
  pauseCommandMs?: number
  approvalCommandMs?: number
  idleDisconnectMs?: number
}
export type CommandItem = {
  id: string
  kind: 'custom' | 'builtin'
  trigger: string
  detail: string
  action?: VoiceAction
}

const MAX_DRAFT_IMAGES = 4
const MAX_CUSTOM_COMMANDS = 50
const VOICE_MODE_KEY = 'voiceMode'
const POWER_MODE_KEY = 'powerMode'
const MIC_PREF_KEY = 'micPref'
const VOICE_COMMANDS_KEY = 'voiceCommands'
const MIN_GLASSES_OPACITY = 0.3
const BUILTIN_ACTIONS = new Set<VoiceAction>(BUILTIN_COMMANDS.map(def => def.action))

function unrefTimer(timer: Timeout) {
  ;(timer as unknown as { unref?: () => void })?.unref?.()
  return timer
}

function setState<T extends boolean | number | string>(target: State<T>, value: T) {
  if (target.get() !== value) target.set(value)
}

type Phase = 'init' | 'waiting' | 'record' | 'paused' | 'fallback' |
  'active' | 'offline' | 'stopping' | 'closed'

const actions: Record<Phase,string> = {
  init: '连接中', waiting: '等眼镜', record: '暂停', paused: '继续',
  fallback: '重试眼镜', active: '停止', offline: '重连', stopping: '停止中', closed: '重新开始'
}

export type SteerState = 'queued' | 'sending' | 'accepted' | 'deferred' | 'uncertain'
export type SteerNotice = { id: string; text: string; state: SteerState; label: string }

export type DraftImage = {
  id: string
  ref?: string
  path?: string
  mime: string
  filename: string
  width?: number
  height?: number
  uploadedId?: string
}

export type ChatImage = {
  id: string
  ref?: string
  fallbackPath?: string
  alt?: string
  mime?: string
  width?: number
  height?: number
  status: 'ready' | 'loading' | 'failed'
}

type ReceivedImageMeta = {
  receipt: Receipt
  mediaId: string
  mime: string
  alt?: string
  pathKey: string
}

type SteerRecord = {
  id: string
  text: string
  voice: boolean
  state: SteerState
}

type FollowUp = { text: string; voice: boolean }

const steerLabels: Record<SteerState, string> = {
  queued: '待续发',
  sending: '正在续发',
  accepted: '已提交，待本轮吸收',
  deferred: '本轮结束后发送',
  uncertain: '送达未确认（未自动重发）'
}

const STALL_REMINDER_MS = 180_000

type ObserveEvent =
  | { kind: 'delta'; seq: number; text: string }
  | { kind: 'prompt'; prompt: Prompt | null }
  | { kind: 'interim'; text: string; alreadyStreamed: boolean; seq: number }
  | { kind: 'activity'; text: string; seq: number }

function normalizeProgress(text: string): string {
  return text.replace(/\r/g, '').trim().replace(/\s+/g, ' ')
}

function truncateWidth(text: string, maxUnits: number): string {
  let out = ''
  let used = 0
  for (const char of text) {
    const width = /[ -~]/.test(char) && !/[MWmw@%#&]/.test(char) ? 1.25 : 2
    if (used + width > maxUnits) return out.trimEnd() + '…'
    out += char
    used += width
  }
  return out
}

function formatCompactProgress(base: string, waitMins: number): string {
  const clean = normalizeProgress(base)
  if (waitMins > 0) {
    return clean ? truncateWidth(clean, 26) + '\n已等待 ' + waitMins + ' 分钟' :
      '已等待 ' + waitMins + ' 分钟，仍在处理中'
  }
  return clean ? truncateWidth(clean, 36) : '思考中…'
}

function formatFullProgress(base: string, waitMins: number): string {
  const clean = base.replace(/\r/g, '').trim()
  if (waitMins > 0) {
    return clean ? clean + '\n已等待 ' + waitMins + ' 分钟，暂无新进展' :
      '已等待 ' + waitMins + ' 分钟，仍在处理中'
  }
  return clean
}

function stripStreamedInterim(current: string, interim: string): string | null {
  const needle = interim.replace(/\r/g, '').trim()
  if (!needle) return null
  const rtrimmed = current.replace(/\r/g, '').trimEnd()
  if (!rtrimmed.endsWith(needle)) return null
  return rtrimmed.slice(0, rtrimmed.length - needle.length).trimEnd()
}

type Turn = {
  voice: boolean
  allowWake: boolean
  woken: boolean
  recovering: boolean
  uploading: boolean
  draftImages: DraftImage[]
  question: Question
  receipt?: Receipt
  controller: AbortController
  seq: number
  text: string
  glassesText: string
  stopping: boolean
  exit: boolean
  timer?: Timeout
  glassesTimer?: Timeout
  lastGlassesFlushAt: number
  handledPrompts: Set<string>
  steers: SteerRecord[]
  steerClosed: boolean
  steerUncertain: boolean
  steerDone: boolean
  steerLoop?: Promise<void>
  interimText: string
  interimNorm: string
  activityText: string
  activityNorm: string
  progressAt: number
  stallTicks: number
  stallMins: number
  stallTimer?: Timeout
}

type ApprovalBinding = {
  turn: Turn
  prompt: Prompt
  controller: AbortController
}

export type Exchange = {
  question: string
  answer: string
  questionImages?: ChatImage[]
  answerImages?: ChatImage[]
}

function promptKey(prompt: Prompt) {
  return prompt.id + '\0' + String(prompt.generation ?? '')
}

function samePrompt(a: Prompt | null, b: Prompt | null) {
  return a === b || (!!a && !!b && a.id === b.id && a.generation === b.generation &&
    a.form === b.form && a.text === b.text && a.canApprove === b.canApprove)
}

function speechCode(error: unknown) {
  const err = error as { code?: unknown; data?: string | { code?: unknown } }
  try {
    const data = typeof err?.data === 'string' ? JSON.parse(err.data) : err?.data
    return String(data?.code ?? err?.code ?? '')
  } catch { return String(err?.code ?? '') }
}

function formatErrorDetail(error: unknown): string {
  const err = error as { code?: unknown; message?: unknown; data?: unknown }
  const code = speechCode(error)
  let dataMsg = ''
  try {
    const parsed = typeof err?.data === 'string' ? JSON.parse(err.data) : err?.data
    if (parsed && typeof parsed === 'object' && typeof (parsed as { message?: unknown }).message === 'string') {
      dataMsg = (parsed as { message: string }).message.trim()
    } else if (typeof err?.data === 'string' && err.data.trim() && !err.data.trim().startsWith('{')) {
      dataMsg = err.data.trim()
    }
  } catch {
    if (typeof err?.data === 'string') dataMsg = err.data.trim()
  }
  const msg = dataMsg || (typeof err?.message === 'string' ? err.message.trim() : '')
  const cleanMsg = msg.replace(/\s+/g, ' ').slice(0, 64)
  if (code && cleanMsg && !cleanMsg.includes(code)) return `${code}: ${cleanMsg}`
  return cleanMsg || code
}

function mimeExt(mime?: string): string {
  switch ((mime ?? '').toLowerCase()) {
    case 'image/png': return '.png'
    case 'image/webp': return '.webp'
    case 'image/gif': return '.gif'
    default: return '.jpg'
  }
}

function extMime(name?: string): string {
  const lower = (name ?? '').toLowerCase()
  if (lower.endsWith('.png')) return 'image/png'
  if (lower.endsWith('.webp')) return 'image/webp'
  if (lower.endsWith('.gif')) return 'image/gif'
  return 'image/jpeg'
}

export class Assistant {
  readonly paired = state(false)
  readonly connected = state(false)
  readonly showConnect = state(true)
  readonly canReturnToChat = state(false)
  readonly hostInput = state('')
  readonly hostMode = state<HostMode>('lan')
  readonly fingerprintInput = state('')
  readonly needsFingerprint = state(true)
  readonly scanning = state(false)
  readonly profiles = state<HostProfile>([])
  readonly hasProfiles = state(false)
  readonly activeProfileId = state('')
  readonly connectingProfileId = state('')
  readonly connectionTag = state('')
  readonly status = state('正在连接电脑')
  readonly source = state('眼镜麦克风')
  readonly voiceMode = state<VoiceMode>('rayneo')
  readonly powerMode = state<PowerMode>('handsfree')
  readonly micPref = state<MicPreference>('glasses')
  readonly commandItems = state<CommandItem>([])
  readonly hasDisabledBuiltins = state(false)
  readonly listening = state(false)
  readonly offerPhone = state(false)
  readonly draft = state('')
  readonly noDraft = state(true)
  readonly closed = state(false)
  readonly typed = state('')
  readonly sendDisabled = state(true)
  readonly attachDisabled = state(true)
  readonly canPickPhoto = state(false)
  readonly canTakePhoto = state(false)
  readonly mediaNotice = state('')
  readonly draftImages = state<DraftImage>([])
  readonly question = state('')
  readonly questionImages = state<ChatImage>([])
  readonly answer = state('')
  readonly answerImages = state<ChatImage>([])
  readonly history = state<Exchange>([])
  readonly promptText = state('')
  readonly promptType = state('')
  readonly approvalDisabled = state(true)
  readonly responding = state(false)
  readonly clarification = state('')
  readonly primaryLabel = state('连接中')
  readonly disabled = state(true)
  readonly hud = state('')
  readonly hudTitle = state('')
  readonly pageLabel = state('')
  readonly prevEnabled = state(false)
  readonly nextEnabled = state(false)
  readonly secondaryLabel = state('结束')
  readonly tip = state('')
  readonly busy = state(false)
  readonly compactThinking = state(false)
  readonly compactText = state('思考中…')
  readonly progress = state('')
  readonly glassesOpacity = state(1)
  readonly hudTitleOpacity = state(0.4)
  readonly hudMetaOpacity = state(0.4)
  readonly menuOpen = state(false)
  readonly inserting = state(false)
  readonly canInsert = state(false)
  readonly insertDraft = state('')
  readonly noInsertDraft = state(true)
  readonly steers = state<SteerNotice>([])
  readonly steerNote = state('')

  private phase: Phase = 'init'
  private visible = false
  private auto = true
  private mic: Mic = 'glasses'
  private token = ''
  private chat = ''
  private epoch = 0
  private recording?: AbortController
  private commands?: AbortController
  private insertController?: AbortController
  private commandTimer?: Timeout
  private finishTimer?: Timeout
  private menuTimer?: Timeout
  private glassesPreviewTimer?: Timeout
  private glassesDimTimer?: Timeout
  private glassesMinDimTimer?: Timeout
  private thinkingBrightTimer?: Timeout
  private idleDisconnectTimer?: Timeout
  private thinkingBright = false
  private glassesDirty = false
  private lastGlassesPreviewAt = 0
  private approvalDeadline = 0
  private flushCommand?: () => void
  private audioDone: Promise<void> = Promise.resolve()
  private words = new Transcript()
  private insertWords = new Transcript()
  private showSpeech = false
  private turn?: Turn
  private prompt: Prompt | null = null
  private pageList = ['']
  private pageIndex = 0
  // 只给当前回复留书签。未指定页码表示跟随最新页；提示和草稿不改写它。
  private answerPage?: number
  private readingAnswer = false
  private displayed = ''
  private approvalSeen = new Set<number>()
  private inVoiceAction = false
  private promptEpoch = 0
  private followUps: FollowUp[] = []
  private retainedSteers: SteerNotice[] = []
  private mediaClient?: MediaClient
  private ownsMediaClient = false
  private mediaCapsState: 'idle' | 'loading' | 'loaded' | 'failed' = 'idle'
  private mediaCapsPromise?: Promise<void>
  private canPreview = false
  private maxMediaPick = MAX_DRAFT_IMAGES
  private picking = false
  private downloadController = new AbortController()
  private ownedRefs = new Set<string>()
  private ownedPaths = new Set<string>()
  private receivedMeta = new Map<string, ReceivedImageMeta>()
  private downloading = new Set<string>()
  private activeTarget: ParsedTarget | null = null
  private preloadedConnections?: SavedConnections
  private preloadPromise?: Promise<SavedConnections>
  private voiceModeLoaded = false
  private voiceModeSet = false
  private powerSettingsLoaded = false
  private powerModeSet = false
  private micPrefSet = false
  private commandsLoaded = false
  private commandsEdited = false
  private customCommands: CustomVoiceCommand[] = []
  private disabledBuiltins = new Set<VoiceAction>()
  private previewState: ConcurrentPreviewState = { mode: 'unknown' }
  private audioTiming?: AudioCaptureTiming
  private powerTiming?: PowerTiming

  constructor(opts?: { audioTiming?: AudioCaptureTiming; powerTiming?: PowerTiming }) {
    this.audioTiming = opts?.audioTiming
    this.powerTiming = opts?.powerTiming
    this.syncCommandItems()
    this.typed.subscribe(() => this.updateSend())
    this.hostInput.subscribe(() => this.syncFingerprintVisibility())
    this.hostMode.subscribe(() => this.syncFingerprintVisibility())
    this.fingerprintInput.subscribe(() => this.syncFingerprintVisibility())
  }

  private timing() {
    const t = this.powerTiming ?? {}
    const ultra = this.powerMode.get() === 'ultra'
    return {
      previewThrottleMs: t.previewThrottleMs ?? 600,
      streamMinGapMs: t.streamMinGapMs ?? 1800,
      streamMaxWaitMs: t.streamMaxWaitMs ?? 2800,
      thinkingMinDimMs: ultra ? (t.ultraThinkingMinDimMs ?? 2000) : (t.thinkingMinDimMs ?? 5000),
      thinkingBrightGraceMs: t.thinkingBrightGraceMs ?? 5000,
      readDimMs: t.readDimMs ?? (ultra ? 8000 : 15000),
      readMinDimMs: t.readMinDimMs ?? (ultra ? 15000 : 35000),
      idleDimMs: t.idleDimMs ?? (ultra ? 3000 : 5000),
      idleMinDimMs: t.idleMinDimMs ?? (ultra ? 6000 : 12000),
      pauseCommandMs: t.pauseCommandMs ?? 10000,
      approvalCommandMs: t.approvalCommandMs ?? 25000,
      idleDisconnectMs: t.idleDisconnectMs ?? 60000
    }
  }

  private syncCommandItems() {
    const items: CommandItem[] = [
      ...this.customCommands.map(cmd => ({
        id: cmd.id,
        kind: 'custom' as const,
        trigger: cmd.trigger,
        detail: '发送：' + cmd.content
      })),
      ...BUILTIN_COMMANDS
        .filter(def => !this.disabledBuiltins.has(def.action))
        .map(def => ({
          id: 'builtin:' + def.action,
          kind: 'builtin' as const,
          trigger: def.triggers.slice(0, 3).join(' / '),
          detail: def.desc,
          action: def.action
        }))
    ]
    this.commandItems.set(items)
    this.hasDisabledBuiltins.set(this.disabledBuiltins.size > 0)
  }

  private persistVoiceCommands() {
    void storage.set(VOICE_COMMANDS_KEY, {
      version: 1,
      custom: this.customCommands.map(cmd => ({ id: cmd.id, trigger: cmd.trigger, content: cmd.content })),
      disabled: Array.from(this.disabledBuiltins)
    }).catch(() => {})
  }

  private async loadVoiceCommands() {
    if (this.commandsLoaded) return
    this.commandsLoaded = true
    const raw = await storage.get(VOICE_COMMANDS_KEY).catch(() => null)
    if (this.commandsEdited || !raw || typeof raw !== 'object' || Array.isArray(raw)) return
    const data = raw as { custom?: unknown; disabled?: unknown }
    const nextDisabled = new Set<VoiceAction>()
    if (Array.isArray(data.disabled)) {
      for (const item of data.disabled) {
        if (typeof item === 'string' && BUILTIN_ACTIONS.has(item as VoiceAction)) {
          nextDisabled.add(item as VoiceAction)
        }
      }
    }
    const nextCustom: CustomVoiceCommand[] = []
    const seen = new Set<string>()
    if (Array.isArray(data.custom)) {
      for (const entry of data.custom) {
        if (nextCustom.length >= MAX_CUSTOM_COMMANDS) break
        if (!entry || typeof entry !== 'object') continue
        const obj = entry as { id?: unknown; trigger?: unknown; content?: unknown }
        const trigger = typeof obj.trigger === 'string' ? obj.trigger.trim() : ''
        const content = typeof obj.content === 'string' ? obj.content.trim() : ''
        const key = normalizeVoiceTrigger(trigger)
        if (!key || !content || trigger.length > 64 || content.length > 1024 || seen.has(key)) continue
        seen.add(key)
        const id = typeof obj.id === 'string' && obj.id.trim() ? obj.id.trim() : crypto.randomUUID()
        nextCustom.push({ id, trigger, content })
      }
    }
    this.disabledBuiltins = nextDisabled
    this.customCommands = nextCustom
    this.syncCommandItems()
  }

  addCustomCommand(rawTrigger: string, rawContent: string): string | null {
    const trigger = rawTrigger.trim()
    const content = rawContent.trim()
    const key = normalizeVoiceTrigger(trigger)
    if (!trigger || !key) return '请输入触发词'
    if (trigger.length > 64) return '触发词最多 64 字'
    if (!content) return '请输入发送给 Hermes 的内容'
    if (content.length > 1024) return '发送内容最多 1024 字'
    if (this.customCommands.length >= MAX_CUSTOM_COMMANDS) return `自定义指令最多 ${MAX_CUSTOM_COMMANDS} 条`
    if (this.customCommands.some(cmd => normalizeVoiceTrigger(cmd.trigger) === key)) {
      return '该触发词已存在'
    }
    if (voiceAction(trigger, this.disabledBuiltins) !== null) {
      return '与已有内置指令重复，请先删除内置指令或换一个触发词'
    }
    this.commandsEdited = true
    this.customCommands = [{ id: crypto.randomUUID(), trigger, content }, ...this.customCommands]
    this.syncCommandItems()
    this.persistVoiceCommands()
    return null
  }

  removeCommand(id: string) {
    if (!id) return
    if (id.startsWith('builtin:')) {
      const action = id.slice(8) as VoiceAction
      if (!BUILTIN_ACTIONS.has(action) || this.disabledBuiltins.has(action)) return
      this.commandsEdited = true
      this.disabledBuiltins.add(action)
      this.syncCommandItems()
      this.persistVoiceCommands()
      return
    }
    const next = this.customCommands.filter(cmd => cmd.id !== id)
    if (next.length === this.customCommands.length) return
    this.commandsEdited = true
    this.customCommands = next
    this.syncCommandItems()
    this.persistVoiceCommands()
  }

  restoreBuiltinCommands() {
    if (!this.disabledBuiltins.size) return
    this.commandsEdited = true
    this.disabledBuiltins.clear()
    this.syncCommandItems()
    this.persistVoiceCommands()
  }

  private resolveBuiltinAction(text: string): VoiceAction | null {
    return voiceAction(text, this.disabledBuiltins)
  }

  private resolveCustomCommand(text: string): CustomVoiceCommand | null {
    return matchCustomCommand(text, this.customCommands)
  }

  private matchesVoiceCommand(text: string): boolean {
    return this.resolveCustomCommand(text) !== null || this.resolveBuiltinAction(text) !== null
  }

  private async loadPowerSettings() {
    if (this.powerSettingsLoaded) return
    this.powerSettingsLoaded = true
    const [savedPower, savedMic] = await Promise.all([
      storage.get<string>(POWER_MODE_KEY).catch(() => null),
      storage.get<string>(MIC_PREF_KEY).catch(() => null)
    ])
    if (!this.powerModeSet && (savedPower === 'handsfree' || savedPower === 'ultra')) {
      this.powerMode.set(savedPower)
    }
    if (!this.micPrefSet && (savedMic === 'glasses' || savedMic === 'phone')) {
      this.micPref.set(savedMic)
      this.mic = savedMic
      this.syncSource()
    }
  }

  setPowerMode(mode: PowerMode) {
    if (mode !== 'handsfree' && mode !== 'ultra') return
    this.powerModeSet = true
    if (this.powerMode.get() === mode) return
    this.powerMode.set(mode)
    void storage.set(POWER_MODE_KEY, mode).catch(() => {})
    if (mode === 'ultra') {
      this.clearGlassesPreviewTimer()
      if (this.commands) this.closeCommands()
      if (this.turn?.glassesTimer !== undefined) {
        timers.clearTimeout(this.turn.glassesTimer)
        this.turn.glassesTimer = undefined
      }
    } else if (this.turn && this.phase === 'active' && this.visible && this.turn.text !== this.turn.glassesText) {
      this.flushGlasses(this.turn)
    }
    this.scheduleDisplayPower(false)
  }

  setMicPref(pref: MicPreference) {
    if (pref !== 'glasses' && pref !== 'phone') return
    this.micPrefSet = true
    const changed = this.micPref.get() !== pref || this.mic !== pref
    this.micPref.set(pref)
    this.mic = pref
    void storage.set(MIC_PREF_KEY, pref).catch(() => {})
    if (!changed) return
    this.syncSource()
    if (this.phase === 'record' || (this.phase === 'fallback' && pref === 'phone')) {
      this.auto = true
      this.resume()
    } else if (this.insertController && this.turn && this.canStartInsert()) {
      const turn = this.turn
      const savedText = this.insertWords.text
      this.insertController.abort()
      const controller = new AbortController()
      this.insertController = controller
      this.insertWords.text = savedText
      this.insertDraft.set(savedText)
      this.runInsertLoop(turn, controller)
    } else if (this.commands) {
      this.closeCommands()
      if (this.phase === 'paused' && this.visible && this.powerMode.get() === 'handsfree') {
        this.watchCommands(this.timing().pauseCommandMs, true)
      }
    }
  }

  private async loadVoiceMode() {
    if (this.voiceModeLoaded) return
    this.voiceModeLoaded = true
    const saved = await storage.get<string>(VOICE_MODE_KEY).catch(() => null)
    if (!this.voiceModeSet && (saved === 'rayneo' || saved === 'hermes')) {
      this.voiceMode.set(saved)
      this.syncSource()
    }
  }

  setVoiceMode(mode: VoiceMode) {
    if (mode !== 'rayneo' && mode !== 'hermes') return
    this.voiceModeSet = true
    if (this.voiceMode.get() === mode) return
    this.voiceMode.set(mode)
    void storage.set(VOICE_MODE_KEY, mode).catch(() => {})
    this.syncSource()
    if (this.phase === 'record') {
      this.resume()
    } else if (this.insertController && this.turn && this.canStartInsert()) {
      const turn = this.turn
      const savedText = this.insertWords.text
      this.insertController.abort()
      const controller = new AbortController()
      this.insertController = controller
      this.insertWords.text = savedText
      this.insertDraft.set(savedText)
      this.runInsertLoop(turn, controller)
    } else if (this.commands && !this.prompt) {
      this.closeCommands()
      if (this.visible && this.phase === 'paused' && this.powerMode.get() === 'handsfree') {
        this.watchCommands(this.timing().pauseCommandMs, true)
      }
    }
  }

  private currentMode(): HostMode {
    return this.hostMode.get() === 'public' ? 'public' : 'lan'
  }

  private syncFingerprintVisibility() {
    const mode = this.currentMode()
    const hasFp = this.fingerprintInput.get().trim().length > 0
    this.needsFingerprint.set(hasFp || addressNeedsFingerprint(this.hostInput.get(), mode))
  }

  private toEndpoint(target: ParsedTarget): Endpoint {
    if (target.transport === 'wss') {
      return {
        transport: 'wss',
        host: target.host,
        port: target.port ?? 8788,
        fingerprint: target.fingerprint ?? ''
      }
    }
    return { transport: 'https', host: target.host }
  }

  bindMedia(client: MediaClient) {
    if (this.mediaClient === client) return
    if (this.ownsMediaClient && this.mediaClient) {
      const owned = this.mediaClient
      this.ownsMediaClient = false
      void owned.close?.().catch(() => {})
    }
    this.mediaClient = client
    this.ownsMediaClient = false
    this.mediaCapsState = 'idle'
    this.mediaCapsPromise = undefined
    this.canPickPhoto.set(false)
    this.canTakePhoto.set(false)
    this.canPreview = false
    this.maxMediaPick = MAX_DRAFT_IMAGES
    this.updateSend()
    void this.refreshMediaCapabilities()
  }

  unbindMedia(client?: MediaClient) {
    if (client) {
      if (this.mediaClient !== client) return
      this.mediaClient = undefined
      this.ownsMediaClient = false
    } else if (this.ownsMediaClient && this.mediaClient) {
      const owned = this.mediaClient
      this.mediaClient = undefined
      this.ownsMediaClient = false
      void owned.close?.().catch(() => {})
    } else {
      return
    }
    this.mediaCapsState = 'idle'
    this.mediaCapsPromise = undefined
    this.canPickPhoto.set(false)
    this.canTakePhoto.set(false)
    this.canPreview = false
    this.updateSend()
  }

  private ensureMediaClient(): MediaClient | undefined {
    if (this.mediaClient) return this.mediaClient
    try {
      const client = typeof media.forTarget === 'function' ? media.forTarget('phone') : undefined
      if (client) {
        this.mediaClient = client
        this.ownsMediaClient = true
        this.mediaCapsState = 'idle'
        this.mediaCapsPromise = undefined
        return client
      }
    } catch {
      // 宿主未提供媒体句柄时降级到文件选择器或提示错误
    }
    return undefined
  }

  async refreshMediaCapabilities(force = false): Promise<void> {
    const client = this.ensureMediaClient()
    if (!client) {
      this.mediaCapsState = 'failed'
      return
    }
    if (!force && this.mediaCapsState === 'loaded' && (this.canPickPhoto.get() || this.canTakePhoto.get())) {
      return
    }
    if (this.mediaCapsPromise) return this.mediaCapsPromise
    this.mediaCapsState = 'loading'
    const task = client.capabilities().then(caps => {
      if (this.mediaClient !== client) return
      this.canPickPhoto.set(Boolean(caps?.pickPhotos))
      this.canTakePhoto.set(Boolean(caps?.takePhoto))
      this.canPreview = Boolean(caps?.preview)
      this.maxMediaPick = Math.max(1, Math.min(MAX_DRAFT_IMAGES, caps?.maxSelection || MAX_DRAFT_IMAGES))
      this.mediaCapsState = 'loaded'
      this.updateSend()
    }).catch(() => {
      if (this.mediaClient !== client) return
      this.canPickPhoto.set(false)
      this.canTakePhoto.set(false)
      this.canPreview = false
      this.mediaCapsState = 'failed'
      this.updateSend()
    }).finally(() => {
      if (this.mediaCapsPromise === task) this.mediaCapsPromise = undefined
    })
    this.mediaCapsPromise = task
    return task
  }

  private addDraftAssets(assets: MediaAsset[]) {
    const current = this.draftImages.get()
    const next = [...current]
    for (const asset of assets) {
      if (!asset?.ref) continue
      if (asset.kind !== 'photo' || next.length >= MAX_DRAFT_IMAGES) {
        void media.release(asset.ref).catch(() => {})
        continue
      }
      const mime = asset.mimeType || 'image/jpeg'
      next.push({
        id: crypto.randomUUID(),
        ref: asset.ref,
        mime,
        filename: 'photo' + mimeExt(mime),
        width: asset.width || undefined,
        height: asset.height || undefined
      })
    }
    this.draftImages.set(next)
    this.updateSend()
  }

  private async pickViaFiles(remaining: number, epoch: number): Promise<boolean> {
    if (typeof files.importFiles !== 'function') return false
    const entries = await files.importFiles({
      accept: ['png', 'jpg', 'jpeg', 'webp'],
      multiple: remaining > 1,
      maxFiles: remaining,
      image: {
        ops: {
          resize: { width: 1024, height: 1024, mode: 'fit' },
          format: 'jpeg'
        }
      }
    })
    if (!entries?.length) return true
    if (epoch !== this.epoch || this.closed.get()) {
      for (const entry of entries) if (entry?.path) void files.promises.unlink(entry.path).catch(() => {})
      return true
    }
    const current = this.draftImages.get()
    const next = [...current]
    for (const entry of entries) {
      if (!entry?.path) continue
      if (next.length >= MAX_DRAFT_IMAGES) {
        void files.promises.unlink(entry.path).catch(() => {})
        continue
      }
      const mime = extMime(entry.path || entry.name)
      const base = entry.name ? entry.name.replace(/\.[^.]+$/, '') : 'photo'
      const filename = (base || 'photo') + mimeExt(mime)
      try {
        const ref = await media.copy(entry.path, { to: 'phone' })
        void files.promises.unlink(entry.path).catch(() => {})
        if (epoch !== this.epoch || this.closed.get()) {
          void media.release(ref).catch(() => {})
          return true
        }
        next.push({ id: crypto.randomUUID(), ref, mime, filename })
      } catch {
        this.ownedPaths.add(entry.path)
        next.push({ id: crypto.randomUUID(), path: entry.path, mime, filename })
      }
    }
    this.draftImages.set(next)
    this.updateSend()
    return true
  }

  async pickPhotos() {
    if (this.attachDisabled.get()) return
    const remaining = MAX_DRAFT_IMAGES - this.draftImages.get().length
    if (remaining <= 0) return
    const epoch = this.epoch
    this.picking = true
    this.mediaNotice.set('')
    this.updateSend()
    try {
      if (!this.canPickPhoto.get()) await this.refreshMediaCapabilities()
      if (epoch !== this.epoch || this.closed.get()) return
      const client = this.mediaClient
      let primaryErr: unknown = null
      let fallbackErr: unknown = null
      if (client && (this.canPickPhoto.get() || this.mediaCapsState !== 'loaded')) {
        try {
          const assets = await client.pick({ kinds: ['photo'], maxCount: Math.min(this.maxMediaPick, remaining) })
          if (!assets?.length) return
          if (epoch !== this.epoch || this.closed.get()) {
            for (const asset of assets) if (asset?.ref) void media.release(asset.ref).catch(() => {})
            return
          }
          this.addDraftAssets(assets)
          return
        } catch (error) {
          const code = speechCode(error)
          if (code === 'CANCELLED') return
          if (/PERMISSION/.test(code)) {
            if (epoch === this.epoch && !this.closed.get()) this.mediaNotice.set('请在雷鸟应用允许相册权限')
            return
          }
          primaryErr = error
        }
      }
      try {
        const usedFallback = await this.pickViaFiles(remaining, epoch)
        if (usedFallback) return
      } catch (error) {
        const fbCode = speechCode(error)
        if (fbCode === 'CANCELLED') return
        fallbackErr = error
      }
      if (epoch === this.epoch && !this.closed.get()) {
        const parts: string[] = []
        if (primaryErr) {
          const detail = formatErrorDetail(primaryErr)
          parts.push(detail ? `pick:${detail}` : 'pick')
        }
        if (fallbackErr) {
          const detail = formatErrorDetail(fallbackErr)
          parts.push(detail ? `import:${detail}` : 'import')
        }
        this.mediaNotice.set(parts.length ? `无法选择图片（${parts.join(' / ')}）` : '当前设备暂不支持选择图片')
      }
    } finally {
      this.picking = false
      this.updateSend()
    }
  }

  async takePhoto() {
    if (this.attachDisabled.get()) return
    if (this.draftImages.get().length >= MAX_DRAFT_IMAGES) return
    const epoch = this.epoch
    this.picking = true
    this.mediaNotice.set('')
    this.updateSend()
    try {
      if (!this.canTakePhoto.get()) await this.refreshMediaCapabilities()
      if (epoch !== this.epoch || this.closed.get()) return
      const client = this.mediaClient
      if (!client || (this.mediaCapsState === 'loaded' && !this.canTakePhoto.get())) {
        this.mediaNotice.set('当前设备暂不支持拍照')
        return
      }
      const asset = await client.takePhoto()
      if (!asset?.ref) return
      if (epoch !== this.epoch || this.closed.get()) {
        void media.release(asset.ref).catch(() => {})
        return
      }
      this.addDraftAssets([asset])
    } catch (error) {
      if (epoch === this.epoch && !this.closed.get()) {
        const code = speechCode(error)
        if (/PERMISSION/.test(code)) this.mediaNotice.set('请在雷鸟应用允许相机权限')
        else if (code !== 'CANCELLED') {
          const detail = formatErrorDetail(error)
          this.mediaNotice.set(detail ? `无法打开相机（${detail}）` : '无法打开相机')
        }
      }
    } finally {
      this.picking = false
      this.updateSend()
    }
  }

  removeDraftImage(id: string) {
    const current = this.draftImages.get()
    const target = current.find(item => item.id === id)
    if (!target) return
    this.draftImages.set(current.filter(item => item.id !== id))
    if (target.ref) void media.release(target.ref).catch(() => {})
    if (target.path) {
      this.ownedPaths.delete(target.path)
      void files.promises.unlink(target.path).catch(() => {})
    }
    this.mediaNotice.set('')
    this.updateSend()
  }

  previewImage(image: { ref?: string }) {
    if (!image.ref || !this.mediaClient || !this.canPreview) return
    void this.mediaClient.preview(image.ref).catch(() => {})
  }

  retryImage(id: string) {
    if (!this.receivedMeta.has(id) || !this.connected.get()) return
    void this.fetchOneImage(this.epoch, id)
  }

  private setProfiles(items: HostProfile[]) {
    this.profiles.set(items)
    this.hasProfiles.set(items.length > 0)
  }

  async preload(): Promise<void> {
    if (this.preloadPromise) {
      await this.preloadPromise
      return
    }
    const task = Promise.all([
      loadConnections(),
      this.loadVoiceMode(),
      this.loadVoiceCommands(),
      this.loadPowerSettings()
    ]).then(([saved]) => {
      if (this.epoch === 0) {
        this.preloadedConnections = saved
        this.setProfiles(saved.items)
        const target = saved.items.find(p => p.id === saved.activeId) ?? saved.items[0]
        if (target) {
          this.activeProfileId.set(target.id)
          this.status.set(target.mode === 'lan' ? '正在连接局域网电脑' : '正在连接电脑')
        } else {
          this.activeProfileId.set('')
          this.status.set('请在手机输入电脑 IP 或扫码连接')
        }
      }
      return saved
    })
    this.preloadPromise = task
    await task
  }

  async open(visible: boolean) {
    this.visible = visible
    const epoch = ++this.epoch
    this.connected.set(false)
    this.canReturnToChat.set(false)
    let saved = this.preloadedConnections
    this.preloadedConnections = undefined
    if (!saved) {
      const [loaded] = await Promise.all([
        loadConnections(),
        this.loadVoiceMode(),
        this.loadVoiceCommands(),
        this.loadPowerSettings()
      ])
      if (epoch !== this.epoch) return
      saved = loaded
    }
    this.setProfiles(saved.items)
    const target = (this.activeTarget && saved.items.find(p => p.id === this.activeTarget!.id)) ??
      saved.items.find(p => p.id === saved.activeId) ?? saved.items[0]
    if (!target) {
      this.activeTarget = null
      this.activeProfileId.set('')
      this.connectingProfileId.set('')
      this.connectionTag.set('')
      this.paired.set(false)
      this.showConnect.set(true)
      this.set('offline', '请在手机输入电脑 IP 或扫码连接')
      return
    }
    await this.connectTarget(target, target.token, epoch)
  }

  selectMode(mode: HostMode) {
    if (this.hostMode.get() === mode) return
    this.hostMode.set(mode)
    const def = defaultPublicHost()
    const current = this.hostInput.get().trim()
    if (mode === 'public' && !current && def) {
      this.hostInput.set(def)
    } else if (mode === 'lan' && def && current.toLowerCase() === def) {
      this.hostInput.set('')
    }
  }

  async scanQr() {
    if (this.scanning.get() || this.busy.get()) return
    this.scanning.set(true)
    try {
      const result = await scanner.scan({ formats: ['qrCode'] })
      if (!result?.text) return
      const parsed = parseScanPayload(result.text)
      if (!parsed) {
        this.status.set('未识别到连接信息，请扫电脑端二维码')
        return
      }
      if (parsed.mode) this.hostMode.set(parsed.mode)
      if (parsed.address) this.hostInput.set(parsed.address)
      if (parsed.fingerprint) this.fingerprintInput.set(parsed.fingerprint)
      this.syncFingerprintVisibility()
      this.status.set('已填入电脑信息，请点击连接')
    } catch (error) {
      const code = speechCode(error)
      if (/PERMISSION/.test(code)) this.status.set('请在雷鸟应用允许相机权限')
      else if (code !== 'CANCELLED') this.status.set('扫码不可用，请手动输入 IP 和指纹')
    } finally {
      this.scanning.set(false)
    }
  }

  openConnections() {
    this.suspend()
    const canReturn = this.paired.get() && this.connected.get() && !this.closed.get()
    this.canReturnToChat.set(canReturn)
    this.showConnect.set(true)
    this.status.set(canReturn ? '选择已连接电脑或输入新 IP' : '请输入电脑 IP 或扫码连接')
  }

  closeConnections() {
    if (!this.canReturnToChat.get()) return
    this.showConnect.set(false)
    this.canReturnToChat.set(false)
    if (this.phase === 'paused') this.status.set('已暂停')
    this.paint()
  }

  async connectFromInput() {
    if (this.busy.get()) return
    let parsed: ParsedTarget
    try {
      parsed = parseHostInput(this.hostInput.get(), this.currentMode(), this.fingerprintInput.get())
    } catch (err) {
      if (err instanceof ProfileInputError) {
        this.status.set(err.message)
        return
      }
      throw err
    }
    const existing = this.profiles.get().find(item => item.id === parsed.id)
    const reuseToken = existing && existing.fingerprint === parsed.fingerprint ? existing.token : ''
    await this.switchAndConnect(parsed, reuseToken)
  }

  async connectProfile(id: string) {
    if (this.busy.get()) return
    const entry = this.profiles.get().find(item => item.id === id)
    if (!entry) return
    if (entry.id === this.activeProfileId.get() && this.connected.get() && this.paired.get() && !this.closed.get()) {
      this.closeConnections()
      return
    }
    this.hostMode.set(entry.mode)
    this.hostInput.set(entry.address)
    this.fingerprintInput.set(entry.fingerprint ?? '')
    await this.switchAndConnect(entry, entry.token)
  }

  async removeProfile(id: string) {
    if (this.busy.get()) return
    const next = this.profiles.get().filter(item => item.id !== id)
    const removedActive = id === this.activeProfileId.get()
    const nextActive = removedActive ? (next[0]?.id ?? '') : this.activeProfileId.get()
    this.setProfiles(next)
    await saveConnections({ version: 1, activeId: nextActive, items: next }).catch(() => {})
    if (removedActive) {
      this.activeTarget = null
      this.activeProfileId.set('')
      this.connectionTag.set('')
      this.token = ''
      this.paired.set(false)
      this.connected.set(false)
      this.canReturnToChat.set(false)
      this.showConnect.set(true)
      void disconnectClient().catch(() => {})
      this.clearSessionState()
      this.set('offline', '已移除连接记录，请选择或输入新 IP')
    }
  }

  private async switchAndConnect(target: ParsedTarget, initialToken: string) {
    const changingHost = Boolean(this.activeTarget && this.activeTarget.id !== target.id)
    if (changingHost) {
      this.abandon()
      this.clearSessionState()
      void disconnectClient().catch(() => {})
    }
    this.auto = true
    const epoch = ++this.epoch
    await this.connectTarget(target, initialToken, epoch)
  }

  private async connectTarget(target: ParsedTarget, savedToken: string, epoch: number) {
    this.activeTarget = target
    this.connectingProfileId.set(target.id)
    this.connected.set(false)
    this.canReturnToChat.set(false)
    setEndpoint(this.toEndpoint(target))
    this.set('init', target.mode === 'lan' ? '正在连接局域网电脑' : '正在连接电脑')
    try {
      this.token = savedToken
      if (savedToken) {
        try {
          await ready(savedToken)
        } catch (e) {
          if (epoch !== this.epoch) return
          // 只有明确拒绝旧令牌时才更新；网络超时不重置授权，不重放已提交的任务。
          if (!(e instanceof HttpError) || e.status !== 401 || this.turn) throw e
          this.token = ''
        }
      }
      if (epoch !== this.epoch) return
      if (!this.token) {
        this.paired.set(false)
        this.set('init', target.mode === 'lan' ? '正在绑定局域网电脑' : '正在验证这台手机')
        const token = await pairDevice()
        if (epoch !== this.epoch) return
        this.token = token
        await ready(token)
      }
      if (epoch !== this.epoch) return
      const savedProfile: HostProfile = {
        ...target,
        token: this.token,
        lastConnectedAt: Date.now()
      }
      const nextList = upsertProfile(this.profiles.get(), savedProfile)
      this.setProfiles(nextList)
      this.activeProfileId.set(savedProfile.id)
      this.connectionTag.set(savedProfile.mode === 'lan' ? '局域网' : '公网')
      await saveConnections({ version: 1, activeId: savedProfile.id, items: nextList })
      void storage.remove('device').catch(() => {})
      if (epoch !== this.epoch) return
      this.paired.set(true)
      this.connected.set(true)
      this.showConnect.set(false)
      if (!this.chat) {
        this.chat = crypto.randomUUID()
        void files.promises.rm('received', { recursive: true, force: true }).catch(() => {})
        void files.promises.rm('uploads', { recursive: true, force: true }).catch(() => {})
        void cleanupTempRecordings()
      }
      if (this.turn) void this.drive(this.turn)
      else if (this.powerMode.get() === 'ultra') this.pause('待机 · 按旋钮说话')
      else this.resume()
    } catch (e) {
      if (epoch === this.epoch) this.networkError(e, target)
    } finally {
      if (epoch === this.epoch) this.connectingProfileId.set('')
    }
  }

  private networkError(e: unknown, target: ParsedTarget | null = this.activeTarget) {
    this.connected.set(false)
    const status = e instanceof HttpError ? e.status : 0
    const code = e instanceof TransportError ? e.code : ''
    if (!this.turn) {
      this.paired.set(false)
      this.showConnect.set(true)
    }
    if (status === 401) {
      this.token = ''
      this.paired.set(false)
      this.showConnect.set(true)
      if (target) {
        const next = this.profiles.get().filter(item => item.id !== target.id)
        this.setProfiles(next)
        const nextActive = next[0]?.id ?? ''
        void saveConnections({ version: 1, activeId: nextActive, items: next }).catch(() => {})
      }
      void storage.remove('device').catch(() => {})
      this.abandon()
      this.clearSessionState()
      this.auto = true
      this.set('offline', '授权已更新，请重新连接')
      return
    }
    if (code === 'TLS_ERROR') {
      this.needsFingerprint.set(true)
      this.set('offline', '证书指纹不匹配，请重新扫码或核对指纹')
    } else if (code === 'PERMISSION_DENIED') {
      this.set('offline', '未允许连接该电脑，请重试并在弹窗同意')
    } else if (code === 'UNSUPPORTED') {
      this.set('offline', '当前宿主不支持自签名直连，请更新或用 Tailscale 域名')
    } else if (status === 403) {
      this.set('offline', target?.transport === 'https'
        ? '请检查 Tailscale 账号和 Mac 绑定的手机' : '电脑拒绝连接，请检查网络配置')
    } else if (status === 503) {
      this.set('offline', '电脑上的 Hermes 未就绪')
    } else if (target?.transport === 'https' && !isDeclaredNetworkHost(target.host)) {
      this.set('offline', '该公网域名不在白名单，请改用 Tailscale 域名或填 IP+指纹')
    } else if (target?.transport === 'wss') {
      this.set('offline', '无法连接该 IP，请确认电脑已启动中转且网络互通')
    } else {
      this.set('offline', '连接中断，请检查私网后重连')
    }
  }

  private clearDisplayTimers() {
    if (this.glassesDimTimer !== undefined) {
      timers.clearTimeout(this.glassesDimTimer)
      this.glassesDimTimer = undefined
    }
    if (this.glassesMinDimTimer !== undefined) {
      timers.clearTimeout(this.glassesMinDimTimer)
      this.glassesMinDimTimer = undefined
    }
    if (this.thinkingBrightTimer !== undefined) {
      timers.clearTimeout(this.thinkingBrightTimer)
      this.thinkingBrightTimer = undefined
    }
  }

  private clearGlassesPreviewTimer() {
    if (this.glassesPreviewTimer !== undefined) {
      timers.clearTimeout(this.glassesPreviewTimer)
      this.glassesPreviewTimer = undefined
    }
  }

  private clearIdleDisconnect() {
    if (this.idleDisconnectTimer !== undefined) {
      timers.clearTimeout(this.idleDisconnectTimer)
      this.idleDisconnectTimer = undefined
    }
  }

  private scheduleIdleDisconnect() {
    this.clearIdleDisconnect()
    if (this.turn || this.recording || this.commands || this.insertController) return
    if (this.phase !== 'paused' && this.phase !== 'closed') return
    const ms = this.timing().idleDisconnectMs
    if (ms <= 0) return
    this.idleDisconnectTimer = unrefTimer(timers.setTimeout(() => {
      this.idleDisconnectTimer = undefined
      if (!this.turn && !this.recording && !this.commands && !this.insertController &&
          (this.phase === 'paused' || this.phase === 'closed')) {
        void disconnectClient().catch(() => {})
      }
    }, ms))
  }

  private setDisplayOpacity(level: number) {
    const opacity = Math.max(MIN_GLASSES_OPACITY, Math.min(1, level))
    const urgent = this.prompt?.form === 'approval' || this.inserting.get() ||
      this.phase === 'offline' || this.phase === 'fallback'
    setState(this.glassesOpacity, opacity)
    setState(this.hudTitleOpacity, urgent ? opacity : Math.min(0.4, opacity))
    setState(this.hudMetaOpacity, Math.min(0.4, opacity))
  }

  private scheduleDisplayPower(wake = false) {
    if (this.glassesDimTimer !== undefined) {
      timers.clearTimeout(this.glassesDimTimer)
      this.glassesDimTimer = undefined
    }
    if (this.glassesMinDimTimer !== undefined) {
      timers.clearTimeout(this.glassesMinDimTimer)
      this.glassesMinDimTimer = undefined
    }
    if (!this.visible) {
      if (this.thinkingBrightTimer !== undefined) {
        timers.clearTimeout(this.thinkingBrightTimer)
        this.thinkingBrightTimer = undefined
      }
      this.thinkingBright = false
      return
    }
    const tm = this.timing()
    if (this.menuOpen.get()) {
      if (this.thinkingBrightTimer !== undefined) {
        timers.clearTimeout(this.thinkingBrightTimer)
        this.thinkingBrightTimer = undefined
      }
      this.setDisplayOpacity(1)
      return
    }
    if (this.prompt || this.inserting.get()) {
      this.thinkingBright = false
      this.setDisplayOpacity(1)
      return
    }
    if (this.compactThinking.get()) {
      if (this.thinkingBright) {
        this.setDisplayOpacity(1)
        if (this.thinkingBrightTimer !== undefined) timers.clearTimeout(this.thinkingBrightTimer)
        this.thinkingBrightTimer = unrefTimer(timers.setTimeout(() => {
          this.thinkingBrightTimer = undefined
          this.thinkingBright = false
          this.scheduleDisplayPower(false)
        }, tm.thinkingBrightGraceMs))
        return
      }
      this.setDisplayOpacity(0.4)
      if (tm.thinkingMinDimMs > 0) {
        this.glassesMinDimTimer = unrefTimer(timers.setTimeout(() => {
          this.glassesMinDimTimer = undefined
          if (this.visible && this.compactThinking.get() && !this.menuOpen.get() && !this.thinkingBright) {
            this.setDisplayOpacity(MIN_GLASSES_OPACITY)
          }
        }, tm.thinkingMinDimMs))
      }
      return
    }
    if (this.thinkingBrightTimer !== undefined) {
      timers.clearTimeout(this.thinkingBrightTimer)
      this.thinkingBrightTimer = undefined
    }
    this.thinkingBright = false
    if (this.phase === 'record') {
      this.setDisplayOpacity(1)
      return
    }
    if (wake) this.setDisplayOpacity(1)
    const isReading = this.readingAnswer || (this.phase === 'active' && !this.compactThinking.get())
    const dimMs = isReading ? tm.readDimMs : tm.idleDimMs
    const minDimMs = Math.max(dimMs, isReading ? tm.readMinDimMs : tm.idleMinDimMs)
    if (dimMs > 0) {
      this.glassesDimTimer = unrefTimer(timers.setTimeout(() => {
        this.glassesDimTimer = undefined
        if (this.visible && !this.menuOpen.get() && !this.prompt && !this.inserting.get() &&
            !this.compactThinking.get() && this.phase !== 'record') {
          this.setDisplayOpacity(0.4)
        }
      }, dimMs))
    }
    if (minDimMs > 0) {
      this.glassesMinDimTimer = unrefTimer(timers.setTimeout(() => {
        this.glassesMinDimTimer = undefined
        if (this.visible && !this.menuOpen.get() && !this.prompt && !this.inserting.get() &&
            !this.compactThinking.get() && this.phase !== 'record') {
          this.setDisplayOpacity(MIN_GLASSES_OPACITY)
        }
      }, minDimMs))
    }
  }

  onGlassesConfirm() {
    if (!this.visible) return
    if (this.compactThinking.get()) this.thinkingBright = true
    this.setDisplayOpacity(1)
    this.openMenu()
  }

  onGlassesActivity() {
    if (!this.visible) return
    if (this.compactThinking.get()) this.thinkingBright = true
    this.scheduleDisplayPower(true)
  }

  visibility(visible: boolean) {
    this.visible = visible
    if (!visible) {
      this.clearGlassesPreviewTimer()
      this.clearDisplayTimers()
      this.thinkingBright = false
      this.closeMenu()
      this.suspend()
    } else {
      if (this.turn && this.phase === 'active' && this.powerMode.get() === 'handsfree') {
        this.turn.glassesText = this.turn.text
      }
      if (this.phase === 'waiting' && this.auto && this.powerMode.get() === 'handsfree') {
        this.resume()
      } else {
        this.glassesDirty = false
        this.paint(false, { wakeDisplay: true })
      }
    }
  }

  openMenu() {
    if (!this.visible) return
    if (this.compactThinking.get()) this.thinkingBright = true
    setState(this.menuOpen, true)
    this.scheduleDisplayPower(true)
    this.touchMenu()
  }

  touchMenu() {
    if (!this.menuOpen.get()) return
    timers.clearTimeout(this.menuTimer)
    this.menuTimer = timers.setTimeout(() => this.closeMenu(), 3000)
  }

  closeMenu() {
    const wasOpen = this.menuOpen.get()
    timers.clearTimeout(this.menuTimer)
    this.menuTimer = undefined
    setState(this.menuOpen, false)
    if (wasOpen && this.visible) {
      if (this.compactThinking.get()) this.thinkingBright = true
      this.scheduleDisplayPower(true)
    }
  }

  wake() {
    if (this.turn && this.phase === 'active' && !this.turn.woken) {
      this.turn.woken = true
      this.thinkingBright = false
      this.paint(false, { wakeDisplay: true })
    }
  }

  suspend() {
    this.auto = false
    this.closeInsert()
    this.closeCommands()
    if (this.phase === 'record' || this.phase === 'waiting') this.pause('已暂停')
  }

  primary() {
    switch (this.phase) {
      case 'active': this.stop(false); break
      case 'record': this.pause('已暂停'); break
      case 'offline':
      case 'closed':
        this.auto = true
        if (this.activeTarget) {
          void this.connectTarget(this.activeTarget, this.token, ++this.epoch)
        } else if (this.profiles.get().length) {
          void this.open(this.visible)
        } else if (this.hostInput.get().trim()) {
          void this.connectFromInput()
        } else {
          void this.open(this.visible)
        }
        break
      case 'fallback':
      case 'paused':
        this.auto = true
        this.resume()
        break
    }
  }

  confirmPhone() {
    if (this.phase !== 'fallback' || !this.offerPhone.get() || !this.visible) return
    this.mic = 'phone'
    this.syncSource()
    this.auto = true
    this.resume()
  }

  private pause(reason: string) {
    this.auto = false
    this.clearGlassesPreviewTimer()
    this.recording?.abort()
    this.recording = undefined
    this.draft.set(this.words.text)
    this.set('paused',reason)
    this.scheduleIdleDisconnect()
  }

  clear() {
    this.clearGlassesPreviewTimer()
    this.words.clear()
    this.draft.set('')
    if (this.phase === 'record') this.resume()
    else this.paint(false, { wakeDisplay: true })
  }

  private resume() {
    if (!this.auto) return this.pause('已暂停')
    if (!this.visible) return this.set('waiting','眼镜画面未开启')
    this.clearIdleDisconnect()
    this.clearGlassesPreviewTimer()
    this.recording?.abort()
    const controller = new AbortController()
    this.recording = controller
    this.words.misses = 0
    this.set('record','正在准备麦克风')
    // 新的一轮要等上次原生 cancel 完成，防止与未返回的 start 争用麦克风。
    this.audioDone = this.audioDone.then(() => this.capture(controller)).catch(() => {
      if (!controller.signal.aborted) this.pause('语音服务不可用')
    })
  }

  private scheduleGlassesPreview(keepPage: boolean) {
    if (!this.visible) {
      this.glassesDirty = true
      return
    }
    if (keepPage || this.powerMode.get() === 'ultra') return
    const delay = this.timing().previewThrottleMs
    const now = Date.now()
    if (delay <= 0 || now - this.lastGlassesPreviewAt >= delay) {
      this.clearGlassesPreviewTimer()
      this.lastGlassesPreviewAt = now
      this.paint(false, { wakeDisplay: true })
      return
    }
    if (this.glassesPreviewTimer !== undefined) return
    this.glassesPreviewTimer = unrefTimer(timers.setTimeout(() => {
      this.glassesPreviewTimer = undefined
      this.lastGlassesPreviewAt = Date.now()
      if (this.visible && (this.phase === 'record' || this.inserting.get())) {
        this.paint(false, { wakeDisplay: true })
      }
    }, Math.max(20, delay - (now - this.lastGlassesPreviewAt))))
  }

  private async resolveAudioSource(): Promise<{
    source: AudioSource | null
    delivery: 'binary' | 'json'
    fallback: boolean
    available: boolean
  }> {
    const caps = await audioCapture.capabilities().catch(() => null)
    if (!caps?.available) return { source: null, delivery: 'json', fallback: false, available: false }
    const source = selectAudioSource(caps.sources, this.mic)
    const fallback = this.mic === 'glasses' && !!selectAudioSource(caps.sources, 'phone')
    return {
      source,
      delivery: caps.binaryFrames ? 'binary' : 'json',
      fallback,
      available: true
    }
  }

  private async listenHermesOnce(
    source: AudioSource,
    delivery: 'binary' | 'json',
    signal: AbortSignal,
    opts: {
      preview?: (text: string) => void
      onSpeechStart?: () => void
      onTranscribing?: () => void
      onFlush?: (flush: () => void) => void
      allowEarlyFinish?: () => boolean
    }
  ): Promise<string | null> {
    const allowConcurrentAsr = this.mic === 'phone' && !!opts.preview
    const outcome = await captureAudioUtterance(audioCapture, source, this.mic, signal, {
      delivery,
      asr: allowConcurrentAsr ? speechRecognition : undefined,
      previewState: this.previewState,
      preview: allowConcurrentAsr ? opts.preview : undefined,
      onSpeechStart: opts.onSpeechStart,
      onFlush: opts.onFlush,
      allowEarlyFinish: opts.allowEarlyFinish,
      isCommand: text => this.matchesVoiceCommand(text),
      timing: this.audioTiming
    })
    if (signal.aborted || outcome.kind === 'aborted') return null
    if (outcome.kind === 'silence') return ''
    if (outcome.kind === 'fallbackText') return outcome.text
    opts.onTranscribing?.()
    try {
      let combined = ''
      for (const seg of outcome.segments) {
        if (signal.aborted) return null
        const text = await transcribeAudio(this.token, seg.path, signal)
        if (text.trim()) combined = joinWords(combined, text.trim())
      }
      return signal.aborted ? null : combined
    } finally {
      await unlinkSegments(outcome.segments)
    }
  }

  private async capture(controller: AbortController) {
    const { signal } = controller
    if (signal.aborted) return
    const direct = this.voiceMode.get() === 'hermes'
    let fallback = false
    let audioSource: AudioSource | null = null
    let audioDelivery: 'binary' | 'json' = 'json'
    if (direct) {
      const resolved = await this.resolveAudioSource()
      if (signal.aborted) return
      if (!resolved.available) return this.pause('麦克风不可用')
      fallback = resolved.fallback
      audioSource = resolved.source
      audioDelivery = resolved.delivery
      if (!audioSource) {
        if (fallback) return this.set('fallback','眼镜麦克风不可用，请在手机确认')
        return this.pause('麦克风不可用')
      }
    } else {
      const caps = await speechRecognition.capabilities().catch(() => null)
      if (signal.aborted) return
      if (!caps?.available) return this.pause('请在雷鸟应用中启用语音识别')
      fallback = this.mic === 'glasses' && caps.sources.includes('phone')
      if (!caps.sources.includes(this.mic)) {
        if (fallback) return this.set('fallback','眼镜麦克风不可用，请在手机确认')
        return this.pause('麦克风不可用')
      }
    }
    while (!signal.aborted) {
      this.set('record',this.words.misses ? '没有听清，请再说一次' :
        this.answer.get() && !this.words.text ? '已完成 · 正在聆听' : '正在聆听')
      let final: string | null = ''
      const onPreview = (partial: string) => {
        if (signal.aborted) return
        // 阅读时保留镜上原页，临时识别仍同步到手机，等终稿再决定是否切到草稿。
        this.draft.set(joinWords(this.words.text,partial))
        const keep = Boolean(this.answer.get()) || (Boolean(this.words.text) && this.pageList.length > 1)
        if (keep) {
          return this.paint(true)
        }
        if (partial) {
          this.showSpeech = true
          this.status.set('正在聆听')
        }
        this.paint(true)
        this.scheduleGlassesPreview(false)
      }
      try {
        if (direct && audioSource) {
          final = await this.listenHermesOnce(audioSource, audioDelivery, signal, {
            preview: onPreview,
            onSpeechStart: () => {
              if (signal.aborted) return
              this.status.set('正在录音')
              this.paint(!!this.answer.get() || (!!this.words.text && this.pageList.length > 1))
            },
            onTranscribing: () => {
              if (signal.aborted) return
              this.status.set('Hermes 识别中…')
              this.paint(!!this.answer.get() || (!!this.words.text && this.pageList.length > 1))
            }
          })
        } else {
          final = await listenOnce(speechRecognition,this.mic,signal,onPreview,undefined,undefined,
            text => this.matchesVoiceCommand(text))
        }
      } catch (error) {
        if (signal.aborted) return
        if (error instanceof HttpError) {
          if (error.status === 401 || error.status === 403) return this.networkError(error)
          if (error.status === 503) return this.pause('Hermes 语音识别未就绪')
          if (error.status === 404) return this.pause('请更新 Mac 中转后重试')
          if (error.status === 413) return this.pause('单段录音过长，请分段说')
          return this.pause('语音上传或识别失败，请重试')
        }
        const code = speechCode(error)
        if (/PERMISSION/.test(code)) return this.pause('请在雷鸟应用允许麦克风权限')
        if (!direct && code === 'ASR_UNCONFIGURED') return this.pause('请在雷鸟应用中启用语音识别')
        if (code === 'CANCELLED') return this.pause('聆听已暂停')
        if (direct) {
          if (fallback && /SOURCE|UNAVAILABLE|NOT_CONNECTED|LOST/.test(code)) {
            return this.set('fallback','眼镜麦克风不可用，请在手机确认')
          }
          return this.pause('语音上传或识别失败，请重试')
        }
        if (code !== 'ASR_NO_SPEECH') {
          if (fallback && /SOURCE|UNAVAILABLE|NOT_CONNECTED/.test(code)) {
            return this.set('fallback','眼镜麦克风不可用，请在手机确认')
          }
          return this.pause('识别失败，请重试')
        }
      }
      if (signal.aborted || final === null) return
      this.clearGlassesPreviewTimer()
      this.lastGlassesPreviewAt = 0
      const custom = this.resolveCustomCommand(final)
      const action = custom ? null : this.resolveBuiltinAction(final)
      if (!final.trim()) {
        this.draft.set(this.words.text)
        const readingIdle = Boolean(this.answer.get()) && !this.words.text
        if (readingIdle || this.words.silence()) {
          return this.pause(readingIdle ? '已完成 · 已关麦' : '未听到语音，已暂停')
        }
      } else if (custom) {
        this.words.misses = 0
        this.draft.set(this.words.text)
        if (this.connected.get() && this.chat) {
          this.recording = undefined
          this.ask(custom.content, true)
          return
        }
      } else if (action) {
        this.words.misses = 0
        this.draft.set(this.words.text)
        this.runVoice(action)
        if (signal.aborted) return
      } else if (this.menuOpen.get() && dismissMenuAction(final)) {
        this.words.misses = 0
        this.draft.set(this.words.text)
        this.closeMenu()
      } else {
        this.showSpeech = true
        const text = this.words.finish(final)
        this.draft.set(this.words.text)
        if ((text ?? this.words.text).length > 4096) {
          this.words.text = text ?? this.words.text
          return this.pause('内容超过 4096 字，请清空后分次说')
        }
        if (text) {
          this.recording = undefined
          this.ask(text,true)
          return
        }
      }
      this.paint()
      await timers.promises.setTimeout(150)
    }
  }

  // 与正常听写串行使用同一个麦克风。口令模式不预览、不拼接、也不提交正文。
  // 均为有界限时监听，绝不无限死循环开麦。
  private watchCommands(ms: number, flushBeforeEnd = false) {
    if (!this.visible || this.commands || this.recording || this.insertController || ms <= 0) return
    this.clearIdleDisconnect()
    const controller = new AbortController()
    this.commands = controller
    this.approvalDeadline = 0
    this.listening.set(true)
    this.syncSource()
    this.paint()
    this.commandTimer = timers.setTimeout(() => this.closeCommands(), ms)
    if (flushBeforeEnd && ms > 2000) {
      this.finishTimer = timers.setTimeout(() => this.flushCommand?.(), ms - 2000)
    }
    this.runCommandLoop(controller, flushBeforeEnd, undefined, false)
  }

  private watchApproval(turn: Turn, prompt: Prompt) {
    if (!this.visible || this.recording || this.insertController) return
    const ms = this.timing().approvalCommandMs
    if (ms <= 0) return
    this.clearIdleDisconnect()
    this.closeCommands()
    const controller = new AbortController()
    this.commands = controller
    this.approvalDeadline = Date.now() + ms
    this.listening.set(true)
    this.syncSource()
    this.commandTimer = timers.setTimeout(() => this.closeCommands(), ms)
    this.runCommandLoop(controller, false, { turn, prompt, controller }, false)
    this.paint(false, { wakeDisplay: true })
  }

  private switchCommands(turn: Turn, prompt: Prompt) {
    if (!this.visible || !this.commands || this.recording || this.insertController) return
    const remaining = this.approvalDeadline > 0
      ? Math.max(1000, this.approvalDeadline - Date.now())
      : this.timing().approvalCommandMs
    timers.clearTimeout(this.commandTimer)
    timers.clearTimeout(this.finishTimer)
    this.finishTimer = undefined
    this.commands.abort()
    const controller = new AbortController()
    this.commands = controller
    this.commandTimer = timers.setTimeout(() => this.closeCommands(), remaining)
    this.runCommandLoop(controller, false, { turn, prompt, controller }, false)
  }

  private runCommandLoop(controller: AbortController, flushBeforeEnd: boolean, binding?: ApprovalBinding, persistent = false) {
    this.audioDone = this.audioDone.then(async () => {
      const { signal } = controller
      const direct = this.voiceMode.get() === 'hermes'
      let audioSource: AudioSource | null = null
      let audioDelivery: 'binary' | 'json' = 'json'
      if (direct) {
        const resolved = await this.resolveAudioSource()
        if (signal.aborted || !resolved.available || !resolved.source) return
        audioSource = resolved.source
        audioDelivery = resolved.delivery
      }
      let misses = 0
      while (!signal.aborted) {
        const canApproveAtStart = !!binding && this.canVoiceApprove(binding)
        let text: string | null
        try {
          if (direct && audioSource) {
            text = await this.listenHermesOnce(audioSource, audioDelivery, signal, {
              onFlush: flushBeforeEnd ? fn => { this.flushCommand = fn } : undefined,
              allowEarlyFinish: canApproveAtStart ? () => this.canVoiceApprove(binding) : undefined
            })
          } else {
            text = await listenOnce(speechRecognition,this.mic,signal,() => {},
              flushBeforeEnd ? fn => { this.flushCommand = fn } : undefined,
              canApproveAtStart ? () => this.canVoiceApprove(binding) : undefined,
              t => this.matchesVoiceCommand(t))
          }
        } catch (err) {
          if (direct || speechCode(err) !== 'ASR_NO_SPEECH') break
          text = ''
        } finally {
          this.flushCommand = undefined
        }
        if (signal.aborted || text === null) break
        if (!persistent) {
          misses = text.trim() ? 0 : misses + 1
          if (misses >= 2) break
        }
        if (canApproveAtStart && allowAction(text)) {
          if (this.canVoiceApprove(binding)) {
            this.closeMenu()
            void this.respond('once', binding)
          }
        } else {
          const custom = this.resolveCustomCommand(text)
          const action = custom ? null : this.resolveBuiltinAction(text)
          if (custom) {
            if (this.canTextSteer() && this.turn) {
              this.closeMenu()
              this.enqueueSteer(this.turn, custom.content, true)
            } else if (this.phase === 'paused' && !this.turn && this.connected.get() && this.chat) {
              this.closeMenu()
              this.closeCommands()
              this.ask(custom.content, true)
              break
            }
          } else if (action) {
            this.inVoiceAction = true
            try { this.runVoice(action) } finally { this.inVoiceAction = false }
          } else if (this.menuOpen.get() && dismissMenuAction(text)) {
            this.closeMenu()
          }
        }
        if (!signal.aborted) await timers.promises.setTimeout(150)
      }
    }).finally(() => {
      if (this.commands === controller) this.closeCommands()
    })
  }

  private closeCommands() {
    if (!this.commands) return
    timers.clearTimeout(this.commandTimer)
    timers.clearTimeout(this.finishTimer)
    this.commandTimer = undefined
    this.finishTimer = undefined
    this.approvalDeadline = 0
    this.flushCommand = undefined
    this.commands.abort()
    this.commands = undefined
    this.syncSource()
    this.listening.set(this.phase === 'record' || !!this.insertController)
    if (this.phase === 'paused') {
      this.status.set('已暂停')
      this.paint()
      this.scheduleIdleDisconnect()
    } else if (this.prompt) {
      this.paint()
    }
  }

  private canStartInsert(): boolean {
    return this.phase === 'active' && !!this.turn && !this.turn.stopping && !this.turn.exit &&
      !this.prompt && this.visible
  }

  insert() {
    if (this.insertController || !this.canStartInsert()) return
    const turn = this.turn!
    this.closeMenu()
    this.closeCommands()
    this.clearGlassesPreviewTimer()
    this.lastGlassesPreviewAt = 0
    const controller = new AbortController()
    this.insertController = controller
    this.insertWords.clear()
    this.insertDraft.set('')
    this.inserting.set(true)
    this.listening.set(true)
    this.syncSource()
    this.paint()
    this.runInsertLoop(turn, controller)
  }

  clearInsert() {
    if (!this.insertController || !this.canStartInsert() || !this.turn) return
    const turn = this.turn
    this.insertController.abort()
    const controller = new AbortController()
    this.insertController = controller
    this.insertWords.clear()
    this.insertDraft.set('')
    this.paint()
    this.runInsertLoop(turn, controller)
  }

  cancelInsert() {
    if (!this.insertController) return
    this.closeInsert()
  }

  private closeInsert() {
    if (!this.insertController) return
    this.clearGlassesPreviewTimer()
    this.lastGlassesPreviewAt = 0
    this.insertController.abort()
    this.insertController = undefined
    this.insertWords.clear()
    this.insertDraft.set('')
    this.inserting.set(false)
    this.listening.set(this.phase === 'record' || !!this.commands)
    this.syncSource()
    this.paint()
  }

  private runInsertLoop(turn: Turn, controller: AbortController) {
    this.audioDone = this.audioDone.then(async () => {
      const { signal } = controller
      if (signal.aborted || this.turn !== turn || !this.canStartInsert()) return
      const direct = this.voiceMode.get() === 'hermes'
      let audioSource: AudioSource | null = null
      let audioDelivery: 'binary' | 'json' = 'json'
      if (direct) {
        const resolved = await this.resolveAudioSource()
        if (signal.aborted || this.turn !== turn || !this.canStartInsert()) return
        if (!resolved.available || !resolved.source) return
        audioSource = resolved.source
        audioDelivery = resolved.delivery
      } else {
        const caps = await speechRecognition.capabilities().catch(() => null)
        if (signal.aborted || this.turn !== turn || !this.canStartInsert()) return
        if (!caps?.available || !caps.sources.includes(this.mic)) return
      }
      while (!signal.aborted && this.turn === turn && this.canStartInsert()) {
        this.paint()
        let final: string | null = ''
        const onInsertPreview = (partial: string) => {
          if (signal.aborted || this.insertController !== controller) return
          this.insertDraft.set(joinWords(this.insertWords.text, partial))
          this.paint(true)
          this.scheduleGlassesPreview(false)
        }
        try {
          if (direct && audioSource) {
            final = await this.listenHermesOnce(audioSource, audioDelivery, signal, {
              preview: onInsertPreview,
              onTranscribing: () => {
                if (signal.aborted || this.insertController !== controller) return
                if (this.visible) setState(this.hudTitle, '插入对话 · 识别中…')
              }
            })
          } else {
            final = await listenOnce(speechRecognition, this.mic, signal, onInsertPreview, undefined, undefined,
              t => this.matchesVoiceCommand(t))
          }
        } catch (error) {
          if (signal.aborted) return
          const code = speechCode(error)
          if (direct || code !== 'ASR_NO_SPEECH') return
        }
        if (signal.aborted || final === null || this.turn !== turn || !this.canStartInsert()) return
        this.clearGlassesPreviewTimer()
        this.lastGlassesPreviewAt = 0
        const custom = this.resolveCustomCommand(final)
        const action = custom ? null : this.resolveBuiltinAction(final)
        if (!final.trim()) {
          this.insertDraft.set(this.insertWords.text)
          if (this.insertWords.silence()) return
        } else if (custom) {
          this.insertWords.misses = 0
          this.insertDraft.set(this.insertWords.text)
          this.closeMenu()
          this.enqueueSteer(turn, custom.content, true)
          return
        } else if (action) {
          this.insertWords.misses = 0
          this.insertDraft.set(this.insertWords.text)
          if (action === 'clear') {
            this.closeMenu()
            this.insertWords.clear()
            this.insertDraft.set('')
          } else if (action === 'pause') {
            this.closeMenu()
            this.auto = false
            return
          } else if (action === 'insert' || action === 'resume') {
            this.closeMenu()
          } else {
            this.inVoiceAction = true
            try { this.runVoice(action) } finally { this.inVoiceAction = false }
            if (signal.aborted) return
          }
        } else if (this.menuOpen.get() && dismissMenuAction(final)) {
          this.insertWords.misses = 0
          this.insertDraft.set(this.insertWords.text)
          this.closeMenu()
        } else {
          const text = this.insertWords.finish(final)
          this.insertDraft.set(this.insertWords.text)
          if ((text ?? this.insertWords.text).length > 4096) {
            this.insertWords.clear()
            this.insertDraft.set('')
            return
          }
          if (text) {
            this.closeMenu()
            this.enqueueSteer(turn, text, true)
            return
          }
        }
        this.paint()
        if (!signal.aborted) await timers.promises.setTimeout(150)
      }
    }).finally(() => {
      if (this.insertController === controller) {
        this.closeInsert()
      }
    })
  }

  private runVoice(action: VoiceAction) {
    if (action === 'menu') {
      this.openMenu()
      return
    }
    if (action === 'closeMenu') {
      this.closeMenu()
      return
    }
    this.closeMenu()
    switch (action) {
      case 'pause':
        if (this.phase === 'record') {
          if (this.powerMode.get() === 'ultra') {
            this.pause('已暂停')
          } else {
            this.pause('已暂停 · 仅听口令')
            this.watchCommands(this.timing().pauseCommandMs, true)
          }
        } else {
          this.auto = false
          this.closeCommands()
        }
        return
      case 'resume':
        if (this.phase === 'paused') this.primary()
        return
      case 'stop':
        if (this.phase === 'active') this.stop(false)
        return
      case 'reconnect':
        if (this.phase === 'offline') this.primary()
        return
      case 'wake':
        this.wake()
        return
      case 'insert':
        this.insert()
        return
      case 'exit': return this.exit()
      case 'clear': return this.clear()
      case 'prev': case 'next': case 'first': case 'last': {
        // 有多页时与表冠翻同一份正文；单页草稿不挡住上一轮长回复。
        if (this.answer.get() && this.pageList.length === 1 && !this.inserting.get()) this.showSpeech = false
        this.paint()
        const step = action === 'prev' ? -1 : action === 'next' ? 1 :
          action === 'first' ? -this.pageList.length : this.pageList.length
        return this.page(step)
      }
    }
  }

  private syncSource() {
    const prefix = this.mic === 'glasses' ? '眼镜' : '手机'
    const direct = this.voiceMode.get() === 'hermes'
    const next = this.insertController
      ? prefix + (direct ? '·直发·插入' : '·插入对话')
      : this.commands
        ? prefix + (direct ? '·直发·口令' : '·仅口令')
        : prefix + (direct ? '·直发语音' : '麦克风')
    if (this.source.get() !== next) this.source.set(next)
  }

  private canTextSteer(): boolean {
    return this.phase === 'active' && !!this.turn && !this.turn.stopping && !this.turn.exit && !this.prompt
  }

  private updateSend() {
    const text = this.typed.get().trim()
    const hasImages = this.draftImages.get().length > 0
    const canAsk = !this.turn && ['waiting','record','paused','fallback'].includes(this.phase)
    const canSteer = !hasImages && this.canTextSteer()
    this.sendDisabled.set((!text && !hasImages) || text.length > 4096 || !this.connected.get() || !this.chat ||
      (!canAsk && !canSteer))
    this.attachDisabled.set(!canAsk || !this.connected.get() || !this.chat || this.picking ||
      this.draftImages.get().length >= MAX_DRAFT_IMAGES)
  }

  sendText() {
    this.updateSend()
    if (this.sendDisabled.get()) return
    const text = this.typed.get().trim()
    const drafts = this.draftImages.get()
    if (!drafts.length && this.canTextSteer() && this.turn) {
      this.typed.set('')
      this.enqueueSteer(this.turn, text, false)
      return
    }
    const wasListening = this.phase === 'record' && this.visible && this.auto
    // 手动提交不拼接语音、不剥离口令。只保留之前已完成的语音草稿。
    this.recording?.abort()
    this.recording = undefined
    this.draft.set(this.words.text)
    this.typed.set('')
    this.draftImages.set([])
    this.mediaNotice.set('')
    this.ask(text, false, wasListening, false, [...drafts])
  }

  private ask(text: string, voice = false, allowWake = false, fromFollowUp = false, drafts: DraftImage[] = []) {
    this.closeMenu()
    if (!fromFollowUp) {
      this.followUps = []
      this.retainedSteers = []
    }
    if (this.question.get() || this.questionImages.get().length) {
      const prevQImages = this.questionImages.get()
      const prevAImages = this.answerImages.get()
      const entry: Exchange = {
        question: this.question.get(),
        answer: this.answer.get() || (prevAImages.length ? '' : '已结束')
      }
      if (prevQImages.length) entry.questionImages = [...prevQImages]
      if (prevAImages.length) entry.answerImages = [...prevAImages]
      this.history.set([...this.history.get(), entry])
    }
    for (const item of drafts) {
      if (item.ref) this.ownedRefs.add(item.ref)
      else if (item.path) this.ownedPaths.add(item.path)
    }
    this.showSpeech = false
    this.question.set(text)
    this.questionImages.set(drafts.map(item => ({
      id: item.id,
      ...(item.ref ? { ref: item.ref } : {}),
      ...(!item.ref && item.path ? { fallbackPath: item.path } : {}),
      mime: item.mime,
      ...(item.width ? { width: item.width } : {}),
      ...(item.height ? { height: item.height } : {}),
      status: 'ready'
    })))
    this.answer.set('')
    this.answerImages.set([])
    this.progress.set('')
    this.compactText.set('思考中…')
    this.answerPage = undefined
    this.clearIdleDisconnect()
    this.turn = {
      voice,
      allowWake,
      woken: false,
      recovering: false,
      uploading: false,
      draftImages: drafts,
      question: { text, chat:this.chat, id:crypto.randomUUID() },
      controller:new AbortController(), seq:-1, text:'', glassesText:'', lastGlassesFlushAt:0, stopping:false, exit:false,
      handledPrompts:new Set(),
      steers: [], steerClosed: false, steerUncertain: false, steerDone: false,
      interimText: '', interimNorm: '', activityText: '', activityNorm: '',
      progressAt: Date.now(), stallTicks: 0, stallMins: 0
    }
    this.syncSteers()
    void this.drive(this.turn)
  }

  private toNotice(item: { id: string; text: string; state: SteerState }): SteerNotice {
    return { id: item.id, text: item.text, state: item.state, label: steerLabels[item.state] }
  }

  private syncSteers() {
    const list: SteerNotice[] = [
      ...this.retainedSteers,
      ...(this.turn?.steers.map(item => this.toNotice(item)) ?? []),
      ...this.followUps.map((item, idx) => ({
        id: 'follow-' + idx,
        text: item.text,
        state: 'deferred' as SteerState,
        label: steerLabels.deferred
      }))
    ]
    this.steers.set(list)
    this.steerNote.set(list.find(item => item.state === 'uncertain')?.label ?? list.at(-1)?.label ?? '')
  }

  private enqueueSteer(turn: Turn, text: string, voice: boolean) {
    if (this.turn !== turn || turn.stopping || turn.exit || this.phase !== 'active') return
    const state: SteerState = turn.steerClosed ? 'deferred' : turn.steerUncertain ? 'uncertain' : 'queued'
    turn.steers.push({ id: crypto.randomUUID(), text, voice, state })
    this.syncSteers()
    if (state === 'queued' && turn.receipt && !turn.steerDone) this.drainSteers(turn)
  }

  private drainSteers(turn: Turn) {
    if (turn.steerLoop || !turn.receipt || turn.steerDone) return
    const epoch = this.epoch
    const token = this.token
    const run = (async () => {
      while (this.turn === turn && this.epoch === epoch && !turn.stopping && !turn.exit &&
             !turn.steerDone && !turn.controller.signal.aborted && turn.receipt) {
        const next = turn.steers.find(item => item.state === 'queued')
        if (!next) break
        if (turn.steerClosed) {
          next.state = 'deferred'
          this.syncSteers()
          continue
        }
        if (turn.steerUncertain) {
          next.state = 'uncertain'
          this.syncSteers()
          continue
        }
        next.state = 'sending'
        this.syncSteers()
        try {
          await steer(token, turn.receipt, next.text)
          if (this.turn !== turn || this.epoch !== epoch || turn.stopping || turn.exit || turn.controller.signal.aborted) return
          next.state = 'accepted'
          this.syncSteers()
        } catch (err) {
          if (this.turn !== turn || this.epoch !== epoch || turn.stopping || turn.exit || turn.controller.signal.aborted) return
          if (err instanceof HttpError && err.status === 409) {
            next.state = 'deferred'
            turn.steerClosed = true
            for (const item of turn.steers) if (item.state === 'queued') item.state = 'deferred'
          } else {
            next.state = 'uncertain'
            turn.steerUncertain = true
            for (const item of turn.steers) if (item.state === 'queued') item.state = 'uncertain'
          }
          this.syncSteers()
          this.paint()
        }
      }
    })().finally(() => {
      if (turn.steerLoop === run) turn.steerLoop = undefined
      if (this.turn === turn && this.epoch === epoch && !turn.stopping && !turn.exit &&
          !turn.steerDone && turn.receipt && turn.steers.some(item => item.state === 'queued')) {
        this.drainSteers(turn)
      }
    })
    turn.steerLoop = run
  }

  private collectFollowUps(turn: Turn, rawPending?: string[]): FollowUp[] {
    const pending = Array.isArray(rawPending)
      ? rawPending.map(item => typeof item === 'string' ? item.trim() : '').filter(Boolean)
      : []
    const accepted = turn.steers.filter(s => s.state === 'accepted')
    const pendingVoice = accepted.length > 0 && accepted.every(s => s.voice)
    const out: FollowUp[] = []
    const seenPending = new Set<string>()
    const pendingLines = new Set<string>()
    const acceptedTexts = new Set(accepted.map(s => s.text))
    for (const text of pending) {
      const maxCopies = accepted.filter(s => s.text === text).length || 1
      const existing = out.filter(o => o.text === text).length
      if (existing >= maxCopies) continue
      out.push({ text, voice: pendingVoice })
      seenPending.add(text)
      for (const line of text.split(/\r?\n/)) {
        const trimmed = line.trim()
        if (trimmed) pendingLines.add(trimmed)
      }
    }
    for (const item of turn.steers) {
      if (item.state !== 'deferred' && item.state !== 'queued') continue
      if (!acceptedTexts.has(item.text) && (seenPending.has(item.text) || pendingLines.has(item.text))) continue
      out.push({ text: item.text, voice: item.voice })
    }
    return out
  }

  private collectUncertain(turn: Turn, rawPending?: string[]): SteerNotice[] {
    const pending = Array.isArray(rawPending)
      ? rawPending.map(item => typeof item === 'string' ? item.trim() : '').filter(Boolean)
      : []
    const covered = new Set<string>()
    for (const text of pending) {
      covered.add(text)
      for (const line of text.split(/\r?\n/)) {
        const trimmed = line.trim()
        if (trimmed) covered.add(trimmed)
      }
    }
    return turn.steers
      .filter(s => s.state === 'uncertain' && !covered.has(s.text))
      .map(s => this.toNotice(s))
  }

  private updateChatImage(imageId: string, patch: Partial<ChatImage>) {
    const current = this.answerImages.get()
    const idx = current.findIndex(item => item.id === imageId)
    if (idx >= 0) {
      const next = current.map((item, i) => i === idx ? { ...item, ...patch } : item)
      this.answerImages.set(next)
      this.paint()
      return
    }
    const hist = this.history.get()
    let changed = false
    const nextHist = hist.map(entry => {
      if (!entry.answerImages?.some(item => item.id === imageId)) return entry
      changed = true
      return {
        ...entry,
        answerImages: entry.answerImages.map(item => item.id === imageId ? { ...item, ...patch } : item)
      }
    })
    if (changed) this.history.set(nextHist)
  }

  private async fetchOneImage(epoch: number, imageId: string) {
    const meta = this.receivedMeta.get(imageId)
    if (!meta || this.downloading.has(imageId) || epoch !== this.epoch || this.closed.get()) return
    const signal = this.downloadController.signal
    if (signal.aborted) return
    this.downloading.add(imageId)
    this.updateChatImage(imageId, { status: 'loading' })
    const fullPath = 'received/' + meta.pathKey + mimeExt(meta.mime)
    try {
      await downloadTurnImage(this.token, meta.receipt, meta.mediaId, fullPath, { signal })
      if (epoch !== this.epoch || signal.aborted) {
        void files.promises.unlink(fullPath).catch(() => {})
        return
      }
      try {
        const ref = await media.copy(fullPath, { to: 'phone', signal })
        void files.promises.unlink(fullPath).catch(() => {})
        if (epoch !== this.epoch || signal.aborted) {
          void media.release(ref).catch(() => {})
          return
        }
        this.ownedRefs.add(ref)
        this.updateChatImage(imageId, { status: 'ready', ref, fallbackPath: undefined })
        return
      } catch {
        void files.promises.unlink(fullPath).catch(() => {})
        if (epoch !== this.epoch || signal.aborted) return
      }
      const previewPath = 'received/' + meta.pathKey + '_preview.jpg'
      await downloadTurnImage(this.token, meta.receipt, meta.mediaId, previewPath, { preview: true, signal })
      if (epoch !== this.epoch || signal.aborted) {
        void files.promises.unlink(previewPath).catch(() => {})
        return
      }
      this.updateChatImage(imageId, { status: 'ready', fallbackPath: previewPath })
    } catch {
      void files.promises.unlink(fullPath).catch(() => {})
      if (epoch === this.epoch && !signal.aborted) this.updateChatImage(imageId, { status: 'failed' })
    } finally {
      this.downloading.delete(imageId)
    }
  }

  private clearStallTimer(turn: Turn) {
    timers.clearTimeout(turn.stallTimer)
    turn.stallTimer = undefined
  }

  private resetProgressClock(turn: Turn, schedule = true) {
    this.clearStallTimer(turn)
    turn.progressAt = Date.now()
    turn.stallTicks = 0
    turn.stallMins = 0
    if (schedule) this.scheduleStallTimer(turn)
  }

  private scheduleStallTimer(turn: Turn) {
    this.clearStallTimer(turn)
    if (this.turn !== turn || this.phase !== 'active' || turn.stopping || turn.exit ||
        turn.recovering || this.prompt) return
    turn.stallTimer = timers.setTimeout(() => {
      turn.stallTimer = undefined
      if (this.turn !== turn || this.phase !== 'active' || turn.stopping || turn.exit ||
          turn.recovering || this.prompt) return
      turn.stallTicks++
      const elapsed = Math.max(Date.now() - turn.progressAt, turn.stallTicks * STALL_REMINDER_MS)
      turn.stallMins = Math.max(1, Math.floor(elapsed / 60000))
      this.syncProgress()
      this.paint()
      this.scheduleStallTimer(turn)
    }, STALL_REMINDER_MS)
  }

  private syncProgress() {
    const turn = this.turn
    if (!turn || this.phase !== 'active' || turn.stopping || turn.exit || turn.recovering || this.prompt) {
      this.progress.set('')
      this.compactText.set('思考中…')
      return
    }
    const base = turn.interimText || turn.activityText
    this.progress.set(formatFullProgress(base, turn.stallMins))
    this.compactText.set(formatCompactProgress(base, turn.stallMins))
  }

  private async drive(turn: Turn) {
    const token = this.token
    const controller = turn.controller
    turn.recovering = false
    this.thinkingBright = false
    this.set('active', turn.draftImages.length && !turn.receipt ? '正在上传图片' : 'Hermes 正在思考')
    this.resetProgressClock(turn)
    this.syncProgress()
    for (let retry=0; this.turn === turn && !controller.signal.aborted; retry++) {
      try {
        if (turn.draftImages.length && !turn.receipt) {
          turn.uploading = true
          try {
            const total = turn.draftImages.length
            for (let i = 0; i < total; i++) {
              const item = turn.draftImages[i]
              if (item.uploadedId) continue
              const source = item.ref ?? item.path
              if (!source) continue
              this.set('active', total > 1 ? `正在上传图片 (${i + 1}/${total})` : '正在上传图片')
              const uploaded = await uploadImage(token, source, item.filename, controller.signal)
              if (this.turn !== turn || controller.signal.aborted) return
              item.uploadedId = uploaded.id
            }
            turn.question.images = turn.draftImages.map(item => item.uploadedId!)
            this.set('active', 'Hermes 正在思考')
          } finally {
            turn.uploading = false
          }
        }
        turn.receipt ??= await submit(token,turn.question)
        if (this.turn !== turn || controller.signal.aborted) return
        if (turn.stopping) { void this.sendStop(turn); return }
        this.connected.set(true)
        this.drainSteers(turn)
        const end = await observe(token,turn.receipt,turn.seq,controller.signal,rawEvent => {
          const event = rawEvent as ObserveEvent
          if (this.turn !== turn || turn.stopping) return
          this.connected.set(true)
          if (event.kind === 'prompt') {
            if (!event.prompt && !this.prompt) return
            if (event.prompt && turn.handledPrompts.has(promptKey(event.prompt))) return
            if (samePrompt(event.prompt, this.prompt)) return
            const wasInserting = !!this.insertController
            if (event.prompt && wasInserting) this.closeInsert()
            this.showPrompt(event.prompt)
            if (event.prompt) {
              this.clearStallTimer(turn)
              turn.stallMins = 0
            } else {
              this.resetProgressClock(turn)
            }
            this.syncProgress()
            if (!event.prompt && this.commands) this.closeCommands()
            this.set('active', event.prompt ? '请在手机上处理' : turn.text ? '正在回答' : 'Hermes 正在思考')
            if (event.prompt && this.canVoiceApproveTurn(turn, event.prompt)) {
              this.watchApproval(turn, event.prompt)
            } else if (!this.responding.get()) {
              this.closeCommands()
            }
            return
          }
          if (event.seq <= turn.seq) return
          turn.seq = event.seq
          if (turn.recovering) {
            turn.recovering = false
            this.scheduleStallTimer(turn)
          }
          if (event.kind === 'interim') {
            if (event.alreadyStreamed) {
              const stripped = stripStreamedInterim(turn.text, event.text)
              if (stripped !== null) {
                turn.text = stripped
                const strippedGlasses = stripStreamedInterim(turn.glassesText, event.text)
                if (strippedGlasses !== null) turn.glassesText = strippedGlasses
                else if (!stripped) turn.glassesText = ''
                if (!stripped) {
                  timers.clearTimeout(turn.timer)
                  turn.timer = undefined
                  timers.clearTimeout(turn.glassesTimer)
                  turn.glassesTimer = undefined
                  if (!this.prompt) this.status.set('Hermes 正在思考')
                }
                if (this.answer.get() !== stripped) this.answer.set(stripped)
              }
            }
            const trimmed = event.text.replace(/\r/g, '').trim()
            const norm = normalizeProgress(trimmed)
            if (norm && norm !== turn.interimNorm) {
              turn.interimText = trimmed
              turn.interimNorm = norm
              this.resetProgressClock(turn)
            }
            this.syncProgress()
            this.paint()
            return
          }
          if (event.kind === 'activity') {
            const trimmed = event.text.replace(/\r/g, '').trim()
            const norm = normalizeProgress(trimmed)
            if (!norm || turn.interimText) return
            if (norm !== turn.activityNorm) {
              turn.activityText = trimmed
              turn.activityNorm = norm
              this.resetProgressClock(turn)
              this.syncProgress()
              this.paint()
            }
            return
          }
          turn.text += event.text
          if (event.text.trim()) this.resetProgressClock(turn)
          if (batchReady(turn.text.slice(this.answer.get().length))) this.flush(turn)
          else turn.timer ??= timers.setTimeout(() => this.flush(turn), 650)
          this.scheduleGlassesStream(turn)
        })
        if (this.turn !== turn || controller.signal.aborted) return
        const exiting = turn.exit
        const endImages = end.kind === 'done' ? (end.images ?? []) : []
        const doneNormally = !exiting && !turn.stopping && end.kind === 'done' && !!(end.text || turn.text || endImages.length)
        if (doneNormally && turn.steerLoop) {
          turn.steerDone = true
          await Promise.race([
            turn.steerLoop,
            new Promise<void>(resolve => {
              if (controller.signal.aborted) return resolve()
              controller.signal.addEventListener('abort', () => resolve(), { once: true })
            })
          ])
          if (this.turn !== turn || controller.signal.aborted || turn.stopping || turn.exit) return
        }
        const pendingSteer = end.kind === 'done' ? end.pendingSteer : undefined
        const nextFollowUps = doneNormally ? this.collectFollowUps(turn, pendingSteer) : []
        const uncertainAfter = !exiting && !turn.stopping ? this.collectUncertain(turn, doneNormally ? pendingSteer : undefined) : []
        const finalReceipt = turn.receipt
        this.abandon()
        if (exiting) return this.reset()
        const finalAnswer = end.kind === 'done' ? (endImages.length ? end.text : (end.text || turn.text)) : turn.text
        this.answer.set(finalAnswer)
        if (end.kind !== 'done' || (!finalAnswer && !endImages.length)) {
          this.followUps = []
          this.retainedSteers = uncertainAfter
          this.syncSteers()
          return this.pause(end.kind === 'stopped' ? '已停止' : 'Hermes 未返回完整回答')
        }
        if (endImages.length && finalReceipt) {
          const initialImages: ChatImage[] = endImages.map((img, idx) => {
            const key = finalReceipt.id + ':' + img.id + ':' + idx
            const pathKey = (finalReceipt.id + '_' + img.id + '_' + idx).replace(/[^A-Za-z0-9_-]/g, '_')
            this.receivedMeta.set(key, {
              receipt: finalReceipt, mediaId: img.id, mime: img.mime, alt: img.alt, pathKey
            })
            return {
              id: key, mime: img.mime, ...(img.alt ? { alt: img.alt } : {}), status: 'loading'
            }
          })
          this.answerImages.set(initialImages)
          const epoch = this.epoch
          for (const item of initialImages) void this.fetchOneImage(epoch, item.id)
        }
        this.connected.set(true)
        this.retainedSteers = [...this.retainedSteers, ...uncertainAfter]
        if (nextFollowUps.length) this.followUps.push(...nextFollowUps)
        const next = this.followUps.shift()
        if (next) {
          this.paint(false, { wakeDisplay: true })
          this.ask(next.text, next.voice, !next.voice && this.visible && this.auto, true)
          return
        }
        this.syncSteers()
        this.paint(false, { wakeDisplay: true })
        if (this.powerMode.get() === 'ultra') this.pause('已完成 · 按旋钮继续')
        else this.resume()
        return
      } catch (error) {
        if (this.turn !== turn || controller.signal.aborted) return
        timers.clearTimeout(turn.timer)
        turn.timer = undefined
        this.clearStallTimer(turn)
        turn.stallMins = 0
        timers.clearTimeout(turn.glassesTimer)
        turn.glassesTimer = undefined
        if (turn.stopping) {
          if (!turn.receipt) {
            this.abandon()
            if (turn.exit) this.reset('未确认停止，请检查 Mac')
            else this.pause('未能确认任务状态，请检查 Mac')
          }
          return
        }
        const status = error instanceof HttpError ? error.status : 0
        if (!turn.receipt && turn.draftImages.length) {
          if (status === 413) {
            this.abandon()
            this.pause('图片过大，请换一张后重试')
            return
          }
          if (status === 400 || status === 415) {
            this.abandon()
            this.pause('不支持该图片格式')
            return
          }
          if (status === 404 && retry < 3) {
            for (const item of turn.draftImages) item.uploadedId = undefined
            delete turn.question.images
            turn.recovering = true
            this.set('active', '正在重新上传图片')
            await timers.promises.setTimeout(500 * (2 ** retry))
            continue
          }
        }
        if (!turn.receipt) this.connected.set(false)
        if (retry >= 3 || (status && status < 500)) {
          if (!turn.receipt || status === 401) return this.networkError(error)
          // 已收到任务回执。单独核实 Mac 是否可达，不能把回复读取失败误报为私网断线。
          try {
            await ready(token)
          } catch (probe) {
            if (this.turn === turn && !controller.signal.aborted) this.networkError(probe)
            return
          }
          if (this.turn !== turn || controller.signal.aborted) return
          this.connected.set(true)
          this.syncProgress()
          this.set('offline',status === 404 ? '请更新 Mac 中转后重连' : '已送达，回复读取失败，请重连')
          return
        }
        turn.recovering = true
        this.syncProgress()
        this.set('active',turn.receipt ? '已送达，正在恢复回复' : '正在重连原任务')
        await timers.promises.setTimeout(500 * (2 ** retry))
      }
    }
  }

  private flush(turn: Turn) {
    timers.clearTimeout(turn.timer)
    turn.timer = undefined
    if (this.turn !== turn || turn.stopping) return
    if (turn.text) {
      turn.interimText = ''
      turn.interimNorm = ''
      turn.activityText = ''
      turn.activityNorm = ''
      turn.stallMins = 0
      this.syncProgress()
    }
    this.answer.set(turn.text)
    this.set('active', this.prompt ? '请在手机上处理' : '正在回答', { skipGlasses: true })
  }

  private scheduleGlassesStream(turn: Turn) {
    if (this.turn !== turn || turn.stopping) return
    if (!this.visible) {
      this.glassesDirty = true
      return
    }
    if (this.powerMode.get() === 'ultra') return
    // 用户正在往前翻阅旧页时，不因尾部流式新字频繁唤醒 BLE。
    if (this.answerPage !== undefined) return
    const chunk = turn.text.slice(turn.glassesText.length)
    if (!chunk) return
    const firstChunk = !turn.glassesText
    const tm = this.timing()
    const elapsed = turn.lastGlassesFlushAt ? Date.now() - turn.lastGlassesFlushAt : tm.streamMinGapMs
    const readyNow = glassesBatchReady(chunk, firstChunk)
    if (readyNow && (firstChunk || elapsed >= tm.streamMinGapMs)) {
      this.flushGlasses(turn)
      return
    }
    if (turn.glassesTimer !== undefined) return
    const delay = firstChunk
      ? 650
      : readyNow
        ? Math.max(50, tm.streamMinGapMs - elapsed)
        : Math.max(tm.streamMaxWaitMs, tm.streamMinGapMs - elapsed)
    turn.glassesTimer = timers.setTimeout(() => this.flushGlasses(turn), delay)
  }

  private flushGlasses(turn: Turn) {
    timers.clearTimeout(turn.glassesTimer)
    turn.glassesTimer = undefined
    if (this.turn !== turn || turn.stopping) return
    if (!this.visible) {
      this.glassesDirty = true
      return
    }
    if (turn.glassesText === turn.text) return
    turn.glassesText = turn.text
    turn.lastGlassesFlushAt = Date.now()
    this.paint(false, { wakeDisplay: true })
  }

  private isApprovablePrompt(prompt: Prompt | null): prompt is Prompt {
    return !!prompt && prompt.form === 'approval' && prompt.canApprove && !!prompt.text.trim()
  }

  private isDisplayedApproval(): boolean {
    return !!this.prompt && this.prompt.form === 'approval' && !!this.prompt.text.trim() && this.displayed === this.prompt.text
  }

  private approvalAllSeen(): boolean {
    return this.isDisplayedApproval() && this.approvalSeen.size >= this.pageList.length
  }

  private canVoiceApproveTurn(turn: Turn, prompt: Prompt): boolean {
    return this.phase === 'active' && this.turn === turn && turn.voice && this.auto && !turn.stopping && !!turn.receipt &&
      this.visible && this.mic === 'glasses' && this.powerMode.get() === 'handsfree' && !this.responding.get() &&
      this.isApprovablePrompt(prompt) && !turn.handledPrompts.has(promptKey(prompt)) &&
      this.displayed === prompt.text
  }

  private canStartApprovalVoice(turn: Turn, prompt: Prompt): boolean {
    return !!this.commands && this.canVoiceApproveTurn(turn, prompt)
  }

  private canVoiceApprove(binding: ApprovalBinding): boolean {
    return this.commands === binding.controller &&
      this.canStartApprovalVoice(binding.turn, binding.prompt) &&
      samePrompt(this.prompt, binding.prompt) &&
      this.approvalAllSeen()
  }

  private showPrompt(prompt: Prompt | null) {
    if (prompt) this.closeMenu()
    if (!samePrompt(prompt, this.prompt)) this.promptEpoch++
    if (prompt?.id !== this.prompt?.id) this.clarification.set('')
    this.prompt = prompt
    this.promptText.set(prompt?.text ?? '')
    this.approvalDisabled.set(!prompt?.canApprove || this.responding.get())
    this.promptType.set(prompt?.form ?? '')
    this.approvalSeen.clear()
    if (prompt?.form === 'approval') this.displayed = ''
    this.syncSource()
  }

  async respond(action: Exclude<Action,'stop'>, binding?: ApprovalBinding) {
    const turn = this.turn
    const prompt = this.prompt
    const receipt = turn?.receipt
    if (!turn || !prompt || !receipt || this.responding.get() || this.phase !== 'active') return
    if (binding && !this.canVoiceApprove(binding)) return
    if (turn.handledPrompts.has(promptKey(prompt))) return
    if ((action === 'clarify') !== (prompt.form === 'clarify') || (action === 'once' && !prompt.canApprove)) return
    const answer = action === 'clarify' ? this.clarification.get().trim() : undefined
    if (action === 'clarify' && !answer) return
    this.responding.set(true)
    this.approvalDisabled.set(true)
    this.updateApprovalHints()
    try {
      await control(this.token,receipt,action,prompt,answer)
      turn.handledPrompts.add(promptKey(prompt))
      if (this.prompt === prompt && this.phase === 'active') {
        this.showPrompt(null)
        this.resetProgressClock(turn)
        this.syncProgress()
        this.closeCommands()
        this.set('active','Hermes 正在处理')
      }
    } catch {
      if (this.prompt === prompt && this.phase === 'active') this.set('active','提交失败，请在手机上核对')
    } finally {
      this.responding.set(false)
      this.approvalDisabled.set(!this.prompt?.canApprove)
      if (this.prompt) {
        this.updateApprovalHints()
        if (this.turn && this.prompt !== prompt) {
          if (this.canVoiceApproveTurn(this.turn, this.prompt)) {
            this.watchApproval(this.turn, this.prompt)
          } else {
            this.closeCommands()
          }
        }
      } else {
        this.closeCommands()
      }
    }
  }

  private stop(exit: boolean) {
    const turn = this.turn
    if (!turn || turn.stopping) return
    turn.stopping = true
    turn.exit = exit
    this.clearStallTimer(turn)
    turn.stallMins = 0
    this.syncProgress()
    this.followUps = []
    this.auto = false
    this.syncSteers()
    this.set('stopping','正在停止任务')
    if (turn.receipt) {
      turn.controller.abort()
      void this.sendStop(turn)
    } else if (turn.uploading) {
      this.abandon()
      if (exit) this.reset()
      else this.pause('已取消发送')
    }
    else if (!this.connected.get()) {
      // 没有收到回执时，不能为取消而重新创建一个任务。
      this.abandon()
      if (exit) this.reset('未确认停止，请检查 Mac')
      else this.pause('未能确认任务状态，请检查 Mac')
    }
  }

  private async sendStop(turn: Turn) {
    if (!turn.receipt) return
    try {
      await control(this.token,turn.receipt,'stop')
      if (this.turn !== turn) return
      this.abandon()
      if (turn.exit) this.reset()
      else {
        this.answer.set(turn.text)
        this.pause('已请求停止')
      }
    } catch {
      if (this.turn !== turn) return
      turn.controller = new AbortController()
      turn.stopping = false
      turn.exit = false
      this.connected.set(false)
      this.set('offline','未能确认停止，请重连')
    }
  }

  private abandon() {
    this.closeInsert()
    this.closeCommands()
    if (this.turn) {
      timers.clearTimeout(this.turn.timer)
      this.clearStallTimer(this.turn)
      timers.clearTimeout(this.turn.glassesTimer)
      this.turn.controller.abort()
      this.turn = undefined
    }
    this.showPrompt(null)
    this.syncProgress()
    this.syncSteers()
  }

  exit() {
    if (this.turn) this.stop(true)
    else this.reset()
  }

  private clearSessionState() {
    this.clearGlassesPreviewTimer()
    this.lastGlassesPreviewAt = 0
    this.clearDisplayTimers()
    this.clearIdleDisconnect()
    this.thinkingBright = false
    this.closeMenu()
    this.auto = false
    this.recording?.abort()
    this.recording = undefined
    this.downloadController.abort()
    this.downloadController = new AbortController()
    for (const item of this.draftImages.get()) {
      if (item.ref) this.ownedRefs.add(item.ref)
      if (item.path) this.ownedPaths.add(item.path)
    }
    for (const ref of this.ownedRefs) void media.release(ref).catch(() => {})
    this.ownedRefs.clear()
    for (const path of this.ownedPaths) void files.promises.unlink(path).catch(() => {})
    this.ownedPaths.clear()
    this.receivedMeta.clear()
    this.downloading.clear()
    void files.promises.rm('received', { recursive: true, force: true }).catch(() => {})
    void files.promises.rm('uploads', { recursive: true, force: true }).catch(() => {})
    void cleanupTempRecordings()
    this.mic = this.micPref.get() === 'phone' ? 'phone' : 'glasses'
    this.syncSource()
    this.words.clear()
    this.chat = ''
    this.typed.set('')
    this.mediaNotice.set('')
    this.draftImages.set([])
    this.question.set('')
    this.questionImages.set([])
    this.answer.set('')
    this.answerImages.set([])
    this.progress.set('')
    this.compactText.set('思考中…')
    this.history.set([])
    this.draft.set('')
    this.followUps = []
    this.retainedSteers = []
    this.syncSteers()
  }

  private reset(status = '对话已结束') {
    this.epoch++
    this.clearSessionState()
    void disconnectClient().catch(() => {})
    this.showConnect.set(false)
    this.canReturnToChat.set(false)
    this.set('closed',status)
  }

  private set(phase: Phase, status: string, opts?: { skipGlasses?: boolean }) {
    const lostConnection = phase === 'offline' && this.phase === 'active' && (!!this.commands || !!this.insertController)
    if (this.phase !== phase) {
      this.closeInsert()
      this.closeCommands()
    }
    this.phase = phase
    this.listening.set(phase === 'record' || !!this.commands || !!this.insertController)
    this.primaryLabel.set(actions[phase])
    this.disabled.set(['init','waiting','stopping'].includes(phase))
    this.offerPhone.set(phase === 'fallback')
    this.busy.set(phase === 'init')
    this.closed.set(phase === 'closed')
    this.status.set(status)
    if (phase !== 'active') {
      if (this.turn) this.clearStallTimer(this.turn)
      this.syncProgress()
    }
    if (lostConnection && this.powerMode.get() === 'handsfree') {
      this.watchCommands(this.timing().pauseCommandMs)
    }
    this.updateSend()
    if (!opts?.skipGlasses) this.paint(false, { wakeDisplay: true })
  }

  private updateApprovalHints() {
    if (!this.prompt || this.prompt.form !== 'approval' || !this.visible) return
    const voiceReady = !!this.turn && this.canStartApprovalVoice(this.turn, this.prompt)
    if (!voiceReady) {
      setState(this.hudTitle, '审批 · 手机处理')
      setState(this.tip, '请在手机处理')
    } else if (this.approvalAllSeen()) {
      setState(this.hudTitle, '审批 · 可说允许')
      setState(this.tip, '说「允许」批准')
    } else {
      setState(this.hudTitle, '审批 · 翻页核对')
      setState(this.tip, '')
    }
  }

  private paint(keepPage = false, opts?: { wakeDisplay?: boolean }) {
    this.syncSource()
    const draft = this.draft.get()
    const answer = this.answer.get()
    const answerImgs = this.answerImages.get()
    const question = this.question.get()
    const questionImgs = this.questionImages.get()
    setState(this.noDraft, !draft)
    const insertDraft = this.insertDraft.get()
    const inserting = this.inserting.get()
    setState(this.noInsertDraft, !insertDraft)
    setState(this.canInsert, !inserting && this.canStartInsert())
    setState(this.secondaryLabel, draft ? '清空草稿' : '结束')
    if (!this.visible) {
      this.glassesDirty = true
      return
    }
    this.glassesDirty = false
    const glassesAnswer = this.turn && this.phase === 'active' ? this.turn.glassesText : answer
    const hudAnswer = answerImgs.length ?
      (glassesAnswer ? `${glassesAnswer}\n[附 ${answerImgs.length} 张图片，请在手机查看]` : `[收到 ${answerImgs.length} 张图片，请在手机查看]`) :
      glassesAnswer
    const hudQuestion = questionImgs.length ?
      (question ? `${question} [${questionImgs.length}张图]` : `[已发送 ${questionImgs.length} 张图片]`) :
      question
    const hasUncertain = this.turn?.steers.some(item => item.state === 'uncertain') ?? false
    const nextCompact = this.phase === 'active' && !!this.turn && !this.turn.stopping &&
      !this.turn.woken && !this.turn.recovering && !hasUncertain && !glassesAnswer && !answerImgs.length && !this.prompt && !inserting
    const compactChanged = this.compactThinking.get() !== nextCompact
    setState(this.compactThinking, nextCompact)
    if (keepPage) {
      if (compactChanged || opts?.wakeDisplay) this.scheduleDisplayPower(Boolean(opts?.wakeDisplay))
      return
    }
    const approvalText = this.prompt?.form === 'approval' && this.prompt.text.trim() ? this.prompt.text : ''
    const progress = this.progress.get()
    const text = this.prompt ? (approvalText || '请在手机上' + (this.prompt.form === 'approval' ? '确认操作' : '回答追问')) :
      inserting ? (insertDraft || '说出补充内容，最后说「发送」') :
      (this.showSpeech && draft) || hudAnswer || (this.turn ? (progress || hudQuestion) :
        this.phase === 'record' ? '说出问题，最后说「发送」' : this.status.get())
    const readingAnswer = !!hudAnswer && !this.prompt && !inserting && !(this.showSpeech && draft)
    if (this.displayed !== text || this.readingAnswer !== readingAnswer) {
      this.readingAnswer = readingAnswer
      this.displayed = text
      this.pageList = pages(text)
      const last = this.pageList.length - 1
      if (approvalText) {
        this.pageIndex = 0
        this.approvalSeen = new Set([0])
      } else {
        this.pageIndex = readingAnswer ? Math.min(this.answerPage ?? last,last) : last
      }
      this.renderPage()
    }
    if (this.prompt?.form === 'approval') {
      this.updateApprovalHints()
    } else if (inserting) {
      setState(this.hudTitle, this.insertWords.misses ? '插入对话 · 请再说一次' : '插入对话 · 正在聆听')
      setState(this.tip, '说「发送」追加')
    } else {
      const nextTitle = text === this.status.get() || this.prompt ? '' : this.status.get()
      setState(this.hudTitle, nextTitle)
      setState(this.tip, this.phase === 'record' && (draft || answer) ? '说「发送」提交' :
        this.phase === 'paused' ? (this.commands ? '说「继续」恢复' : '已关麦 · 按继续') : '')
    }
    this.scheduleDisplayPower(Boolean(opts?.wakeDisplay) && !nextCompact)
  }

  page(step: number) {
    if (this.turn && this.phase === 'active' && this.visible &&
        this.powerMode.get() === 'handsfree' && this.turn.text !== this.turn.glassesText) {
      timers.clearTimeout(this.turn.glassesTimer)
      this.turn.glassesTimer = undefined
      this.turn.glassesText = this.turn.text
      this.turn.lastGlassesFlushAt = Date.now()
      this.paint(false, { wakeDisplay: true })
    }
    const wasReady = this.approvalAllSeen()
    this.pageIndex = Math.min(Math.max(this.pageIndex+step,0),this.pageList.length-1)
    if (this.readingAnswer) this.answerPage = this.pageIndex === this.pageList.length-1 ? undefined : this.pageIndex
    if (this.isDisplayedApproval()) this.approvalSeen.add(this.pageIndex)
    this.renderPage()
    if (this.isDisplayedApproval()) {
      this.updateApprovalHints()
      if (!wasReady && this.approvalAllSeen() && !this.inVoiceAction &&
          this.turn && this.prompt && this.canStartApprovalVoice(this.turn, this.prompt)) {
        this.switchCommands(this.turn, this.prompt)
      }
    }
    this.scheduleDisplayPower(true)
  }

  private renderPage() {
    setState(this.hud, this.pageList[this.pageIndex])
    setState(this.pageLabel, this.pageList.length === 1 ? '' : (this.pageIndex + 1) + ' / ' + this.pageList.length)
    setState(this.prevEnabled, this.pageIndex > 0)
    setState(this.nextEnabled, this.pageIndex < this.pageList.length - 1)
  }
}
