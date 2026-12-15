import { appContext } from 'rapp'
import { PhoneScene } from './PhoneScene.ts'
import { GlassesScene } from './GlassesScene.ts'
import { assistant } from './session.ts'

export async function main(_argv: string[]) {
  await assistant.preload()
  await appContext.runScene(PhoneScene,{ on:'phone' })
  let glassesVisible = appContext.isSceneVisible('glasses')
  appContext.onSceneVisibilityChanged(({ target,visible }) => {
    if (target === 'glasses') {
      glassesVisible = visible
      assistant.visibility(visible)
    } else if (!visible && appContext.leaderType === 'phone') {
      assistant.suspend()
    }
  })
  const glassesReady = appContext.runScene(GlassesScene,{ on:'glasses' }).then(() => {
    const visible = appContext.isSceneVisible('glasses')
    if (visible !== glassesVisible) {
      glassesVisible = visible
      assistant.visibility(visible)
    }
  }).catch(() => {
    // 仍允许手机配对。眼镜场景未显示时绝不采集。
  })
  const opened = assistant.open(glassesVisible)
  await Promise.all([glassesReady, opened])
}
