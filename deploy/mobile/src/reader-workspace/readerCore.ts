export type ReaderMode = 'page' | 'scroll'
export type ReaderFit = 'contain' | 'width'
export type ReaderToolbarPosition = 'top' | 'bottom'
/** 'auto' 时按视口宽高（width > height，严格大于）派生，见 PRD R2。 */
export type ReaderPageLayout = 'auto' | 'single' | 'double'
export type ReaderReadingDirection = 'ltr' | 'rtl'
/** 双页相位纠偏：0 不纠偏、1 整体前移一格（PRD R3 offset）。 */
export type ReaderPageOffset = 0 | 1
export type ReaderOrientationPolicy = 'follow' | 'lock-portrait' | 'lock-landscape'
/** R15：双页中缝间距档位（-1 重叠 / 0 贴合 / 1、2 分离），每档 = READER_GUTTER_STEP_PX。 */
export type ReaderGutterSpacingSteps = -1 | 0 | 1 | 2
export type ReaderIntervalTimeBounds = {
  min: number
  max: number
  step: number
  defaultValue: number
}
export type ReaderItem = {
  id: string
  book: string
  ep: string
  title: string
  page_count: number
  source: 'cache' | 'remote'
  meta?: {
    source?: string | null
    btype?: string | null
  }
}
export type ReaderProgress = {
  page_index: number
  scroll_top: number
  reading_mode: ReaderMode
}
export type ReaderSettings = {
  readingMode: ReaderMode
  scrollIntervalTime: number
  scrollIntervalPixel: number
  scrollDragStepPercent: number
  pageFlipDurationMs: number
  toolbarPosition: ReaderToolbarPosition
  pageLayout: ReaderPageLayout
  readingDirection: ReaderReadingDirection
  pageOffset: ReaderPageOffset
  orientationPolicy: ReaderOrientationPolicy
  /** R13.2：页内留白裁剪（默认关，只在双页槽内生效，单页保持 R5 像素基线）。 */
  trimMargins: boolean
  /** R13.3：跨页自动合并（默认开，两侧内缘均 ≥6% 空白才合并）。 */
  mergeSpread: boolean
  /** R15：双页中缝间距档位（默认 0 = 贴合，与 R13.1 贴缝锚定逐像素一致）。 */
  gutterSpacingSteps: ReaderGutterSpacingSteps
  /**
   * R16(v20)：顶栏自动隐藏触发所需页数。`-1`＝∞（顶栏常显）、`0`＝进入即隐藏、`1..5`＝前 N 页/张显示。
   * 旧布尔键 `chromeAutoShow`（false→0 / true→-1）在 `loadReaderSettings` 里迁移，读后即弃。
   */
  chromeHideAfterPages: number
}
export type ReaderFloatingControlPosition = {
  x: number
  /** Distance from the reader bottom edge in pixels. */
  y: number
}
export type ReaderPageFlipDirection = 'next' | 'prev'
export type ReaderPageFlipState = {
  fromIndex: number
  toIndex: number
  fromSrc: string
  toSrc: string
  direction: ReaderPageFlipDirection
  durationMs: number
  key: number
}

export const SCROLL_PROGRESS_DEBOUNCE_MS = 600
export const PAGE_SWIPE_THRESHOLD = 50
export const READER_SETTINGS_KEY = 'rv_mobile_reader_settings'

const READER_SCROLL_INTERVAL_TIME_MIN = 1
const READER_SCROLL_INTERVAL_TIME_MAX = 400
const READER_SCROLL_INTERVAL_TIME_STEP = 1
const READER_SCROLL_INTERVAL_TIME_DEFAULT = 15
const READER_PAGE_INTERVAL_TIME_MIN = 1000
const READER_PAGE_INTERVAL_TIME_MAX = 30000
const READER_PAGE_INTERVAL_TIME_STEP = 500
const READER_PAGE_INTERVAL_TIME_DEFAULT = 3000
const READER_PAGE_FLIP_DURATION_MIN = 350
const READER_PAGE_FLIP_DURATION_MAX = 1800
const READER_PAGE_FLIP_DURATION_STEP = 50
const READER_PAGE_FLIP_DURATION_DEFAULT = 900
const READER_FLOATING_CONTROL_POSITION_KEY = 'rv_mobile_reader_floating_control_position'
const READER_FLOATING_CONTROL_EDGE_GAP = 8
const READER_FLOATING_CONTROL_DEFAULT_LEFT_RATIO = 0.12
const READER_FLOATING_CONTROL_DEFAULT_BOTTOM_RATIO = 0.16
const READER_FLOATING_CONTROL_WIDTH = 75
const READER_FLOATING_CONTROL_HEIGHT = 25
const READER_FLOATING_CONTROL_WIDTH_PROPERTY = '--reader-floating-control-width'
const READER_FLOATING_CONTROL_HEIGHT_PROPERTY = '--reader-floating-control-height'
const READER_SCROLL_DRAG_STEP_PERCENT_MIN = 2
const READER_SCROLL_DRAG_STEP_PERCENT_MAX = 12
const READER_SCROLL_DRAG_STEP_PERCENT_DEFAULT = 8
const READER_TOOLBAR_POSITION_DEFAULT: ReaderToolbarPosition = 'top'
const READER_PAGE_LAYOUT_DEFAULT: ReaderPageLayout = 'auto'
const READER_READING_DIRECTION_DEFAULT: ReaderReadingDirection = 'ltr'
const READER_PAGE_OFFSET_DEFAULT: ReaderPageOffset = 0
const READER_ORIENTATION_POLICY_DEFAULT: ReaderOrientationPolicy = 'follow'
const READER_GUTTER_SPACING_DEFAULT: ReaderGutterSpacingSteps = 0

/**
 * R15 每档中缝间距（px）。依据：印刷装订缝 3–5mm，在 268px 页宽的渲染尺度下折合约 12px；
 * 854 宽视口下 12px 的观感接近真实书缝（PRD R15）。常量可调，滑杆四档即 -12 / 0 / 12 / 24。
 */
export const READER_GUTTER_STEP_PX = 12

export const READER_PAGE_FLIP_DURATION_BOUNDS: ReaderIntervalTimeBounds = {
  min: READER_PAGE_FLIP_DURATION_MIN,
  max: READER_PAGE_FLIP_DURATION_MAX,
  step: READER_PAGE_FLIP_DURATION_STEP,
  defaultValue: READER_PAGE_FLIP_DURATION_DEFAULT,
}

export const DEFAULT_READER_SETTINGS: ReaderSettings = {
  readingMode: 'scroll',
  scrollIntervalTime: READER_SCROLL_INTERVAL_TIME_DEFAULT,
  scrollIntervalPixel: 1,
  scrollDragStepPercent: READER_SCROLL_DRAG_STEP_PERCENT_DEFAULT,
  pageFlipDurationMs: READER_PAGE_FLIP_DURATION_DEFAULT,
  toolbarPosition: READER_TOOLBAR_POSITION_DEFAULT,
  pageLayout: READER_PAGE_LAYOUT_DEFAULT,
  readingDirection: READER_READING_DIRECTION_DEFAULT,
  pageOffset: READER_PAGE_OFFSET_DEFAULT,
  trimMargins: false,
  mergeSpread: true,
  orientationPolicy: READER_ORIENTATION_POLICY_DEFAULT,
  gutterSpacingSteps: READER_GUTTER_SPACING_DEFAULT,
  chromeHideAfterPages: 0,
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max)
}

export function readerIntervalTimeBoundsForMode(mode: ReaderMode): ReaderIntervalTimeBounds {
  if (mode === 'page') {
    return {
      min: READER_PAGE_INTERVAL_TIME_MIN,
      max: READER_PAGE_INTERVAL_TIME_MAX,
      step: READER_PAGE_INTERVAL_TIME_STEP,
      defaultValue: READER_PAGE_INTERVAL_TIME_DEFAULT,
    }
  }
  return {
    min: READER_SCROLL_INTERVAL_TIME_MIN,
    max: READER_SCROLL_INTERVAL_TIME_MAX,
    step: READER_SCROLL_INTERVAL_TIME_STEP,
    defaultValue: READER_SCROLL_INTERVAL_TIME_DEFAULT,
  }
}

export function normalizeReaderIntervalTime(value: unknown, mode: ReaderMode): number {
  const bounds = readerIntervalTimeBoundsForMode(mode)
  const numericValue = Number(value)
  if (!Number.isFinite(numericValue)) return bounds.defaultValue
  const steppedValue = Math.round(numericValue / bounds.step) * bounds.step
  if (steppedValue < bounds.min || steppedValue > bounds.max) return bounds.defaultValue
  return clamp(steppedValue, bounds.min, bounds.max)
}

export function normalizeReaderPageFlipDuration(value: unknown): number {
  const numericValue = Number(value)
  if (!Number.isFinite(numericValue)) return READER_PAGE_FLIP_DURATION_DEFAULT
  const steppedValue = Math.round(numericValue / READER_PAGE_FLIP_DURATION_STEP) * READER_PAGE_FLIP_DURATION_STEP
  return clamp(steppedValue, READER_PAGE_FLIP_DURATION_MIN, READER_PAGE_FLIP_DURATION_MAX)
}

export function normalizeReaderScrollDragStepPercent(value: unknown): number {
  const numericValue = Number(value)
  if (!Number.isFinite(numericValue)) return READER_SCROLL_DRAG_STEP_PERCENT_DEFAULT
  return clamp(Math.round(numericValue), READER_SCROLL_DRAG_STEP_PERCENT_MIN, READER_SCROLL_DRAG_STEP_PERCENT_MAX)
}

/** R8：非法值一律回落默认，不抛错（旧记录缺键时 value 为 undefined，走同一分支）。 */
export function normalizeReaderPageLayout(value: unknown): ReaderPageLayout {
  return value === 'single' || value === 'double' ? value : READER_PAGE_LAYOUT_DEFAULT
}

export function normalizeReaderReadingDirection(value: unknown): ReaderReadingDirection {
  return value === 'rtl' ? 'rtl' : READER_READING_DIRECTION_DEFAULT
}

export function normalizeReaderPageOffset(value: unknown): ReaderPageOffset {
  return value === 1 ? 1 : READER_PAGE_OFFSET_DEFAULT
}

export function normalizeReaderOrientationPolicy(value: unknown): ReaderOrientationPolicy {
  return value === 'lock-portrait' || value === 'lock-landscape' ? value : READER_ORIENTATION_POLICY_DEFAULT
}

/**
 * R15 档位归一化：只接受 -1 / 0 / 1 / 2（含字符串数字以外的任何非法值一律回落 0）。
 * 越界（3、-2…）与非有限值同样回落 0，避免滑杆/持久化脏数据把中缝推到不可控位置。
 */
export function normalizeReaderGutterSpacingSteps(value: unknown): ReaderGutterSpacingSteps {
  return value === -1 || value === 1 || value === 2 ? value : READER_GUTTER_SPACING_DEFAULT
}

/** R15：档位 → 像素偏移（负数为重叠）。非有限/越界按归一化回落 0，因此返回 0。 */
export function readerGutterOffsetPx(steps: number): number {
  return normalizeReaderGutterSpacingSteps(steps) * READER_GUTTER_STEP_PX
}

/**
 * R17：章节邻居可用性（与 `useLibraryReaderActions.findReaderNeighbor` 的判定同源）——
 * 在「按当前排序/过滤后的列表」里看当前项的前/后是否存在。series 传 ep 列表、single 传书键列表。
 * 当前项不在列表里（离线书无 series 上下文等）→ 两者皆 false，避免把 no-op 显示成可点。
 */
export function resolveNeighborAvailability(
  keys: readonly string[],
  currentKey: string,
): { hasPrevChapter: boolean; hasNextChapter: boolean } {
  // 用 `keys[index ± 1] !== undefined` 而不是 `index > 0` / `index < len - 1`：
  // 这与 findReaderNeighbor 的 `keys[index + direction] || null` 逐字同源——当前项不在列表里
  // （index === -1）时，next 仍可能命中 keys[0] 且点击真的会跳，disabled 必须与之保持一致。
  const index = keys.indexOf(currentKey)
  return {
    hasPrevChapter: keys[index - 1] !== undefined,
    hasNextChapter: keys[index + 1] !== undefined,
  }
}

/** R16(v20)：∞ 档的存储值（JSON 安全；滑杆上显示为 ∞）。 */
export const CHROME_HIDE_PAGES_INFINITE = -1

/**
 * R16(v20)：档位归一化——只接受 `-1` 与 `0..5` 的整数，其余（含 6/-2/小数/字符串/布尔/缺失）
 * 一律回落默认 0（进入即隐藏）。
 */
export function normalizeChromeHideAfterPages(value: unknown): number {
  if (value === CHROME_HIDE_PAGES_INFINITE) return CHROME_HIDE_PAGES_INFINITE
  if (typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 5) return value
  return 0
}

/**
 * R16(v20)：顶栏显隐判据——自进入阅读器起，前 N 页/张保持显示，之后隐藏；`∞` 恒显示。
 * 翻页与滚动两种模式共用（滚动按顶部图索引），旧 15%/85% 阈值判据随之废弃。
 */
export function chromeVisibleForPage(pageIndex: number, hideAfterPages: number): boolean {
  return hideAfterPages === CHROME_HIDE_PAGES_INFINITE ? true : pageIndex < hideAfterPages
}

/**
 * RVSPREAD-R8：读取路径是字段级 merge（写回侧仍是 `useAppWorkspaceLifecycle` 的整体
 * `JSON.stringify`，不动）。两个坑都在这里收口：
 *  - 旧 localStorage 缺新键不得冲掉新字段 → 以 `DEFAULT_READER_SETTINGS` 打底；
 *  - 原两条早退分支返回共享的 `DEFAULT_READER_SETTINGS` 本体，任何就地改写都会污染全局
 *    默认值 → 单一出口 + 早退也返回浅拷贝。
 */
export function loadReaderSettings(): ReaderSettings {
  try {
    const raw = localStorage.getItem(READER_SETTINGS_KEY)
    if (!raw) return { ...DEFAULT_READER_SETTINGS }
    const parsed = JSON.parse(raw) as Partial<ReaderSettings> | null
    const source = parsed || {}
    // R16(v20) 迁移源：旧布尔键不在新类型上，单独窄化取出（读后即弃）。
    const legacyChromeAutoShow = (source as { chromeAutoShow?: unknown }).chromeAutoShow
    const readingMode: ReaderMode = source.readingMode === 'page' ? 'page' : 'scroll'
    return {
      ...DEFAULT_READER_SETTINGS,
      readingMode,
      scrollIntervalTime: normalizeReaderIntervalTime(source.scrollIntervalTime, readingMode),
      scrollIntervalPixel: Number(source.scrollIntervalPixel) || DEFAULT_READER_SETTINGS.scrollIntervalPixel,
      scrollDragStepPercent: normalizeReaderScrollDragStepPercent(source.scrollDragStepPercent),
      pageFlipDurationMs: normalizeReaderPageFlipDuration(source.pageFlipDurationMs),
      toolbarPosition: source.toolbarPosition === 'bottom' ? 'bottom' : READER_TOOLBAR_POSITION_DEFAULT,
      pageLayout: normalizeReaderPageLayout(source.pageLayout),
      readingDirection: normalizeReaderReadingDirection(source.readingDirection),
      pageOffset: normalizeReaderPageOffset(source.pageOffset),
      orientationPolicy: normalizeReaderOrientationPolicy(source.orientationPolicy),
      trimMargins: typeof source.trimMargins === 'boolean' ? source.trimMargins : DEFAULT_READER_SETTINGS.trimMargins,
      mergeSpread: typeof source.mergeSpread === 'boolean' ? source.mergeSpread : DEFAULT_READER_SETTINGS.mergeSpread,
      gutterSpacingSteps: normalizeReaderGutterSpacingSteps(source.gutterSpacingSteps),
      /**
       * R16(v20) 迁移：旧布尔键 `chromeAutoShow`（false→0 / true→-1）。新键优先；
       * 旧键不在 `ReaderSettings` 类型里，须经窄化读取；读后即弃——返回对象不含
       * `chromeAutoShow`，写回侧整体 JSON.stringify 时自然删除。
       */
      chromeHideAfterPages: normalizeChromeHideAfterPages(
        source.chromeHideAfterPages !== undefined
          ? source.chromeHideAfterPages
          : typeof legacyChromeAutoShow === 'boolean'
            ? (legacyChromeAutoShow ? CHROME_HIDE_PAGES_INFINITE : 0)
            : undefined,
      ),
    }
  } catch {
    return { ...DEFAULT_READER_SETTINGS }
  }
}

function defaultReaderFloatingControlPosition(): ReaderFloatingControlPosition {
  if (typeof window === 'undefined') return { x: READER_FLOATING_CONTROL_EDGE_GAP, y: READER_FLOATING_CONTROL_EDGE_GAP }
  const container = readerFloatingControlContainerSize()
  return {
    x: Math.max(READER_FLOATING_CONTROL_EDGE_GAP, container.width * READER_FLOATING_CONTROL_DEFAULT_LEFT_RATIO),
    y: Math.max(READER_FLOATING_CONTROL_EDGE_GAP, container.height * READER_FLOATING_CONTROL_DEFAULT_BOTTOM_RATIO),
  }
}

function readerFloatingControlContainerSize(): { width: number; height: number } {
  if (typeof window === 'undefined') return { width: 0, height: 0 }
  const reader = document.querySelector<HTMLElement>('.reader')
  return {
    width: reader?.clientWidth || window.innerWidth,
    height: reader?.clientHeight || window.innerHeight,
  }
}

function readerFloatingControlCssPixelValue(propertyName: string, fallback: number): number {
  if (typeof window === 'undefined') return fallback
  // RVLAY001: JS clamp/default geometry follows the CSS variables that size the DOM.
  const rawValue = window.getComputedStyle(document.documentElement).getPropertyValue(propertyName)
  const value = Number.parseFloat(rawValue)
  return Number.isFinite(value) && value > 0 ? value : fallback
}

function readerFloatingControlWidth(): number {
  return readerFloatingControlCssPixelValue(READER_FLOATING_CONTROL_WIDTH_PROPERTY, READER_FLOATING_CONTROL_WIDTH)
}

function readerFloatingControlHeight(): number {
  return readerFloatingControlCssPixelValue(READER_FLOATING_CONTROL_HEIGHT_PROPERTY, READER_FLOATING_CONTROL_HEIGHT)
}

export function clampReaderFloatingControlPosition(position: ReaderFloatingControlPosition): ReaderFloatingControlPosition {
  if (typeof window === 'undefined') return position
  const container = readerFloatingControlContainerSize()
  const maxX = Math.max(
    READER_FLOATING_CONTROL_EDGE_GAP,
    container.width - readerFloatingControlWidth() - READER_FLOATING_CONTROL_EDGE_GAP,
  )
  const maxY = Math.max(
    READER_FLOATING_CONTROL_EDGE_GAP,
    container.height - readerFloatingControlHeight() - READER_FLOATING_CONTROL_EDGE_GAP,
  )
  return {
    x: clamp(Math.round(position.x), READER_FLOATING_CONTROL_EDGE_GAP, maxX),
    y: clamp(Math.round(position.y), READER_FLOATING_CONTROL_EDGE_GAP, maxY),
  }
}

export function loadReaderFloatingControlPosition(): ReaderFloatingControlPosition {
  try {
    const raw = localStorage.getItem(READER_FLOATING_CONTROL_POSITION_KEY)
    if (!raw) return defaultReaderFloatingControlPosition()
    const parsed = JSON.parse(raw) as Partial<ReaderFloatingControlPosition>
    if (typeof parsed.x !== 'number' || typeof parsed.y !== 'number') return defaultReaderFloatingControlPosition()
    const container = readerFloatingControlContainerSize()
    if (parsed.x > container.width * 0.5 && parsed.y > container.height * 0.7) return defaultReaderFloatingControlPosition()
    return clampReaderFloatingControlPosition({ x: parsed.x, y: parsed.y })
  } catch {
    return defaultReaderFloatingControlPosition()
  }
}

export function saveReaderFloatingControlPosition(position: ReaderFloatingControlPosition): ReaderFloatingControlPosition {
  const next = clampReaderFloatingControlPosition(position)
  localStorage.setItem(READER_FLOATING_CONTROL_POSITION_KEY, JSON.stringify(next))
  return next
}
