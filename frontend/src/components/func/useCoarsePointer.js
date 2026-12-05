import { onBeforeUnmount, onMounted, ref } from 'vue'

/**
 * 指针精度（触摸 coarse / 鼠标 fine）的单一来源。
 *
 * 中央热区按精度分档（见 centerZone.js），两个 reader 必须拿到同一个值：
 * 各自 matchMedia 各写一遍，就会出现「只有翻页模式认触摸、滚动模式永远按鼠标口径」的分叉，
 * 以及注册了监听见却没移除的泄漏。注册与清理都收在这里。
 */
export function useCoarsePointer() {
  const coarsePointer = ref(false)
  let pointerQuery = null

  const syncPointerPrecision = () => {
    coarsePointer.value = !!(pointerQuery && pointerQuery.matches)
  }

  onMounted(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return
    // 监听 change：接入外接鼠标/触控板、或设备形态变化时即时生效
    pointerQuery = window.matchMedia('(pointer: coarse)')
    syncPointerPrecision()
    pointerQuery.addEventListener?.('change', syncPointerPrecision)
  })

  onBeforeUnmount(() => {
    pointerQuery?.removeEventListener?.('change', syncPointerPrecision)
    pointerQuery = null
  })

  return { coarsePointer }
}
