<template>
  <div class="page-reader" ref="readerRef"
    tabindex="-1"
    @touchstart="onTouchStart"
    @touchend="onTouchEnd"
    @click="onClick"
  >
    <!-- 当前页（single：单图；double：左右两槽，-1 渲染为底色块） -->
    <div class="page-display" :class="{ 'is-double': isDoubleLayout }" :style="doubleDisplayStyle">
      <template v-if="isDoubleLayout">
        <div class="page-slot" :style="doubleSlotStyle(READING_SIDE.LEFT)">
          <el-image
            v-if="leftUrl"
            :src="leftUrl"
            fit="contain"
            @load="onImgLoad(leftIdx, $event)"
          />
          <div v-else class="page-slot-filler" />
        </div>
        <!-- 重叠档两页相交，书缝线留在交叠区里没有意义：用 visibility 隐藏线本体，
             保留 2px 布局位（display:none 会让两槽各宽 1px，档位切换时槽宽跳变） -->
        <div class="page-spine" :style="gutterOverlap ? { visibility: 'hidden' } : null" />
        <div class="page-slot" :style="doubleSlotStyle(READING_SIDE.RIGHT)">
          <el-image
            v-if="rightUrl"
            :src="rightUrl"
            fit="contain"
            @load="onImgLoad(rightIdx, $event)"
          />
          <div v-else class="page-slot-filler" />
        </div>
      </template>
      <el-image
        v-else-if="currentUrl"
        :src="currentUrl"
        fit="contain"
        @load="onImgLoad(currentImgIdx, $event)"
      />
      <!-- 页数指示器的跳页钮也跟方向走（rtl：首页在右、末页在左，图标同步镜像），
           与点击热区/滑块/键盘同一套 next-prev 侧位语义（readingDirection.js）。 -->
      <div v-if="!settingsStore.displaySettings.showSlider && props.imgUrls.length > 0" class="page-indicator" @click.stop="togglePageBtnGroup">
        <transition name="fade">
          <button
            v-show="showPageBtnGroup"
            class="page-btn"
            :class="directionModel.firstPageSide === READING_SIDE.LEFT ? 'page-btn-first' : 'page-btn-first is-mirrored'"
            :disabled="currentPage === 0"
            @click.stop="goToFirstPage"
          >
            <FirstPage />
          </button>
        </transition>
        <span class="page-text">{{ currentPage + 1 }} / {{ pageTotal }}</span>
        <transition name="fade">
          <button
            v-show="showPageBtnGroup"
            class="page-btn"
            :class="directionModel.lastPageSide === READING_SIDE.RIGHT ? 'page-btn-last' : 'page-btn-last is-mirrored'"
            :disabled="currentPage === pageTotal - 1"
            @click.stop="goToLastPage"
          >
            <LastPage />
          </button>
        </transition>
      </div>
    </div>

    <!-- 进度滑块 -->
    <!-- @click.stop：el-slider 内部不调用 stopPropagation，点击/拖动轨道会冒泡到根节点 onClick。
         不加的话，点滑块中部（正是中央热区）会误开设置面板，更早版本则会误翻页。 -->
    <div
      v-if="settingsStore.displaySettings.showSlider && props.imgUrls.length > 0"
      class="slider-container"
      :class="{
        'is-rtl': readingDirection === 'rtl',
        'is-docked': btnGroupPosition === 'bottom',
        'is-inset': btnGroupPosition === 'bottom' && chromeVisible
      }"
      :style="{ '--rsd-rtl-fill': rtlFillPercent }"
      @click.stop
    >
      <!-- 读向标识（read-only，非交互）：标在「下一页」所在一侧并指向下一页方向。
           next=left（rtl 右开）→ NextLeftIcon 原样放左侧；next=right（ltr 左开）→ 同一图标
           水平翻转后放到右侧（flex order 换位）。 -->
      <span
        class="slider-direction-icon"
        :class="{ 'is-next-right': directionModel.nextSide === READING_SIDE.RIGHT }"
        aria-hidden="true"
      >
        <NextLeftIcon />
      </span>
      <el-slider
        v-model="sliderValue"
        :min="0"
        :max="pageTotal - 1"
        :format-tooltip="formatSliderTooltip"
        @change="onSliderChange"
      />
    </div>
  </div>
</template>

<script setup>
import { ref, computed, onMounted, onBeforeUnmount, watch } from 'vue'
import { FirstPage, LastPage, NextLeftIcon } from '@/icons'
import { useSettingsStore, READER_GUTTER_STEP_PX, normalizeGutterSpacing } from '@/static/store'
import { createReadingDirectionModel, READING_SIDE } from './readingDirection.js'
import { isCenterTap } from './centerZone.js'
import { useCoarsePointer } from './useCoarsePointer.js'
import { buildPageList, legacyPageToNew } from './twoPage/pageList'
import { readProgress } from './readingProgress.js'

const settingsStore = useSettingsStore()

const props = defineProps({
  imgUrls: { type: Array, required: true },
  bookName: { type: String, required: true },
  // 章节名：进度键为 book#ep（无章节时就是 book），与 book.vue 的写入键保持一致
  ep: { type: String, default: '' }
})

// centerTap：中央热区轻点 → 请求父级打开设置对话框（reader-polish.md §1.3）
const emit = defineEmits(['pageChange', 'showBtnChange', 'centerTap'])

// 中央热区的尺寸策略与判定只有一个实现（centerZone.js），滚动模式共用同一份口径；
// 指针精度（触摸更窄、鼠标略大）由 useCoarsePointer 提供并负责清理监听。
const { coarsePointer } = useCoarsePointer()

const currentPage = ref(0) // 页索引（pageList 单位，不再是图索引）
const readerRef = ref(null)
const showPageBtnGroup = ref(false)

// 触摸相关
let touchStartX = 0
let touchStartY = 0
const swipeThreshold = 50
// 滑动翻页后浏览器仍会补发一次 click：这个时间窗内吞掉 click，
// 否则触摸端会出现「一次滑动翻两页」或「滑完停在中间 → 弹出设置面板」。
let suppressClickUntil = 0

// ---------- 双页：尺寸采集与类型判定（two-page-reader.md P0-2） ----------
const imgTypes = ref([]) // 'normal'|'wide'|'long'|'vertical'|'unknown'
const typeCache = new Map() // url -> type

const classifyRatio = (ratio) => {
  // 阈值出处：ComicReadScript imageType.ts（two-page-reader.md §1.1 优点 3）
  if (ratio > 1.778) return 'long'      // 超宽跨页
  if (ratio > 0.889) return 'wide'      // 普通宽页/横幅
  if (ratio < 0.444) return 'vertical'  // 条漫长图
  return 'normal'
}

const probeImageType = (url) => {
  if (!url || typeCache.has(url)) return
  typeCache.set(url, 'unknown')
  const img = new Image()
  img.onload = () => {
    const ratio = img.naturalWidth / Math.max(img.naturalHeight, 1)
    typeCache.set(url, classifyRatio(ratio))
    imgTypes.value = props.imgUrls.map((u) => typeCache.get(u) || 'unknown')
  }
  img.src = url
}

const onImgLoad = (idx) => {
  const url = props.imgUrls[idx]
  const el = document.querySelector(`.page-reader img[src="${CSS.escape(url || '')}"]`)
  if (el && el.naturalWidth) {
    typeCache.set(url, classifyRatio(el.naturalWidth / Math.max(el.naturalHeight, 1)))
    imgTypes.value = props.imgUrls.map((u) => typeCache.get(u) || 'unknown')
  }
}

// ---------- 双页：布局解析（P0-1）与视口守卫（P0-3） ----------
const pageLayoutSetting = computed(() => settingsStore.displaySettings.pageLayout || 'auto')
const readingDirection = computed(() => settingsStore.displaySettings.readingDirection || 'ltr')
const directionModel = computed(() => createReadingDirectionModel(readingDirection.value))

const isLandscape = ref(typeof window !== 'undefined' ? window.innerWidth >= window.innerHeight : true)
// 中缝档位步长按阅读区宽度缩放用（ResizeObserver 观测，对齐 VirtualScrollReader 同类做法）；
// 首帧先用视口宽兜底，挂载后由观察值覆盖。
const readerWidth = ref(typeof window !== 'undefined' ? window.innerWidth : 1280)
let readerResizeObserver = null
let resizeHandler = null

const resolvedLayout = computed(() => {
  // auto = 横屏（或宽视口）双页、竖屏单页，对齐 ComicReadScript autoPageNum
  if (pageLayoutSetting.value === 'double') return 'double'
  if (pageLayoutSetting.value === 'single') return 'single'
  return isLandscape.value ? 'double' : 'single'
})

const parsed = computed(() => buildPageList(imgTypes.value, { layout: resolvedLayout.value }))
const pageList = computed(() => parsed.value.pageList)
const imgToPage = computed(() => parsed.value.imgToPage)
const pageTotal = computed(() => Math.max(pageList.value.length, 1))

// ---------- 滑块 rtl 镜像（reader-polish.md §4.4，已裁定：往左滑＝往后读） ----------
// 已核实 element-plus@2.13.1 的 ElSlider 无 dir/reverse 属性，几何位置固定按 clientX-left 计算
// （use-slide.mjs），只能做数值层镜像：
//   ltr: value === currentPage
//   rtl: value === pageTotal - 1 - currentPage（左端=末页，与翻页/键盘/点击全镜像语义一致）
// formatTooltip 必须同步换算，否则 rtl 下 tooltip 显示会反过来。
// 换算公式由 readingDirection.js 的方向模型统一提供（与按钮组/手势共用同一语义源）。
const sliderValue = computed({
  get: () => directionModel.value.pageToSliderValue(currentPage.value, pageTotal.value),
  set: (val) => {
    currentPage.value = directionModel.value.sliderValueToPage(val, pageTotal.value)
  }
})

const formatSliderTooltip = (val) => {
  const page = directionModel.value.sliderValueToPage(val, pageTotal.value)
  return `${page + 1} / ${pageTotal.value}`
}

// rtl 时填充条应「从右往左长」：el-slider 的 bar 固定 left:0 + width:X%，视觉上等同于随阅读而缩短，
// 正是用户反馈的「倒退」。这里把已读进度换算成 bar 的实际宽度，配合 CSS 改成右端对齐。
const rtlFillPercent = computed(() => {
  if (pageTotal.value <= 1) return '0%'
  return `${(currentPage.value / (pageTotal.value - 1)) * 100}%`
})
const isDoubleLayout = computed(() => resolvedLayout.value === 'double' && props.imgUrls.length > 1)

// ---------- 双页：中缝间距档位（移植 rv-app R15 档位 + R13.1 贴缝锚定） ----------
// 档位数组的语义是「相对贴合点的绝对位移」：-1 重叠 n / 0 贴合（缝=0）/ +1 分离 n / +2 分离 2n。
// 前提是贴缝锚定：左槽图贴槽右缘、右槽图贴槽左缘，两图在中缝相接。
// 若保持槽内居中，两页之间天然有一大段留白，档位会变成 [基线-n, 基线, 基线+n, 基线+2n]
// 的相对加减——0 档不贴合、-1 档压不拢，整个数组整体右移（旧口径，已废弃）。
// 步长随阅读区宽度缩放：READER_GUTTER_STEP_PX(12) 是 rv-app 按 854px 手机视口校准的值，
// 桌面 1080p 下页宽约为其 2~3 倍，固定 12px 没有观感 —— 按阅读区宽等比放大（下限 12），
// 854 宽及以下回落 12px 与 rv-app 完全一致；比例式缩放下步长/页宽占比恒定，无需封顶。
const GUTTER_CALIBRATION_VIEWPORT_PX = 854
const gutterSpacingSteps = computed(() => normalizeGutterSpacing(settingsStore.displaySettings.gutterSpacing))
const gutterStepPx = computed(() => Math.max(
  READER_GUTTER_STEP_PX,
  Math.round((readerWidth.value * READER_GUTTER_STEP_PX) / GUTTER_CALIBRATION_VIEWPORT_PX)
))
const gutterOffsetPx = computed(() => gutterSpacingSteps.value * gutterStepPx.value)
const gutterOverlap = computed(() => gutterOffsetPx.value < 0)

// 分离档：书缝线是绝对定位浮层（不占布局位），flex 里只有两槽，column-gap 只生效一次，
// 故直接给整档 → 图-图缝宽严格 = 档位×步长。0 档与重叠档不产生 gap（重叠档靠位移收拢）。
const doubleDisplayStyle = computed(() => {
  if (!isDoubleLayout.value || gutterOffsetPx.value <= 0) return null
  return { columnGap: `${gutterOffsetPx.value}px` }
})

// 槽内锚定（物理侧，rtl 语义已由 doublePageSlots 决定）：左槽贴右缘、右槽贴左缘。
// 重叠档在此基础上相向位移 |v|/2 → 两图相交恰好 |v|（书缝线已不占布局位，无需补偿）。
// 四档因此是精确的 [-n, 0, +n, +2n]。z 序后翻页侧在上（ltr 右槽 / rtl 左槽），
// 与 rv-app ReaderPageMode 一致；transform 只改绘制、不动槽宽，无需复位逻辑。
const doubleSlotStyle = (side) => {
  if (!isDoubleLayout.value) return null
  const style = { justifyContent: side === READING_SIDE.LEFT ? 'flex-end' : 'flex-start' }
  if (gutterOverlap.value) {
    const shift = Math.abs(gutterOffsetPx.value) / 2
    style.transform = `translateX(${side === READING_SIDE.LEFT ? shift : -shift}px)`
    style.zIndex = directionModel.value.nextSide === side ? 2 : 1
  }
  return style
}

const clampPage = () => {
  if (currentPage.value > pageTotal.value - 1) currentPage.value = pageTotal.value - 1
  if (currentPage.value < 0) currentPage.value = 0
}

// 布局/类型变化后保持「当前页包含的那张图」不跳变（借鉴 pageData.ts lastActiveImgIndex）
// B1：必须在 pageList 重算「前」捕获图锚点——watch 回调里 currentPage 已对新列表失真，
// 故先从旧列表反查当前页的图索引，再用新 imgToPage 落位
watch([pageList], ([newList], [oldList]) => {
  if (!oldList || oldList.length === 0) return
  const oldPage = oldList[currentPage.value]
  const anchor = oldPage ? (oldPage[0] >= 0 ? oldPage[0] : (oldPage[1] ?? -1)) : -1
  if (anchor >= 0 && anchor < props.imgUrls.length) {
    const target = imgToPage.value[anchor]
    if (target >= 0 && target !== currentPage.value) currentPage.value = target
  } else {
    clampPage()
  }
  void newList
})

const currentImgIdx = computed(() => {
  const page = pageList.value[currentPage.value]
  if (!page) return -1
  return page[0] >= 0 ? page[0] : (page[1] ?? -1)
})

// rtl：阅读顺序第一槽显示在物理右侧（P0-5 渲染层镜像，槽位映射由方向模型给出）
const doubleSlots = computed(() => directionModel.value.doublePageSlots(pageList.value[currentPage.value]))
const leftIdx = computed(() => doubleSlots.value.leftIdx)
const rightIdx = computed(() => doubleSlots.value.rightIdx)
const leftUrl = computed(() => (leftIdx.value >= 0 ? props.imgUrls[leftIdx.value] : ''))
const rightUrl = computed(() => (rightIdx.value >= 0 ? props.imgUrls[rightIdx.value] : ''))
const currentUrl = computed(() => (currentImgIdx.value >= 0 ? props.imgUrls[currentImgIdx.value] : ''))

// 尺寸探测：imgUrls 变化时对未探测的 URL 发起
watch(() => props.imgUrls, (urls) => {
  imgTypes.value = urls.map((u) => typeCache.get(u) || 'unknown')
  urls.forEach(probeImageType)
}, { immediate: true })

const btnShowThreshold = 0.15

// 阅读工具栏（页中浮钮/左侧保存删除钮/置底按钮组）是否可见。
// 0~15% 与 85%~100% 为「非专注」区显示，15%~85% 为专注区隐藏。
// 滑块的非专注态收窄（is-inset）与父级 showBtn 用同一判定，避免两处阈值漂移。
const chromeVisible = computed(() => {
  const total = pageTotal.value
  if (total <= 1) return true
  const ratio = currentPage.value / (total - 1)
  return ratio <= btnShowThreshold || ratio >= 1 - btnShowThreshold
})

const btnGroupPosition = computed(() => settingsStore.displaySettings.btnGroupPosition || 'top')

// 计算是否显示按钮
const calcShowBtn = () => chromeVisible.value

const afterPageTurn = () => {
  emit('pageChange', currentPage.value, pageTotal.value)
  emit('showBtnChange', calcShowBtn())
}

// 上一页
const prevPage = () => {
  if (currentPage.value > 0) {
    currentPage.value--
    afterPageTurn()
  }
}

// 下一页
const nextPage = () => {
  if (currentPage.value < pageTotal.value - 1) {
    currentPage.value++
    afterPageTurn()
  }
}

// 切换按钮组显示
const togglePageBtnGroup = () => {
  showPageBtnGroup.value = !showPageBtnGroup.value
}

// 跳转到首页
const goToFirstPage = () => {
  if (currentPage.value > 0) {
    currentPage.value = 0
    afterPageTurn()
  }
}

// 跳转到末页
const goToLastPage = () => {
  const lastPage = pageTotal.value - 1
  if (currentPage.value < lastPage) {
    currentPage.value = lastPage
    afterPageTurn()
  }
}

// 点击翻页：方向感知（P0-5）。rtl 时左右热区互换
// 分区：只有「居中小矩形」内轻点 → emit centerTap 开设置；其余（含上下边缘、左右两侧）都翻页。
// 每帧按 getBoundingClientRect 的实时尺寸换算，rtl/ltr、横竖屏、任意视口宽度都一致。
// 热区判定统一走 centerZone.js 的 isCenterTap（滚动模式共用），这里不再内联矩形比较。
const onClick = (e) => {
  // 触摸端滑动手势结束后浏览器仍会补发一次 click：不拦会「滑一次翻两页 / 滑完弹设置」
  if (Date.now() < suppressClickUntil) return

  const rect = readerRef.value?.getBoundingClientRect()
  if (!rect) return

  // 传原始事件坐标 + 同一元素的 rect，偏移换算由 centerZone.js 负责（不要在调用方预减）
  if (isCenterTap({ clientX: e.clientX, clientY: e.clientY, rect, coarsePointer: coarsePointer.value })) {
    emit('centerTap')
    return
  }

  const clickX = e.clientX - rect.left
  const isPrevSide = directionModel.value.isPrevZone(clickX, rect.width)

  if (isPrevSide) {
    prevPage()
  } else {
    nextPage()
  }
}

// 触摸开始
const onTouchStart = (e) => {
  touchStartX = e.touches[0].clientX
  touchStartY = e.touches[0].clientY
}

// 触摸结束 (滑动翻页)：方向感知。滑动方向跟物理走向走：
// ltr：右滑（内容右移）= 上一页；rtl：左滑 = 上一页
const onTouchEnd = (e) => {
  const touchEndX = e.changedTouches[0].clientX
  const touchEndY = e.changedTouches[0].clientY
  const deltaX = touchEndX - touchStartX
  const deltaY = touchEndY - touchStartY

  // 水平滑动大于垂直滑动，且超过阈值
  if (Math.abs(deltaX) > Math.abs(deltaY) && Math.abs(deltaX) > swipeThreshold) {
    suppressClickUntil = Date.now() + 400
    const forward = directionModel.value.isForwardSwipe(deltaX)
    if (forward) {
      nextPage()
    } else {
      prevPage()
    }
  }
}

// 键盘导航（P1-6）：方向感知，slider/input 聚焦时跳过。
// 语义分两类，不要混：
//  - 左右方向键 = 物理位移，随翻书方向镜像（rtl 下 ← 是下一页）；
//  - PageUp/PageDown/空格 = 前进/后退动作，与方向无关（PageDown/空格恒为下一页）；
//  - Home/End = 首末页跳转，与方向无关（首页永远是首页）。
const onKeyDown = (e) => {
  const tag = e.target?.tagName
  if (tag === 'INPUT' || tag === 'TEXTAREA' || e.target?.closest?.('.el-slider')) return
  const arrowAction = directionModel.value.horizontalArrowAction(e.key)
  if (arrowAction === 'next') {
    e.preventDefault()
    nextPage()
  } else if (arrowAction === 'prev') {
    e.preventDefault()
    prevPage()
  } else if (e.key === ' ' || e.key === 'PageDown') {
    e.preventDefault()
    nextPage()
  } else if (e.key === 'PageUp') {
    e.preventDefault()
    prevPage()
  } else if (e.key === 'Home') {
    e.preventDefault()
    goToFirstPage()
  } else if (e.key === 'End') {
    e.preventDefault()
    goToLastPage()
  }
}

// 滑块变化：v-model 的 setter（sliderValue）已经换算出 currentPage，这里不再回写，
// 否则 rtl 下会二次镜像（page → pageTotal-1-page 反转一次）。
const onSliderChange = () => {
  afterPageTurn()
}

// 恢复进度（对齐③：v2 页索引 + v1 图索引映射，不静默丢弃）
// 键与写入侧一致：readProgress 优先 book#ep，回退历史 book 键（老数据不丢）
const restoreProgress = () => {
  const saved = readProgress(settingsStore, props.bookName, props.ep)
  if (saved && typeof saved === 'object' && typeof saved.page === 'number') {
    currentPage.value = saved.page < pageList.value.length ? saved.page : pageList.value.length - 1
  } else if (typeof saved === 'number') {
    // v1 旧数据：图索引。经 imgToPage 映射到新页索引
    currentPage.value = legacyPageToNew(saved, imgToPage.value, pageList.value.length)
  } else {
    currentPage.value = 0
  }
  clampPage()
  emit('showBtnChange', calcShowBtn())
}

onMounted(() => {
  if (props.imgUrls.length > 0) restoreProgress()
  resizeHandler = () => {
    isLandscape.value = window.innerWidth >= window.innerHeight
    clampPage()
  }
  window.addEventListener('resize', resizeHandler)
  window.addEventListener('keydown', onKeyDown)
  // 中缝步长的度量基准是阅读区自身宽度（窗口缩放、分栏、全屏切换都会触发），
  // 与 isLandscape 的窗口判定互不影响。
  if (typeof ResizeObserver !== 'undefined' && readerRef.value) {
    readerResizeObserver = new ResizeObserver((entries) => {
      const width = entries[0]?.contentRect?.width
      if (width > 0) readerWidth.value = width
    })
    readerResizeObserver.observe(readerRef.value)
  }
})

onBeforeUnmount(() => {
  window.removeEventListener('resize', resizeHandler)
  window.removeEventListener('keydown', onKeyDown)
  if (readerResizeObserver) {
    readerResizeObserver.disconnect()
    readerResizeObserver = null
  }
})

// 监听 imgUrls 变化（首次加载完成时恢复进度）
watch(() => props.imgUrls.length, (newLen, oldLen) => {
  if (oldLen === 0 && newLen > 0) restoreProgress()
})

// 监听 bookName 变化
watch(() => props.bookName, () => {
  if (props.imgUrls.length > 0) restoreProgress()
})
</script>

<style scoped lang="scss">
@use '@/styles/reader-slider' as readerSlider;

.page-reader {
  height: 100%;
  width: 100%;
  position: relative;
  background: #000;
  user-select: none;
  overflow: hidden;
  outline: none;
}

.page-display {
  height: 100%;
  width: 100%;
  display: flex;
  align-items: center;
  justify-content: center;
  /* 书缝线是绝对定位浮层（不占布局位），需要 display 作定位锚 */
  position: relative;

  .el-image {
    height: 100%;
    max-width: 100%;
  }

  &.is-double {
    gap: 0;

    .page-slot {
      height: 100%;
      flex: 1 1 0;
      min-width: 0;
      display: flex;
      align-items: center;
      justify-content: center;

      .el-image {
        height: 100%;
        max-width: 100%;
      }
    }

    .page-slot-filler {
      height: 100%;
      width: 100%;
      background: #111;
    }
  }
}

/* 书缝线：浮层画在两槽接缝正中，不参与 flex 布局 —— 否则它自带 2px 宽度，
   贴合档两页永远隔 2px。绝对定位后 0 档两页真正 0px 相接，线只作为视觉标记叠在上面。 */
.page-spine {
  position: absolute;
  top: 0;
  bottom: 0;
  left: 50%;
  width: 2px;
  transform: translateX(-50%);
  background: rgba(255, 255, 255, 0.08);
  pointer-events: none;
}

.page-indicator {
  position: absolute;
  bottom: 20px;
  left: 50%;
  /* 中缝重叠档会给两槽挂 z-index 1/2，指示器必须更高一层，否则会被页面图盖住 */
  z-index: 3;
  transform: translateX(-50%);
  background: rgba(0, 0, 0, 0.6);
  color: #fff;
  padding: 4px 12px;
  border-radius: 12px;
  font-size: 14px;
  cursor: pointer;
}

.page-btn {
  position: absolute;
  top: 50%;
  transform: translateY(-50%);
  display: flex;
  align-items: center;
  justify-content: center;
  background: rgba(0, 0, 0, 0.6);
  border: none;
  color: #fff;
  cursor: pointer;
  // padding: 1px;
  border-radius: 8px;
  transition: opacity 0.2s, background-color 0.2s;

  &:hover:not(:disabled) {
    background: rgba(0, 0, 0, 0.8);
  }

  &:disabled {
    opacity: 0.3;
    cursor: not-allowed;
  }
}

.page-btn-first {
  right: 100%;
  margin-right: 8px;
}

.page-btn-last {
  left: 100%;
  margin-left: 8px;
}

/* rtl 镜像：首页在右、末页在左，图标同步水平翻转（与点击热区/滑块/键盘同侧语义）。
   transform 需带上 .page-btn 的 translateY(-50%)，否则会覆盖垂直居中。 */
.page-btn-first.is-mirrored {
  right: auto;
  left: 100%;
  margin-right: 0;
  margin-left: 8px;
  transform: translateY(-50%) scaleX(-1);
}

.page-btn-last.is-mirrored {
  left: auto;
  right: 100%;
  margin-left: 0;
  margin-right: 8px;
  transform: translateY(-50%) scaleX(-1);
}

.fade-enter-active,
.fade-leave-active {
  transition: opacity 0.2s ease;
}

.fade-enter-from,
.fade-leave-to {
  opacity: 0;
}

/* 容器基础契约（半透明衬底 + 置底抬高）与滚动模式滑块共用：styles/_reader-slider.scss */
.slider-container {
  @include readerSlider.reader-slider-container;
}

/* 非专注态（进度 0~15% / 85~100%）：左侧竖向「保留/删除」钮可见（left 0..50px）。
   上移后的滑块会压住删除钮，故整体右移让开该列并收窄宽度；专注态（15%~85%）该列隐藏，恢复满宽。 */
.slider-container.is-docked.is-inset {
  left: calc(min(11vw, 50px) + 8px);
  right: 5vw;
  width: auto;
  transform: none;
}

/* 读向标识（read-only）：非交互（不拦截点击/拖动），钉在「下一页」端并指向下一页方向。
   next=left（rtl）→ 原样在左侧；next=right（ltr）→ 水平翻转后换到右侧（flex order 换位）。 */
.slider-direction-icon {
  display: flex;
  align-items: center;
  flex: 0 0 auto;
  color: var(--el-color-primary);
  font-size: 18px;
  pointer-events: none;
  user-select: none;
  margin-right: 14px;

  &.is-next-right {
    order: 2;
    margin-right: 0;
    margin-left: 14px;
    transform: scaleX(-1);
  }
}

/* rtl 镜像填充：el-slider 的 bar 固定从 left:0 起画，不镜像会表现为「越读越短」（倒退感）。
   轨道几何仍是 0→末页，这里只把填充条改成从右端往左长，视觉与「往左＝往后读」一致。
   el-slider 用内联 style 写 left/width，必须 !important 才能覆盖（第三方内联样式）。 */
.slider-container.is-rtl :deep(.el-slider__bar) {
  left: auto !important;
  right: 0;
  width: var(--rsd-rtl-fill, 0%) !important;
  border-radius: 0 var(--el-slider-border-radius, 3px) var(--el-slider-border-radius, 3px) 0;
}

:deep(.el-slider) {
  flex: 1;
  min-width: 0;
}

:deep(.el-slider__runway) {
  background-color: rgba(255, 255, 255, 0.3);
}

:deep(.el-slider__bar) {
  background-color: var(--el-color-primary);
}
</style>
