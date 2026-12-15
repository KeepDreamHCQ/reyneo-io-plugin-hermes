import { Button, Color, Column, KeyEvent, Row, Scroll, Space, Text, TouchEvent, UIScene, state,
  type DesignTokenOverrides, type InputEvent, type State, type UI } from 'rapp'
import { PAGE_ROWS } from './display.ts'
import { assistant as a } from './session.ts'

const green = 0x44ff66
const black = 0x000000
const dim = Color.argb(0x6644ff66)

const MENU_BAR_HEIGHT = 36
const MENU_BAR_GAP = 4
const MENU_RESERVE = MENU_BAR_HEIGHT + MENU_BAR_GAP
const COMPACT_FULL_HEIGHT = 204
const COMPACT_MENU_HEIGHT = COMPACT_FULL_HEIGHT - MENU_RESERVE
const BODY_FULL_HEIGHT = 176
const BODY_MENU_HEIGHT = BODY_FULL_HEIGHT - MENU_RESERVE
const BODY_MENU_ROWS = 5
const BTN_WIDTH = 112
const BTN_GAP = 10

function isConfirmKey(event: KeyEvent): boolean {
  if (event.repeat) return false
  if (event.key !== undefined && event.key !== '') {
    return /^(?:Enter|OK|Confirm|Select|DPAD_CENTER| )$/i.test(event.key)
  }
  return event.code === 10 || event.code === 13 || event.code === 23 || event.code === 66
}

function isKnobTurnKey(event: KeyEvent): boolean {
  if (event.repeat) return false
  if (event.key !== undefined && event.key !== '') {
    return /^(?:ArrowLeft|ArrowRight|ArrowUp|ArrowDown|Left|Right|Up|Down|Next|Prev|Previous|Tab|PageUp|PageDown|DPAD_LEFT|DPAD_RIGHT|DPAD_UP|DPAD_DOWN)$/i.test(event.key)
  }
  return event.code === 9 || event.code === 11 ||
    (event.code >= 17 && event.code <= 22) ||
    (event.code >= 37 && event.code <= 40)
}

function isBackKey(event: KeyEvent): boolean {
  if (event.key !== undefined && event.key !== '') {
    return /^(?:Escape|Back|GoBack|BrowserBack)$/i.test(event.key)
  }
  return event.code === 4 || event.code === 27 || event.code === 111
}

export class GlassesScene extends UIScene {
  private readonly prevDisabled = state(!a.prevEnabled.get())
  private readonly nextDisabled = state(!a.nextEnabled.get())
  private readonly idleFocusable = state(!a.menuOpen.get())
  private readonly compactHeight = state(a.menuOpen.get() ? COMPACT_MENU_HEIGHT : COMPACT_FULL_HEIGHT)
  private readonly contentHeight = state(a.menuOpen.get() ? COMPACT_MENU_HEIGHT : COMPACT_FULL_HEIGHT)
  private readonly bodyHeight = state(a.menuOpen.get() ? BODY_MENU_HEIGHT : BODY_FULL_HEIGHT)
  private readonly bodyMaxLines = state(a.menuOpen.get() ? BODY_MENU_ROWS : PAGE_ROWS)

  private syncMenuLayout(open: boolean) {
    this.idleFocusable.set(!open)
    this.compactHeight.set(open ? COMPACT_MENU_HEIGHT : COMPACT_FULL_HEIGHT)
    this.contentHeight.set(open ? COMPACT_MENU_HEIGHT : COMPACT_FULL_HEIGHT)
    this.bodyHeight.set(open ? BODY_MENU_HEIGHT : BODY_FULL_HEIGHT)
    this.bodyMaxLines.set(open ? BODY_MENU_ROWS : PAGE_ROWS)
  }

  protected override onCreate() {
    super.onCreate()
    this.setFocusWrapEnabled(false)
    this.syncMenuLayout(a.menuOpen.get())
    this.container.registerSceneCleanup(() => {
      a.closeMenu()
      a.visibility(false)
    })
    this.container.registerSceneCleanup(a.menuOpen.subscribe(open => this.syncMenuLayout(open)))
    this.container.registerSceneCleanup(a.prevEnabled.subscribe(on => this.prevDisabled.set(!on)))
    this.container.registerSceneCleanup(a.nextEnabled.subscribe(on => this.nextDisabled.set(!on)))
  }

  protected override onInputEvent(event: InputEvent): void {
    if (event instanceof KeyEvent) {
      if (isBackKey(event)) return
      if (a.menuOpen.get()) {
        if (!event.repeat) a.touchMenu()
        return
      }
      if (isConfirmKey(event) || isKnobTurnKey(event)) a.onGlassesConfirm()
      else if (!event.repeat) a.onGlassesActivity()
      return
    }
    if (event instanceof TouchEvent) {
      if (event.phase === 'start' || event.phase === 'end') {
        if (a.menuOpen.get()) a.touchMenu()
        else a.onGlassesActivity()
      }
    }
  }

  protected override designToken(): DesignTokenOverrides {
    return {
      colors: {
        backgroundColor:black, surfaceColor:black, primaryColor:green, onPrimaryColor:black,
        textColor:green, secondaryTextColor:dim, focusColor:green, focusContainerColor:black,
        onFocusContainerColor:green, disabledContainerColor:black, disabledContentColor:Color.argb(0x3344ff66)
      },
      typography:{ body:{fontSize:18}, button:{fontSize:18} },
      components:{ button:{
        height:MENU_BAR_HEIGHT, radius:8, typography:'button', padding:{left:6,top:4,right:6,bottom:4},
        secondary:{containerColor:black,contentColor:green,focusedContainerColor:black,disabledContainerColor:black}
      } }
    }
  }

  private choose(action: () => void) {
    a.closeMenu()
    action()
  }

  private button(label: string | State<string>, disabled: boolean | State<boolean>, click: () => void,
                 focusable: boolean | State<boolean> = !disabled): UI {
    return Button({label,disabled}).design({kind:'secondary'}).style({
      width:BTN_WIDTH,height:MENU_BAR_HEIGHT,borderRadius:8,fontSize:18,focusable,
      backgroundColor:{normal:black,focused:black,disabled:black}
    }).onClick(() => { if (!(typeof disabled === 'boolean' ? disabled : disabled.get())) click() })
  }

  private nextButton(label: string | State<string>, disabled: boolean | State<boolean>, click: () => void,
                     focusable: boolean | State<boolean> = !disabled): UI {
    return Row({align:'center'}, [
      Space(BTN_GAP),
      this.button(label,disabled,click,focusable)
    ]).style({height:MENU_BAR_HEIGHT})
  }

  private commandBar(): UI {
    return Column({}, [
      Space(MENU_BAR_GAP),
      Scroll({axis:'horizontal'}, [
        Row({align:'center'}, [
          a.disabled.get() ? this.button(a.primaryLabel,true,() => {}) :
            this.button(a.primaryLabel,false,() => this.choose(() => a.primary())),
          a.inserting.get() ?
            this.nextButton('取消插入',false,() => this.choose(() => a.cancelInsert())) :
            a.canInsert.get() ?
              this.nextButton('插入对话',false,() => this.choose(() => a.insert())) :
              Space(0),
          a.inserting.get() ?
            (!a.noInsertDraft.get() ? this.nextButton('清空草稿',false,() => this.choose(() => a.clearInsert())) : Space(0)) :
            (!a.closed.get() && !a.canInsert.get() && !a.noDraft.get() ?
              this.nextButton('清空草稿',false,() => this.choose(() => a.clear())) : Space(0)),
          a.compactThinking.get() ?
            this.nextButton('显示界面',false,() => this.choose(() => a.wake())) :
            Space(0),
          a.pageLabel.get() !== '' ?
            Row({align:'center'}, [
              this.nextButton('上一页',this.prevDisabled,() => this.choose(() => a.page(-1)),a.prevEnabled),
              this.nextButton('下一页',this.nextDisabled,() => this.choose(() => a.page(1)),a.nextEnabled)
            ]).style({height:MENU_BAR_HEIGHT}) :
            Space(0),
          !a.closed.get() ?
            this.nextButton('结束',false,() => this.choose(() => a.exit())) :
            Space(0),
          this.nextButton('返回',false,() => a.closeMenu())
        ]).style({height:MENU_BAR_HEIGHT})
      ]).style({width:508,height:MENU_BAR_HEIGHT}).onEvent('scroll',() => a.touchMenu())
    ]).style({width:508,height:MENU_RESERVE})
  }

  protected override buildContent(): UI {
    return Column({}, [
      Column({}, [
        a.compactThinking.get() ?
          Column({align:'center',justify:'center'}, [
            Text({str:a.compactText,maxLines:2,align:'center'})
              .style({width:508,fontSize:18,textColor:green,opacity:a.glassesOpacity})
          ]).style({width:508,height:this.compactHeight}) :
          Column({}, [
            Row({align:'center'}, [
              Text({str:a.hudTitle,maxLines:1})
                .style({width:248,height:26,fontSize:18,textColor:green,opacity:a.hudTitleOpacity}),
              Space(10),
              Text({str:a.tip,maxLines:1,align:'end'})
                .style({width:160,height:26,fontSize:18,textColor:green,opacity:a.hudMetaOpacity}),
              Space(10),
              Text({str:a.pageLabel,maxLines:1,align:'end'})
                .style({width:80,height:26,fontSize:18,textColor:green,opacity:a.hudMetaOpacity})
            ]).style({width:508,height:26}),
            Space(2),
            Text({str:a.hud,maxLines:this.bodyMaxLines})
              .style({width:508,height:this.bodyHeight,fontSize:18,textColor:green,opacity:a.glassesOpacity})
          ]).style({width:508,height:this.contentHeight}),
        a.menuOpen.get() ? this.commandBar() : Space(0)
      ]).style({
        width:508,height:204,focusable:this.idleFocusable,
        backgroundColor:{normal:black,focused:black,disabled:black}
      }).onClick(() => { if (!a.menuOpen.get()) a.onGlassesConfirm() })
    ]).style({width:540,height:220,padding:{left:16,right:16,top:8,bottom:8},backgroundColor:black})
  }
}
