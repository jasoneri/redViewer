import { useEffect, useRef } from 'react'
import type { Dispatch, MouseEvent, MutableRefObject, RefObject, SetStateAction, TouchEvent } from 'react'
import type { AppState } from '../app-shell/useAppState'
import { prefersReducedMotion } from '../acquire-workspace/acquireCore'
import {
  DEFAULT_READER_SETTINGS,
  PAGE_SWIPE_THRESHOLD,
  SCROLL_PROGRESS_DEBOUNCE_MS,
  clampReaderFloatingControlPosition,
  loadReaderFloatingControlPosition,
  normalizeReaderGutterSpacingSteps,
  normalizeReaderIntervalTime,
  normalizeReaderOrientationPolicy,
  normalizeReaderPageFlipDuration,
  normalizeReaderPageLayout,
  normalizeReaderPageOffset,
  normalizeReaderReadingDirection,
  normalizeReaderScrollDragStepPercent,
  chromeVisibleForPage,
  CHROME_HIDE_PAGES_INFINITE,
  normalizeChromeHideAfterPages,
  saveReaderFloatingControlPosition,
  type ReaderFloatingControlPosition,
  type ReaderItem,
  type ReaderMode,
  type ReaderOrientationPolicy,
  type ReaderPageFlipState,
  type ReaderPageLayout,
  type ReaderPageOffset,
  type ReaderProgress,
  type ReaderReadingDirection,
  type ReaderSettings,
  type ReaderToolbarPosition,
} from './readerCore'
import {
  evaluateOrientationResult,
  resolveOrientationPlatform,
  type OrientationEvaluation,
  type OrientationInvokeResult,
} from './orientation'
import { currentPageFromImage, firstImgOfPage, pageIsLast, resolveImgTypePatch } from './readerSpreadCore'
import { classifyImage, type ImgType } from './imgType'
import { advanceConflictAttempt, mergeConflict, mergedNeedsRepush } from './progressConflict'
import { conflictKey, loadConflict, saveConflict } from './conflictStore'
import type { ReaderSpreadModel } from './useReaderSpread'
import {
  ApiError,
  conflictServerProgress,
  queueProgress,
  saveProgress,
  syncProgress,
  type ConnectionState,
  type Progress,
} from '../mobileStore'
import { progressIdentity, type ProgressMap } from '../library-workspace/libraryCore'

/** R16(v20)：手动唤出的顶栏只停留这么久（临时显示，不永久钉住；∞ 档无窗口）。 */
const READER_CHROME_AUTO_HIDE_MS = 3000

type ReaderRuntimeDeps = {
  activeItem: ReaderItem | null
  backendUrl: string
  deviceId: string
  pageIndex: number
  prefersReducedMotion: () => boolean
  progressIdentity: (book: string, ep: string) => string
  readerAutoScrolling: boolean
  readerFloatingControlPosition: ReaderFloatingControlPosition
  readerLoadedImages: number
  readerMaxScrollTop: number
  readerMode: ReaderMode
  readerPages: string[]
  /** R16：当前 chrome 可见性与两个「交互保持」来源，用于 3s 窗口的暂停/重建。 */
  readerChromeVisible: boolean
  readerPageJumpOpen: boolean
  readerSettingsOpen: boolean
  /** R2/R3/R5/R6 派生模型：布局、页表、当前页、方向（由 useReaderSpread 提供）。 */
  readerSpread: ReaderSpreadModel
  readerScrollTop: number
  readerSettings: ReaderSettings
  readerShelfSource: 'library' | 'downloads'
  statusInfo: { mobile_contract?: boolean }
  autoScrollFrameRef: MutableRefObject<number | null>
  autoScrollIntervalRef: MutableRefObject<number | null>
  autoScrollingRef: MutableRefObject<boolean>
  pageTouchStartRef: MutableRefObject<{ x: number; y: number }>
  pageTouchSuppressClickRef: MutableRefObject<boolean>
  pendingReaderProgressRef: MutableRefObject<ReaderProgress>
  readerInitialRestorePendingRef: MutableRefObject<boolean>
  readerPageFlipActiveRef: MutableRefObject<boolean>
  readerPageFlipKeyRef: MutableRefObject<number>
  readerProgrammaticScrollRef: MutableRefObject<boolean>
  readerUserScrolledRef: MutableRefObject<boolean>
  scrollProgressTimerRef: MutableRefObject<number | null>
  scrollReaderRef: RefObject<HTMLDivElement | null>
  setConnection: (connection: ConnectionState) => void
  setPageIndex: Dispatch<SetStateAction<number>>
  setProgressByKey: Dispatch<SetStateAction<ProgressMap>>
  setReaderAutoScrolling: Dispatch<SetStateAction<boolean>>
  setReaderChromeVisible: Dispatch<SetStateAction<boolean>>
  setReaderFloatingControlPosition: Dispatch<SetStateAction<ReaderFloatingControlPosition>>
  setReaderImgTypes: Dispatch<SetStateAction<ImgType[]>>
  setReaderLoadedImages: Dispatch<SetStateAction<number>>
  setReaderMaxScrollTop: Dispatch<SetStateAction<number>>
  setReaderMode: Dispatch<SetStateAction<ReaderMode>>
  setReaderPageFlip: Dispatch<SetStateAction<ReaderPageFlipState | null>>
  setReaderOrientationNotice: Dispatch<SetStateAction<string | null>>
  setReaderPageJumpOpen: Dispatch<SetStateAction<boolean>>
  setReaderScrollTop: Dispatch<SetStateAction<number>>
  setReaderSettings: Dispatch<SetStateAction<ReaderSettings>>
  setReaderSettingsOpen: Dispatch<SetStateAction<boolean>>
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max)
}

// PRD R9 的三重判定（409 + detail.code==='progress_conflict' + 数值 server_progress.updated_at）
// 只允许一处实现：直接复用 `mobileStore.conflictServerProgress`（本项目内既有实现，零 message 解析）。

/**
 * 把一次真实 409 落进独立冲突区：本地行与服务端行都保留（PRD R9「不得静默丢数据」）。
 *
 * 与 `mobileStore.trackProgressConflict`（replay owner）的关系：
 * - 本函数只登记，不消耗 attempts（用固定 attempts=1 写入，避免吃掉 replay 的重试预算）；
 * - 同步成功时由 replay 的 deleteConflicts 关闭记录；若冲突只有 reader 见过（在线书架不排队），
 *   本函数把合并行排队（needs_repush=true 时），否则 replay 会因队列无行而永远无法推进该冲突。
 */
async function recordReaderProgressConflict(local: Progress, server: Progress, ownDeviceId: string): Promise<void> {
  try {
    const key = conflictKey(local.book, local.ep)
    const existing = await loadConflict(key)
    const plan = advanceConflictAttempt(null, server)
    const merge = mergeConflict(local, server, ownDeviceId)
    const needsRepush = mergedNeedsRepush(merge.merged, server)
    await saveConflict({
      key,
      book: local.book,
      ep: local.ep,
      kind: 'conflict',
      payload: merge.merged,
      local,
      server,
      needs_repush: needsRepush,
      note: merge.note,
      // 阅读器侧登记不推进重试预算：replay 是唯一 owner，attempts 由它独立维护。
      attempts: Math.max(existing?.attempts ?? 0, plan.attempts),
      last_server_updated_at: plan.last_server_updated_at,
      first_seen_at: existing?.first_seen_at ?? Date.now(),
    })
    if (needsRepush) {
      // 本地行赢了 merge 却还没到 server：排队让 replay 接管，否则成为死信。
      // queueProgress 按 key put 覆盖，且只在 needsRepush 时才写，避免无谓的 409 重放。
      await queueProgress(merge.merged)
    }
  } catch (conflictError) {
    // 冲突区写失败不能把「同步失败」升级成「阅读中断」
    console.warn('[reader-progress] 冲突记录写入失败', conflictError)
  }
}

export function useReaderRuntime(deps: ReaderRuntimeDeps) {
  // R1：方向命令是异步的，用序号丢弃过期回包，避免快速连点三档时旧 notice 覆盖新选择。
  const readerSpreadRef = useRef(deps.readerSpread)
  readerSpreadRef.current = deps.readerSpread
  const orientationRequestSeqRef = useRef(0)
  // 非 Android 平台的「跳过方向锁定」只记一次，避免每次挂载/改档刷屏。
  const orientationPlatformSkipLoggedRef = useRef(false)
  // R4 懒探测：图索引 → 已上报分类。用于「同索引同类型不重触发」的防抖（渲染层 onLoad 会多次触发）。
  const readerImgTypeRef = useRef<Map<number, ImgType>>(new Map())
  const readerImgTypeScopeRef = useRef('')
  // R16(v20)：手动唤出顶栏后的自动收起定时器（`chromeHideAfterPages !== -1` 时使用；∞ 档顶栏常显无窗口）。
  const chromeAutoHideTimerRef = useRef<number | null>(null)

  function clearReaderChromeAutoHideTimer() {
    if (chromeAutoHideTimerRef.current !== null) {
      window.clearTimeout(chromeAutoHideTimerRef.current)
      chromeAutoHideTimerRef.current = null
    }
  }

  function clearScrollProgressTimer() {
    if (deps.scrollProgressTimerRef.current !== null) window.clearTimeout(deps.scrollProgressTimerRef.current)
    deps.scrollProgressTimerRef.current = null
  }

  // 卸载（退出阅读器）时清定时器，避免对已卸载组件 setState；切到 ∞ 档时也清掉待收起的定时器。
  useEffect(() => () => clearReaderChromeAutoHideTimer(), [])
  useEffect(() => () => {
    clearScrollProgressTimer()
    stopReaderAutoScroll()
    clearReaderPageFlip()
  }, [])

  useEffect(() => {
    if (deps.readerSettings.chromeHideAfterPages === CHROME_HIDE_PAGES_INFINITE) clearReaderChromeAutoHideTimer()
  }, [deps.readerSettings.chromeHideAfterPages])

  /**
   * R16(v20)：自动写入的统一出口。
   * 手动唤出窗口内（定时器未到点）**不覆盖**——否则「常隐」下齿轮唤出后一翻页就会被 auto 规则立刻收起。
   * 显隐判据 = `chromeVisibleForPage(顶部图索引, chromeHideAfterPages)`（翻页/滚动两模式共用）。
   * `overrideIndex`：调用点手里有比 `deps.pageIndex` 更新鲜的索引时传入（如翻页写回、回顶=0）。
   */
  function applyAutoReaderChrome(overrideIndex?: number) {
    if (chromeAutoHideTimerRef.current !== null) return
    const pageIndex = overrideIndex ?? deps.pageIndex
    deps.setReaderChromeVisible(chromeVisibleForPage(pageIndex, deps.readerSettings.chromeHideAfterPages))
  }

  /** R16(v20)：是否存在「交互保持」——面板或页码条打开期间 3s 窗口必须暂停。 */
  function readerChromeHoldActive(): boolean {
    return deps.readerSettingsOpen || deps.readerPageJumpOpen
  }

  /**
   * R16(v20)：重建 3s 自动收起窗口（**不是**续用剩余时间）。
   * - `∞` 档：顶栏常显，无窗口，直接返回；
   * - 当前不可见 / hold 期间：不设，避免「面板开着到点收起」或「hold 解除后变成永久可见」。
   */
  function restartReaderChromeAutoHideTimer(visible: boolean) {
    clearReaderChromeAutoHideTimer()
    if (deps.readerSettings.chromeHideAfterPages === CHROME_HIDE_PAGES_INFINITE) return
    if (!visible || readerChromeHoldActive()) return
    chromeAutoHideTimerRef.current = window.setTimeout(() => {
      chromeAutoHideTimerRef.current = null
      deps.setReaderChromeVisible(false)
    }, READER_CHROME_AUTO_HIDE_MS)
  }

  /** R16：顶栏/面板内的交互（pointerdown/click）重置 3s 窗口，拖动滑杆/连点不会到点收起。 */
  function noteReaderChromeInteraction() {
    restartReaderChromeAutoHideTimer(deps.readerChromeVisible)
  }

  // R16：hold 期间暂停；hold 解除（面板关/指示器收）后在「常隐且可见」时**重建**定时器。
  useEffect(() => {
    if (readerChromeHoldActive()) {
      clearReaderChromeAutoHideTimer()
      return
    }
    restartReaderChromeAutoHideTimer(deps.readerChromeVisible)
  }, [
    deps.readerChromeVisible,
    deps.readerPageJumpOpen,
    deps.readerSettings.chromeHideAfterPages,
    deps.readerSettingsOpen,
  ])

  function setReaderChromeManual(visible: boolean) {
    clearReaderChromeAutoHideTimer()
    deps.setReaderChromeVisible(visible)
    if (!visible) return
    restartReaderChromeAutoHideTimer(true)
  }

  useEffect(() => {
    const scope = `${deps.activeItem?.id ?? ''}::${deps.activeItem?.ep ?? ''}`
    if (readerImgTypeScopeRef.current === scope) return
    readerImgTypeScopeRef.current = scope
    // 换书/换章后旧的分类结果按图索引存储，跨内容复用会错位 → 清空（不改阅读进度）
    readerImgTypeRef.current.clear()
    deps.setReaderImgTypes([])
  }, [deps.activeItem?.id, deps.activeItem?.ep])

  async function saveReaderProgress(nextProgress: ReaderProgress) {
    if (!deps.activeItem || !deps.readerPages.length) return
    const safePageIndex = clamp(nextProgress.page_index, 0, Math.max(deps.readerPages.length - 1, 0))
    const safeScrollTop = Math.max(0, Math.round(nextProgress.scroll_top))
    deps.pendingReaderProgressRef.current = {
      page_index: safePageIndex,
      scroll_top: safeScrollTop,
      reading_mode: nextProgress.reading_mode,
    }
    if (nextProgress.reading_mode === 'page') {
      deps.setPageIndex(safePageIndex)
      // R16(v20)：自动显隐按页索引判据（翻页/滚动共用 chromeVisibleForPage，手动窗口内不覆盖）。
      applyAutoReaderChrome(currentPageFromImage(safePageIndex, deps.readerSpread.imgToPage))
    }
    if (nextProgress.reading_mode === 'scroll') {
      deps.setReaderScrollTop(safeScrollTop)
      applyAutoReaderChrome()
    }
    const progress: Progress = {
      book: deps.activeItem.book,
      ep: deps.activeItem.ep,
      device_id: deps.deviceId,
      page_index: safePageIndex,
      scroll_top: safeScrollTop,
      reading_mode: nextProgress.reading_mode,
      // PRD R7：页模式的 completed 必须用页索引判定——末页 [n-2,n-1] 时 page_index 只有 n-2，
      // 用图索引比 `>= n-1` 永远判不到；滚动分支保持像素口径不动。
      status: nextProgress.reading_mode === 'page'
        ? (pageIsLast(currentPageFromImage(safePageIndex, deps.readerSpread.imgToPage), deps.readerSpread.pageTotal) ? 'completed' : 'reading')
        : (safeScrollTop >= deps.readerMaxScrollTop && deps.readerMaxScrollTop > 0 ? 'completed' : 'reading'),
      updated_at: Date.now(),
    }
    await saveProgress(progress)
    deps.setProgressByKey((state) => ({ ...state, [deps.progressIdentity(deps.activeItem!.book, deps.activeItem!.ep)]: progress }))
    if (deps.readerShelfSource === 'downloads') {
      await queueProgress(progress)
      return
    }
    try {
      await syncProgress(deps.backendUrl, progress)
    } catch (error) {
      // PRD R9：409/400 是「服务端在线但不同步」，不得排队、不得污染连接状态；
      // 真实进度冲突进冲突区（两份都保留），其余（网络故障等）保持原行为。
      if (error instanceof ApiError) {
        const serverProgress = conflictServerProgress(error)
        if (serverProgress) {
          await recordReaderProgressConflict(progress, serverProgress, deps.deviceId)
          return
        }
        if (error.status === 409 || error.status === 400) {
          console.warn('[reader-progress] 服务端拒绝同步，本地进度已保留', {
            status: error.status,
            book: progress.book,
            ep: progress.ep,
          })
          return
        }
      }
      if (deps.statusInfo.mobile_contract === false) return
      await queueProgress(progress)
      deps.setConnection('offline_cache_only')
    }
  }

  function setReaderToolbarVisible(nextVisible: boolean) {
    // R16：手动入口——开关关时「显式收起」立即生效，唤出则临时显示 3s。
    setReaderChromeManual(nextVisible)
  }

  function clearReaderPageFlip() {
    deps.readerPageFlipKeyRef.current += 1
    resetReaderPageFlip()
  }

  function resetReaderPageFlip() {
    deps.readerPageFlipActiveRef.current = false
    deps.setReaderPageFlip(null)
  }

  async function preloadReaderPageImage(src: string): Promise<void> {
    if (typeof window === 'undefined' || !src) return
    await new Promise<void>((resolve) => {
      const image = new window.Image()
      let settled = false
      const settle = () => {
        if (settled) return
        settled = true
        resolve()
      }
      image.onload = settle
      image.onerror = settle
      image.src = src
      if (image.complete) settle()
    })
  }

  /**
 * 翻到指定**页索引**（`pageList` 下标）。页模式下所有翻页/夹取都以页为单位（PRD R5/R7），
 * 写回时再换算成「该页首张图」的图索引，`Progress.page_index` 语义不变。
 */
async function requestReaderPageTurn(toPage: number, options?: { animated?: boolean }) {
    const pageTotal = deps.readerSpread.pageTotal
    const safePage = clamp(toPage, 0, Math.max(pageTotal - 1, 0))
    const fromPage = deps.readerSpread.currentPage
    if (safePage === fromPage) return

    const fromIndex = firstImgOfPage(deps.readerSpread.pageList[fromPage])
    const toIndex = firstImgOfPage(deps.readerSpread.pageList[safePage])
    // 双页模式禁用折页动画，直接切页（PRD R5 A 方案）；单页模式动画保持不变。
    const shouldAnimate = options?.animated !== false
      && deps.readerMode === 'page'
      && deps.readerSpread.resolvedLayout === 'single'
      && !deps.readerPageFlipActiveRef.current
      && !deps.prefersReducedMotion()
      && Math.abs(safePage - fromPage) === 1
      && fromIndex >= 0
      && toIndex >= 0

    const targetImg = toIndex >= 0 ? toIndex : fromIndex
    if (!shouldAnimate || targetImg < 0) {
      if (deps.readerPageFlipActiveRef.current) return
      if (targetImg < 0) return
      await saveReaderProgress({ page_index: targetImg, scroll_top: 0, reading_mode: 'page' })
      return
    }

    const fromSrc = deps.readerPages[fromIndex]
    const toSrc = deps.readerPages[toIndex]
    if (!fromSrc || !toSrc) {
      await saveReaderProgress({ page_index: toIndex, scroll_top: 0, reading_mode: 'page' })
      return
    }

    deps.readerPageFlipActiveRef.current = true
    let key = 0
    try {
      await preloadReaderPageImage(toSrc)
      const durationMs = normalizeReaderPageFlipDuration(deps.readerSettings.pageFlipDurationMs)
      deps.readerPageFlipKeyRef.current += 1
      key = deps.readerPageFlipKeyRef.current
      deps.setReaderPageFlip({
        direction: safePage > fromPage ? 'next' : 'prev',
        durationMs,
        fromIndex,
        fromSrc,
        key,
        toIndex,
        toSrc,
      })
      await waitReaderPageFlip(durationMs)
      if (deps.readerPageFlipKeyRef.current === key) {
        await saveReaderProgress({ page_index: toIndex, scroll_top: 0, reading_mode: 'page' })
      }
    } finally {
      if (key && deps.readerPageFlipKeyRef.current === key) resetReaderPageFlip()
    }
  }

  async function waitReaderPageFlip(durationMs: number) {
    if (durationMs <= 0) return
    await new Promise<void>((resolve) => window.setTimeout(resolve, durationMs))
  }

  /**
 * 跳转：滚动模式收**图索引**（DOM `querySelectorAll('img')[i]`，逐字不动）；
 * 翻页模式收**页索引**（`pageList` 下标，PRD R5/R7）。
 */
async function jumpReaderPage(next: number) {
    if (deps.readerMode === 'scroll') {
      const safe = clamp(next, 0, Math.max(deps.readerPages.length - 1, 0))
      const image = deps.scrollReaderRef.current?.querySelectorAll('img')[safe]
      image?.scrollIntoView({ block: 'start', behavior: 'smooth' })
      return
    }
    const safePage = clamp(next, 0, Math.max(deps.readerSpread.pageTotal - 1, 0))
    await requestReaderPageTurn(safePage)
  }

  function handleReaderScroll() {
    const scroller = deps.scrollReaderRef.current
    if (!scroller || !deps.activeItem || !deps.readerPages.length) return
    const scrollTop = Math.max(scroller.scrollTop, 0)
    const maxScrollTop = Math.max(scroller.scrollHeight - scroller.clientHeight, 0)
    const pageIndexFromScroll = pageIndexFromScrollTop(scroller, scrollTop)
    const isProgrammaticScroll = deps.readerProgrammaticScrollRef.current
    deps.readerProgrammaticScrollRef.current = false
    const isLayoutScrollDuringInitialRestore = !isProgrammaticScroll && !deps.readerUserScrolledRef.current && deps.readerInitialRestorePendingRef.current
    if (!isLayoutScrollDuringInitialRestore) {
      deps.pendingReaderProgressRef.current = {
        page_index: pageIndexFromScroll,
        scroll_top: Math.round(scrollTop),
        reading_mode: 'scroll',
      }
    }
    deps.setReaderScrollTop(scrollTop)
    deps.setReaderMaxScrollTop(maxScrollTop)
    deps.setPageIndex(pageIndexFromScroll)
    // R16(v20)：滚动按「顶部图索引」判据；手动窗口内不覆盖。
    applyAutoReaderChrome(pageIndexFromScroll)
    if (isLayoutScrollDuringInitialRestore) return
    if (deps.scrollProgressTimerRef.current !== null) window.clearTimeout(deps.scrollProgressTimerRef.current)
    deps.scrollProgressTimerRef.current = window.setTimeout(() => {
      void saveReaderProgress({ page_index: pageIndexFromScroll, scroll_top: scrollTop, reading_mode: 'scroll' })
    }, SCROLL_PROGRESS_DEBOUNCE_MS)
  }

  function handleReaderPageClick(event: MouseEvent<HTMLDivElement>) {
    if (deps.readerMode !== 'page') return
    if (deps.pageTouchSuppressClickRef.current) {
      deps.pageTouchSuppressClickRef.current = false
      return
    }
    const rect = event.currentTarget.getBoundingClientRect()
    // PRD R6：左右热区由方向模型决定（rtl 镜像），不再写死「左 50% = 上一页」。
    const isPrev = deps.readerSpread.direction.isPrevZone(event.clientX - rect.left, rect.width)
    const targetPage = deps.readerSpread.currentPage + (isPrev ? -1 : 1)
    if (targetPage < 0 || targetPage >= deps.readerSpread.pageTotal) return
    void jumpReaderPage(targetPage)
  }

  function handleReaderPageTouchStart(event: TouchEvent<HTMLDivElement>) {
    const touch = event.touches[0]
    if (!touch) return
    deps.pageTouchStartRef.current = { x: touch.clientX, y: touch.clientY }
  }

  function handleReaderPageTouchEnd(event: TouchEvent<HTMLDivElement>) {
    const touch = event.changedTouches[0]
    if (!touch) return
    const deltaX = touch.clientX - deps.pageTouchStartRef.current.x
    const deltaY = touch.clientY - deps.pageTouchStartRef.current.y
    if (Math.abs(deltaX) <= Math.abs(deltaY) || Math.abs(deltaX) <= PAGE_SWIPE_THRESHOLD) return
    deps.pageTouchSuppressClickRef.current = true
    if (deps.readerMode !== 'page') return
    // 滑动方向同样由方向模型镜像（rtl 下右滑才是前进，PRD R6）
    const forward = deps.readerSpread.direction.isForwardSwipe(deltaX)
    const targetPage = deps.readerSpread.currentPage + (forward ? 1 : -1)
    if (targetPage < 0 || targetPage >= deps.readerSpread.pageTotal) return
    void jumpReaderPage(targetPage)
  }

  function handleScrollImageLoad() {
    deps.setReaderLoadedImages((loaded) => {
      const nextLoaded = loaded + 1
      window.requestAnimationFrame(() => {
        calculateReaderScrollHeight()
        if (nextLoaded === deps.readerPages.length && deps.readerInitialRestorePendingRef.current && !deps.readerUserScrolledRef.current) {
          restoreReaderScrollTop()
        }
      })
      return nextLoaded
    })
  }

  function calculateReaderScrollHeight() {
    const scroller = deps.scrollReaderRef.current
    if (!scroller) return
    deps.setReaderMaxScrollTop(Math.max(scroller.scrollHeight - scroller.clientHeight, 0))
  }

  function restoreReaderScrollTop() {
    if (deps.readerMode !== 'scroll' || !deps.activeItem) return
    const scroller = deps.scrollReaderRef.current
    if (!scroller) return
    const maxScrollTop = Math.max(scroller.scrollHeight - scroller.clientHeight, 0)
    const targetScrollTop = Math.max(deps.pendingReaderProgressRef.current.scroll_top, 0)
    const scrollTop = clamp(targetScrollTop, 0, maxScrollTop)
    deps.readerProgrammaticScrollRef.current = true
    scroller.scrollTop = scrollTop
    deps.setReaderScrollTop(scrollTop)
    deps.setReaderMaxScrollTop(maxScrollTop)
    // R16(v20)：恢复滚动位置走统一出口（按当前顶部图索引；手动窗口内不覆盖）。
    applyAutoReaderChrome(deps.pageIndex)
    if (targetScrollTop <= maxScrollTop || deps.readerLoadedImages >= deps.readerPages.length) {
      deps.readerInitialRestorePendingRef.current = false
    }
  }

  function markReaderUserScroll() {
    deps.readerUserScrolledRef.current = true
    deps.readerInitialRestorePendingRef.current = false
  }

  function showReaderChromeControls() {
    // R16：点击舞台 / 页脚指示器里的齿轮唤出——开关关时临时显示 3s 后自动收起。
    // 必须同时收起「页码条」：齿轮本身长在展开的指示器里（ReaderPageMode 的
    // `.reader-page-settings` 只在 readerPageJumpOpen=true 时存在），若不关，
    // readerChromeHoldActive() 恒为 true → restart() 直接 return → 定时器从不建立，
    // 表现为「唤出后再也不收起」。面板(setReaderSettingsOpen)同理，已在下一行处理。
    setReaderChromeManual(true)
    deps.setReaderSettingsOpen(false)
    deps.setReaderPageJumpOpen(false)
  }

  function moveReaderFloatingControl(position: ReaderFloatingControlPosition) {
    deps.setReaderFloatingControlPosition(clampReaderFloatingControlPosition(position))
  }

  function finishReaderFloatingControlDrag(position: ReaderFloatingControlPosition) {
    const next = saveReaderFloatingControlPosition(position)
    deps.setReaderFloatingControlPosition(next)
  }

  function pageIndexFromScrollTop(scroller: HTMLDivElement, scrollTop: number): number {
    const images = Array.from(scroller.querySelectorAll('img'))
    if (!images.length) return 0
    let nearestIndex = 0
    let nearestDistance = Number.POSITIVE_INFINITY
    images.forEach((image, index) => {
      const distance = Math.abs(image.offsetTop - scrollTop)
      if (distance < nearestDistance) {
        nearestDistance = distance
        nearestIndex = index
      }
    })
    return nearestIndex
  }

  function jumpReaderScrollByDrag(dragRatio: number) {
    const scroller = deps.scrollReaderRef.current
    if (!scroller || deps.readerMode !== 'scroll') return
    const maxScrollTop = Math.max(scroller.scrollHeight - scroller.clientHeight, 0)
    const ratio = clamp(dragRatio, -1, 1)
    const maxStep = maxScrollTop * (normalizeReaderScrollDragStepPercent(deps.readerSettings.scrollDragStepPercent) / 100)
    const nextScrollTop = clamp(scroller.scrollTop + maxStep * ratio, 0, maxScrollTop)
    const pageIndexFromScroll = pageIndexFromScrollTop(scroller, nextScrollTop)
    deps.readerUserScrolledRef.current = true
    deps.readerInitialRestorePendingRef.current = false
    deps.pendingReaderProgressRef.current = {
      page_index: pageIndexFromScroll,
      scroll_top: Math.round(nextScrollTop),
      reading_mode: 'scroll',
    }
    scroller.scrollTop = nextScrollTop
    deps.setReaderScrollTop(nextScrollTop)
    deps.setReaderMaxScrollTop(maxScrollTop)
    deps.setPageIndex(pageIndexFromScroll)
    // R16(v20)：浮动球拖动翻页走统一出口（按拖动后的顶部图索引）。
    applyAutoReaderChrome(pageIndexFromScroll)
  }

  function scrollReaderToTop() {
    const scroller = deps.scrollReaderRef.current
    if (!scroller) return
    deps.readerUserScrolledRef.current = true
    deps.readerInitialRestorePendingRef.current = false
    deps.pendingReaderProgressRef.current = { page_index: 0, scroll_top: 0, reading_mode: 'scroll' }
    scroller.scrollTop = 0
    deps.setReaderScrollTop(0)
    deps.setPageIndex(0)
    // R16(v20)：回到顶部即「第 0 张」，按档位判据显隐（0 档=隐藏、∞=显示）。
    applyAutoReaderChrome(0)
  }

  function toggleReaderAutoScroll() {
    if (deps.readerAutoScrolling) stopReaderAutoScroll()
    else startReaderAutoScroll()
  }

  function jumpReaderFirstPage() {
    void jumpReaderPage(0)
  }

  function jumpReaderLastPage() {
    if (deps.readerMode === 'scroll') {
      void jumpReaderPage(Math.max(deps.readerPages.length - 1, 0))
      return
    }
    void jumpReaderPage(Math.max(deps.readerSpread.pageTotal - 1, 0))
  }

  function changeReaderMode(nextMode: ReaderMode) {
    if (nextMode === deps.readerMode) return
    stopReaderAutoScroll()
    deps.setReaderMode(nextMode)
    deps.setReaderSettings((state) => ({
      ...state,
      readingMode: nextMode,
      scrollIntervalTime: normalizeReaderIntervalTime(state.scrollIntervalTime, nextMode),
    }))
    deps.setReaderSettingsOpen(false)
    deps.setReaderPageJumpOpen(false)
    if (nextMode === 'page') {
      void saveReaderProgress({ page_index: deps.pageIndex, scroll_top: 0, reading_mode: 'page' })
      return
    }
    deps.pendingReaderProgressRef.current = {
      page_index: deps.pageIndex,
      scroll_top: deps.readerScrollTop,
      reading_mode: 'scroll',
    }
    // R16(v20)：切模式后由 restoreReaderScrollTop / 自动写按当前索引与档位决定显隐。
    applyAutoReaderChrome()
    window.setTimeout(restoreReaderScrollTop, 0)
  }

  function changeReaderScrollIntervalTime(next: number) {
    deps.setReaderSettings((state) => ({ ...state, scrollIntervalTime: normalizeReaderIntervalTime(next, state.readingMode) }))
  }

  function changeReaderScrollIntervalPixel(next: number) {
    deps.setReaderSettings((state) => ({ ...state, scrollIntervalPixel: Math.max(1, Math.round(next) || DEFAULT_READER_SETTINGS.scrollIntervalPixel) }))
  }

  function changeReaderScrollDragStepPercent(next: number) {
    deps.setReaderSettings((state) => ({ ...state, scrollDragStepPercent: normalizeReaderScrollDragStepPercent(next) }))
  }

  function changeReaderPageFlipDuration(next: number) {
    deps.setReaderSettings((state) => ({ ...state, pageFlipDurationMs: normalizeReaderPageFlipDuration(next) }))
  }

  function changeReaderToolbarPosition(next: ReaderToolbarPosition) {
    deps.setReaderSettings((state) => ({ ...state, toolbarPosition: next === 'bottom' ? 'bottom' : 'top' }))
  }

  // R8：四个新设置的写入口，形状与 changeReaderToolbarPosition 一致（只做字段级更新）。
  function changeReaderPageLayout(next: ReaderPageLayout) {
    deps.setReaderSettings((state) => ({ ...state, pageLayout: normalizeReaderPageLayout(next) }))
  }

  function changeReaderReadingDirection(next: ReaderReadingDirection) {
    deps.setReaderSettings((state) => ({ ...state, readingDirection: normalizeReaderReadingDirection(next) }))
  }

  function changeReaderPageOffset(next: ReaderPageOffset) {
    deps.setReaderSettings((state) => ({ ...state, pageOffset: normalizeReaderPageOffset(next) }))
  }

  function changeReaderOrientationPolicy(next: ReaderOrientationPolicy) {
    deps.setReaderSettings((state) => ({ ...state, orientationPolicy: normalizeReaderOrientationPolicy(next) }))
  }

  /**
   * R4 懒探测入口：渲染层在 img onLoad 时上报 `naturalWidth/naturalHeight`。
   * 阈值判定完全交给 `classifyImage`（1.778 / 0.889 / 0.444 与 ComicReadScript 一致）。
   * 同一索引重复上报同一分类直接 return，**不触发 setState**（防重渲染抖动）。
   */
  function probeReaderImage(imageIndex: number, width: number, height: number) {
    if (!Number.isInteger(imageIndex) || imageIndex < 0) return
    const nextType = classifyImage(width, height)
    if (readerImgTypeRef.current.get(imageIndex) === nextType) return
    readerImgTypeRef.current.set(imageIndex, nextType)
    deps.setReaderImgTypes((previous) => resolveImgTypePatch(previous, imageIndex, nextType) ?? previous)
  }

  // R15：中缝间距档位（-1/0/1/2），非法值由归一化回落 0。
  function changeReaderGutterSpacingSteps(next: number) {
    deps.setReaderSettings((state) => ({
      ...state,
      gutterSpacingSteps: normalizeReaderGutterSpacingSteps(next),
    }))
  }

  // R16(v20)：顶栏自动隐藏档位。
  // 立即反映新档位：`0` → 立即隐藏（等价旧「关」）；`∞(-1)` → 立即常显（等价旧「开」）；
  // `1..5` → 不动当前值，交回自动路径（下一次写点按 `chromeVisibleForPage` 生效）。
  function changeReaderChromeHideAfterPages(next: number) {
    const hideAfter = normalizeChromeHideAfterPages(next)
    deps.setReaderSettings((state) => ({ ...state, chromeHideAfterPages: hideAfter }))
    clearReaderChromeAutoHideTimer()
    if (hideAfter === 0) deps.setReaderChromeVisible(false)
    if (hideAfter === CHROME_HIDE_PAGES_INFINITE) deps.setReaderChromeVisible(true)
  }

  // R13：两个开关的写入口（值域是布尔，不做归一化以外的加工）。
  function changeReaderTrimMargins(next: boolean) {
    deps.setReaderSettings((state) => ({ ...state, trimMargins: next === true }))
  }

  function changeReaderMergeSpread(next: boolean) {
    deps.setReaderSettings((state) => ({ ...state, mergeSpread: next === true }))
  }

  /**
   * R1：把方向策略下发到原生层，并按「回读值是否等于目标值」写回可见降级提示。
   * 动态 import 是刻意的：桌面/浏览器构建里没有原生命令，reject 必须落进降级路径而不是崩在模块加载期。
   */
  async function applyReaderOrientationPolicy(policy: ReaderOrientationPolicy): Promise<OrientationEvaluation> {
    const requested = normalizeReaderOrientationPolicy(policy)
    // 平台分流是显式判定（UA + Tauri 运行时存在性），不靠 reject 文案 includes。
    const platform = resolveOrientationPlatform(
      typeof navigator === 'undefined' ? '' : navigator.userAgent,
      typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window,
    )
    const requestSeq = ++orientationRequestSeqRef.current

    if (platform !== 'android') {
      // 桌面 Tauri / 浏览器：命令本就不该下发，静默（一条 debug），永不产出可见提示。
      // result 仅为占位——evaluate 的非 android 分支根本不读它。
      const skipped = evaluateOrientationResult({
        platform,
        policy: requested,
        result: { ok: false, error: 'orientation command is android-only' },
      })
      if (!orientationPlatformSkipLoggedRef.current) {
        orientationPlatformSkipLoggedRef.current = true
        console.debug('[reader-orientation] 非 Android 平台，跳过方向锁定', { platform, mode: requested })
      }
      if (requestSeq === orientationRequestSeqRef.current) deps.setReaderOrientationNotice(skipped.notice)
      return skipped
    }

    let result: OrientationInvokeResult
    try {
      const { invoke } = await import('@tauri-apps/api/core')
      const actual = await invoke<number>('set_reader_orientation', { mode: requested })
      result = { ok: true, actual: Number(actual) }
    } catch (error) {
      result = { ok: false, error: error instanceof Error ? error.message : String(error) }
    }

    const evaluation = evaluateOrientationResult({ platform, policy: requested, result })
    // 过期回包只返回不落 UI：否则连点会看到与当前档位不符的提示文案。
    if (requestSeq !== orientationRequestSeqRef.current) return evaluation
    deps.setReaderOrientationNotice(evaluation.notice)
    if (evaluation.notice) {
      // 只失败时 warn：{mode, actual} 是 PRD R1「降级可观测」的结构化日志取证点。
      console.warn('[reader-orientation]', result.ok
        ? { mode: requested, actual: result.actual }
        : { mode: requested, error: result.error })
    } else if (result.ok) {
      // follow 的回读值不参与判定，但仍留结构化日志供排查（ROM 实际回什么值）。
      console.debug('[reader-orientation]', { mode: requested, actual: result.actual })
    }
    return evaluation
  }

  function startReaderAutoScroll() {
    if (!deps.activeItem) return
    stopReaderAutoScroll()
    deps.setReaderSettingsOpen(false)
    const intervalTime = normalizeReaderIntervalTime(deps.readerSettings.scrollIntervalTime, deps.readerMode)
    if (deps.readerMode === 'page') {
      // PRD R5/R7：自动翻页每次前进 **1 个 pageList 项**（不是 1 张图），到最后一页停止。
      const lastPageIndex = readerSpreadRef.current.pageTotal - 1
      const startPage = readerSpreadRef.current.currentPage
      if (lastPageIndex <= 0 || startPage >= lastPageIndex) return
      // RVUX0003: auto-page starts from settings but stops from the page indicator.
      deps.setReaderPageJumpOpen(false)
      let turning = false
      deps.autoScrollingRef.current = true
      deps.setReaderAutoScrolling(true)
      deps.autoScrollIntervalRef.current = window.setInterval(() => {
        if (turning) return
        // pending 里存的是图索引，先折算成页索引再比较（两者不得混用，PRD R5/R7）
        const lastPageIndex = readerSpreadRef.current.pageTotal - 1
        const currentImgIndex = deps.pendingReaderProgressRef.current.reading_mode === 'page'
          ? deps.pendingReaderProgressRef.current.page_index
          : deps.pageIndex
        const currentPageIndex = currentPageFromImage(currentImgIndex, readerSpreadRef.current.imgToPage)
        if (currentPageIndex >= lastPageIndex) {
          stopReaderAutoScroll()
          return
        }
        const nextPageIndex = currentPageIndex + 1
        turning = true
        void jumpReaderPage(nextPageIndex).finally(() => {
          turning = false
          if (nextPageIndex >= lastPageIndex) stopReaderAutoScroll()
        })
      }, intervalTime)
      return
    }
    deps.autoScrollingRef.current = true
    deps.setReaderAutoScrolling(true)
    const animateMode = intervalTime <= 200 && deps.readerSettings.scrollIntervalPixel <= 20
    if (animateMode) {
      let lastTimestamp = 0
      let currentSpeed = 0
      const targetSpeed = deps.readerSettings.scrollIntervalPixel / Math.max(intervalTime, 1)
      const acceleration = 0.002
      const maxSpeed = targetSpeed * 1.2
      const step = (timestamp: number) => {
        if (!deps.autoScrollingRef.current) return
        if (!lastTimestamp) lastTimestamp = timestamp
        const deltaTime = timestamp - lastTimestamp
        lastTimestamp = timestamp
        const scroller = deps.scrollReaderRef.current
        if (!scroller) {
          stopReaderAutoScroll()
          return
        }
        const currentScrollTop = scroller.scrollTop
        const maxScrollTop = Math.max(scroller.scrollHeight - scroller.clientHeight, 0)
        if (currentScrollTop >= maxScrollTop) {
          stopReaderAutoScroll()
          return
        }
        currentSpeed = Math.min(currentSpeed + acceleration * deltaTime, maxSpeed)
        const nextScrollTop = clamp(currentScrollTop + currentSpeed * deltaTime, 0, maxScrollTop)
        scroller.scrollTop = nextScrollTop
        deps.setReaderScrollTop(nextScrollTop)
        deps.autoScrollFrameRef.current = window.requestAnimationFrame(step)
      }
      deps.autoScrollFrameRef.current = window.requestAnimationFrame(step)
      return
    }
    deps.autoScrollIntervalRef.current = window.setInterval(() => {
      const scroller = deps.scrollReaderRef.current
      if (!scroller) {
        stopReaderAutoScroll()
        return
      }
      const currentScrollTop = scroller.scrollTop
      const maxScrollTop = Math.max(scroller.scrollHeight - scroller.clientHeight, 0)
      const nextScrollTop = clamp(currentScrollTop + deps.readerSettings.scrollIntervalPixel, 0, maxScrollTop)
      scroller.scrollTop = nextScrollTop
      deps.setReaderScrollTop(nextScrollTop)
      if (nextScrollTop >= maxScrollTop) stopReaderAutoScroll()
    }, intervalTime)
  }

  function stopReaderAutoScroll() {
    deps.autoScrollingRef.current = false
    deps.setReaderAutoScrolling(false)
    if (deps.autoScrollFrameRef.current !== null) {
      window.cancelAnimationFrame(deps.autoScrollFrameRef.current)
      deps.autoScrollFrameRef.current = null
    }
    if (deps.autoScrollIntervalRef.current !== null) {
      window.clearInterval(deps.autoScrollIntervalRef.current)
      deps.autoScrollIntervalRef.current = null
    }
  }

  return {
    applyReaderOrientationPolicy,
    calculateReaderScrollHeight,
    changeReaderChromeHideAfterPages,
    changeReaderGutterSpacingSteps,
    changeReaderMergeSpread,
    changeReaderMode,
    changeReaderOrientationPolicy,
    changeReaderPageFlipDuration,
    changeReaderPageLayout,
    changeReaderPageOffset,
    changeReaderReadingDirection,
    changeReaderScrollDragStepPercent,
    changeReaderTrimMargins,
    changeReaderScrollIntervalPixel,
    changeReaderScrollIntervalTime,
    changeReaderToolbarPosition,
    clearReaderPageFlip,
    finishReaderFloatingControlDrag,
    handleReaderPageClick,
    handleReaderPageTouchEnd,
    handleReaderPageTouchStart,
    handleReaderScroll,
    handleScrollImageLoad,
    jumpReaderFirstPage,
    jumpReaderLastPage,
    jumpReaderPage,
    jumpReaderScrollByDrag,
    markReaderUserScroll,
    moveReaderFloatingControl,
    noteReaderChromeInteraction,
    probeReaderImage,
    requestReaderPageTurn,
    restoreReaderScrollTop,
    saveReaderProgress,
    clearScrollProgressTimer,
    scrollReaderToTop,
    setReaderToolbarVisible,
    showReaderChromeControls,
    stopReaderAutoScroll,
    toggleReaderAutoScroll,
  }
}

export function useMobileReaderRuntimeModel(appState: AppState, readerSpread: ReaderSpreadModel) {
  const {
    activeItem,
    backendUrl,
    deviceId,
    pageIndex,
    readerAutoScrolling,
    readerFloatingControlPosition,
    readerLoadedImages,
    readerMaxScrollTop,
    readerChromeVisible,
    readerMode,
    readerPageJumpOpen,
    readerPages,
    readerScrollTop,
    readerSettings,
    readerSettingsOpen,
    readerShelfSource,
    statusInfo,
    autoScrollFrameRef,
    autoScrollIntervalRef,
    autoScrollingRef,
    pageTouchStartRef,
    pageTouchSuppressClickRef,
    pendingReaderProgressRef,
    readerInitialRestorePendingRef,
    readerPageFlipActiveRef,
    readerPageFlipKeyRef,
    readerProgrammaticScrollRef,
    readerUserScrolledRef,
    scrollProgressTimerRef,
    scrollReaderRef,
    setConnection,
    setPageIndex,
    setProgressByKey,
    setReaderAutoScrolling,
    setReaderChromeVisible,
    setReaderFloatingControlPosition,
    setReaderImgTypes,
    setReaderLoadedImages,
    setReaderMaxScrollTop,
    setReaderMode,
    setReaderOrientationNotice,
    setReaderPageFlip,
    setReaderPageJumpOpen,
    setReaderScrollTop,
    setReaderSettings,
    setReaderSettingsOpen,
  } = appState

  const readerRuntime = useReaderRuntime({
    activeItem,
    backendUrl,
    deviceId,
    pageIndex,
    prefersReducedMotion,
    progressIdentity,
    readerAutoScrolling,
    readerFloatingControlPosition,
    readerLoadedImages,
    readerMaxScrollTop,
    readerChromeVisible,
    readerMode,
    readerPageJumpOpen,
    readerPages,
    readerScrollTop,
    readerSettings,
    readerSettingsOpen,
    readerShelfSource,
    readerSpread,
    statusInfo,
    autoScrollFrameRef,
    autoScrollIntervalRef,
    autoScrollingRef,
    pageTouchStartRef,
    pageTouchSuppressClickRef,
    pendingReaderProgressRef,
    readerInitialRestorePendingRef,
    readerPageFlipActiveRef,
    readerPageFlipKeyRef,
    readerProgrammaticScrollRef,
    readerUserScrolledRef,
    scrollProgressTimerRef,
    scrollReaderRef,
    setConnection,
    setPageIndex,
    setProgressByKey,
    setReaderAutoScrolling,
    setReaderChromeVisible,
    setReaderFloatingControlPosition,
    setReaderImgTypes,
    setReaderLoadedImages,
    setReaderMaxScrollTop,
    setReaderMode,
    setReaderOrientationNotice,
    setReaderPageFlip,
    setReaderPageJumpOpen,
    setReaderScrollTop,
    setReaderSettings,
    setReaderSettingsOpen,
  })

  // PRD R5：旋转导致布局切换（单→双）时必须终止进行中的折页动画，否则会留在半屏错帧。
  // 双页模式下动画本就被 shouldAnimate 关掉，故只需在离开 single 时清理。
  useEffect(() => {
    if (readerSpread.resolvedLayout === 'single') return
    readerRuntime.clearScrollProgressTimer()
    readerRuntime.stopReaderAutoScroll()
    readerRuntime.clearReaderPageFlip()
  }, [readerSpread.resolvedLayout])

  return readerRuntime
}
