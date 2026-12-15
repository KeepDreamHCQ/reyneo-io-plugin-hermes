import { timers, type AbortSignal, type SpeechRecognition, type SpeechResult, type SpeechSession, type SpeechError, type Timeout } from 'rapp'

export type Mic = 'glasses' | 'phone'
export type VoiceAction = 'pause' | 'resume' | 'exit' | 'prev' | 'next' | 'first' | 'last' | 'clear' | 'stop' | 'reconnect' | 'wake' | 'menu' | 'closeMenu' | 'insert'

export type BuiltinCommandDef = {
  action: VoiceAction
  triggers: readonly string[]
  desc: string
}

export type CustomVoiceCommand = {
  id: string
  trigger: string
  content: string
}

export const BUILTIN_COMMANDS: readonly BuiltinCommandDef[] = [
  { action: 'pause', triggers: ['暂停', '暂停聆听'], desc: '暂停聆听' },
  { action: 'resume', triggers: ['继续', '继续聆听'], desc: '恢复聆听' },
  { action: 'insert', triggers: ['插入对话'], desc: '回答中追加内容' },
  { action: 'prev', triggers: ['上一页'], desc: '眼镜上一页' },
  { action: 'next', triggers: ['下一页', '翻页'], desc: '眼镜下一页' },
  { action: 'first', triggers: ['第一页', '首页'], desc: '眼镜第一页' },
  { action: 'last', triggers: ['最后一页', '末页'], desc: '眼镜最后一页' },
  { action: 'clear', triggers: ['清空草稿', '重新输入'], desc: '清空语音草稿' },
  { action: 'stop', triggers: ['停止', '停止回答'], desc: '停止当前回答' },
  { action: 'reconnect', triggers: ['重连', '重新连接'], desc: '重新连接电脑' },
  { action: 'wake', triggers: ['显示界面', '唤醒', '唤醒界面'], desc: '展开眼镜界面' },
  { action: 'menu', triggers: ['打开选项', '显示选项', '打开菜单', '显示菜单', '打开指令', '显示指令'], desc: '打开眼镜选项' },
  { action: 'closeMenu', triggers: ['关闭选项', '隐藏选项', '关闭菜单', '隐藏菜单', '关闭指令', '隐藏指令'], desc: '关闭眼镜选项' },
  { action: 'exit', triggers: ['结束', '结束对话'], desc: '结束本次对话' }
]

const voiceActions = new Map<string, VoiceAction>(
  BUILTIN_COMMANDS.flatMap(def => def.triggers.map(word => [word, def.action] as const))
)

const dismissMenuWords = new Set(['返回', '关闭', '隐藏', '取消'])

const tradToSimp: Record<string, string> = {
  發: '发', 暫: '暂', 繼: '继', 續: '续', 聽: '听', 結: '结', 對: '对', 話: '话',
  頁: '页', 輸: '输', 連: '连', 喚: '唤', 顯: '显', 開: '开', 選: '选', 項: '项',
  單: '单', 關: '关', 閉: '闭', 隱: '隐', 許: '许', 後: '后', 訊: '讯', 會: '会',
  狀: '状', 態: '态', 歷: '历', 記: '记', 錄: '录', 說: '说', 語: '语', 設: '设',
  換: '换', 刪: '删', 問: '问', 題: '题', 幫: '帮'
}

const tradPattern = new RegExp('[' + Object.keys(tradToSimp).join('') + ']', 'gu')

function normalizeCommand(text: string): string {
  return text
    .replace(/\s+/gu, '')
    .replace(/^[。.!！?？、,，;；:：…]+|[。.!！?？、,，;；:：…]+$/gu, '')
    .replace(tradPattern, ch => tradToSimp[ch] ?? ch)
}

export function normalizeVoiceTrigger(text: string): string {
  return normalizeCommand(text).toLowerCase()
}

/** 仅整句白名单命中时返回动作，忽略空白和首尾标点；已删除的内置指令会被忽略。 */
export function voiceAction(text: string, disabled?: ReadonlySet<VoiceAction>): VoiceAction | null {
  const action = voiceActions.get(normalizeCommand(text)) ?? null
  if (!action || disabled?.has(action)) return null
  return action
}

/** 整句命中用户自定义指令时返回该指令，忽略空白、首尾标点与英文大小写。 */
export function matchCustomCommand(text: string, commands: readonly CustomVoiceCommand[]): CustomVoiceCommand | null {
  const key = normalizeVoiceTrigger(text)
  if (!key) return null
  for (const cmd of commands) {
    if (normalizeVoiceTrigger(cmd.trigger) === key) return cmd
  }
  return null
}

/** 仅整句终稿为“允许”时返回 true，忽略空白和首尾标点。 */
export function allowAction(text: string): boolean {
  return normalizeCommand(text) === '允许'
}

/** 仅在指令面板已打开时，匹配简短关闭口令（返回/关闭/隐藏/取消）。 */
export function dismissMenuAction(text: string): boolean {
  return dismissMenuWords.has(normalizeCommand(text))
}

/** null 表示没有口令，空串表示只说了口令。 */
export function cutCommand(text: string): string | null {
  const trimmed = text.replace(/[\s。.!！?？、,，;；:：…]+$/u, '')
  const match = /(?:[发發]送消息|[发發]送|over[\s，,、.。]+over)$/i.exec(trimmed)
  if (!match || (/^over/i.test(match[0]) && /[a-z0-9_]$/i.test(trimmed.slice(0, match.index)))) return null
  return trimmed.slice(0, match.index).replace(/[\s、,，:：]+$/u, '')
}

/** 仅整次终稿以发送口令结尾且正文有效、非控制/审批口令时返回续发正文。 */
export function extractSteer(text: string): string | null {
  const body = cutCommand(text)
  if (body === null) return null
  const trimmed = body.trim()
  if (!trimmed || trimmed.length > 4096 || !/[^\s。.!！?？、,，;；:：…]/u.test(trimmed)) return null
  if (voiceAction(trimmed) !== null || allowAction(trimmed)) return null
  return trimmed
}

export function joinWords(before: string, after: string): string {
  const gap = /[a-z0-9]$/i.test(before) && /^[a-z0-9]/i.test(after) ? ' ' : ''
  return before + gap + after
}

export class Transcript {
  text = ''
  misses = 0

  clear() {
    this.text = ''
    this.misses = 0
  }

  silence() {
    return ++this.misses >= 2
  }

  finish(utterance: string): string | null {
    this.misses = 0
    const combined = joinWords(this.text,utterance.trim())
    const message = cutCommand(combined)
    if (message === null) {
      this.text = combined
      return null
    }
    this.clear()
    return /[^\s。.!！?？、,，;；:：…]/u.test(message) ? message : null
  }
}

function isBusy(error: unknown) {
  const err = error as { code?: string; data?: string | { code?: string } }
  try {
    const data = typeof err?.data === 'string' ? JSON.parse(err.data) : err?.data
    return String(data?.code ?? err?.code ?? '') === 'BUSY'
  } catch { return String(err?.code ?? '') === 'BUSY' }
}

// 先订阅，start 返回后才能确定早到事件中哪些属于本次会话。
export function listenOnce(asr: SpeechRecognition, source: Mic, signal: AbortSignal,
                           preview: (text: string) => void,
                           onFlush?: (flush: () => void) => void,
                           allowEarlyFinish?: () => boolean,
                           isCommand: (text: string) => boolean = t => voiceAction(t) !== null): Promise<string | null> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return resolve(null)
    let id = ''
    let closed = false
    let finishing = false
    let completed = false
    let retried = false
    let retryTimer: Timeout | undefined
    type Notice = SpeechResult | SpeechSession | SpeechError
    const early: Notice[] = []
    const parts = new Map<string, SpeechResult>()

    function detach() {
      closed = true
      onFlush?.(() => {})
      if (retryTimer !== undefined) {
        timers.clearTimeout(retryTimer)
        retryTimer = undefined
      }
      for (const off of subscriptions) off()
      signal.removeEventListener('abort', onAbort)
    }

    function onAbort() {
      if (id) void cancel()
      else if (retryTimer !== undefined) {
        detach()
        resolve(null)
      }
    }

    function fail(error: unknown) {
      if (closed) return
      detach()
      if (signal.aborted) resolve(null)
      else reject(error)
    }

    async function cancel(reason?: unknown) {
      if (closed || !id) return
      detach()
      try { await asr.cancel(id) } catch { /* 宿主也会在退到后台时取消。 */ }
      if (signal.aborted || !reason) resolve(null)
      else reject(reason)
    }

    async function finish() {
      if (closed || finishing) return
      finishing = true
      try {
        const final = await asr.finish(id)
        if (closed) return
        detach()
        if ((final.sessionId && final.sessionId !== id) || (final.source && final.source !== source)) {
          resolve('')
          return
        }
        resolve(final.text)
      } catch (error) {
        if ((error as SpeechError)?.code === 'NOT_READY' && !completed) {
          finishing = false
          return
        }
        fail(error)
      }
    }

    function receive(event: Notice) {
      if (closed) return
      if (!id) { early.push(event); return }
      if (event.sessionId !== id) return
      if ('code' in event) return fail(event)
      if ('state' in event) {
        if (event.state === 'completed') {
          completed = true
          void finish()
        } else if (event.state === 'cancelled') fail({ code: 'CANCELLED' })
        return
      }
      if (finishing || event.source !== source) return
      const old = parts.get(event.segmentId)
      if (old && (old.revision > event.revision ||
        (old.revision === event.revision && (old.isFinal || !event.isFinal)))) return
      parts.set(event.segmentId, event)
      const text = Array.from(parts.values()).reduce((s, p) => joinWords(s, p.text), '')
      preview(text)
      // 分段终稿只能请求提前收尾。真正提交或执行时再用整次终稿检查。
      if (event.isFinal && (cutCommand(text) !== null || isCommand(text) ||
        (allowEarlyFinish?.() && allowAction(text)))) void finish()
    }

    const subscriptions = [asr.onResult(receive), asr.onState(receive), asr.onError(receive)]
    signal.addEventListener('abort', onAbort)
    onFlush?.(() => {
      if (id && !closed && !finishing) void finish()
    })
    function start() {
      if (closed || signal.aborted) return
      asr.start({ source, language: 'zh-CN' }).then(session => {
        id = session.sessionId
        if (signal.aborted) return cancel()
        if (session.source !== source) return cancel({ code: 'SOURCE_CHANGED' })
        for (const event of early) receive(event)
        early.length = 0
        receive(session)
      }).catch(error => {
        if (!closed && !signal.aborted && !retried && isBusy(error)) {
          retried = true
          early.length = 0
          retryTimer = timers.setTimeout(() => {
            retryTimer = undefined
            start()
          }, 150)
          return
        }
        fail(error)
      })
    }
    start()
  })
}
