import './host.mjs'
import { test } from 'node:test'
import assert from 'node:assert/strict'
const { cutCommand, listenOnce, Transcript } = await import('../src/speech.ts')

test('只有末尾口令提交正文，口令可在下一次说', () => {
  for (const cue of ['发送消息', '发送', 'over over', 'OVER，Over']) {
    assert.equal(cutCommand('今天的天气？ ' + cue + ' 。'), '今天的天气？')
    assert.equal(cutCommand('  ' + cue + '！'), '')
  }
  for (const text of ['发送消息给小明', '如何发送邮件', '我说 over over 之后', 'hangover over', 'over', '']) {
    assert.equal(cutCommand(text), null)
  }
  const draft = new Transcript()
  assert.equal(draft.finish('请告诉我'), null)
  assert.equal(draft.finish('今天的天气。'), null)
  assert.equal(draft.text, '请告诉我今天的天气。')
  assert.equal(draft.finish('发送消息。'), '请告诉我今天的天气。')
  assert.equal(draft.text, '')
  assert.equal(draft.finish('发送'), null)
  assert.equal(draft.finish('，发送。'), null)
  assert.equal(draft.finish('。！ 发送。'), null)
  assert.equal(draft.finish('现在几度 over'), null)
  assert.equal(draft.finish('over。'), '现在几度')
  assert.equal(cutCommand('上海今天天氣怎麼樣？發送'), '上海今天天氣怎麼樣？')
  assert.equal(cutCommand('上海今天天氣怎麼樣，發送消息！'), '上海今天天氣怎麼樣')
  assert.equal(draft.finish('问一下，发送！'), '问一下')
})

test('无声两次暂停并保留草稿，成功识别后重新计数', () => {
  const draft = new Transcript()
  draft.finish('保留我')
  assert.equal(draft.silence(), false)
  draft.finish('继续')
  assert.equal(draft.silence(), false)
  assert.equal(draft.silence(), true)
  assert.equal(draft.text, '保留我继续')
  draft.clear()
  assert.equal(draft.text, '')
  assert.equal(draft.silence(), false)
})

function mockSpeech() {
  const listeners = new Map()
  const calls = []
  const session = { sessionId: 's', source: 'glasses', state: 'recording' }
  const listen = key => cb => {
    listeners.set(key, cb)
    return () => listeners.delete(key)
  }
  return {
    calls, session, listeners, onState: listen('state'), onError: listen('error'), onResult: listen('result'),
    emit: (key, data) => listeners.get(key)?.({ sessionId: session.sessionId, source: session.source, ...data }),
    async start(o) { calls.push(o); return session },
    async finish(id) { calls.push('finish ' + id); return { ...session, text: '最终文字，发送。' } },
    async cancel(id) { calls.push('cancel ' + id) }
  }
}
const tick = () => new Promise(resolve => setImmediate(resolve))

test('先订阅再启动，忽略异会话和旧修订，只取一次整段终稿', async () => {
  const asr = mockSpeech()
  const seen = []
  const got = listenOnce(asr, 'glasses', new AbortController().signal, s => seen.push(s))
  asr.emit('result', { sessionId: 'old', segmentId: '1', revision: 8, text: '旧的' })
  asr.emit('result', { segmentId: '1', revision: 2, text: '中间发送', isFinal: false })
  asr.emit('result', { segmentId: '1', revision: 1, text: '旧修订' })
  asr.emit('result', { segmentId: '1', revision: 3, text: '修订', isFinal: true })
  asr.emit('result', { segmentId: '2', revision: 1, text: '内容' })
  await tick()
  assert.deepEqual(seen, ['中间发送', '修订', '修订内容'])
  assert.deepEqual(asr.calls, [{source:'glasses', language:'zh-CN'}])
  asr.emit('state', { state: 'completed' })
  asr.emit('state', { state: 'completed' })
  assert.equal(await got, '最终文字，发送。')
  assert.equal(asr.calls.filter(x => x === 'finish s').length, 1)
  assert.equal(asr.listeners.size, 0)
})

test('分段口令仅提早收尾，使用 finish 文本再次判断', async () => {
  const asr = mockSpeech()
  asr.finish = async () => ({ ...asr.session, text: '想要发送邮件' })
  const got = listenOnce(asr, 'glasses', new AbortController().signal, () => {})
  asr.emit('result', { segmentId: '1', revision: 1, text: '想要发送', isFinal: true })
  assert.equal(cutCommand(await got), null)
})

test('本地控制口令仅整句匹配，保留普通问句和发送优先级',async()=>{
  const {voiceAction,dismissMenuAction}=await import('../src/speech.ts')
  for(const [action,words] of Object.entries({pause:['暂停','暂停聆听'],resume:['继续','继续聆听'],
    exit:['结束','结束对话'],prev:['上一页'],next:['下一页','翻页'],first:['第一页','首页'],last:['最后一页','末页'],
    clear:['清空草稿','重新输入'],stop:['停止回答','停止'],reconnect:['重新连接','重连'],
    wake:['唤醒','唤醒界面','显示界面'],
    menu:['打开选项','显示选项','打开菜单','显示菜单','打开指令','显示指令'],
    closeMenu:['关闭选项','隐藏选项','关闭菜单','隐藏菜单','关闭指令','隐藏指令'],
    insert:['插入对话']})) {
    for(const word of words) assert.equal(voiceAction('  '+word.split('').join(' ')+'。！ '),action,word)
  }
  for(const text of ['','如何暂停','我说结束。','下一页是什么','不要停止回答','暂停，发送。','允许一次','结束对话 over over','如何唤醒界面','请显示界面，发送','如何打开选项','打开选项怎么用，发送','如何插入对话','插入对话，发送','返回','关闭','隐藏']) assert.equal(voiceAction(text),null,text)
  for(const word of ['返回','关闭','隐藏','取消','關閉','隱藏']) assert.equal(dismissMenuAction(' '+word+'。'),true,word)
  assert.equal(voiceAction('暫停聆聽。'), 'pause')
  assert.equal(voiceAction('上一頁'), 'prev')
  assert.equal(voiceAction('打開選項'), 'menu')
  assert.equal(voiceAction('插入對話'), 'insert')
  assert.equal(voiceAction('結束對話'), 'exit')
  const { allowAction } = await import('../src/speech.ts')
  assert.equal(allowAction('允許。'), true)
  for(const text of ['','返回结果','如何关闭','取消发送']) assert.equal(dismissMenuAction(text),false,text)
})

test('控制口令分段终稿和发送一样请求收尾，仍以整次终稿为准',async()=>{
  const asr=mockSpeech()
  asr.finish=async id=>{asr.calls.push('finish '+id);return {...asr.session,text:'结束语怎么写'}}
  const got=listenOnce(asr,'glasses',new AbortController().signal,()=>{})
  asr.emit('result',{segmentId:'1',revision:1,text:'结束',isFinal:false})
  await tick()
  assert.equal(asr.calls.length,1)
  asr.emit('result',{segmentId:'1',revision:2,text:'结束。',isFinal:true})
  await tick()
  assert.equal(asr.calls.at(-1),'finish s')
  assert.equal(await got,'结束语怎么写')
})

test('启动尚未返回时取消，丢弃早到事件，关闭正确的麦克风', async () => {
  const asr = mockSpeech()
  const abort = new AbortController()
  const got = listenOnce(asr, 'glasses', abort.signal, assert.fail)
  asr.emit('state', { state: 'completed' })
  abort.abort()
  assert.equal(await got, null)
  assert.equal(asr.calls.at(-1), 'cancel s')
  assert.equal(asr.listeners.size, 0)
})

test('宿主静音、拒绝权限和意外切换来源分别处理', async () => {
  for (const code of ['ASR_NO_SPEECH','PERMISSION_DENIED']) {
    const asr = mockSpeech()
    const got = listenOnce(asr, 'glasses', new AbortController().signal, () => {})
    asr.emit('error', {code})
    await assert.rejects(got, {code})
    assert.equal(asr.listeners.size, 0)
  }
  const asr = mockSpeech()
  asr.session.source = 'phone'
  await assert.rejects(listenOnce(asr, 'glasses', new AbortController().signal, () => {}), {code:'SOURCE_CHANGED'})
  assert.equal(asr.calls.at(-1), 'cancel s')
})

test('续发提取仅接受发送结尾的非口令整句正文，排除控制口令、允许和空内容', async () => {
  const { extractSteer } = await import('../src/speech.ts')
  assert.equal(extractSteer('补充用中文回答，发送。'), '补充用中文回答')
  assert.equal(extractSteer('加上单元测试 发送消息！'), '加上单元测试')
  assert.equal(extractSteer('keep it short over over'), 'keep it short')
  for (const bad of [
    '', '   ', '发送', '，发送。', '发送消息', 'over over',
    '没有发送结尾的环境说话', '如何发送邮件',
    '暂停，发送', '停止，发送', '停止回答，发送', '结束，发送',
    '唤醒，发送', '唤醒界面，发送', '显示界面，发送',
    '打开选项，发送', '关闭选项，发送', '插入对话，发送',
    '上一页，发送', '下一页，发送', '清空草稿，发送', '允许，发送'
  ]) {
    assert.equal(extractSteer(bad), null, bad)
  }
})

test('内置指令支持按需禁用，自定义指令支持整句标准化匹配与提前收尾回调', async () => {
  const { BUILTIN_COMMANDS, voiceAction, matchCustomCommand, normalizeVoiceTrigger } = await import('../src/speech.ts')
  assert.equal(BUILTIN_COMMANDS.length, 14)
  const disabled = new Set(['pause', 'clear'])
  assert.equal(voiceAction('暂停', disabled), null)
  assert.equal(voiceAction('暂停聆听。', disabled), null)
  assert.equal(voiceAction('清空草稿', disabled), null)
  assert.equal(voiceAction('继续。', disabled), 'resume')

  const custom = [
    { id: 'c1', trigger: '新建会话', content: '/new' },
    { id: 'c2', trigger: 'Reset Chat', content: '/reset' }
  ]
  assert.equal(normalizeVoiceTrigger('  新建會話！ '), '新建会话')
  assert.equal(matchCustomCommand('  新 建 会 话 。 ', custom)?.content, '/new')
  assert.equal(matchCustomCommand('新建會話！', custom)?.content, '/new')
  assert.equal(matchCustomCommand('reset chat.', custom)?.content, '/reset')
  for (const miss of ['', '。。。', '怎么新建会话', '新建会话，发送', '请 reset chat']) {
    assert.equal(matchCustomCommand(miss, custom), null, miss)
  }

  // 自定义 isCommand 回调决定分段终稿是否提前收尾
  const asr1 = mockSpeech()
  asr1.finish = async id => { asr1.calls.push('finish ' + id); return { ...asr1.session, text: '结束。' } }
  const got1 = listenOnce(
    asr1,
    'glasses',
    new AbortController().signal,
    () => {},
    undefined,
    undefined,
    t => matchCustomCommand(t, custom) !== null
  )
  asr1.emit('result', { segmentId: '1', revision: 1, text: '结束。', isFinal: true })
  await tick()
  assert.equal(asr1.calls.length, 1, '已禁用的内置词不应触发提前 finish')
  asr1.emit('state', { state: 'completed' })
  assert.equal(await got1, '结束。')

  const asr2 = mockSpeech()
  asr2.finish = async id => { asr2.calls.push('finish ' + id); return { ...asr2.session, text: '新建会话' } }
  const got2 = listenOnce(
    asr2,
    'glasses',
    new AbortController().signal,
    () => {},
    undefined,
    undefined,
    t => matchCustomCommand(t, custom) !== null
  )
  asr2.emit('result', { segmentId: '1', revision: 1, text: '新建会话。', isFinal: true })
  await tick()
  assert.equal(asr2.calls.at(-1), 'finish s', '自定义触发词应触发提前 finish')
  assert.equal(await got2, '新建会话')
})
