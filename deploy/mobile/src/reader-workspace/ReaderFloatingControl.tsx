import { ChevronsLeft, ChevronsRight, Move, Save, Settings, Trash2 } from 'lucide-react'
import { useEffect, useRef, useState, type PointerEvent } from 'react'
import { CustomIcon } from '../icons/CustomIcon'
import type { ReaderFloatingControlPosition } from './readerCore'
import type { PageSlotAction, ReadingDirectionModel } from './readingDirection'

type ReaderFloatingControlProps = {
  activeProgress: string
  deleteHardMode: boolean
  /** R6 增补：方向模型，决定两个物理槽位各承载「上一本/下一本」；null 退回旧行为。 */
  direction?: ReadingDirectionModel | null
  readerAutoScrolling: boolean
  readerFloatingControlPosition: ReaderFloatingControlPosition
  finishReaderFloatingControlDrag: (position: ReaderFloatingControlPosition) => void
  jumpReaderScrollByDrag: (dragRatio: number) => void
  moveReaderFloatingControl: (position: ReaderFloatingControlPosition) => void
  onBack: () => void
  openReaderNeighbor: (direction: number) => void
  readerBookHandle: (handle: 'save' | 'remove' | 'del') => void
  scrollReaderToTop: () => void
  showReaderChromeControls: () => void
  stopReaderAutoScroll: () => void
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max)
}

/**
 * R6 增补：把方向模型折算成两个物理槽位的邻书目标。
 *
 * 箭头永远跟随物理槽位（左槽 ChevronsLeft / 右槽 ChevronsRight），**动作与文案一起**跟随
 * 方向模型：rtl 下左槽的动作是「下一章」，文案必须同时变成「下一章」——rv-web 注释明确防过
 * 「只换动作不换文案」。`direction` 为 null 时退回旧行为（左 = 上一 / 右 = 下一）。
 *
 * 判定只写一份：顶栏与滚动模式悬浮导航共用（模块放在这里是为了让 import 边保持单向
 * ReaderWorkspace → ReaderFloatingControl）。
 */
export function readerNeighborTargets(
  direction: ReadingDirectionModel | null | undefined,
  noun: string,
): { left: { step: -1 | 1; label: string }; right: { step: -1 | 1; label: string } } {
  const actions = direction ? direction.sideActions() : { left: 'prev' as const, right: 'next' as const }
  const target = (action: PageSlotAction) => ({
    step: (action === 'prev' ? -1 : 1) as -1 | 1,
    label: `${action === 'prev' ? '上一' : '下一'}${noun}`,
  })
  return { left: target(actions.left), right: target(actions.right) }
}

export function ReaderFloatingControl({
  activeProgress,
  deleteHardMode,
  direction,
  readerAutoScrolling,
  readerFloatingControlPosition,
  finishReaderFloatingControlDrag,
  jumpReaderScrollByDrag,
  moveReaderFloatingControl,
  onBack,
  openReaderNeighbor,
  readerBookHandle,
  scrollReaderToTop,
  showReaderChromeControls,
  stopReaderAutoScroll,
}: ReaderFloatingControlProps) {
  const [floatingMenuOpen, setFloatingMenuOpen] = useState(false)
  const floatingPointerRef = useRef({
    active: false,
    startX: 0,
    startY: 0,
    startPosition: readerFloatingControlPosition,
    moved: false,
  })
  const moveDragRef = useRef<{ pointerId: number; startX: number; startY: number; startPosition: ReaderFloatingControlPosition } | null>(null)

  useEffect(() => {
    setFloatingMenuOpen(false)
  }, [readerAutoScrolling])

  const handleFloatingPointerDown = (event: PointerEvent<HTMLButtonElement>) => {
    if (event.pointerType === 'mouse' && event.button !== 0) return
    event.preventDefault()
    event.currentTarget.setPointerCapture(event.pointerId)
    floatingPointerRef.current = {
      active: true,
      startX: event.clientX,
      startY: event.clientY,
      startPosition: readerFloatingControlPosition,
      moved: false,
    }
  }

  const handleFloatingPointerMove = (event: PointerEvent<HTMLButtonElement>) => {
    if (!floatingPointerRef.current.active) return
    event.preventDefault()
    const deltaX = event.clientX - floatingPointerRef.current.startX
    const deltaY = event.clientY - floatingPointerRef.current.startY
    if (Math.abs(deltaX) > 6 || Math.abs(deltaY) > 6) floatingPointerRef.current.moved = true
  }

  const handleFloatingPointerUp = (event: PointerEvent<HTMLButtonElement>) => {
    if (!floatingPointerRef.current.active) return
    event.preventDefault()
    const deltaX = event.clientX - floatingPointerRef.current.startX
    const deltaY = event.clientY - floatingPointerRef.current.startY
    const moved = floatingPointerRef.current.moved
    floatingPointerRef.current.active = false
    if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId)
    if (!moved && readerAutoScrolling) {
      // RVUX0003: immersive auto-scroll stops from the floating progress control.
      setFloatingMenuOpen(false)
      stopReaderAutoScroll()
      return
    }
    if (moved && Math.abs(deltaX) > Math.abs(deltaY)) {
      const dragActivationPx = clamp(window.innerWidth * 0.3, 96, 128)
      jumpReaderScrollByDrag(clamp(deltaX / dragActivationPx, -1, 1))
      return
    }
    if (!moved) setFloatingMenuOpen((value) => !value)
  }

  const handleFloatingPointerCancel = (event: PointerEvent<HTMLButtonElement>) => {
    floatingPointerRef.current.active = false
    if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId)
  }

  const handleMovePointerDown = (event: PointerEvent<HTMLButtonElement>) => {
    if (event.pointerType === 'mouse' && event.button !== 0) return
    event.preventDefault()
    event.currentTarget.setPointerCapture(event.pointerId)
    moveDragRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      startPosition: readerFloatingControlPosition,
    }
  }

  const handleMovePointerMove = (event: PointerEvent<HTMLButtonElement>) => {
    const drag = moveDragRef.current
    if (!drag || drag.pointerId !== event.pointerId) return
    event.preventDefault()
    const deltaX = event.clientX - drag.startX
    const deltaY = event.clientY - drag.startY
    moveReaderFloatingControl({
      x: clamp(drag.startPosition.x + deltaX, 0, window.innerWidth),
      y: clamp(drag.startPosition.y - deltaY, 0, window.innerHeight),
    })
  }

  const handleMovePointerFinish = (event: PointerEvent<HTMLButtonElement>) => {
    const drag = moveDragRef.current
    if (!drag || drag.pointerId !== event.pointerId) return
    moveDragRef.current = null
    finishReaderFloatingControlDrag(readerFloatingControlPosition)
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId)
    }
  }

  const readerRect = typeof document !== 'undefined' ? document.querySelector<HTMLElement>('.reader')?.getBoundingClientRect() : undefined
  const viewportWidth = readerRect?.width || (typeof window !== 'undefined' ? window.innerWidth : 0)
  const viewportHeight = readerRect?.height || (typeof window !== 'undefined' ? window.innerHeight : 0)
  const menuAlign = viewportWidth && readerFloatingControlPosition.x > viewportWidth / 2 ? 'align-right' : 'align-left'
  const navAlign = viewportWidth && readerFloatingControlPosition.x > viewportWidth / 2 ? 'nav-left' : 'nav-right'
  const menuSide = viewportHeight && readerFloatingControlPosition.y < viewportHeight / 2 ? 'open-up' : 'open-down'
  const navSide = menuSide === 'open-up' ? 'l-mode-up' : 'l-mode-down'
  // 悬浮导航常驻打开（原 showCenterNextPrev 开关已按用户要求移除，无隐藏态）。
  const floatingNavOpen = floatingMenuOpen
  const wrapLMode = floatingNavOpen ? ` ${navAlign} ${navSide}` : ''
  // R6 增补：两个物理槽位的邻书目标（rtl 时动作与文案一起镜像）。
  const neighborTargets = readerNeighborTargets(direction, '本')

  return (
    <div className={`reader-floating-wrap${wrapLMode}`} style={{ left: readerFloatingControlPosition.x, bottom: readerFloatingControlPosition.y }}>
      <button
        className="reader-floating-control"
        onPointerDown={handleFloatingPointerDown}
        onPointerMove={handleFloatingPointerMove}
        onPointerUp={handleFloatingPointerUp}
        onPointerCancel={handleFloatingPointerCancel}
        aria-label="滚动进度控制"
      >
        <span>{activeProgress}</span>
      </button>
      {floatingNavOpen && (
        <div className={`reader-floating-nav btn-group ${navAlign} ${navSide}`} role="group" aria-label="悬浮阅读导航">
          <button className="reader-icon" onClick={onBack} aria-label="返回上级目录">
            <CustomIcon name="refundBack" size={16} />
          </button>
          <button className="reader-icon" onClick={() => openReaderNeighbor(neighborTargets.left.step)} aria-label={neighborTargets.left.label}>
            <ChevronsLeft size={16} />
          </button>
          <button className="reader-icon" onClick={() => openReaderNeighbor(neighborTargets.right.step)} aria-label={neighborTargets.right.label}>
            <ChevronsRight size={16} />
          </button>
        </div>
      )}
      {floatingMenuOpen && (
        <div className={`reader-floating-teachtip ${menuAlign} ${menuSide}`} aria-label="滚动控制菜单">
          <button className="reader-icon" onClick={showReaderChromeControls} aria-label="显示阅读工具栏">
            <Settings size={18} />
          </button>
          <button className="reader-icon" onClick={scrollReaderToTop} aria-label="回到第一页">
            <CustomIcon name="scrollToTop" size={18} />
          </button>
          <button
            className="reader-icon reader-floating-drag"
            onPointerDown={handleMovePointerDown}
            onPointerMove={handleMovePointerMove}
            onPointerUp={handleMovePointerFinish}
            onPointerCancel={handleMovePointerFinish}
            aria-label="拖动滚动进度控制坐标"
          >
            <Move size={18} />
          </button>
          <button className="reader-icon handle-btn handle-saveBtn" onClick={() => readerBookHandle('save')} aria-label="保留">
            <Save size={18} />
          </button>
          <button
            className={`reader-icon handle-btn ${deleteHardMode ? 'handle-delBtn' : 'handle-removeBtn'}`}
            onClick={() => readerBookHandle(deleteHardMode ? 'del' : 'remove')}
            aria-label={deleteHardMode ? '彻底删除' : '移至回收'}
          >
            <Trash2 size={18} />
          </button>
        </div>
      )}
    </div>
  )
}
