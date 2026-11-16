// 窗口系统栏策略层：纯函数 + 一条 Android 桥接。
//
// 背景（RVLAY006）：rv-app 是 targetSdk 36 的 edge-to-edge 应用，Android 16 的状态栏常驻在
// WebView 顶部。原先只让「横屏阅读器」隐藏它，结果 library / detail 依旧被压掉一条，而且
// 内容根本没法靠滚动绕过 —— 用户要的是**全应用**都和阅读器一样纯净。
// `html[data-immersive="1"]` 是给 CSS 的判据：只有原生确认隐藏成功后才允许去掉安全区 padding，
// 否则宁可留边，也不能把顶栏塞到状态栏底下。
import { appLog } from '../app-shell/appLog'

export type ReaderWindowPlatform = 'android' | 'desktop-tauri' | 'web'

export const APP_IMMERSIVE_ATTRIBUTE = 'immersive'

/** 与 `orientation.ts` 同口径：没有 Tauri 运行时就是 web；UA 含 Android 才走原生命令。 */
export function resolveReaderWindowPlatform(userAgent: string, hasTauriRuntime: boolean): ReaderWindowPlatform {
  if (!hasTauriRuntime) return 'web'
  return /\bandroid\b/i.test(userAgent || '') ? 'android' : 'desktop-tauri'
}

/**
 * 只在 Android 上隐藏系统状态栏（所有视图、横竖屏都隐藏）。
 *
 * 竖屏也隐藏：用户明确要求 library/detail 也是「纯净无系统顶栏」；顶部边缘下滑可临时唤出，
 * 所以不会把时间/电量做成不可达。
 */
export function shouldHideStatusBar(platform: ReaderWindowPlatform): boolean {
  return platform === 'android'
}

export function applyImmersiveAttribute(on: boolean) {
  if (typeof document === 'undefined') return
  if (on) document.documentElement.dataset[APP_IMMERSIVE_ATTRIBUTE] = '1'
  else delete document.documentElement.dataset[APP_IMMERSIVE_ATTRIBUTE]
}

/** 上一次「实际生效」的状态：resize/软键盘触发的高频同步不能变成高频 JNI 调用。 */
let lastApplied: boolean | null = null

/**
 * 下发一次系统栏状态。返回原生是否确认成功（非 Android 平台恒为 false —— 那里没有系统栏可管，
 * 也不需要 `data-reader-immersive`）。
 */
export async function setReaderStatusBarHidden(hidden: boolean, force = false): Promise<boolean> {
  if (typeof window === 'undefined') return false
  const platform = resolveReaderWindowPlatform(
    navigator.userAgent,
    '__TAURI_INTERNALS__' in window,
  )
  if (platform !== 'android') {
    applyImmersiveAttribute(false)
    lastApplied = false
    return false
  }
  // 状态没变就别再打一次主线程：旋转 + 软键盘可以让 resize 连发十几次。
  // `force` 用于「切后台回来」：系统会自己把状态栏放出来，缓存值此时是错的。
  if (lastApplied === hidden && !force) {
    applyImmersiveAttribute(hidden)
    return hidden
  }
  // 恢复请求只在「真的隐藏过」时才值得打一次 JNI：竖屏首次进入不应该产生任何
  // 窗口操作（进 reader 那一帧本来就有方向命令在打主线程，少一次就少一份风险）。
  if (!hidden && lastApplied !== true) {
    applyImmersiveAttribute(false)
    return false
  }
  try {
    const { invoke } = await import('@tauri-apps/api/core')
    const applied = await invoke<number>('reader_system_bars', { hidden })
    const ok = Number(applied) === 1
    applyImmersiveAttribute(ok && hidden)
    lastApplied = ok ? hidden : false
    appLog.info(`[system-bars] statusBar hidden=${hidden} applied=${ok}`)
    return ok
  } catch (error) {
    // 命令失败就等于没隐藏：属性必须摘掉，CSS 保留安全区。
    applyImmersiveAttribute(false)
    lastApplied = false
    appLog.warn(`[system-bars] statusBar hidden=${hidden} 调用失败`, String(error))
    return false
  }
}