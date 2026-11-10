import { useEffect, useRef, useState } from 'react'

export type PullPhase = 'idle' | 'pulling' | 'ready'

// 手势契约：页面已滚到顶部时接管纵向下拉，手指位移经阻尼变成指示器高度，
// 松手时阻尼距离拉过 TRIGGER_PX 才真正调用刷新槽函数。
const ENTER_PX = 8
const DAMPING = 0.42
const TRIGGER_PX = 56
const MAX_PULL_PX = 76
// 起点落在这些浮层/拖动把手上时不接管：侧边工具条与顶部菜单条是独立纵拖控件，
// 筛选面板/多选浮层自带滚动。touch-action:none 只挡浏览器原生 pan，不会阻止
// passive touch 事件冒泡到 document，所以两条 rail 都必须按起点过滤。
const BLOCKED_SELECTOR = '.edge-tools,.micro-menu-strip,.tool-panel,.multi-check-float,.doujin-tag-sheet'

function topScrollY(): number {
  return window.scrollY || document.documentElement.scrollTop || 0
}

/**
 * 书架下拉刷新。回调复用 edge-menu「刷新」按钮的同一个槽函数，因此在线/离线
 * 走哪条分支、以及 busy 守卫都由调用方（runEdgeAction）决定，这里只负责手势与阶段。
 *
 * 实现约束：
 * - 监听全部 passive 且不 preventDefault：列表原生滚动、点击、长按操作菜单都不被打断；
 * - 页面级滚动（.app-main 不是滚动容器），所以判定用 window.scrollY；
 * - onRefresh 返回 Promise 时，在它 settle 之前忽略新的下拉，避免叠同一个请求；
 *   刷新中的可见反馈交给调用方既有的 busy 状态，这里只跟手到松手为止。
 */
export function usePullToRefresh(options: {
  /** 刷新进行中或不允许触发时忽略手势。 */
  blocked: boolean
  onRefresh: () => void | Promise<unknown>
}) {
  const [distance, setDistance] = useState(0)
  const distanceRef = useRef(0)
  const refreshingRef = useRef(false)
  const startRef = useRef<{ x: number; y: number; taken: boolean } | null>(null)
  const latestRef = useRef(options)

  useEffect(() => {
    latestRef.current = options
  })

  useEffect(() => {
    const setPull = (value: number) => {
      distanceRef.current = value
      setDistance(value)
    }
    const onTouchStart = (event: TouchEvent) => {
      const touch = event.touches[0]
      if (event.touches.length !== 1 || !touch) return
      if (refreshingRef.current || latestRef.current.blocked) return
      const target = event.target
      if (target instanceof Element && target.closest(BLOCKED_SELECTOR)) return
      if (topScrollY() > 0) return
      startRef.current = { x: touch.clientX, y: touch.clientY, taken: false }
    }
    const onTouchMove = (event: TouchEvent) => {
      const start = startRef.current
      const touch = event.touches[0]
      if (!start || !touch) return
      const dy = touch.clientY - start.y
      const dx = touch.clientX - start.x
      // 横向手势（翻页、侧边条）一旦占优就放弃本次下拉，避免和原生交互抢同一根手指。
      if (Math.abs(dx) > Math.abs(dy)) {
        startRef.current = null
        setPull(0)
        return
      }
      if (!start.taken) {
        if (dy <= ENTER_PX) return
        if (topScrollY() > 0) {
          startRef.current = null
          return
        }
        start.taken = true
      }
      setPull(Math.min(MAX_PULL_PX, dy * DAMPING))
    }
    const onTouchEnd = () => {
      const start = startRef.current
      startRef.current = null
      const reached = start?.taken === true && distanceRef.current >= TRIGGER_PX
      setPull(0)
      if (!reached || latestRef.current.blocked) return
      refreshingRef.current = true
      Promise.resolve(latestRef.current.onRefresh())
        .catch(() => undefined)
        .finally(() => {
          refreshingRef.current = false
        })
    }
    document.addEventListener('touchstart', onTouchStart, { passive: true })
    document.addEventListener('touchmove', onTouchMove, { passive: true })
    document.addEventListener('touchend', onTouchEnd, { passive: true })
    document.addEventListener('touchcancel', onTouchEnd, { passive: true })
    return () => {
      document.removeEventListener('touchstart', onTouchStart)
      document.removeEventListener('touchmove', onTouchMove)
      document.removeEventListener('touchend', onTouchEnd)
      document.removeEventListener('touchcancel', onTouchEnd)
    }
  }, [])

  const phase: PullPhase = distance >= TRIGGER_PX ? 'ready' : distance > 0 ? 'pulling' : 'idle'

  return { distance, phase }
}
