import {
  ChevronFirst,
  ChevronLast,
  ChevronsLeft,
  ChevronsRight,
  LoaderCircle,
  Save,
  Settings,
  Trash2,
} from 'lucide-react'
import { useCallback, useEffect, useRef, useState, type CSSProperties, type Dispatch, type MouseEvent, type SetStateAction, type TouchEvent } from 'react'
import { ReaderPageTurnCanvas } from './ReaderPageTurnCanvas'
import { CustomIcon } from '../icons/CustomIcon'
import { readerNeighborTargets } from './ReaderFloatingControl'
import type { ReaderFit, ReaderItem, ReaderMode, ReaderPageFlipState } from './readerCore'
// Type-only import (erased at build): the spread view contract is owned by the state layer,
// so the renderer and the runtime share one definition instead of two drifting copies.
import type { ReaderSpreadModel } from './useReaderSpread'

type ReaderPageModeProps = {
  activeItem: ReaderItem
  deleteHardMode: boolean
  pageIndex: number
  /** R5/R6 spread view; absent means the legacy single-page path (bit-identical output). */
  readerSpread?: ReaderSpreadModel | null
  /** R4 懒探测：会渲染的图加载完成后上报自然尺寸；-1 填充槽与折页动画图不报。 */
  onReaderImageDimensions?: (imageIndex: number, width: number, height: number) => void
  /** R15 中缝间距档位（px，-12/0/12/24；负 = 重叠，0 = 与贴缝锚定现状逐像素一致）。 */
  readerGutterOffsetPx?: number
  /** R17 页码条展开后的章节导航（与顶栏同一个 openReaderNeighbor）。 */
  openReaderNeighbor?: (direction: number) => void
  /** R17 章节行中间的「返回上级」（与顶栏同一个 onBack）。 */
  onBack?: () => void
  /** R17：有上一章/下一章；缺省（undefined）不禁用，边界处按钮置 disabled。 */
  hasPrevChapter?: boolean
  hasNextChapter?: boolean
  readerAutoScrolling: boolean
  readerFit: ReaderFit
  readerMode: ReaderMode
  readerPageFlip: ReaderPageFlipState | null
  readerPageJumpOpen: boolean
  readerPages: string[]
  handleReaderPageClick: (event: MouseEvent<HTMLDivElement>) => void
  handleReaderPageTouchEnd: (event: TouchEvent<HTMLDivElement>) => void
  handleReaderPageTouchStart: (event: TouchEvent<HTMLDivElement>) => void
  jumpReaderFirstPage: () => void
  jumpReaderLastPage: () => void
  readerBookHandle: (handle: 'save' | 'remove' | 'del') => void
  saveReaderImageToGallery: (imageUrl: string, imagePageIndex: number) => void
  setReaderPageJumpOpen: Dispatch<SetStateAction<boolean>>
  showReaderChromeControls: () => void
  stopReaderAutoScroll: () => void
}

export function ReaderPageMode({
  activeItem,
  deleteHardMode,
  pageIndex,
  readerAutoScrolling,
  readerFit,
  readerMode,
  readerPageFlip,
  readerPageJumpOpen,
  readerPages,
  handleReaderPageClick,
  handleReaderPageTouchEnd,
  handleReaderPageTouchStart,
  jumpReaderFirstPage,
  jumpReaderLastPage,
  readerBookHandle,
  saveReaderImageToGallery,
  setReaderPageJumpOpen,
  showReaderChromeControls,
  stopReaderAutoScroll,
  readerSpread,
  onReaderImageDimensions,
  readerGutterOffsetPx,
  openReaderNeighbor,
  onBack,
  hasPrevChapter,
  hasNextChapter,
}: ReaderPageModeProps) {
  const [readerPageTurnCanvasReadyKey, setReaderPageTurnCanvasReadyKey] = useState(0)
  const markReaderPageTurnCanvasReady = useCallback((key: number) => {
    setReaderPageTurnCanvasReadyKey((current) => current === key ? current : key)
  }, [])
  const spread = readerSpread ?? null
  const isDoubleLayout = spread?.resolvedLayout === 'double'
  const pageList = spread?.pageList
  const pageDirection = spread?.direction
  const currentPage = spread?.currentPage ?? pageIndex
  const pageTotal = spread?.pageTotal ?? readerPages.length
  // R5: both layouts anchor the image through the page list; without the spread contract this
  // is the original `readerPages[pageIndex]` — the legacy single branch stays bit-identical.
  // Take the first non-negative index: filler slots (`-1`, e.g. a future offset=1 single layout
  // or a `[-1, 0]` entry) would otherwise read `readerPages[-1]` and blank the frame.
  const singleImageIndex = pageList?.[currentPage]?.find((index) => index >= 0) ?? pageIndex
  const pageImage = readerPages[singleImageIndex] || ''
  const activePageTurn = readerPageFlip && readerPageFlip.fromIndex === pageIndex ? readerPageFlip : null
  const activePageTurnCanvasReady = activePageTurn ? readerPageTurnCanvasReadyKey === activePageTurn.key : false
  // R6: the pair is mirrored into physical slots by the direction model.
  const slotIndexes = isDoubleLayout ? pageDirection?.doublePageSlots(pageList?.[currentPage] ?? null) : null

  // R15 中缝间距档位（px，可负）。仅双页分支消费；0 = 与 R13.1 现状逐像素一致。
  const gutterOffsetPx = readerGutterOffsetPx ?? 0
  const gutterOverlap = gutterOffsetPx < 0
  // R15 z 序：后翻页侧在上（ltr 右槽、rtl 左槽）；无方向模型时按 ltr 兜底。
  const nextSide = pageDirection?.nextSide ?? 'right'
  // R17：章节导航与顶栏共用同一份判定（readerNeighborTargets），禁止本地写方向三元式。
  const neighborTargets = readerNeighborTargets(pageDirection ?? null, '章')
  // R17 边界禁用：按 `step`（阅读方向的前/后，±1）判，而非物理槽位（rtl 下两者镜像）；
  // 只有显式 false 才禁用，undefined（字段未接线）保持可点，避免缺省把按钮全废。
  const leftNeighborDisabled = neighborTargets.left.step < 0 ? hasPrevChapter === false : hasNextChapter === false
  const rightNeighborDisabled = neighborTargets.right.step < 0 ? hasPrevChapter === false : hasNextChapter === false

  const longPressTimerRef = useRef<number | null>(null)
  const [isLongPressing, setIsLongPressing] = useState(false)

  useEffect(() => {
    return () => {
      if (longPressTimerRef.current === null) return
      window.clearTimeout(longPressTimerRef.current)
      longPressTimerRef.current = null
    }
  }, [])

  const handleImageTouchStart = useCallback((event: TouchEvent<HTMLImageElement>, imageSrc: string, imageIndex: number) => {
    handleReaderPageTouchStart(event)

    longPressTimerRef.current = window.setTimeout(() => {
      setIsLongPressing(true)
      if (imageSrc) {
        // Long-press saves the touched slot's own image (double layout has two per page).
        saveReaderImageToGallery(imageSrc, imageIndex)
      }
    }, 600)
  }, [handleReaderPageTouchStart, saveReaderImageToGallery])

  const handleImageTouchEnd = useCallback((event: TouchEvent<HTMLImageElement>) => {
    if (longPressTimerRef.current) {
      clearTimeout(longPressTimerRef.current)
      longPressTimerRef.current = null
    }

    if (isLongPressing) {
      setIsLongPressing(false)
      event.stopPropagation()
      return
    }

    handleReaderPageTouchEnd(event)
  }, [isLongPressing, handleReaderPageTouchEnd])

  const handleReaderPageCountClick = () => {
    if (readerMode === 'page' && readerAutoScrolling) {
      // RVUX0003: page-count tap expands the indicator and stops immersive auto-page.
      stopReaderAutoScroll()
      setReaderPageJumpOpen(true)
      return
    }
    setReaderPageJumpOpen((value) => !value)
  }

  const renderPageSlot = (slotIndex: number, slotKey: 'left' | 'right') => {
    const slotImage = slotIndex >= 0 ? readerPages[slotIndex] : ''
    // R15 重叠档：v<0 相向位移（左 +|v|/2、右 -|v|/2）→ 两盒相交 |v|，后翻页侧在上；
    // 分离档（v≥0）不加位移，由 sheet 的 columnGap 拉开两槽。
    const slotStyle: CSSProperties = { justifyItems: slotKey === 'left' ? 'end' : 'start' }
    if (gutterOverlap) {
      // v<0 相向位移（左 +|v|/2、右 -|v|/2）→ 两盒相交 |v|，右页压左页右缘白边；z 序后翻页侧在上。
      slotStyle.transform = `translateX(${(slotKey === 'left' ? -gutterOffsetPx : gutterOffsetPx) / 2}px)`
      slotStyle.zIndex = nextSide === slotKey ? 2 : 1
    }
    return (
      <div
        key={slotKey}
        className="reader-page-slot"
        // R13.1 贴缝锚定（physical slot）: the left slot hugs its RIGHT edge and the right slot
        // hugs its LEFT edge, so both images meet exactly at the sheet seam (中缝 152px → 0).
        // Inline on purpose — styles.css belongs to another owner. rtl semantics are already
        // decided by `doublePageSlots`; anchoring is purely physical.
        style={slotStyle}
      >
        {slotIndex < 0 ? (
          // R5: a filler slot is a tinted block — rendering an empty <img> would leave a broken
          // image box (and a stray alt/long-press target) in the layout.
          <div className="reader-page-slot-empty" aria-hidden="true" />
        ) : slotImage ? (
          <img
            className="reader-page-image"
            src={slotImage}
            alt={activeItem.title}
            onLoad={(event) => onReaderImageDimensions?.(slotIndex, event.currentTarget.naturalWidth, event.currentTarget.naturalHeight)}
            onTouchStart={(event) => handleImageTouchStart(event, slotImage, slotIndex)}
            onTouchEnd={handleImageTouchEnd}
          />
        ) : (
          <LoaderCircle className="spin" size={30} />
        )}
      </div>
    )
  }

  // R6: in double rtl the jump buttons swap places AND their icons are mirrored horizontally
  // (rv-web `PageReader` adds `is-mirrored` → `scaleX(-1)`); the action binding never changes
  // (首页 stays jumpReaderFirstPage + ChevronFirst). Single/ltr keep `mirrored=false`, so the
  // legacy branch renders exactly as before. The inline transform also makes the mirrored side
  // assertable in CDP (computed `matrix(-1, 0, 0, 1, 0, 0)` vs `none`).
  const mirroredPageEdge = isDoubleLayout && pageDirection?.firstPageSide === 'right'
  const firstPageIcon = <ChevronFirst size={16} style={mirroredPageEdge ? { transform: 'scaleX(-1)' } : undefined} />
  const lastPageIcon = <ChevronLast size={16} style={mirroredPageEdge ? { transform: 'scaleX(-1)' } : undefined} />
  const pageCountButton = (
    <button key="count" className="reader-page-count" onClick={handleReaderPageCountClick}>
      {currentPage + 1} / {pageTotal}
    </button>
  )
  const firstPageButton = (
    <button key="first" className="reader-page-edge" onClick={jumpReaderFirstPage} disabled={currentPage === 0} aria-label="首页">
      {firstPageIcon}
    </button>
  )
  const lastPageButton = (
    <button key="last" className="reader-page-edge" onClick={jumpReaderLastPage} disabled={currentPage >= pageTotal - 1} aria-label="末页">
      {lastPageIcon}
    </button>
  )
  // R6: only the double layout mirrors the jump buttons ("rtl 左末右首"); the single branch
  // keeps its original order so the legacy screenshots stay pixel-identical.
  const pageEdgeButtons = mirroredPageEdge
    ? [lastPageButton, pageCountButton, firstPageButton]
    : [firstPageButton, pageCountButton, lastPageButton]

  // R17：页码条指示器从 `.reader-page-frame` 内部**移到同级**（仍在 `.reader-stage` 内、frame 之后）。
  // 原因：frame 是 `overflow:hidden`（负责裁页面图，不能放开），指示器在其内时新增的章节行会被帧底裁掉
  // 12px；移到同级后由 stage 裁，rv-settings 用 `:has()` 只放开 stage → 章节行完整可见，
  // 而 count / pages 行的 y 逐值不变（frame 与 stage 同框，absolute bottom:14 的参照不变）。
  return (
    <>
      <div
        className="reader-page-frame"
        onClick={handleReaderPageClick}
        onTouchStart={handleReaderPageTouchStart}
        onTouchEnd={handleReaderPageTouchEnd}
      >
        {isDoubleLayout ? (
          // R5/R6: two physical slots; no page-turn canvas in double layout (the animation gate
          // lives in the runtime, so `activePageTurn` is simply not rendered here).
          <div
            className="reader-page-sheet"
            // R15 分离档：columnGap = v 拉开两槽（中缝 = v，背景透出）；重叠档 gap 归零、改用位移。
            style={{ columnGap: gutterOverlap ? 0 : gutterOffsetPx }}
          >
            {renderPageSlot(slotIndexes?.leftIdx ?? -1, 'left')}
            {renderPageSlot(slotIndexes?.rightIdx ?? -1, 'right')}
          </div>
        ) : pageImage ? (
          <>
            <img 
              className={`reader-page-image ${activePageTurn ? `reader-page-turn-source ${activePageTurnCanvasReady ? 'reader-page-turn-source-hidden' : ''}` : ''}`} 
              src={pageImage} 
              alt={activeItem.title}
              onLoad={(event) => onReaderImageDimensions?.(singleImageIndex, event.currentTarget.naturalWidth, event.currentTarget.naturalHeight)}
              onTouchStart={(event) => handleImageTouchStart(event, pageImage, singleImageIndex)}
              onTouchEnd={handleImageTouchEnd}
            />
            {activePageTurn && <img className="reader-page-image reader-page-turn-bottom" src={activePageTurn.toSrc} alt="" aria-hidden="true" />}
            {activePageTurn && <ReaderPageTurnCanvas key={activePageTurn.key} onFirstFrame={markReaderPageTurnCanvasReady} pageTurn={activePageTurn} readerFit={readerFit} />}
          </>
        ) : <LoaderCircle className="spin" size={30} />}
      </div>
      {/* R17：指示器现在是 frame 的**同级**（不再是 frame 的子节点），见上方注释。 */}
      {pageTotal > 0 && (
        <div className={`reader-page-indicator ${readerPageJumpOpen ? 'expanded' : ''}`} onClick={(event) => event.stopPropagation()}>
          {readerPageJumpOpen ? (
            <>
              <div className="reader-page-indicator-row reader-page-indicator-actions">
                <button className="handle-btn handle-saveBtn" onClick={() => readerBookHandle('save')} aria-label="保留">
                  <Save size={16} />
                </button>
                <button className="reader-page-settings" onClick={showReaderChromeControls} aria-label="显示阅读工具栏">
                  <Settings size={16} />
                </button>
                <button className={`handle-btn ${deleteHardMode ? 'handle-delBtn' : 'handle-removeBtn'}`} onClick={() => readerBookHandle(deleteHardMode ? 'del' : 'remove')} aria-label={deleteHardMode ? '彻底删除' : '移至回收'}>
                  <Trash2 size={16} />
                </button>
              </div>
              <div className="reader-page-indicator-row reader-page-indicator-pages">
                {pageEdgeButtons}
              </div>
              {/* R17：章节导航行。扁平风（同排 page-edge 同款底/边/尺寸），红/蓝只染图标色；
                  动作与文案随 sideActions（rtl 镜像），箭头按物理槽固定（与顶栏同规则）。 */}
              <div className="reader-page-indicator-row reader-page-indicator-chapters">
                <button
                  key="chapter-left"
                  className={`reader-chapter-nav ${neighborTargets.left.step > 0 ? 'is-next' : 'is-prev'}`}
                  onClick={() => openReaderNeighbor?.(neighborTargets.left.step)}
                  aria-label={neighborTargets.left.label}
                  disabled={leftNeighborDisabled}
                >
                  <ChevronsLeft size={14} />
                </button>
                {/* R17：中间「返回上级」，无配色（走同排默认玻璃底），尺寸由章节行 button 规则统一。 */}
                <button
                  key="chapter-back"
                  className="reader-chapter-back"
                  onClick={() => onBack?.()}
                  aria-label="返回上级"
                >
                  <CustomIcon name="refundBack" size={14} />
                </button>
                <button
                  key="chapter-right"
                  className={`reader-chapter-nav ${neighborTargets.right.step > 0 ? 'is-next' : 'is-prev'}`}
                  onClick={() => openReaderNeighbor?.(neighborTargets.right.step)}
                  aria-label={neighborTargets.right.label}
                  disabled={rightNeighborDisabled}
                >
                  <ChevronsRight size={14} />
                </button>
              </div>
            </>
          ) : (
            pageCountButton
          )}
        </div>
      )}
    </>
  )
}
