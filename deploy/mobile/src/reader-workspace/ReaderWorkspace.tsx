import { ChevronsLeft, ChevronsRight, Settings } from 'lucide-react'
import { CustomIcon } from '../icons/CustomIcon'
import { useCallback, useEffect, useRef, useState, type Dispatch, type MouseEvent, type RefObject, type SetStateAction, type TouchEvent } from 'react'
import { appLog, viewportSnapshot } from '../app-shell/appLog'
import { ReaderFloatingControl, readerNeighborTargets } from './ReaderFloatingControl'
import { ReaderPageMode } from './ReaderPageMode'
import type { ReaderSpreadModel } from './useReaderSpread'
import { ReaderSettingsPanel } from './ReaderSettingsPanel'
import type {
  ReaderFit,
  ReaderFloatingControlPosition,
  ReaderIntervalTimeBounds,
  ReaderItem,
  ReaderMode,
  ReaderOrientationPolicy,
  ReaderPageFlipState,
  ReaderPageLayout,
  ReaderPageOffset,
  ReaderReadingDirection,
  ReaderSettings,
  ReaderToolbarPosition,
} from './readerCore'
import type { ReadingDirectionModel } from './readingDirection'

export type ReaderWorkspaceProps = {
  activeItem: ReaderItem
  activeProgress: string
  pageIndex: number
  readerAutoScrolling: boolean
  readerChromeVisible: boolean
  readerFit: ReaderFit
  readerMaxScrollTop: number
  readerMode: ReaderMode
  readerPageJumpOpen: boolean
  readerPageFlip: ReaderPageFlipState | null
  readerPages: string[]
  /**
   * R5/R6 spread view from the state layer. Optional so the existing wiring keeps compiling
   * until `useReaderSpread` passes it; absent = legacy single-page rendering.
   */
  readerSpread?: ReaderSpreadModel | null
  /** R4 懒探测：渲染层把会显示的图的自然尺寸上报给 runtime（可选，rv-settings 补值后生效）。 */
  onReaderImageDimensions?: (imageIndex: number, width: number, height: number) => void
  /** R15 中缝间距档位（px，-12/0/12/24；负 = 重叠，0 = 现状）。由 rv-settings 传 gutterSpacingSteps × 12。 */
  readerGutterOffsetPx?: number
  /** R15 面板滑杆：中缝间距档位（可选，未接线前面板不落值）。 */
  changeReaderGutterSpacingSteps?: (steps: number) => void
  /** R16(v20) 面板滑杆：顶栏自动隐藏档位（-1=∞ / 0..5，可选，未接线前面板不落值）。 */
  changeReaderChromeHideAfterPages?: (steps: number) => void
  readerScrollRenderNonce: number
  readerScrollTop: number
  readerSettings: ReaderSettings
  readerSettingsOpen: boolean
  readerIntervalTimeBounds: ReaderIntervalTimeBounds
  readerPageFlipDurationBounds: ReaderIntervalTimeBounds
  readerFloatingControlPosition: ReaderFloatingControlPosition
  readerToolbarVisible: boolean
  /** R16 兜底：常隐模式下进入阅读器时收起顶栏（runtime 的手动入口；false 不加自动收起定时器）。 */
  setReaderToolbarVisible?: (visible: boolean) => void
  /** R16 交互重置：点顶栏/设置面板任意处重置 3s 自动收起窗口（可选）。
   *  唯一 prop 名；右值接 runtime 的 `noteReaderChromeInteraction`（面板侧同名 prop 由面板自己绑）。 */
  onReaderChromeInteraction?: () => void
  /** 设置面板的图标互斥组/纯图标开关不再常驻文字，档位说明改由全局 toast 承担（RVUX004）。 */
  showReaderSettingsToast?: (text: string) => void
  /** R17：有上一章/下一章（页码条章节导航的边界禁用）；缺省不禁用。 */
  hasPrevChapter?: boolean
  hasNextChapter?: boolean
  readerOrientationNotice: string | null
  scrollReaderRef: RefObject<HTMLDivElement | null>
  applyReaderOrientationPolicy: (policy: ReaderOrientationPolicy) => void
  changeReaderMode: (mode: ReaderMode) => void
  changeReaderOrientationPolicy: (policy: ReaderOrientationPolicy) => void
  changeReaderPageFlipDuration: (value: number) => void
  changeReaderPageLayout: (layout: ReaderPageLayout) => void
  changeReaderPageOffset: (offset: ReaderPageOffset) => void
  changeReaderReadingDirection: (direction: ReaderReadingDirection) => void
  /** R13.2 面板开关：裁剪页内留白（可选，未接线前面板开关不落值）。 */
  changeReaderTrimMargins?: (value: boolean) => void
  /** R13.3 面板开关：跨页自动合并（可选，同上）。 */
  changeReaderMergeSpread?: (value: boolean) => void
  changeReaderScrollDragStepPercent: (value: number) => void
  changeReaderScrollIntervalPixel: (value: number) => void
  changeReaderScrollIntervalTime: (value: number) => void
  changeReaderToolbarPosition: (position: ReaderToolbarPosition) => void
  handleReaderPageClick: (event: MouseEvent<HTMLDivElement>) => void
  handleReaderPageTouchEnd: (event: TouchEvent<HTMLDivElement>) => void
  handleReaderPageTouchStart: (event: TouchEvent<HTMLDivElement>) => void
  handleReaderScroll: () => void
  handleScrollImageLoad: () => void
  jumpReaderFirstPage: () => void
  jumpReaderLastPage: () => void
  jumpReaderPage: (page: number) => void
  jumpReaderScrollByDrag: (dragRatio: number) => void
  markReaderUserScroll: () => void
  moveReaderFloatingControl: (position: ReaderFloatingControlPosition) => void
  onBack: () => void
  openReaderNeighbor: (direction: number) => void
  readerBookHandle: (handle: 'save' | 'remove' | 'del') => void
  saveReaderImageToGallery: (imageUrl: string, imagePageIndex: number) => void
  scrollReaderToTop: () => void
  showReaderChromeControls: () => void
  finishReaderFloatingControlDrag: (position: ReaderFloatingControlPosition) => void
  deleteHardMode: boolean
  setReaderFit: Dispatch<SetStateAction<ReaderFit>>
  setReaderPageJumpOpen: Dispatch<SetStateAction<boolean>>
  setReaderSettingsOpen: Dispatch<SetStateAction<boolean>>
  stopReaderAutoScroll: () => void
  toggleReaderAutoScroll: () => void
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max)
}

type ReaderTopbarProps = {
  bookTitle: string
  chapterTitle: string
  bookSource: string | null
  /** R6 增补：方向模型，null 退回「左上一章 / 右下一章」旧行为。 */
  direction: ReadingDirectionModel | null
  /** R16 交互重置：点顶栏任意处（capture，stopPropagation 拦不住）重置 3s 自动收起窗口。 */
  onReaderChromeInteraction?: () => void
  onBack: () => void
  openReaderNeighbor: (direction: number) => void
  setReaderSettingsOpen: Dispatch<SetStateAction<boolean>>
}

function ReaderTopbar({
  bookTitle,
  chapterTitle,
  bookSource,
  direction,
  onReaderChromeInteraction,
  onBack,
  openReaderNeighbor,
  setReaderSettingsOpen,
}: ReaderTopbarProps) {
  // R6 增补：槽位→邻书目标；rtl 时动作与文案一起镜像，箭头跟随物理槽位。
  const neighbors = readerNeighborTargets(direction, '章')
  return (
    <div
      className="reader-topbar"
      // R16：capture 阶段上报交互——常隐模式下点顶栏按钮/齿轮/返回时重置计时，
      // 不会「手刚按上去就到点收起」。只挂顶栏容器，不挂整页（点画面翻页不重置）。
      onPointerDownCapture={() => onReaderChromeInteraction?.()}
    >
      <div className="reader-top-group reader-top-group-left">
        <button className="reader-icon" onClick={onBack} aria-label="返回">
          <CustomIcon name="refundBack" size={19} />
        </button>
        <button className="reader-icon" onClick={() => openReaderNeighbor(neighbors.left.step)} aria-label={neighbors.left.label}>
          <ChevronsLeft size={18} />
        </button>
      </div>
      <div className="reader-top-title">
        {bookSource && <p className="reader-book-source">{bookSource}</p>}
        <strong>{bookTitle}</strong>
        {chapterTitle && <span>{chapterTitle}</span>}
      </div>
      <div className="reader-top-group reader-top-group-right">
        <button className="reader-icon" onClick={() => openReaderNeighbor(neighbors.right.step)} aria-label={neighbors.right.label}>
          <ChevronsRight size={18} />
        </button>
        <button className="reader-icon" onClick={() => setReaderSettingsOpen((value) => !value)} aria-label="阅读设置">
          <Settings size={18} />
        </button>
      </div>
    </div>
  )
}

type ReaderLayoutNoticeProps = {
  notice: string | null
}

/** R5: one-shot visible hint when the spread layout falls back (visible, never a bare log). */
function ReaderLayoutNotice({ notice }: ReaderLayoutNoticeProps) {
  const [dismissed, setDismissed] = useState(false)

  // A changed notice re-arms the hint; the same text is shown only once, so repeatedly
  // rotating in and out of "explicit double + portrait" does not re-nag.
  useEffect(() => {
    setDismissed(false)
  }, [notice])

  useEffect(() => {
    if (!notice) return
    const timer = window.setTimeout(() => setDismissed(true), 3500)
    return () => window.clearTimeout(timer)
  }, [notice])

  if (!notice || dismissed) return null
  return (
    <div className="reader-layout-notice" role="status" onClick={() => setDismissed(true)}>
      {notice}
    </div>
  )
}

export function ReaderWorkspace({
  activeItem,
  activeProgress,
  pageIndex,
  readerAutoScrolling,
  readerChromeVisible,
  readerFit,
  readerMaxScrollTop,
  readerMode,
  readerPageJumpOpen,
  readerPageFlip,
  readerPages,
  readerSpread,
  onReaderImageDimensions,
  readerGutterOffsetPx,
  changeReaderGutterSpacingSteps,
  changeReaderChromeHideAfterPages,
  readerScrollRenderNonce,
  readerScrollTop,
  readerSettings,
  readerSettingsOpen,
  readerIntervalTimeBounds,
  readerPageFlipDurationBounds,
  readerFloatingControlPosition,
  readerToolbarVisible,
  setReaderToolbarVisible,
  onReaderChromeInteraction,
  showReaderSettingsToast,
  hasPrevChapter,
  hasNextChapter,
  readerOrientationNotice,
  scrollReaderRef,
  applyReaderOrientationPolicy,
  changeReaderMode,
  changeReaderOrientationPolicy,
  changeReaderPageFlipDuration,
  changeReaderPageLayout,
  changeReaderPageOffset,
  changeReaderReadingDirection,
  changeReaderTrimMargins,
  changeReaderMergeSpread,
  changeReaderScrollDragStepPercent,
  changeReaderScrollIntervalPixel,
  changeReaderScrollIntervalTime,
  changeReaderToolbarPosition,
  handleReaderPageClick,
  handleReaderPageTouchEnd,
  handleReaderPageTouchStart,
  handleReaderScroll,
  handleScrollImageLoad,
  jumpReaderFirstPage,
  jumpReaderLastPage,
  jumpReaderScrollByDrag,
  markReaderUserScroll,
  moveReaderFloatingControl,
  onBack,
  openReaderNeighbor,
  readerBookHandle,
  saveReaderImageToGallery,
  scrollReaderToTop,
  showReaderChromeControls,
  finishReaderFloatingControlDrag,
  deleteHardMode,
  setReaderPageJumpOpen,
  setReaderSettingsOpen,
  stopReaderAutoScroll,
  toggleReaderAutoScroll,
}: ReaderWorkspaceProps) {
  const scrollLongPressTimerRef = useRef<number | null>(null)
  const scrollLongPressStartRef = useRef<{ x: number; y: number } | null>(null)
  const scrollLongPressHandledRef = useRef(false)

  // R1：方向策略接线。apply 用 ref 保存，避免 effect 依赖漂移导致监听反复重挂。
  const applyReaderOrientationRef = useRef(applyReaderOrientationPolicy)
  applyReaderOrientationRef.current = applyReaderOrientationPolicy
  const orientationPolicyRef = useRef(readerSettings.orientationPolicy)
  orientationPolicyRef.current = readerSettings.orientationPolicy

  useEffect(() => {
    // 进入阅读视图（挂载）与每次改档都下发一次；回读不符时由 runtime 写 readerOrientationNotice。
    void applyReaderOrientationRef.current(readerSettings.orientationPolicy)
  }, [readerSettings.orientationPolicy])

  // R16 兜底：所有进入阅读器的路径（详情/继续阅读/换章）在「常隐」模式下都必须把顶栏收起。
  // `chromeVisible` 是跨视图持久状态，上次的 true 会原样带进来，只靠 runtime 的自动写门禁兜不住。
  // setter 来自 runtime、**每次渲染都是新引用**：放进 deps 会让 effect 每帧重跑，把「齿轮唤出」
  // 的 3s 窗口瞬间压掉（真机回归）。与 R1 的 apply 同样用 ref 固定函数，deps 只留真正会变的标量；
  // 切页不改 activeItem，所以唤出状态下切页不会被收起（切章允许收起）。
  const setToolbarVisibleRef = useRef(setReaderToolbarVisible)
  setToolbarVisibleRef.current = setReaderToolbarVisible
  useEffect(() => {
    // R16(v20) 兜底：0 档（进入即隐藏）才需要兜底；∞(-1) 与 1..5 由自动路径按页数决定，
    // 渲染层不干预。依赖只取档位与当前章节，避免其它设置变化反复收起顶栏（影响用户主动唤出）。
    if (readerSettings.chromeHideAfterPages === 0) setToolbarVisibleRef.current?.(false)
  }, [readerSettings.chromeHideAfterPages, activeItem.id, activeItem.ep])

  useEffect(() => {
    // 恢复 follow 必须挂两处（卸载 cleanup + 切后台），缺一会在「阅读中切后台→最近任务回来」残留锁定。
    const restoreFollow = () => {
      void applyReaderOrientationRef.current('follow')
    }
    const handleVisibilityChange = () => {
      if (document.hidden) {
        restoreFollow()
        return
      }
      // 回到前台重新下发用户选择的策略：否则锁定在后台被系统清掉后不会自愈。
      void applyReaderOrientationRef.current(orientationPolicyRef.current)
    }
    document.addEventListener('visibilitychange', handleVisibilityChange)
    return () => {
      document.removeEventListener('visibilitychange', handleVisibilityChange)
      restoreFollow()
    }
  }, [])

  // 取证：进阅读器这一帧的现场（页面数/模式/方向策略/视口与安全区）。
  // 闪退时用户拿不到 devtools，这条是唯一能说明「崩在哪一帧」的线索。
  useEffect(() => {
    appLog.breadcrumb('reader-open', {
      book: activeItem.book,
      ep: activeItem.ep,
      pages: readerPages.length,
      mode: readerMode,
      policy: readerSettings.orientationPolicy,
      viewport: viewportSnapshot(),
    })
  }, [activeItem.id, activeItem.ep])

  const readerTopbarBookTitle = activeItem.book || activeItem.title
  const readerTopbarChapterTitle = activeItem.ep && activeItem.ep !== activeItem.book ? activeItem.ep : ''
  const readerTopbarBookSource = readerTopbarChapterTitle ? null : activeItem.meta?.source || null
  const toolbarPosition = readerSettings.toolbarPosition === 'bottom' ? 'bottom' : 'top'
  const topbar = readerToolbarVisible ? (
    <ReaderTopbar
      bookTitle={readerTopbarBookTitle}
      chapterTitle={readerTopbarChapterTitle}
      bookSource={readerTopbarBookSource}
      direction={readerSpread?.direction ?? null}
      onReaderChromeInteraction={onReaderChromeInteraction}
      onBack={onBack}
      openReaderNeighbor={openReaderNeighbor}
      setReaderSettingsOpen={setReaderSettingsOpen}
    />
  ) : null
  const settingsPanel = readerSettingsOpen && readerToolbarVisible ? (
    <ReaderSettingsPanel
      readerAutoScrolling={readerAutoScrolling}
      readerIntervalTimeBounds={readerIntervalTimeBounds}
      readerMode={readerMode}
      readerPageFlipDurationBounds={readerPageFlipDurationBounds}
      readerSettings={readerSettings}
      readerOrientationNotice={readerOrientationNotice}
      changeReaderMode={changeReaderMode}
      changeReaderOrientationPolicy={changeReaderOrientationPolicy}
      changeReaderPageFlipDuration={changeReaderPageFlipDuration}
      changeReaderPageLayout={changeReaderPageLayout}
      changeReaderPageOffset={changeReaderPageOffset}
      changeReaderReadingDirection={changeReaderReadingDirection}
      changeReaderScrollDragStepPercent={changeReaderScrollDragStepPercent}
      changeReaderScrollIntervalPixel={changeReaderScrollIntervalPixel}
      changeReaderScrollIntervalTime={changeReaderScrollIntervalTime}
      changeReaderToolbarPosition={changeReaderToolbarPosition}
      changeReaderTrimMargins={changeReaderTrimMargins}
      changeReaderMergeSpread={changeReaderMergeSpread}
      changeReaderGutterSpacingSteps={changeReaderGutterSpacingSteps}
      changeReaderChromeHideAfterPages={changeReaderChromeHideAfterPages}
      // R16：面板根容器自己绑了 capture（ReaderSettingsPanel 内），这里只传同一个回调，
      // 不再用包装层（避免双绑、也不引入可能改变 `.reader` grid 行距的额外盒子）。
      onReaderChromeInteraction={onReaderChromeInteraction}
      // 图标互斥组/纯图标播放键去掉常驻文字后，档位说明走全局 toast（RVUX004）。
      showReaderSettingsToast={showReaderSettingsToast}
      toggleReaderAutoScroll={toggleReaderAutoScroll}
    />
  ) : null

  const clearScrollLongPressTimer = useCallback(() => {
    if (scrollLongPressTimerRef.current === null) return
    window.clearTimeout(scrollLongPressTimerRef.current)
    scrollLongPressTimerRef.current = null
  }, [])

  useEffect(() => clearScrollLongPressTimer, [clearScrollLongPressTimer])

  const handleScrollImageTouchStart = useCallback((event: TouchEvent<HTMLImageElement>, page: string, imagePageIndex: number) => {
    const touch = event.touches[0]
    if (!touch) return
    scrollLongPressHandledRef.current = false
    scrollLongPressStartRef.current = { x: touch.clientX, y: touch.clientY }
    clearScrollLongPressTimer()
    scrollLongPressTimerRef.current = window.setTimeout(() => {
      scrollLongPressTimerRef.current = null
      scrollLongPressHandledRef.current = true
      saveReaderImageToGallery(page, imagePageIndex)
    }, 600)
  }, [clearScrollLongPressTimer, saveReaderImageToGallery])

  const handleScrollImageTouchMove = useCallback((event: TouchEvent<HTMLImageElement>) => {
    const start = scrollLongPressStartRef.current
    const touch = event.touches[0]
    if (!start || !touch) return
    const moved = Math.abs(touch.clientX - start.x) > 10 || Math.abs(touch.clientY - start.y) > 10
    if (moved) clearScrollLongPressTimer()
  }, [clearScrollLongPressTimer])

  const handleScrollImageTouchEnd = useCallback((event: TouchEvent<HTMLImageElement>) => {
    clearScrollLongPressTimer()
    scrollLongPressStartRef.current = null
    if (!scrollLongPressHandledRef.current) return
    event.stopPropagation()
  }, [clearScrollLongPressTimer])

  const handleScrollImageClick = useCallback((event: MouseEvent<HTMLImageElement>) => {
    if (!scrollLongPressHandledRef.current) return
    scrollLongPressHandledRef.current = false
    event.preventDefault()
    event.stopPropagation()
  }, [])

  return (
    <section className={`reader mode-${readerMode} fit-${readerFit} toolbar-${toolbarPosition} ${readerChromeVisible ? 'chrome-on' : 'chrome-off'}`}>
      {toolbarPosition === 'top' && topbar}
      {settingsPanel}

      <div className="reader-stage">
        {/* R5: spread fallback hint (e.g. 屏幕宽度不足，已用单页显示) — visible, non-blocking. */}
        {readerMode === 'page' && <ReaderLayoutNotice notice={readerSpread?.layoutNotice ?? null} />}
        {readerMode === 'page' ? (
          <ReaderPageMode
            activeItem={activeItem}
            deleteHardMode={deleteHardMode}
            pageIndex={pageIndex}
            readerAutoScrolling={readerAutoScrolling}
            readerFit={readerFit}
            readerMode={readerMode}
            readerPageFlip={readerPageFlip}
            readerPageJumpOpen={readerPageJumpOpen}
            readerPages={readerPages}
            readerSpread={readerSpread}
            onReaderImageDimensions={onReaderImageDimensions}
            readerGutterOffsetPx={readerGutterOffsetPx}
            openReaderNeighbor={openReaderNeighbor}
            onBack={onBack}
            hasPrevChapter={hasPrevChapter}
            hasNextChapter={hasNextChapter}
            handleReaderPageClick={handleReaderPageClick}
            handleReaderPageTouchEnd={handleReaderPageTouchEnd}
            handleReaderPageTouchStart={handleReaderPageTouchStart}
            jumpReaderFirstPage={jumpReaderFirstPage}
            jumpReaderLastPage={jumpReaderLastPage}
            readerBookHandle={readerBookHandle}
            saveReaderImageToGallery={saveReaderImageToGallery}
            setReaderPageJumpOpen={setReaderPageJumpOpen}
            showReaderChromeControls={showReaderChromeControls}
            stopReaderAutoScroll={stopReaderAutoScroll}
          />
        ) : (
          <div
            key={readerScrollRenderNonce}
            ref={scrollReaderRef}
            className="reader-scroll-surface"
            onPointerDown={markReaderUserScroll}
            onTouchStart={markReaderUserScroll}
            onWheel={markReaderUserScroll}
            onClick={showReaderChromeControls}
            onScroll={handleReaderScroll}
          >
            {readerPages.map((page, index) => (
              <img
                key={page}
                src={page}
                alt={`${activeItem.title} ${index + 1}`}
                loading="lazy"
                onLoad={handleScrollImageLoad}
                onClick={handleScrollImageClick}
                onTouchStart={(event) => handleScrollImageTouchStart(event, page, index)}
                onTouchMove={handleScrollImageTouchMove}
                onTouchEnd={handleScrollImageTouchEnd}
                onTouchCancel={handleScrollImageTouchEnd}
              />
            ))}
          </div>
        )}
      </div>

      {readerMode === 'scroll' && readerMaxScrollTop > 0 && (
        <div className="reader-scroll-progress" aria-hidden="true">
          <div style={{ height: `${clamp((readerScrollTop / readerMaxScrollTop) * 100, 0, 100)}%` }} />
        </div>
      )}

      {readerMode === 'scroll' && (
        <ReaderFloatingControl
          activeProgress={activeProgress}
          deleteHardMode={deleteHardMode}
          direction={readerSpread?.direction ?? null}
          readerAutoScrolling={readerAutoScrolling}
          readerFloatingControlPosition={readerFloatingControlPosition}
          finishReaderFloatingControlDrag={finishReaderFloatingControlDrag}
          jumpReaderScrollByDrag={jumpReaderScrollByDrag}
          moveReaderFloatingControl={moveReaderFloatingControl}
          onBack={onBack}
          openReaderNeighbor={openReaderNeighbor}
          readerBookHandle={readerBookHandle}
          scrollReaderToTop={scrollReaderToTop}
          showReaderChromeControls={showReaderChromeControls}
          stopReaderAutoScroll={stopReaderAutoScroll}
        />
      )}

      {toolbarPosition === 'bottom' && topbar}
    </section>
  )
}
