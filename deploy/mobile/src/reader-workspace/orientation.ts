// R1 屏幕方向策略的纯函数层（零 DOM、零 Tauri 依赖）：平台分流 + 把原生回读值映射成
// 「实际生效档位 + 可见降级提示」。接线在 useReaderRuntime.applyReaderOrientationPolicy。
//
// 契约（rv-orientation 原生侧）：
//   invoke('set_reader_orientation', { mode }) → Promise<number>
//   成功时返回 Kotlin 回读的 `Activity.requestedOrientation`（裸 ActivityInfo 常量，不是布尔）；
//   失败时 reject 中文串（非 Android 平台一律 reject）。
//
// 判定口径（三轮对齐后的最终版）：
//   - 只在 android 上判定与提示；desktop-tauri / web 命令本就不该下发，静默（仅 debug 日志）；
//   - lock-*：actual === expected（7/6）才算成功，不等即降级；
//   - follow：只有 reject 才算失败，actual 不参与判定（ROM 会回 0/1/4/10，拿它判会误报）；
//   - 平台靠显式判定（UA + Tauri 运行时存在性），禁止用 reject 文案 includes 分支。
import type { ReaderOrientationPolicy } from './readerCore'

/** ActivityInfo.SCREEN_ORIENTATION_UNSPECIFIED（follow 的目标值）。 */
export const ORIENTATION_VALUE_UNSPECIFIED = -1
/** ActivityInfo.SCREEN_ORIENTATION_LANDSCAPE。 */
export const ORIENTATION_VALUE_LANDSCAPE = 0
/** ActivityInfo.SCREEN_ORIENTATION_PORTRAIT。 */
export const ORIENTATION_VALUE_PORTRAIT = 1
/** ActivityInfo.SCREEN_ORIENTATION_SENSOR_LANDSCAPE（lock-landscape 的目标值）。 */
export const ORIENTATION_VALUE_SENSOR_LANDSCAPE = 6
/** ActivityInfo.SCREEN_ORIENTATION_SENSOR_PORTRAIT（lock-portrait 的目标值）。 */
export const ORIENTATION_VALUE_SENSOR_PORTRAIT = 7

export type OrientationPlatform = 'android' | 'desktop-tauri' | 'web'

export type OrientationInvokeResult =
  | { ok: true; actual: number }
  | { ok: false; error: string }

export type OrientationEvaluation = {
  /** 判定是否成功（未降级）。非 android 平台没有可失败的判定，恒为 true。 */
  ok: boolean
  /** 实际生效的档位：android 上判定失败时回落 'follow'，其余保持用户选择。 */
  effectivePolicy: ReaderOrientationPolicy
  /** 需要界面可见的降级文案（PRD R1「禁止静默无效」）；无降级时为 null。 */
  notice: string | null
}

export type OrientationEvaluationInput = {
  platform: OrientationPlatform
  policy: ReaderOrientationPolicy
  result: OrientationInvokeResult
}

/**
 * 平台分流：没有 Tauri 运行时（浏览器/纯 web）一律 'web'；有运行时且 UA 含 Android 才是
 * 'android'（命令只在 Android 壳里注册）；其余属桌面 Tauri 壳（命令存在但只 reject）。
 */
export function resolveOrientationPlatform(userAgent: string, hasTauriRuntime: boolean): OrientationPlatform {
  if (!hasTauriRuntime) return 'web'
  return /\bandroid\b/i.test(userAgent || '') ? 'android' : 'desktop-tauri'
}

/** 三档策略各自要求 `requestedOrientation` 回读到的值。 */
export function expectedOrientationValue(policy: ReaderOrientationPolicy): number {
  if (policy === 'lock-portrait') return ORIENTATION_VALUE_SENSOR_PORTRAIT
  if (policy === 'lock-landscape') return ORIENTATION_VALUE_SENSOR_LANDSCAPE
  return ORIENTATION_VALUE_UNSPECIFIED
}

/** 回读值 → 人话（全表，不只判三值：ROM 还会给 0/1/4/10/14 等）。 */
export function describeOrientationValue(actual: number): string {
  switch (actual) {
    case ORIENTATION_VALUE_UNSPECIFIED:
      return '跟随'
    case ORIENTATION_VALUE_LANDSCAPE:
      return '横屏'
    case ORIENTATION_VALUE_PORTRAIT:
      return '竖屏'
    case ORIENTATION_VALUE_SENSOR_LANDSCAPE:
      return '传感器横屏'
    case ORIENTATION_VALUE_SENSOR_PORTRAIT:
      return '传感器竖屏'
    default:
      return `未知(${actual})`
  }
}

function orientationTargetLabel(policy: ReaderOrientationPolicy): string {
  if (policy === 'lock-portrait') return '锁竖屏'
  if (policy === 'lock-landscape') return '锁横屏'
  return '跟随系统'
}

function orientationFailureReason(result: OrientationInvokeResult): string {
  return result.ok ? '' : result.error ? `：${result.error}` : ''
}

/**
 * 判定一次 apply 的结果：
 *  1. 非 android → `{ ok:true, effectivePolicy:policy, notice:null }`（结果不参与，静默）；
 *  2. android + follow → 只在 reject 时降级；回读值任意（-1/0/1/6/14…）都不算失败；
 *  3. android + lock-* + actual === expected → 成功；
 *  4. android + lock-* + actual 不符（典型 API 36 + sw≥600dp 被忽略）或命令 reject → 回落 follow + 可见提示。
 */
export function evaluateOrientationResult({ platform, policy, result }: OrientationEvaluationInput): OrientationEvaluation {
  if (platform !== 'android') {
    return { ok: true, effectivePolicy: policy, notice: null }
  }

  if (policy === 'follow') {
    if (!result.ok) {
      return {
        ok: false,
        effectivePolicy: 'follow',
        notice: `方向策略下发失败${orientationFailureReason(result)}。已改为跟随系统。`,
      }
    }
    return { ok: true, effectivePolicy: 'follow', notice: null }
  }

  if (!result.ok) {
    return {
      ok: false,
      effectivePolicy: 'follow',
      notice: `方向锁定失败${orientationFailureReason(result)}。已改为跟随系统。`,
    }
  }

  const expected = expectedOrientationValue(policy)
  if (result.actual === expected) return { ok: true, effectivePolicy: policy, notice: null }

  return {
    ok: false,
    effectivePolicy: 'follow',
    notice: `本设备不支持锁定方向（选择${orientationTargetLabel(policy)}，实际${describeOrientationValue(result.actual)}），已改为跟随传感器。`,
  }
}