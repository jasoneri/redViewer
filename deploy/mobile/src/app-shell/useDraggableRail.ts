import { useEffect, useRef, useState } from 'react'
import type { PointerEvent as ReactPointerEvent } from 'react'

/**
 * RVUX005 · 纵向拖动 + 位置记忆（默认 micro-menu-strip，复用于 edge-strip）。
 *
 * ui-ux-pro-max 校正要点：
 * - 必须移动超过阈值才算拖动；pointerdown 立刻进入 dragging 会把每一次点击都吞掉；
 * - 用 ref 而不是 state 拦截拖后 click，避开 React 批处理造成的 click/pointerup 时序竞态；
 * - 拖动量统一是「相对静止位置的 Y 位移」，边界用元素静止 top + 尺寸换算：
 *   顶部条（top 定位）和底部条（translateY 定位）因此能共用同一套 clamp；
 * - 恢复值与横竖屏切换都夹到可见范围，避免 strip 跑到屏幕外无法再拖回来；
 * - 消费方需给被拖元素设 `touch-action:none` 且图片禁原生拖拽，否则浏览器会发
 *   pointercancel 把已跟手的位置撤销（实测 img 原生 drag 是主要触发源）；
 * - pointercancel 保留最后一次跟手位置，不拿 cancel 事件的坐标重算。
 */

export const MENU_STRIP_TOP_KEY = 'rv_mobile_menu_strip_top'
export const EDGE_STRIP_TOP_KEY = 'rv_mobile_edge_strip_top'

const DRAG_ENTER_PX = 6
const DEFAULT_BOTTOM_MARGIN_PX = 56
const DEFAULT_HEIGHT_FALLBACK_PX = 96

type DragState = {
  startY: number
  base: number
  moved: boolean
  pointerId: number
  staticTop: number
  height: number
}

type RailOptions = {
  safeTop?: number
  selector?: string
  storageKey?: string
  bottomMargin?: number
  heightFallback?: number
}

/** 元素在 offset=0 时的 top 与尺寸；带 transform 的容器同样适用（rect.top 含位移）。 */
function measureStatic(selector: string, offset: number, heightFallback: number) {
  const rect = document.querySelector(selector)?.getBoundingClientRect()
  return {
    staticTop: rect ? rect.top - offset : 0,
    height: rect?.height || heightFallback,
  }
}

function clampOffset(value: number, staticTop: number, height: number, safeTop: number, bottomMargin: number): number {
  const viewportH = window.innerHeight || 812
  const min = safeTop - staticTop
  const max = Math.max(min, viewportH - bottomMargin - height - staticTop)
  return Math.round(Math.min(Math.max(value, min), max))
}

function readOffset(storageKey: string): number | null {
  try {
    const raw = window.localStorage.getItem(storageKey)
    if (raw === null) return null
    const parsed = Number(raw)
    return Number.isFinite(parsed) ? parsed : null
  } catch {
    return null
  }
}

function writeOffset(storageKey: string, value: number): void {
  try {
    window.localStorage.setItem(storageKey, String(Math.round(value)))
  } catch {
    // 隐私模式 / 配额满：本次会话仍可拖动，只是不记忆。
  }
}

export function useDraggableRail({
  safeTop = 0,
  selector = '.micro-menu-strip',
  storageKey = MENU_STRIP_TOP_KEY,
  bottomMargin = DEFAULT_BOTTOM_MARGIN_PX,
  heightFallback = DEFAULT_HEIGHT_FALLBACK_PX,
}: RailOptions = {}) {
  const [topOffset, setTopOffset] = useState<number>(() => readOffset(storageKey) ?? 0)
  const [isDragging, setIsDragging] = useState(false)
  const dragState = useRef<DragState | null>(null)
  const draggedRef = useRef(false)
  const lastTopRef = useRef(0)

  // localStorage 里的旧值可能在另一种屏幕方向下越界；视口变化时重新夹取。
  useEffect(() => {
    const syncBounds = () => {
      setTopOffset((prev) => {
        const { staticTop, height } = measureStatic(selector, prev, heightFallback)
        const next = clampOffset(prev, staticTop, height, safeTop, bottomMargin)
        lastTopRef.current = next
        if (next !== prev) writeOffset(storageKey, next)
        return next
      })
    }
    syncBounds()
    window.addEventListener('resize', syncBounds)
    window.addEventListener('orientationchange', syncBounds)
    window.visualViewport?.addEventListener('resize', syncBounds)
    return () => {
      window.removeEventListener('resize', syncBounds)
      window.removeEventListener('orientationchange', syncBounds)
      window.visualViewport?.removeEventListener('resize', syncBounds)
    }
  }, [selector, storageKey, heightFallback, safeTop, bottomMargin])

  useEffect(() => {
    const onPointerMove = (event: PointerEvent) => {
      const drag = dragState.current
      if (!drag || !event.isPrimary || event.pointerId !== drag.pointerId) return
      // 触摸 pointermove 的 buttons 在部分 WebView 里为 0，只对鼠标校验主键。
      if (event.pointerType === 'mouse' && !(event.buttons & 1)) return
      const deltaY = event.clientY - drag.startY
      if (!drag.moved && Math.abs(deltaY) < DRAG_ENTER_PX) return
      if (!drag.moved) {
        drag.moved = true
        draggedRef.current = true
        setIsDragging(true)
      }
      const next = clampOffset(drag.base + deltaY, drag.staticTop, drag.height, safeTop, bottomMargin)
      lastTopRef.current = next
      setTopOffset(next)
    }
    const onPointerUp = (event: PointerEvent) => {
      const drag = dragState.current
      if (!drag || (event.isPrimary && event.pointerId !== drag.pointerId)) return
      if (drag.moved) {
        const next = clampOffset(drag.base + (event.clientY - drag.startY), drag.staticTop, drag.height, safeTop, bottomMargin)
        lastTopRef.current = next
        setTopOffset(next)
        writeOffset(storageKey, next)
      }
      dragState.current = null
      setIsDragging(false)
    }
    const onPointerCancel = () => {
      const drag = dragState.current
      if (!drag) return
      // cancel 事件的坐标常为 0；保留最后一次跟手位置并落盘。
      if (drag.moved) writeOffset(storageKey, lastTopRef.current)
      dragState.current = null
      setIsDragging(false)
    }
    window.addEventListener('pointermove', onPointerMove)
    window.addEventListener('pointerup', onPointerUp)
    window.addEventListener('pointercancel', onPointerCancel)
    return () => {
      window.removeEventListener('pointermove', onPointerMove)
      window.removeEventListener('pointerup', onPointerUp)
      window.removeEventListener('pointercancel', onPointerCancel)
    }
  }, [safeTop, bottomMargin, storageKey])

  const onPointerDown = (event: ReactPointerEvent) => {
    if (event.button !== 0 || !event.isPrimary) return
    draggedRef.current = false
    lastTopRef.current = topOffset
    const { staticTop, height } = measureStatic(selector, topOffset, heightFallback)
    dragState.current = {
      startY: event.clientY,
      base: topOffset,
      moved: false,
      pointerId: event.pointerId,
      staticTop,
      height,
    }
  }

  // 拖完的 click 由消费方在 onClick 首行吞掉；没有 click 时下一次 pointerdown 会清标记。
  const consumeClickIfDragged = () => {
    if (!draggedRef.current) return false
    draggedRef.current = false
    return true
  }

  return { topOffset, isDragging, onPointerDown, consumeClickIfDragged }
}
