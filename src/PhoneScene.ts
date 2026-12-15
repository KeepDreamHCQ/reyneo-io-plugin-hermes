import { AsyncImage, Button, Column, Env, ForEach, Icon, Image, Row, Scroll, Space, Stack, Text, TextField, UIScene,
  clipboard, phoneShell, scrollController, state, type DesignTokenOverrides, type ListState, type MediaClient, type Size, type State, type UI } from 'rapp'
import type { ChatImage, CommandItem, DraftImage, Exchange, HostProfile, MicPreference, VoiceMode } from './assistant.ts'
import { assistant as a } from './session.ts'

const deployRepoUrl = 'https://github.com/KeepDreamHCQ/reyneo-io-plugin-hermes'

function errorCode(error: unknown): string {
  if (typeof error === 'string') return error
  if (error && typeof error === 'object') {
    const record = error as { code?: unknown; message?: unknown }
    if (typeof record.code === 'string') return record.code
    if (typeof record.message === 'string') return record.message
  }
  return ''
}

const bg = 0x141414
const card = 0x1c1c1c
const accent = 0x35e5aa
const muted = 0xa7adb2
const ink = 0xf5f7f7
const input = 0x25292b
const headerHeight = 64
const historyHeight = 44
const trayHeight = 76
const noticeHeight = 36
const composerHeight = 76
const attachWidth = 52
const sendWidth = 72
const composerGap = 8
const clarifyGap = 10
const bubblePadding = { left: 16, right: 16, top: 10, bottom: 10 }

export class PhoneScene extends UIScene {
  private width = state(375)
  private height = state(760)
  private content = state(335)
  private inside = state(303)
  private half = state(146)
  private heading = state(285)
  private headingWithBack = state(229)
  private statusWidth = state(145)
  private panelWidth = state(335)
  private panelInner = state(303)
  private optionTextWidth = state(253)
  private cmdTextWidth = state(231)
  private modalHalf = state(146)
  private deployUrlWidth = state(279)
  private switchToggleWidth = state(249)
  private switchLabelWidth = state(197)
  private settingsBodyHeight = state(480)
  private connectBtnWidth = state(197)
  private profileInfoWidth = state(251)
  private fieldWidth = state(195)
  private clarifyFieldWidth = state(253)
  private imageWidth = state(240)
  private hostPlaceholder = state('电脑局域网 IP（如 192.168.1.10）')
  private fpPlaceholder = state('64 位证书指纹（可点右侧扫码自动填）')
  private feedHeight = state(760 - headerHeight - composerHeight)
  private scroll = scrollController()
  private compact = state(true)
  private preview = state('')
  private pickerOpen = state(false)
  private settingsOpen = state(false)
  private addCommandOpen = state(false)
  private switchHelpOpen = state(false)
  private switchHelpTitle = state('')
  private switchHelpDesc = state('')
  private deployGuideOpen = state(false)
  private deployCopyError = state('')
  private cmdTrigger = state('')
  private cmdContent = state('')
  private cmdError = state('')
  private returnSettingsAfterHelp = false
  private copyingDeployRepo = false
  private disposed = false
  private pull = 0
  private lastHistoryLen = 0
  private boundMedia?: MediaClient

  private ensureMediaBound() {
    if (this.boundMedia) return
    let client: MediaClient | undefined
    try {
      client = Env.scene?.media
    } catch {
      client = undefined
    }
    if (!client) return
    this.boundMedia = client
    a.bindMedia(client)
    this.container.registerSceneCleanup(() => {
      if (this.boundMedia === client) this.boundMedia = undefined
      a.unbindMedia(client)
    })
  }

  protected override onCreate() {
    super.onCreate()
    this.disposed = false
    void phoneShell.setPage('Hermes 助手', false).catch(() => {})
    this.ensureMediaBound()
    this.container.registerSceneCleanup(() => {
      this.disposed = true
      a.unbindMedia()
    })
    this.syncHistory()
    this.syncHostPlaceholders()
    this.container.registerSceneCleanup(a.hostMode.subscribe(() => this.syncHostPlaceholders()))
    this.container.registerSceneCleanup(a.history.subscribe(() => this.syncHistory()))
    this.container.registerSceneCleanup(a.draftImages.subscribe(() => this.resizeFeed()))
    this.container.registerSceneCleanup(a.mediaNotice.subscribe(() => this.resizeFeed()))
    this.container.registerSceneCleanup(a.promptType.subscribe(type => {
      if (type) {
        this.pickerOpen.set(false)
        this.setCompact(true)
      }
      this.resizeFeed()
    }))
    this.container.registerSceneCleanup(a.closed.subscribe(closed => {
      if (closed) this.closeAllModals()
    }))
    this.container.registerSceneCleanup(a.showConnect.subscribe(showing => {
      if (showing) this.closeAllModals()
      else this.deployGuideOpen.set(false)
    }))
    this.container.registerSceneCleanup(a.paired.subscribe(paired => {
      if (!paired) this.closeAllModals()
    }))
    this.container.registerSceneCleanup(this.switchHelpOpen.subscribe(open => {
      if (!open && this.returnSettingsAfterHelp) {
        this.returnSettingsAfterHelp = false
        this.settingsOpen.set(true)
      }
    }))
  }

  private closeAllModals() {
    this.returnSettingsAfterHelp = false
    this.pickerOpen.set(false)
    this.settingsOpen.set(false)
    this.addCommandOpen.set(false)
    this.switchHelpOpen.set(false)
    this.deployGuideOpen.set(false)
    this.deployCopyError.set('')
    this.cmdError.set('')
  }

  private async copyDeployRepo() {
    if (this.copyingDeployRepo) return
    this.copyingDeployRepo = true
    try {
      await clipboard.write(deployRepoUrl)
      if (this.disposed) return
      this.deployCopyError.set('')
    } catch (error) {
      if (this.disposed) return
      const code = errorCode(error)
      this.deployCopyError.set(/PERMISSION/i.test(code)
        ? '未获得剪贴板权限，请允许后重试，或手动在浏览器中打开'
        : '未能自动复制，请手动在浏览器中打开以下地址')
    } finally {
      this.copyingDeployRepo = false
    }
    if (this.disposed || (!a.showConnect.get() && a.paired.get() && !a.closed.get())) return
    this.returnSettingsAfterHelp = false
    this.pickerOpen.set(false)
    this.settingsOpen.set(false)
    this.addCommandOpen.set(false)
    this.switchHelpOpen.set(false)
    this.deployGuideOpen.set(true)
  }

  private openSwitchHelp(title: string, desc: string) {
    this.switchHelpTitle.set(title)
    this.switchHelpDesc.set(desc)
    this.returnSettingsAfterHelp = true
    this.settingsOpen.set(false)
    this.switchHelpOpen.set(true)
  }

  private closeSwitchHelp() {
    this.switchHelpOpen.set(false)
  }

  private openAddCommand() {
    this.returnSettingsAfterHelp = false
    this.switchHelpOpen.set(false)
    this.cmdTrigger.set('')
    this.cmdContent.set('')
    this.cmdError.set('')
    this.settingsOpen.set(false)
    this.addCommandOpen.set(true)
  }

  private closeAddCommand() {
    this.addCommandOpen.set(false)
    this.cmdError.set('')
    this.settingsOpen.set(true)
  }

  private saveAddCommand() {
    const err = a.addCustomCommand(this.cmdTrigger.get(), this.cmdContent.get())
    if (err) {
      this.cmdError.set(err)
      return
    }
    this.addCommandOpen.set(false)
    this.cmdTrigger.set('')
    this.cmdContent.set('')
    this.cmdError.set('')
    this.settingsOpen.set(true)
  }

  protected override onResize(size: Size) {
    super.onResize(size)
    this.width.set(size.width)
    this.height.set(size.height)
    const content = Math.min(620, Math.max(240, size.width - 40))
    const inside = content - 32
    const panelWidth = Math.min(340, content)
    const panelInner = panelWidth - 32
    this.content.set(content)
    this.inside.set(inside)
    this.half.set((content - 42) / 2)
    this.heading.set(content - 50)
    this.headingWithBack.set(content - 106)
    this.statusWidth.set(content - 190)
    this.panelWidth.set(panelWidth)
    this.panelInner.set(panelInner)
    this.optionTextWidth.set(panelInner - 50)
    this.cmdTextWidth.set(panelInner - 72)
    this.modalHalf.set((panelInner - 10) / 2)
    this.deployUrlWidth.set(panelInner - 24)
    this.switchToggleWidth.set(panelInner - 54)
    this.switchLabelWidth.set(panelInner - 106)
    this.settingsBodyHeight.set(Math.min(520, Math.max(220, size.height - 160)))
    this.connectBtnWidth.set(inside - 106)
    this.profileInfoWidth.set(content - 84)
    this.clarifyFieldWidth.set(content - sendWidth - clarifyGap)
    this.fieldWidth.set(content - attachWidth - sendWidth - composerGap * 2)
    this.imageWidth.set(Math.min(240, Math.max(120, inside - 32)))
    this.resizeFeed()
  }

  private syncHostPlaceholders() {
    const lan = a.hostMode.get() === 'lan'
    this.hostPlaceholder.set(lan ? '电脑局域网 IP（如 192.168.1.10）' : 'Tailscale 域名或公网 IP')
    this.fpPlaceholder.set(lan ? '64 位证书指纹（可点右侧扫码自动填）' : '直连 IP 需填 64 位证书指纹（域名可留空）')
  }

  private resizeFeed() {
    const clarify = a.promptType.get() === 'clarify'
    const fixed = headerHeight + composerHeight +
      (this.preview.get() ? historyHeight : 0) +
      (!clarify && a.draftImages.get().length ? trayHeight : 0) +
      (!clarify && a.mediaNotice.get() ? noticeHeight : 0)
    this.feedHeight.set(Math.max(0,this.height.get() - fixed))
  }

  private summarize(text: string, images?: readonly ChatImage[]): string {
    const count = images?.length ?? 0
    const tag = count > 1 ? `[${count} 张图片]` : count === 1 ? '[图片]' : ''
    return text && tag ? text + ' ' + tag : text || tag
  }

  private syncHistory() {
    const list = a.history.get()
    const last = list.at(-1)
    this.preview.set(last ?
      '我  ' + this.summarize(last.question, last.questionImages) +
      '\nHermes  ' + this.summarize(last.answer, last.answerImages) : '')
    this.resizeFeed()
    if (list.length !== this.lastHistoryLen) {
      this.lastHistoryLen = list.length
      this.setCompact(true)
    }
  }

  private openPicker() {
    this.ensureMediaBound()
    if (a.attachDisabled.get()) return
    const canPick = a.canPickPhoto.get()
    const canTake = a.canTakePhoto.get()
    if (canPick && !canTake) {
      void a.pickPhotos()
      return
    }
    if (!canPick && canTake) {
      void a.takePhoto()
      return
    }
    if (!canPick && !canTake) void a.refreshMediaCapabilities()
    this.settingsOpen.set(false)
    this.addCommandOpen.set(false)
    this.pickerOpen.set(true)
  }

  private pickerPanel(): UI {
    return Column({}, [
      Button({ label: '相册选图' }).design({ kind: 'secondary' })
        .style({
          width: this.panelInner, height: 46, borderRadius: 14, padding: 0, fontSize: 15,
          backgroundColor: { normal: input, focused: 0x35393d, disabled: input }, textColor: ink
        })
        .onClick(() => { this.pickerOpen.set(false); void a.pickPhotos() }),
      Space(10),
      Button({ label: '拍照' }).design({ kind: 'secondary' })
        .style({
          width: this.panelInner, height: 46, borderRadius: 14, padding: 0, fontSize: 15,
          backgroundColor: { normal: input, focused: 0x35393d, disabled: input }, textColor: ink
        })
        .onClick(() => { this.pickerOpen.set(false); void a.takePhoto() }),
      Space(10),
      Button({ label: '取消' }).design({ kind: 'quiet' })
        .style({ width: this.panelInner, height: 40, padding: 0, fontSize: 14, textColor: muted })
        .onClick(() => this.pickerOpen.set(false))
    ]).style({ width: this.panelWidth, padding: 16, borderRadius: 18, backgroundColor: card })
  }

  private setCompact(compact: boolean) {
    this.compact.set(compact)
    if (compact) this.scroll.scrollToEnd()
    else this.scroll.scrollTo(0)
  }

  protected override designToken(): DesignTokenOverrides {
    return {
      colors:{
        backgroundColor:bg, surfaceColor:card, primaryColor:accent, onPrimaryColor:0x10261e,
        secondaryColor:0x2b2e31, onSecondaryColor:ink, textColor:ink, secondaryTextColor:muted,
        placeholderColor:muted, cursorColor:accent, focusColor:accent
      },
      typography:{title:{fontSize:20}, body:{fontSize:16}, button:{fontSize:15}},
      components:{textField:{containerColor:input,focusedContainerColor:input,
        contentColor:ink,placeholderColor:muted,cursorColor:accent,radius:12}}
    }
  }

  private connectCard(): UI {
    const submitHost = () => { void a.connectFromInput() }
    return Column({},[
      TextField({
        bind: a.hostInput,
        placeholder: this.hostPlaceholder,
        maxLength: 256,
        autoCorrect: false,
        imeAction: 'done'
      }).design({}).style({ width: this.inside, height: 48, borderRadius: 14, fontSize: 15 })
        .onEvent('submit', submitHost),
      Space(12),
      Row({ align: 'center' }, [
        a.hostMode.get() === 'lan' ?
          Button({ label: '● 局域网', disabled: a.busy }).design({ kind: 'secondary' })
            .style({
              width: this.half, height: 42, borderRadius: 12, padding: 0, fontSize: 14,
              backgroundColor: { normal: 0x164438, focused: 0x164438, disabled: input }, textColor: accent
            }).onClick(() => a.selectMode('lan')) :
          Button({ label: '○ 局域网', disabled: a.busy }).design({ kind: 'secondary' })
            .style({
              width: this.half, height: 42, borderRadius: 12, padding: 0, fontSize: 14,
              backgroundColor: { normal: input, focused: input, disabled: input }, textColor: muted
            }).onClick(() => a.selectMode('lan')),
        Space(10),
        a.hostMode.get() === 'public' ?
          Button({ label: '● 公网地址', disabled: a.busy }).design({ kind: 'secondary' })
            .style({
              width: this.half, height: 42, borderRadius: 12, padding: 0, fontSize: 14,
              backgroundColor: { normal: 0x164438, focused: 0x164438, disabled: input }, textColor: accent
            }).onClick(() => a.selectMode('public')) :
          Button({ label: '○ 公网地址', disabled: a.busy }).design({ kind: 'secondary' })
            .style({
              width: this.half, height: 42, borderRadius: 12, padding: 0, fontSize: 14,
              backgroundColor: { normal: input, focused: input, disabled: input }, textColor: muted
            }).onClick(() => a.selectMode('public'))
      ]).style({ width: this.inside, height: 42 }),
      a.needsFingerprint.get() ?
        Column({}, [
          Space(12),
          TextField({
            bind: a.fingerprintInput,
            placeholder: this.fpPlaceholder,
            maxLength: 128,
            autoCorrect: false,
            imeAction: 'done'
          }).design({}).style({ width: this.inside, height: 48, borderRadius: 14, fontSize: 14 })
            .onEvent('submit', submitHost)
        ]).style({ width: this.inside }) : Space(0),
      Space(14),
      Row({ align: 'center' }, [
        Button({ label: '连接并绑定', disabled: a.busy }).design({ kind: 'primary' })
          .style({ width: this.connectBtnWidth, height: 48, borderRadius: 24, padding: 0 })
          .onClick(submitHost),
        Space(10),
        Button({ label: '扫码填入', disabled: a.busy }).design({ kind: 'secondary' })
          .style({ width: 96, height: 48, borderRadius: 24, padding: 0, fontSize: 14 })
          .onClick(() => { void a.scanQr() })
      ]).style({ width: this.inside, height: 48 }),
      Space(8),
      Button({ label: '还没部署本地中转服务？' }).design({ kind: 'quiet' })
        .style({ width: this.inside, height: 36, padding: 0, fontSize: 13, textColor: accent })
        .onClick(() => { void this.copyDeployRepo() })
    ]).style({ width: this.content, padding: 16, backgroundColor: card, borderRadius: 18 })
  }

  private deployGuidePanel(): UI {
    return Column({}, [
      this.deployCopyError.get() ?
        Text({ str: '未能自动复制' }).style({ width: this.panelInner, fontSize: 18, textColor: 0xffb771 }) :
        Text({ str: '已复制项目地址' }).style({ width: this.panelInner, fontSize: 18, textColor: ink }),
      Space(10),
      this.deployCopyError.get() ?
        Text({ str: this.deployCopyError }).style({ width: this.panelInner, fontSize: 14, textColor: muted }) :
        Text({ str: '请在浏览器中打开，查看中转服务部署说明' })
          .style({ width: this.panelInner, fontSize: 14, textColor: muted }),
      Space(12),
      Column({}, [
        Text({ str: deployRepoUrl }).style({ width: this.deployUrlWidth, fontSize: 13, textColor: accent })
      ]).style({ width: this.panelInner, padding: 12, borderRadius: 12, backgroundColor: input }),
      Space(16),
      this.deployCopyError.get() ?
        Row({ align: 'center' }, [
          Button({ label: '重新复制' }).design({ kind: 'secondary' })
            .style({ width: this.modalHalf, height: 42, borderRadius: 21, padding: 0, fontSize: 14 })
            .onClick(() => { void this.copyDeployRepo() }),
          Space(10),
          Button({ label: '知道了' }).design({ kind: 'primary' })
            .style({ width: this.modalHalf, height: 42, borderRadius: 21, padding: 0, fontSize: 14 })
            .onClick(() => this.deployGuideOpen.set(false))
        ]).style({ width: this.panelInner, height: 42 }) :
        Button({ label: '知道了' }).design({ kind: 'primary' })
          .style({ width: this.panelInner, height: 42, borderRadius: 21, padding: 0, fontSize: 14 })
          .onClick(() => this.deployGuideOpen.set(false))
    ]).style({ width: this.panelWidth, padding: 16, borderRadius: 18, backgroundColor: card })
  }

  private profileRow(entry: HostProfile): UI {
    const modeLabel = entry.mode === 'lan' ? '局域网' : '公网地址'
    return Column({}, [
      Row({ align: 'center' }, [
        Column({}, [
          Text({ str: entry.address, maxLines: 1 })
            .style({ width: this.profileInfoWidth, fontSize: 16, textColor: ink }),
          Space(3),
          a.activeProfileId.get() === entry.id && a.connected.get() ?
            Text({ str: modeLabel + ' · 已连接', maxLines: 1 })
              .style({ width: this.profileInfoWidth, fontSize: 12, textColor: accent }) :
            a.connectingProfileId.get() === entry.id && a.busy.get() ?
              Text({ str: modeLabel + ' · 连接中…', maxLines: 1 })
                .style({ width: this.profileInfoWidth, fontSize: 12, textColor: accent }) :
              Text({ str: modeLabel + ' · 点击连接', maxLines: 1 })
                .style({ width: this.profileInfoWidth, fontSize: 12, textColor: muted })
        ]).style({ width: this.profileInfoWidth }).onClick(() => { void a.connectProfile(entry.id) }),
        Space(4),
        Button({ label: '删除', disabled: a.busy }).design({ kind: 'quiet' })
          .style({ width: 52, height: 36, padding: 0, fontSize: 13, textColor: muted })
          .onClick(() => { void a.removeProfile(entry.id) })
      ]).style({
        width: this.content,
        padding: { left: 16, right: 12, top: 12, bottom: 12 },
        backgroundColor: card,
        borderRadius: 16
      }),
      Space(10)
    ]).style({ width: this.content })
  }

  private connectedList(): UI {
    return Column({}, [
      Text({ str: '已连接的列表' }).style({ width: this.content, fontSize: 14, textColor: muted }),
      Space(10),
      a.hasProfiles.get() ?
        Column({}, [
          ForEach(a.profiles, entry => { this.profileRow(entry) },
            entry => entry.id + ':' + (entry.fingerprint ?? '') + ':' + entry.lastConnectedAt)
        ]).style({ width: this.content }) :
        Column({}, [
          Text({ str: '暂无已连接电脑' }).style({ width: this.inside, fontSize: 14, textColor: muted })
        ]).style({ width: this.content, padding: 16, backgroundColor: card, borderRadius: 16 })
    ]).style({ width: this.content })
  }

  private header(): UI {
    return Row({align:'center'},[
      Column({},[
        Text({str:a.status,maxLines:2}).style({width:this.statusWidth,fontSize:15,textColor:ink}),
        Space(3),
        a.connected.get() ?
          Row({align:'center'},[
            Text({str:a.connectionTag}).style({fontSize:12,textColor:accent}),
            Space(6),
            a.listening.get() ? Text({str:a.source}).style({fontSize:12,textColor:muted}) : Space(0)
          ]) :
          Text({str:'Mac 未连接'}).style({fontSize:12,textColor:0xffb771})
      ]).style({width:this.statusWidth}),
      Space(4),
      a.disabled.get() ? Space(66) :
        Button({label:a.primaryLabel}).design({kind:'secondary'})
          .style({width:66,height:40,borderRadius:20,padding:0,fontSize:13}).onClick(() => a.primary()),
      Space(4),
      Button({label:'切换'}).design({kind:'quiet'})
        .style({width:38,height:40,padding:0,fontSize:13,textColor:accent}).onClick(() => a.openConnections()),
      Button({label:'结束'}).design({kind:'quiet'})
        .style({width:38,height:40,padding:0,fontSize:13,textColor:muted}).onClick(() => a.exit()),
      Space(4),
      Stack({ gravity: 'center' }, [
        Icon({ name: 'settings', size: 18, color: ink })
      ]).style({
        width: 36, height: 36, borderRadius: 18, backgroundColor: input, focusable: true
      }).onClick(() => {
        this.pickerOpen.set(false)
        this.settingsOpen.set(true)
      })
    ]).style({width:this.content,height:headerHeight})
  }

  private settingsOption(mode: VoiceMode, title: string, desc: string): UI {
    return Column({}, [
      a.voiceMode.get() === mode ?
        Row({ align: 'center', justify: 'between' }, [
          Column({}, [
            Text({ str: title }).style({ width: this.optionTextWidth, fontSize: 15, textColor: ink }),
            Space(4),
            Text({ str: desc }).style({ width: this.optionTextWidth, fontSize: 12, textColor: muted })
          ]).style({ width: this.optionTextWidth }),
          Space(8),
          Icon({ name: 'check', size: 18, color: accent })
        ]).style({
          width: this.panelInner, padding: 12, borderRadius: 14, backgroundColor: 0x164438, focusable: true
        }).onClick(() => a.setVoiceMode(mode)) :
        Row({ align: 'center', justify: 'between' }, [
          Column({}, [
            Text({ str: title }).style({ width: this.optionTextWidth, fontSize: 15, textColor: ink }),
            Space(4),
            Text({ str: desc }).style({ width: this.optionTextWidth, fontSize: 12, textColor: muted })
          ]).style({ width: this.optionTextWidth }),
          Space(26)
        ]).style({
          width: this.panelInner, padding: 12, borderRadius: 14, backgroundColor: input, focusable: true
        }).onClick(() => a.setVoiceMode(mode))
    ]).style({ width: this.panelInner })
  }

  private commandRow(item: CommandItem): UI {
    return Column({}, [
      Row({ align: 'center', justify: 'between' }, [
        Column({}, [
          Text({ str: item.trigger, maxLines: 1 }).style({
            width: this.cmdTextWidth, fontSize: 14, textColor: item.kind === 'custom' ? accent : ink
          }),
          Space(2),
          Text({ str: item.detail, maxLines: 1 }).style({
            width: this.cmdTextWidth, fontSize: 12, textColor: muted
          })
        ]).style({ width: this.cmdTextWidth }),
        Space(8),
        Button({ label: '删除' }).design({ kind: 'quiet' })
          .style({ width: 44, height: 34, padding: 0, fontSize: 13, textColor: muted })
          .onClick(() => a.removeCommand(item.id))
      ]).style({
        width: this.panelInner,
        padding: { left: 12, right: 8, top: 8, bottom: 8 },
        borderRadius: 12,
        backgroundColor: input
      }),
      Space(8)
    ]).style({ width: this.panelInner })
  }

  private switchRow(label: string, desc: string, enabled: State<boolean>, onToggle: (next: boolean) => void): UI {
    return Row({ align: 'center', justify: 'between' }, [
      Column({}, [
        enabled.get() ?
          Row({ align: 'center', justify: 'between' }, [
            Text({ str: label, maxLines: 1 }).style({ width: this.switchLabelWidth, fontSize: 14, textColor: ink }),
            Space(6),
            Stack({ gravity: 'center' }, [
              Text({ str: '已开' }).style({ fontSize: 12, textColor: accent })
            ]).style({ width: 46, height: 26, borderRadius: 13, backgroundColor: 0x164438 })
          ]).style({ width: this.switchToggleWidth, focusable: true }).onClick(() => onToggle(false)) :
          Row({ align: 'center', justify: 'between' }, [
            Text({ str: label, maxLines: 1 }).style({ width: this.switchLabelWidth, fontSize: 14, textColor: muted }),
            Space(6),
            Stack({ gravity: 'center' }, [
              Text({ str: '已关' }).style({ fontSize: 12, textColor: muted })
            ]).style({ width: 46, height: 26, borderRadius: 13, backgroundColor: card })
          ]).style({ width: this.switchToggleWidth, focusable: true }).onClick(() => onToggle(true))
      ]).style({ width: this.switchToggleWidth }),
      Space(6),
      Stack({ gravity: 'center' }, [
        Icon({ name: 'help', size: 16, color: muted })
      ]).style({
        width: 28, height: 28, borderRadius: 14, backgroundColor: card, focusable: true
      }).onClick(() => this.openSwitchHelp(label, desc))
    ]).style({
      width: this.panelInner,
      padding: { left: 12, right: 8, top: 7, bottom: 7 },
      borderRadius: 12,
      backgroundColor: input
    })
  }

  private switchHelpPanel(): UI {
    return Column({}, [
      Text({ str: this.switchHelpTitle }).style({ width: this.panelInner, fontSize: 17, textColor: ink }),
      Space(10),
      Text({ str: this.switchHelpDesc }).style({ width: this.panelInner, fontSize: 14, textColor: muted }),
      Space(16),
      Button({ label: '知道了' }).design({ kind: 'primary' })
        .style({ width: this.panelInner, height: 42, borderRadius: 21, padding: 0, fontSize: 14 })
        .onClick(() => this.closeSwitchHelp())
    ]).style({ width: this.panelWidth, padding: 16, borderRadius: 18, backgroundColor: card })
  }

  private micOption(pref: MicPreference, label: string): UI {
    return Column({}, [
      a.micPref.get() === pref ?
        Button({ label: '● ' + label }).design({ kind: 'secondary' })
          .style({
            width: this.modalHalf, height: 38, borderRadius: 12, padding: 0, fontSize: 13,
            backgroundColor: { normal: 0x164438, focused: 0x164438, disabled: input }, textColor: accent
          }).onClick(() => a.setMicPref(pref)) :
        Button({ label: '○ ' + label }).design({ kind: 'secondary' })
          .style({
            width: this.modalHalf, height: 38, borderRadius: 12, padding: 0, fontSize: 13,
            backgroundColor: { normal: input, focused: input, disabled: input }, textColor: muted
          }).onClick(() => a.setMicPref(pref))
    ]).style({ width: this.modalHalf, height: 38 })
  }

  private settingsPanel(): UI {
    return Column({}, [
      Row({ align: 'center', justify: 'between' }, [
        Text({ str: '设置' }).style({ fontSize: 18, textColor: ink }),
        Button({ label: '关闭' }).design({ kind: 'quiet' })
          .style({ width: 52, height: 36, padding: 0, fontSize: 14, textColor: muted })
          .onClick(() => this.settingsOpen.set(false))
      ]).style({ width: this.panelInner }),
      Space(12),
      Scroll({}, [
        Column({}, [
          Text({ str: '语音输入方式' }).style({ width: this.panelInner, fontSize: 13, textColor: muted }),
          Space(10),
          this.settingsOption('rayneo', '雷鸟转文字（默认）', '雷鸟识别转成文字后发给 Hermes'),
          Space(10),
          this.settingsOption('hermes', '直接发送语音给 Hermes', '录音发给 Hermes 识别，眼镜同步显示文字'),
          Space(12),
          Text({ str: '默认麦克风' }).style({ width: this.panelInner, fontSize: 13, textColor: muted }),
          Space(8),
          Row({ align: 'center' }, [
            this.micOption('glasses', '眼镜麦'),
            Space(10),
            this.micOption('phone', '手机麦')
          ]).style({ width: this.panelInner, height: 38 }),
          Space(12),
          Text({ str: '眼镜交互开关' }).style({ width: this.panelInner, fontSize: 13, textColor: muted }),
          Space(8),
          this.switchRow('自动开麦', '连接成功、亮屏或答完后自动开麦；关闭则需按旋钮说话。', a.autoListen, next => a.setAutoListen(next)),
          Space(8),
          this.switchRow('暂停/断线口令窗口', '语音暂停或断线后保留 60 秒仅听口令；关闭则立即关麦。', a.commandWindow, next => a.setCommandWindow(next)),
          Space(8),
          this.switchRow('语音审批「允许」', '眼镜麦遇到审批时限时听取「允许」；关闭则仅在手机处理。', a.voiceApproval, next => a.setVoiceApproval(next)),
          Space(8),
          this.switchRow('说话预览上镜', '说话时把临时识别文字同步到眼镜；关闭则仅在手机显示。', a.glassesPreview, next => a.setGlassesPreview(next)),
          Space(8),
          this.switchRow('流式回复上镜', '回答时分批把新字刷上眼镜；关闭则等答完再一次显示。', a.glassesStream, next => a.setGlassesStream(next)),
          Space(14),
          Row({ align: 'center', justify: 'between' }, [
            Text({ str: '语音指令' }).style({ fontSize: 13, textColor: muted }),
            Row({ align: 'center' }, [
              a.hasDisabledBuiltins.get() ?
                Row({ align: 'center' }, [
                  Button({ label: '恢复默认' }).design({ kind: 'quiet' })
                    .style({ width: 64, height: 30, padding: 0, fontSize: 12, textColor: muted })
                    .onClick(() => a.restoreBuiltinCommands()),
                  Space(4)
                ]) : Space(0),
              Button({ label: '新增' }).design({ kind: 'secondary' })
                .style({ width: 56, height: 30, borderRadius: 15, padding: 0, fontSize: 13, textColor: accent })
                .onClick(() => this.openAddCommand())
            ])
          ]).style({ width: this.panelInner }),
          Space(8),
          a.commandItems.get().length ?
            Column({}, [
              ForEach(a.commandItems, item => { this.commandRow(item) }, item => item.id)
            ]).style({ width: this.panelInner }) :
            Column({ align: 'center' }, [
              Space(24),
              Text({ str: '暂无指令，点击「新增」添加' }).style({ fontSize: 13, textColor: muted })
            ]).style({ width: this.panelInner })
        ]).style({ width: this.panelInner })
      ]).style({ width: this.panelInner, height: this.settingsBodyHeight })
    ]).style({ width: this.panelWidth, padding: 16, borderRadius: 18, backgroundColor: card })
  }

  private addCommandPanel(): UI {
    const save = () => this.saveAddCommand()
    return Column({}, [
      Text({ str: '新增指令' }).style({ width: this.panelInner, fontSize: 18, textColor: ink }),
      Space(14),
      Text({ str: '触发词' }).style({ width: this.panelInner, fontSize: 13, textColor: muted }),
      Space(6),
      TextField({
        bind: this.cmdTrigger,
        placeholder: '例如：新建会话',
        maxLength: 64,
        autoCorrect: false,
        imeAction: 'next'
      }).design({}).style({ width: this.panelInner, height: 44, borderRadius: 12, fontSize: 15 }),
      Space(12),
      Text({ str: '发送给 Hermes 的内容' }).style({ width: this.panelInner, fontSize: 13, textColor: muted }),
      Space(6),
      TextField({
        bind: this.cmdContent,
        placeholder: '例如：/new',
        maxLength: 1024,
        autoCorrect: false,
        imeAction: 'done'
      }).design({}).style({ width: this.panelInner, height: 44, borderRadius: 12, fontSize: 15 })
        .onEvent('submit', save),
      this.cmdError.get() ?
        Column({}, [
          Space(8),
          Text({ str: this.cmdError }).style({ width: this.panelInner, fontSize: 12, textColor: 0xffb771 })
        ]).style({ width: this.panelInner }) : Space(0),
      Space(16),
      Row({ align: 'center' }, [
        Button({ label: '取消' }).design({ kind: 'secondary' })
          .style({ width: this.modalHalf, height: 42, borderRadius: 21, padding: 0, fontSize: 14 })
          .onClick(() => this.closeAddCommand()),
        Space(10),
        Button({ label: '保存' }).design({ kind: 'primary' })
          .style({ width: this.modalHalf, height: 42, borderRadius: 21, padding: 0, fontSize: 14 })
          .onClick(save)
      ]).style({ width: this.panelInner, height: 42 })
    ]).style({ width: this.panelWidth, padding: 16, borderRadius: 18, backgroundColor: card })
  }

  private historyBar(): UI {
    // 手势区域独立于聊天滚动区，查看长回复时也能下拉。
    return Row({align:'center',justify:'between'},[
      Text({str:'聊天记录'}).style({fontSize:14,textColor:muted}),
      this.compact.get() ?
        Text({str:'下拉显示全部 ↓'}).style({fontSize:14,textColor:accent}) :
        Text({str:'收起 ↑'}).style({fontSize:14,textColor:accent})
    ]).style({width:this.content,height:historyHeight})
      .onClick(() => this.setCompact(!this.compact.get()))
      .onEvent('panStart',() => { this.pull = 0 })
      .onEvent('panUpdate',event => { this.pull += event.deltaY ?? 0 })
      .onEvent('panCancel',() => { this.pull = 0 })
      .onEvent('panEnd',() => {
        if (this.pull >= 36) this.setCompact(false)
        else if (this.pull <= -36) this.setCompact(true)
        this.pull = 0
      })
  }

  private voiceDraft(): UI {
    return Column({},[
      Row({align:'center',justify:'between'},[
        Text({str:'语音草稿'}).style({fontSize:14,textColor:accent}),
        Button({label:'清空草稿'}).design({kind:'quiet'})
          .style({width:80,height:44,padding:0,fontSize:14,textColor:muted}).onClick(() => a.clear())
      ]).style({width:this.content}),
      Text({str:a.draft}).style({width:this.content,fontSize:16,textColor:ink})
    ]).style({width:this.content})
  }

  private insertVoiceDraft(): UI {
    return Column({},[
      Row({align:'center',justify:'between'},[
        Text({str:'插入对话草稿'}).style({fontSize:14,textColor:accent}),
        Button({label:'取消插入'}).design({kind:'quiet'})
          .style({width:80,height:44,padding:0,fontSize:14,textColor:muted}).onClick(() => a.cancelInsert())
      ]).style({width:this.content}),
      Text({str:a.insertDraft}).style({width:this.content,fontSize:16,textColor:ink})
    ]).style({width:this.content})
  }

  private pending(): UI {
    return Column({},[
      Space(14),
      Column({},[
        a.promptType.get() === 'approval' ?
          Text({str:'允许这次操作吗？'}).style({width:this.inside,fontSize:17,textColor:0xffb771}) :
          Text({str:'Hermes 需要你补充'}).style({width:this.inside,fontSize:17,textColor:accent}),
        Space(12),
        Text({str:a.promptText}).style({width:this.inside,fontSize:16,textColor:ink}),
        a.promptType.get() === 'approval' ?
          Column({},[
            Space(16),
            Row({},[
              Button({label:'拒绝',disabled:a.responding}).design({kind:'secondary'})
                .style({width:this.half,height:46,borderRadius:23}).onClick(() => { void a.respond('deny') }),
              Space(10),
              Button({label:'仅允许一次',disabled:a.approvalDisabled}).design({kind:'primary'})
                .style({width:this.half,height:46,borderRadius:23}).onClick(() => { void a.respond('once') })
            ]).style({width:this.inside,height:46})
          ]) : Space(0)
      ]).style({width:this.content,padding:16,backgroundColor:card,borderRadius:18})
    ])
  }

  private imageTile(item: ChatImage): UI {
    return Column({}, [
      item.status === 'ready' && item.ref ?
        Image({ ref: item.ref, fit: 'fit' })
          .style({ width: this.imageWidth, height: 168, borderRadius: 12, backgroundColor: input })
          .onClick(() => a.previewImage(item)) :
        item.status === 'ready' && item.fallbackPath ?
          AsyncImage({ url: item.fallbackPath, fit: 'fit' })
            .style({ width: this.imageWidth, height: 168, borderRadius: 12, backgroundColor: input }) :
          item.status === 'failed' ?
            Column({ align: 'center', justify: 'center' }, [
              Text({ str: '图片加载失败', align: 'center' }).style({ fontSize: 13, textColor: 0xffb771 }),
              Space(8),
              Button({ label: '重试' }).design({ kind: 'secondary' })
                .style({ width: 80, height: 34, borderRadius: 17, padding: 0, fontSize: 13 })
                .onClick(() => a.retryImage(item.id))
            ]).style({ width: this.imageWidth, height: 112, borderRadius: 12, backgroundColor: input }) :
            Column({ align: 'center', justify: 'center' }, [
              Text({ str: '图片加载中…', align: 'center' }).style({ fontSize: 13, textColor: muted })
            ]).style({ width: this.imageWidth, height: 112, borderRadius: 12, backgroundColor: input }),
      Space(6)
    ])
  }

  private imageList(list: readonly ChatImage[] | ListState<ChatImage>): UI {
    return Column({}, [
      ForEach(list, item => { this.imageTile(item) },
        item => item.id + ':' + item.status + ':' + (item.ref ?? item.fallbackPath ?? ''))
    ])
  }

  private historyKey(entry: Exchange, index: number): string {
    const q = entry.questionImages?.map(i => i.id + i.status).join(',') ?? ''
    const r = entry.answerImages?.map(i => i.id + i.status + (i.ref ?? i.fallbackPath ?? '')).join(',') ?? ''
    return `${index}:${q}:${r}`
  }

  private historyExchange(entry: Exchange): UI {
    const qImages = entry.questionImages ?? []
    const aImages = entry.answerImages ?? []
    return Column({},[
      Row({justify:'end'},[
        Column({align:'end'},[
          Column({},[
            qImages.length ? this.imageList(qImages) : Space(0),
            qImages.length && entry.question ? Space(6) : Space(0),
            entry.question ? Text({str:entry.question}).style({fontSize:16,textColor:ink}) : Space(0)
          ]).style({padding:bubblePadding,borderRadius:16,backgroundColor:0x164438})
        ]).style({width:this.inside})
      ]).style({width:this.content}),
      Space(18),
      Row({align:'center'},[
        Image({res:'@app_icon.png'}).style({width:24,height:24,borderRadius:6}),
        Space(7),
        Text({str:'Hermes'}).style({fontSize:14,textColor:accent})
      ]),
      Space(8),
      Column({},[
        entry.answer || !aImages.length ?
          Text({str:entry.answer}).style({width:this.inside,fontSize:17,textColor:ink}) : Space(0),
        entry.answer && aImages.length ? Space(8) : Space(0),
        aImages.length ? this.imageList(aImages) : Space(0)
      ]).style({width:this.content,padding:bubblePadding,borderRadius:16,backgroundColor:card}),
      Space(24)
    ]).style({width:this.content})
  }

  private currentExchange(): UI {
    return Column({},[
      Row({justify:'end'},[
        Column({align:'end'},[
          Column({},[
            a.questionImages.get().length ? this.imageList(a.questionImages) : Space(0),
            a.questionImages.get().length && a.question.get() ? Space(6) : Space(0),
            a.question.get() ? Text({str:a.question}).style({fontSize:16,textColor:ink}) : Space(0)
          ]).style({padding:bubblePadding,borderRadius:16,backgroundColor:0x164438})
        ]).style({width:this.inside})
      ]).style({width:this.content}),
      Space(18),
      Row({align:'center'},[
        Image({res:'@app_icon.png'}).style({width:24,height:24,borderRadius:6}),
        Space(7),
        Text({str:'Hermes'}).style({fontSize:14,textColor:accent})
      ]),
      Space(8),
      Column({},[
        a.answer.get() || !a.answerImages.get().length ?
          Text({str:a.answer}).style({width:this.inside,fontSize:17,textColor:ink}) : Space(0),
        a.answer.get() && a.answerImages.get().length ? Space(8) : Space(0),
        a.answerImages.get().length ? this.imageList(a.answerImages) : Space(0)
      ]).style({width:this.content,padding:bubblePadding,borderRadius:16,backgroundColor:card}),
      Space(24)
    ]).style({width:this.content})
  }

  private draftTile(item: DraftImage): UI {
    return Row({ align: 'center' }, [
      Stack({ gravity: 'topEnd' }, [
        item.ref ?
          Image({ ref: item.ref, fit: 'crop' })
            .style({ width: 60, height: 60, borderRadius: 10, backgroundColor: input })
            .onClick(() => a.previewImage(item)) :
          item.path ?
            AsyncImage({ url: item.path, fit: 'crop' })
              .style({ width: 60, height: 60, borderRadius: 10, backgroundColor: input }) :
            Space(60),
        Text({ str: '×', align: 'center' })
          .style({
            width: 22, height: 22, borderRadius: 11, backgroundColor: 0xcc000000,
            textColor: ink, fontSize: 14, layoutGravity: 'topEnd'
          })
          .onClick(() => a.removeDraftImage(item.id))
      ]).style({ width: 60, height: 60 }),
      Space(6)
    ]).style({ height: 60 })
  }

  private draftTray(): UI {
    return Row({ align: 'center' }, [
      ForEach(a.draftImages, item => { this.draftTile(item) }, item => item.id)
    ]).style({ width: this.content, height: trayHeight })
  }

  private mediaNoticeBar(): UI {
    return Row({ align: 'center' }, [
      Text({ str: a.mediaNotice, maxLines: 2 }).style({ width: this.content, fontSize: 12, textColor: 0xffb771 })
    ]).style({ width: this.content, height: noticeHeight })
  }

  private progressCard(): UI {
    return Column({},[
      Column({},[
        Text({str:a.progress}).style({width:this.inside,fontSize:15,textColor:muted})
      ]).style({width:this.content,padding:bubblePadding,borderRadius:14,backgroundColor:card}),
      Space(12)
    ]).style({width:this.content})
  }
  private steerEntry(entry: { label: string; text: string; state: string }): UI {
    return Column({},[
      Column({},[
        Text({str:entry.label}).style({width:this.inside,fontSize:13,
          textColor:entry.state === 'uncertain' ? 0xffb771 : accent}),
        Space(4),
        Text({str:entry.text}).style({width:this.inside,fontSize:15,textColor:ink})
      ]).style({width:this.content,padding:bubblePadding,borderRadius:14,backgroundColor:card}),
      Space(10)
    ]).style({width:this.content})
  }

  private messages(): UI {
    return Scroll({controller:this.scroll,stickToEnd:this.compact},[
      Column({align:'center'},[
        this.preview.get() ?
          this.compact.get() ?
            Column({},[
              Text({str:this.preview,maxLines:3}).style({width:this.inside,fontSize:14,textColor:muted})
            ]).style({
              width:this.content,padding:bubblePadding,borderRadius:14,backgroundColor:card
            }).onClick(() => this.setCompact(false)) :
            Column({},[
              ForEach(a.history,entry => { this.historyExchange(entry) },(entry,i) => this.historyKey(entry,i))
            ]).style({width:this.content}) : Space(0),
        Space(16),
        a.question.get() || a.questionImages.get().length ? this.currentExchange() :
          a.noDraft.get() && !a.offerPhone.get() ?
            Column({align:'center'},[
              Space(32),
              Image({res:'@app_icon.png'}).style({width:54,height:54,borderRadius:13}),
              Space(14),
              Text({str:'想问 Hermes 什么？'}).style({fontSize:20,textColor:ink}),
              Space(8),
              Text({str:'语音提问时，最后说「发送」'}).style({fontSize:14,textColor:muted})
            ]) : Space(0),
        a.progress.get() ? this.progressCard() : Space(0),
        a.steers.get().length ?
          Column({},[
            ForEach(a.steers,entry => { this.steerEntry(entry) },entry => entry.id + ':' + entry.state)
          ]).style({width:this.content}) : Space(0),
        a.noInsertDraft.get() ? Space(0) : this.insertVoiceDraft(),
        a.noDraft.get() ? Space(0) : this.voiceDraft(),
        a.offerPhone.get() ?
          Button({label:'同意使用手机麦克风'}).design({kind:'secondary'})
            .style({width:this.content,height:48,borderRadius:24}).onClick(() => a.confirmPhone()) : Space(0),
        a.promptType.get() ? this.pending() : Space(0),
        Space(12)
      ]).style({width:this.content})
    ]).style({width:this.content,height:this.feedHeight})
  }

  private composer(clarify: boolean): UI {
    const send = () => { if (clarify) void a.respond('clarify'); else a.sendText() }
    if (clarify) {
      return Row({align:'center'},[
        TextField({bind:a.clarification,placeholder:'补充回答',
          maxLength:4096,autoCorrect:false,imeAction:'send'}).design({})
          .style({width:this.clarifyFieldWidth,height:48,borderRadius:24,fontSize:16}).onEvent('submit',send),
        Space(clarifyGap),
        Button({label:'回复',disabled:a.responding})
          .design({kind:'primary'}).style({
            width:sendWidth,height:48,borderRadius:24,padding:0,
            backgroundColor:{normal:accent,focused:accent,disabled:0xa6a6a6},textColor:0x10261e
          }).onClick(send)
      ]).style({width:this.content,height:composerHeight})
    }
    return Row({align:'center'},[
      Button({label:'图片',disabled:a.attachDisabled}).design({kind:'secondary'})
        .style({
          width:attachWidth,height:48,borderRadius:24,padding:0,fontSize:14,
          backgroundColor:{normal:0x2b2e31,focused:0x35393d,disabled:0x1e2022},textColor:ink
        })
        .onClick(() => this.openPicker()),
      Space(composerGap),
      TextField({bind:a.typed,placeholder:'给 Hermes 发消息',
        maxLength:4096,autoCorrect:false,imeAction:'send'}).design({})
        .style({width:this.fieldWidth,height:48,borderRadius:24,fontSize:16}).onEvent('submit',send),
      Space(composerGap),
      Button({label:'发送',disabled:a.sendDisabled})
        .design({kind:'primary'}).style({
          width:sendWidth,height:48,borderRadius:24,padding:0,
          backgroundColor:{normal:accent,focused:accent,disabled:0xa6a6a6},textColor:0x10261e
        }).onClick(send)
    ]).style({width:this.content,height:composerHeight})
  }

  private welcome(): UI {
    return Scroll({},[
      Column({align:'center'},[
        Space(22),
        Row({align:'center'},[
          Image({res:'@app_icon.png'}).style({width:40,height:40,borderRadius:10}),
          Space(10),
          a.canReturnToChat.get() ?
            Text({str:a.status,maxLines:2}).style({width:this.headingWithBack,fontSize:16,textColor:ink}) :
            Text({str:a.status,maxLines:2}).style({width:this.heading,fontSize:16,textColor:ink}),
          a.canReturnToChat.get() ?
            Row({align:'center'},[
              Space(4),
              Button({label:'返回'}).design({kind:'quiet'})
                .style({width:52,height:40,padding:0,fontSize:14,textColor:accent})
                .onClick(() => a.closeConnections())
            ]) : Space(0)
        ]).style({width:this.content}),
        Space(18),
        a.closed.get() && !a.showConnect.get() ?
          Column({},[
            Button({label:'重新开始'}).design({kind:'primary'})
              .style({width:this.content,height:48,borderRadius:24}).onClick(() => a.primary()),
            Space(12),
            Button({label:'切换电脑'}).design({kind:'secondary'})
              .style({width:this.content,height:46,borderRadius:23}).onClick(() => a.openConnections())
          ]).style({width:this.content}) :
          Column({},[
            this.connectCard(),
            Space(20),
            this.connectedList()
          ]).style({width:this.content}),
        Space(36)
      ]).style({width:this.width})
    ]).style({width:this.width,height:this.height,backgroundColor:bg})
  }

  protected override buildContent(): UI {
    this.ensureMediaBound()
    return Column({align:'center'},[
      a.paired.get() && !a.closed.get() && !a.showConnect.get() ?
        Column({align:'center'},[
          this.header(),
          this.preview.get() ? this.historyBar() : Space(0),
          this.messages(),
          a.promptType.get() !== 'clarify' && a.mediaNotice.get() ? this.mediaNoticeBar() : Space(0),
          a.promptType.get() !== 'clarify' && a.draftImages.get().length ? this.draftTray() : Space(0),
          a.promptType.get() === 'clarify' ? this.composer(true) : this.composer(false)
        ]).style({width:this.content,height:this.height}) :
        this.welcome()
    ]).style({width:this.width,height:this.height,backgroundColor:bg})
      .alert({
        bind: this.pickerOpen,
        dismissOnOutside: true,
        transition: {
          enter: { type: 'fade', duration: 150 },
          exit: { type: 'fade', duration: 120 }
        },
        content: this.pickerPanel()
      })
      .alert({
        bind: this.settingsOpen,
        dismissOnOutside: true,
        transition: {
          enter: { type: 'fade', duration: 150 },
          exit: { type: 'fade', duration: 120 }
        },
        content: this.settingsPanel()
      })
      .alert({
        bind: this.addCommandOpen,
        dismissOnOutside: false,
        transition: {
          enter: { type: 'fade', duration: 150 },
          exit: { type: 'fade', duration: 120 }
        },
        content: this.addCommandPanel()
      })
      .alert({
        bind: this.switchHelpOpen,
        dismissOnOutside: true,
        transition: {
          enter: { type: 'fade', duration: 150 },
          exit: { type: 'fade', duration: 120 }
        },
        content: this.switchHelpPanel()
      })
      .alert({
        bind: this.deployGuideOpen,
        dismissOnOutside: true,
        transition: {
          enter: { type: 'fade', duration: 150 },
          exit: { type: 'fade', duration: 120 }
        },
        content: this.deployGuidePanel()
      })
      .design({ alert: {} })
  }
}
