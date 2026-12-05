<template>
  <div
    ref="wrapRef"
    class="vr-scroll"
    @scroll.passive="onScroll"
    @click="onClick"
  >
    <div class="vr-sizer" :style="{ height: totalHeight + 'px' }">
      <div
        v-for="item in windowItems"
        :key="item.index"
        class="vr-item"
        :style="{ transform: `translateY(${item.top}px)`, height: item.height + 'px' }"
      >
        <el-image
          :src="item.src"
          fit="contain"
          :lazy="false"
          @load="onImgLoad(item.index, $event)"
        />
      </div>
    </div>
  </div>
</template>

<script setup>
/**
 * 滚动模式虚拟列表（dev-ui-4 / reader-perf-plan-ui4.md P0-A）
 *
 * 解决的问题（均在 book.vue 旧实现上实测取证）：
 *  1. 开滚动条就关懒加载（`:lazy="!showSlider"`）→ N 页全部实例化，217 页时 219 个请求、5.3 屏高的布局树。
 *  2. 进度还原绑死「全部图片 load 完」→ 弱网下永远不还原（限速实测 scrollTop 恒为 0）。
 *  3. 滑块 max 由已加载图片的 offsetHeight 累加得出 → 懒加载下只有 4 张图参与布局，滑块数值是假的。
 *
 * 做法：页索引虚拟列表。每页先按估算高占位（首屏宽度 × 默认纵横比），总高**开箱即定**，
 * 所以滑块 max 立刻正确、进度立刻还原；只渲染视口 ±overscan 屏内的真图，图片 load 后
 * 用真实纵横比修正该页高度，并补偿视口上方的高度差，保证视觉位置不跳。
 */
import { ref, computed, onMounted, onBeforeUnmount, watch, nextTick, reactive } from 'vue'
import { isCenterTap } from './centerZone.js'
import { useCoarsePointer } from './useCoarsePointer.js'

const props = defineProps({
  imgUrls: { type: Array, required: true },
  // 还原目标：页索引（页语义，与阅读记录一致）。null 表示不还原
  restorePage: { type: Number, default: 0 },
  // 还原像素提示（上次离开时的 scrollTop + 当时内容宽）。命中则精确还原，避免估算高累积漂移
  restorePx: { type: Number, default: 0 },
  restorePxWidth: { type: Number, default: 0 },
  // 视口上下各预留多少屏用于渲染真图
  overscan: { type: Number, default: 1.5 },
  // 未知页面的默认纵横比（高 / 宽）。漫画单页多在 1.3~1.5，取中位
  defaultRatio: { type: Number, default: 1.42 }
})

// centerTap：中央热区轻点 → 父级打开设置对话框（口径见 centerZone.js 的 isCenterTap）
const emit = defineEmits(['scroll', 'pageChange', 'imagesettled', 'centerTap'])

// 指针精度：与 PageReader 共用 useCoarsePointer，触摸档热区更窄
const { coarsePointer } = useCoarsePointer()

// 中央轻点 → 父级开设置对话框。点交互元素（滑块/开关/按钮）时让路，
// 否则 showSlider=true 时点滑块轨道/拖手柄会误开面板（qa-ui 验收项）
// 二维判定：横向按宽度比例、纵向只占中间带（.vr-scroll 的 rect 就是可见视口高），
// 上下各留纯滚动区——旧实现只比横向，导致中轴上任何高度轻点都弹面板。
const onClick = (e) => {
  if (e.target.closest('button, a, input, .el-slider, .el-switch, .el-dropdown, .el-radio-button')) return
  const el = wrapRef.value
  if (!el) return
  if (isCenterTap({
    clientX: e.clientX,
    clientY: e.clientY,
    rect: el.getBoundingClientRect(),
    coarsePointer: coarsePointer.value
  })) {
    emit('centerTap')
  }
}

const wrapRef = ref(null)
const viewportH = ref(0)
const viewportW = ref(0)
const scrollTop = ref(0)

// —— 缺口 B：滚出视口请求 abort（dev-ui-2 / b-baseline-result.json 实证）——
// 病根：vr-item 离窗只卸 DOM，el-image 内部 <img> 已发起的请求会跑完（浏览器从不取消），
// 弱网下带宽全耗在「用户已经不会看」的图上（3Mbps 25 步滚动实测 107 请求仅 15 完成、92 在途）。
// 方案：渲染窗口收缩时，先把滚出「释放窗口」（渲染窗口 + 半屏宽限期）的页换占位 src——
//   活元素换 src → 浏览器 cancel 其在途请求（net::ERR_ABORTED），三点一线铁证：
//   d2-probe-swap-mechanism（44 cancel）/ v24d 同源 el-image（3 cancel）/ v28 真应用慢端点（cancel=1，
//   pending 峰值 5-6 下跳转瞬间被占位命中的恰 1 个）。宽限期保证替换发生在元素仍被 v-for
//   渲染时——DOM 已卸载的元素换 src 无效（b-baseline / v3 探针 0 cancel 的根因）。
//   - 回到释放窗口 → 换回真图（自然代价：离开又回来的页会重新请求）
//   - imgUrls 变更 / 组件卸载 → 全部清占位
// el-image 的 <img> 与 fetch 同源策略一致（CORS 已核实 backend/api/__init__.py:85 allow_origins=*，
// OPTIONS /image 预检 200），base64 字节流对 <img> 完全等效。
const viewKey = (idx) => props.imgUrls[idx]
const PLACEHOLDER = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7'
// 真正渲染给 <img> 的字节流；key 为 imgUrls 元素本身，值是该元素当前应显示的字节流
const viewSrcMap = reactive(new Map())
const releaseViews = (indexes) => {
  for (const i of indexes) {
    const key = viewKey(i)
    if (key !== undefined) viewSrcMap.set(key, PLACEHOLDER)
  }
}
const releaseAllViews = () => {
  for (const i of props.imgUrls.keys()) viewSrcMap.set(viewKey(i), PLACEHOLDER)
}
// 供模板用的映射：windowItems 里每个 item 拿「当前字节流」
const viewSrcOf = (item) => {
  const key = viewKey(item.index)
  return key === undefined ? PLACEHOLDER : (viewSrcMap.get(key) || item.url)
}

// 内容宽度：桌面端页面只占 65%（见样式 @media ≥768px），估算高度必须用内容宽而不是视口宽，
// 否则 217 页总高会虚高约 1.5 倍（实测 379242px vs 正确 ~246000px）
const contentW = computed(() => {
  const w = viewportW.value || 800
  return w >= 768 ? Math.round(w * 0.65) : w
})

// 每页高度（px）与真实纵横比缓存（url -> ratio，跨页复用）
const heights = ref([])
const ratios = new Map()
// 已渲染单元的起始偏移，避免每次滚动重算前缀和
const offsets = computed(() => {
  const arr = heights.value
  const out = new Array(arr.length)
  let acc = 0
  for (let i = 0; i < arr.length; i++) {
    out[i] = acc
    acc += arr[i]
  }
  return out
})
const totalHeight = computed(() => {
  const arr = heights.value
  let acc = 0
  for (let i = 0; i < arr.length; i++) acc += arr[i]
  return acc
})

const estimateHeight = () => {
  const w = contentW.value || 800
  return Math.max(120, Math.round(w * props.defaultRatio))
}

const resetHeights = () => {
  const est = estimateHeight()
  const w = contentW.value || 800
  const next = new Array(props.imgUrls.length)
  for (let i = 0; i < next.length; i++) {
    const url = props.imgUrls[i]
    const r = ratios.get(url)
    next[i] = r ? Math.max(120, Math.round(w * r)) : est
  }
  heights.value = next
}

// 视口窗口：二分找到第一个「底部越过 scrollTop」的页
const firstVisibleIndex = computed(() => {
  const off = offsets.value
  if (!off.length) return 0
  const top = scrollTop.value
  let lo = 0
  let hi = off.length - 1
  let ans = 0
  while (lo <= hi) {
    const mid = (lo + hi) >> 1
    if (off[mid] + heights.value[mid] > top) {
      ans = mid
      hi = mid - 1
    } else {
      lo = mid + 1
    }
  }
  return ans
})

const windowRange = computed(() => {
  const n = heights.value.length
  if (!n) return { start: 0, end: -1 }
  const vh = viewportH.value || 800
  const top = scrollTop.value - vh * props.overscan
  const bottom = scrollTop.value + vh * (1 + props.overscan)
  const off = offsets.value
  let start = Math.max(0, firstVisibleIndex.value)
  while (start > 0 && off[start] > top) start--
  let end = start
  while (end < n - 1 && off[end] < bottom) end++
  return { start, end }
})

// 释放窗口 = 渲染窗口再放宽半屏（渲染窗口先行收缩，元素还没被 v-for 卸载，
// 占位 src 有机会落到活的 <img> 上触发断流；探针实证：DOM 卸载不取消在途请求，
// 活元素换 src 才取消——d2-probe-swap-mechanism / d2-probe-unmount-mechanism）
const releaseWindow = computed(() => {
  const { start, end } = windowRange.value
  const n = heights.value.length
  if (!n || end < start) return { start: 0, end: -1 }
  const grace = Math.ceil(viewportH.value / 2 / Math.max(1, heights.value[firstVisibleIndex.value] || estimateHeight()))
  return { start: Math.max(0, start - grace), end: Math.min(n - 1, end + grace) }
})

const windowItems = computed(() => {
  const { start, end } = releaseWindow.value
  const visible = windowRange.value
  const out = []
  const off = offsets.value
  for (let i = start; i <= end; i++) {
    const src = i >= visible.start && i <= visible.end
      ? viewSrcOf({ index: i, url: props.imgUrls[i] })
      : PLACEHOLDER
    out.push({ index: i, url: props.imgUrls[i], src, top: off[i], height: heights.value[i] })
  }
  return out
})

// 窗口收缩 → 释放窗口（比渲染窗口宽半屏）外的页换占位断流；回到释放窗口 → 恢复真图。
// 放 watch 而不并进 windowItems：窗口每帧滚动都变，收缩判定只在 start/end 真变化时跑。
watch(releaseWindow, (now, prev) => {
  const gone = []
  // 离开释放窗口的：上一窗口有、这一窗口没有
  for (let i = prev.start; i <= prev.end; i++) {
    if (i < now.start || i > now.end) gone.push(i)
  }
  if (gone.length) releaseViews(gone)
  // 回到释放窗口的：恢复真图（Map 里还挂着占位就换回 url）
  for (let i = now.start; i <= now.end; i++) {
    const key = viewKey(i)
    if (key !== undefined && viewSrcMap.get(key) === PLACEHOLDER) viewSrcMap.set(key, props.imgUrls[i])
  }
})

let rafPending = false
const onScroll = () => {
  if (rafPending) return
  rafPending = true
  requestAnimationFrame(() => {
    rafPending = false
    const el = wrapRef.value
    if (!el) return
    if (el.scrollTop > 0 && !suppressManual) manualSinceRestore = true
    scrollTop.value = el.scrollTop
    emitScrollState()
    emit('pageChange', firstVisibleIndex.value, heights.value.length)
  })
}

// 图片 load → 记录真实纵横比并修正该页高度（补偿上方高度差，避免视觉跳动）
let settled = 0
const onImgLoad = (index, e) => {
  const img = e?.target
  const url = props.imgUrls[index]
  settled++
  emit('imagesettled', settled, props.imgUrls.length)
  if (!img || !img.naturalWidth || !url || img.currentSrc === PLACEHOLDER || img.src === PLACEHOLDER) return
  const ratio = img.naturalHeight / img.naturalWidth
  ratios.set(url, ratio)
  const w = contentW.value || 800
  const newH = Math.max(120, Math.round(w * ratio))
  const oldH = heights.value[index]
  if (!oldH || Math.abs(newH - oldH) < 2) return
  const el = wrapRef.value
  const delta = newH - oldH
  const changedAbove = index < firstVisibleIndex.value
  heights.value.splice(index, 1, newH)
  if (changedAbove && el && delta) {
    el.scrollTop = Math.max(0, el.scrollTop + delta)
  }
}

const measure = (keepAnchor = false) => {
  const el = wrapRef.value
  if (!el) return
  const prevW = viewportW.value
  viewportH.value = el.clientHeight
  viewportW.value = el.clientWidth
  if (!heights.value.length || prevW !== viewportW.value) {
    const anchor = firstVisibleIndex.value
    const canAnchor = keepAnchor && prevW > 0
    resetHeights()
    // 宽度变化（窗口缩放）才需要按页锚定；首次布局/首次出数据一律交给 restore()
    if (canAnchor) {
      nextTick(() => {
        const off = offsets.value
        if (off[anchor] !== undefined) el.scrollTop = off[anchor]
      })
    }
  }
}

// 还原阅读位置：像素提示（同宽）优先，其次按页估算。两条都是同步完成，不等图片加载。
// 注意：sizer 高度是渲染后才有值的，首次调用时 el.scrollHeight 可能还是 0，
// 所以 max 用 totalHeight 兜底，并在 nextTick 后再落一次（否则会被钳到 0 而看起来没还原）。
let manualSinceRestore = false
// 程序化写 scrollTop 时置位：它触发的 scroll 事件不算「用户手动滚动」
let suppressManual = false
// 主动上报滚动状态。父级的 el-slider 依赖 maxScrollTop 才有可拖区间：
// 只在滚动事件里上报的话，用户没滚过之前 max 恒为 0，滑块点了也不动（实测踩到）。
const emitScrollState = () => {
  const el = wrapRef.value
  if (!el) return
  const layoutMax = Math.max(0, (totalHeight.value || 0) - (el.clientHeight || 0))
  emit('scroll', {
    scrollTop: el.scrollTop,
    maxScrollTop: Math.max(layoutMax, Math.max(0, el.scrollHeight - el.clientHeight)),
    totalHeight: totalHeight.value,
    contentWidth: contentW.value
  })
}
const applyRestore = () => {
  const el = wrapRef.value
  if (!el || !heights.value.length) return
  const off = offsets.value
  const target = Math.max(0, Math.min(props.restorePage, heights.value.length - 1))
  let px = off[target] || 0
  const pxWidth = props.restorePxWidth
  if (props.restorePx > 0 && pxWidth > 0 && Math.abs(pxWidth - contentW.value) <= 2) {
    px = props.restorePx
  }
  const layoutMax = Math.max(0, (totalHeight.value || 0) - (viewportH.value || 0))
  const max = Math.max(layoutMax, Math.max(0, el.scrollHeight - el.clientHeight))
  // 自证断言，不依赖调用顺序：目标页 > 0 却算出 px=0（宽度还是 0 / 高度表没建好），
  // 说明这一帧的布局信息不可信，宁可不动也不能把位置钳到 0 —— 那正是「还原看起来失效」的成因。
  if (target > 0 && px === 0) return
  suppressManual = true
  el.scrollTop = Math.min(Math.max(0, px), max)
  scrollTop.value = el.scrollTop
  // scroll 事件是异步派发的，跨两帧再放开，避免把程序化滚动误判成手动
  requestAnimationFrame(() => requestAnimationFrame(() => { suppressManual = false }))
  emitScrollState()
  emit('pageChange', firstVisibleIndex.value, heights.value.length)
}
const restore = () => {
  applyRestore()
  nextTick(() => {
    // 首帧 sizer 高度落定后再对齐一次；用户已经开始手动滚动就不再抢
    if (!manualSinceRestore) applyRestore()
  })
}

let ro = null
onMounted(() => {
  measure()
  restore()
  if (typeof ResizeObserver !== 'undefined') {
    ro = new ResizeObserver(() => measure(true))
    if (wrapRef.value) ro.observe(wrapRef.value)
  }
  emit('pageChange', firstVisibleIndex.value, heights.value.length)
})

onBeforeUnmount(() => {
  if (ro) ro.disconnect()
  ro = null
  // 全清占位：断掉所有在途图片流（卸载时浏览器才不会继续拉无人看的图）
  releaseAllViews()
})

watch(() => props.imgUrls, () => {
  settled = 0
  manualSinceRestore = false
  // 换书/换章：旧映射与比例不泄漏到新书；新 URL 首屏直接取真图。
  viewSrcMap.clear()
  ratios.clear()
  resetHeights()
  nextTick(() => {
    measure()
    restore()
  })
}, { deep: false })

watch(() => [props.restorePage, props.restorePx], () => {
  nextTick(restore)
})

const setScrollTop = (px) => {
  const el = wrapRef.value
  if (!el) return
  el.scrollTop = Math.max(0, px)
  scrollTop.value = el.scrollTop
  emitScrollState()
}

// 按像素即时算页索引：不解 rAF 上报的时序依赖，
// 关页面（beforeunload/pagehide）那一刻取到的是真实位置而不是上一帧的旧值。
const indexAt = (px) => {
  const off = offsets.value
  if (!off.length) return 0
  let lo = 0
  let hi = off.length - 1
  let ans = 0
  while (lo <= hi) {
    const mid = (lo + hi) >> 1
    if (off[mid] <= px) {
      ans = mid
      lo = mid + 1
    } else {
      hi = mid - 1
    }
  }
  return ans
}

defineExpose({
  setScrollTop,
  getScrollTop: () => wrapRef.value?.scrollTop || 0,
  getWrapEl: () => wrapRef.value,
  refresh: () => measure(true),
  restore,
  contentWidth: () => contentW.value,
  totalHeight: () => totalHeight.value,
  // 供父级在卸载/隐藏时同步取快照用（不依赖 rAF 上报）
  snapshot: () => {
    const el = wrapRef.value
    const top = el ? el.scrollTop : 0
    return { scrollTop: top, page: indexAt(top), pageTotal: heights.value.length, contentWidth: contentW.value }
  }
})
</script>

<style lang="scss" scoped>
/* 用户点名「el-scrollbar 效果差」：改用原生 overflow，滚动条做成细线、悬停加粗（reader-perf-plan-ui4.md P0-B） */
.vr-scroll {
  height: 100%;
  overflow-y: auto;
  overflow-x: hidden;
  overscroll-behavior: contain;
  -webkit-overflow-scrolling: touch;
  scrollbar-width: thin;
  scrollbar-color: var(--el-border-color-darker, #cdd0d6) transparent;

  &::-webkit-scrollbar {
    width: 10px;
    height: 10px;
  }

  &::-webkit-scrollbar-track {
    background: transparent;
  }

  &::-webkit-scrollbar-thumb {
    background: var(--el-border-color, #dcdfe6);
    border: 3px solid transparent;
    border-radius: 999px;
    background-clip: padding-box;
  }

  &::-webkit-scrollbar-thumb:hover {
    background: var(--el-text-color-placeholder, #a8abb2);
    background-clip: padding-box;
  }
}

.vr-sizer {
  position: relative;
  width: 100%;
}

.vr-item {
  position: absolute;
  top: 0;
  left: 0;
  width: 100%;
  display: flex;
  align-items: center;
  justify-content: center;
  line-height: 0;

  :deep(.el-image) {
    width: 100%;
    height: 100%;
  }

  :deep(.el-image__inner) {
    display: block;
    width: 100%;
    height: 100%;
    object-fit: contain;
  }
}

@media (min-width: 768px) {
  .vr-item {
    width: 65%;
    left: 17.5%;
  }
}
</style>
