<template>
  <FluentDialog
    v-model:visible="open"
    title="阅读设置"
    :subtitle="`${book || '未命名'}${ep ? ' · ' + ep : ''}`"
  >
      <section class="rvfd-group">
        <h4 class="rvfd-label">阅读模式</h4>
        <el-radio-group v-model="readingMode" class="rvfd-seg">
          <el-radio-button value="scroll">滚动</el-radio-button>
          <el-radio-button value="page">翻页</el-radio-button>
        </el-radio-group>
      </section>

      <section v-if="readingMode === 'page'" class="rvfd-group">
        <h4 class="rvfd-label">页面布局</h4>
        <el-radio-group v-model="pageLayout" class="rvfd-seg">
          <el-radio-button value="auto">自动</el-radio-button>
          <el-radio-button value="single">单页</el-radio-button>
          <el-radio-button value="double">双页</el-radio-button>
        </el-radio-group>

        <h4 class="rvfd-label">翻书方向</h4>
        <el-radio-group v-model="readingDirection" class="rvfd-seg">
          <el-radio-button value="ltr">左开</el-radio-button>
          <el-radio-button value="rtl">右开（日漫）</el-radio-button>
        </el-radio-group>

        <!-- 中缝间距（移植 rv-app R15）：四档 -1/0/1/2，仅双页布局消费；0 = 贴合 = 现状基线 -->
        <div class="rvfd-slider">
          <div class="rvfd-slider-head">
            <span class="rvfd-slider-title">中缝间距</span>
            <strong class="rvfd-slider-value">{{ gutterSpacingLabel }}</strong>
          </div>
          <el-slider
            v-model="gutterSpacing"
            :min="-1"
            :max="2"
            :step="1"
            :show-stops="true"
            :show-tooltip="false"
            aria-label="中缝间距"
          />
        </div>
      </section>

      <section class="rvfd-group">
        <h4 class="rvfd-label">工具栏位置</h4>
        <el-radio-group v-model="btnGroupPosition" class="rvfd-seg">
          <el-radio-button value="top">置顶</el-radio-button>
          <el-radio-button value="bottom">置底</el-radio-button>
        </el-radio-group>
      </section>

      <section class="rvfd-group">
        <h4 class="rvfd-label">显示</h4>
        <label class="rvfd-row" @click.prevent="showSlider = !showSlider">
          <span class="rvfd-row-text">
            <span class="rvfd-row-title">页数滚动条</span>
            <span class="rvfd-row-desc">底部进度条与页数指示</span>
          </span>
          <el-switch v-model="showSlider" @click.stop />
        </label>
        <label class="rvfd-row" @click.prevent="showNavBtn = !showNavBtn">
          <span class="rvfd-row-text">
            <span class="rvfd-row-title">导航按钮</span>
            <span class="rvfd-row-desc">阅读区两侧的翻书浮钮</span>
          </span>
          <el-switch v-model="showNavBtn" @click.stop />
        </label>
        <label class="rvfd-row" @click.prevent="showCenterNextPrev = !showCenterNextPrev">
          <span class="rvfd-row-text">
            <span class="rvfd-row-title">页中翻书按钮</span>
            <span class="rvfd-row-desc">居中悬浮的上一本 / 下一本</span>
          </span>
          <el-switch v-model="showCenterNextPrev" @click.stop />
        </label>
      </section>

      <section class="rvfd-group">
        <h4 class="rvfd-label">自动下滑</h4>
        <button class="rvfd-row rvfd-row--btn" type="button" @click="emit('open-scroll-speed')">
          <span class="rvfd-row-text">
            <span class="rvfd-row-title">下滑速度</span>
            <span class="rvfd-row-desc">{{ settingsStore.scrollConf.intervalTime }} ms / {{ settingsStore.scrollConf.intervalPixel }} px</span>
          </span>
          <el-icon class="rvfd-row-arrow"><ArrowRight /></el-icon>
        </button>
      </section>

      <section class="rvfd-group rsd-group--record">
        <h4 class="rvfd-label">本书记录</h4>
        <div class="rsd-record">
          <span v-if="recordLabel" class="rsd-record-text">{{ recordLabel }}</span>
          <span v-else class="rsd-record-text rsd-record-text--empty">尚无阅读记录</span>
          <el-button text type="danger" :disabled="!hasRecord" @click="clearRecord">清除</el-button>
        </div>
      </section>

    <template #footer>
      <el-button v-if="backTo" class="rvfd-btn rsd-back" @click="goBack">
        <el-icon><BackIcon /></el-icon>
        <span>返回上级</span>
      </el-button>
      <div class="rvfd-foot-right">
        <el-button type="primary" class="rvfd-btn rvfd-btn--primary" @click="open = false">完成</el-button>
      </div>
    </template>
  </FluentDialog>
</template>

<script setup>
import { computed } from 'vue'
import { ArrowRight } from '@element-plus/icons-vue'
import FluentDialog from '@/components/func/FluentDialog.vue'
import { BackIcon } from '@/icons'
import { useRouter } from 'vue-router'
import { useSettingsStore, normalizeGutterSpacing } from '@/static/store.js'
import { readProgress } from '@/components/func/readingProgress.js'

const props = defineProps({
  visible: { type: Boolean, default: false },
  book: { type: String, default: '' },
  ep: { type: String, default: '' },
  // 当前阅读位置（页语义），用于展示本书记录；不改写归属逻辑
  pageInfo: { type: Object, default: () => ({ page: 0, pageTotal: 0 }) },
  // 返回上级目标：不传则不渲染返回按钮（kemono 等无上级入口的阅读页）
  backTo: { type: [Object, String], default: null }
})

const emit = defineEmits(['update:visible', 'open-scroll-speed', 'clear-record', 'back'])

const router = useRouter()

const settingsStore = useSettingsStore()

const open = computed({
  get: () => props.visible,
  set: (val) => emit('update:visible', val)
})

// 返回上级：关闭设置后导航到父级路由；父级可通过 back 事件拦截（如先落进度）
const goBack = () => {
  open.value = false
  emit('back', props.backTo)
  router.push(props.backTo)
}

// 每个设置项都是 store 的直接投影：改即生效、即落 localStorage（沿用 TopBtnGroupOfBook 口径）
const readingMode = computed({
  get: () => settingsStore.displaySettings.readingMode || 'scroll',
  set: (v) => settingsStore.setReadingMode(v)
})
const pageLayout = computed({
  get: () => settingsStore.displaySettings.pageLayout || 'auto',
  set: (v) => settingsStore.setPageLayout(v)
})
const readingDirection = computed({
  get: () => settingsStore.displaySettings.readingDirection || 'ltr',
  set: (v) => settingsStore.setReadingDirection(v)
})
// 中缝间距四档（-1 重叠 / 0 贴合 / +1、+2 格），行尾文案实时跟随档位。
// 文案只服务本面板展示，故不下沉到 store（与 rv-app 把标签放在 ReaderSettingsPanel 同口径）。
const GUTTER_SPACING_LABELS = {
  [-1]: '重叠',
  0: '贴合',
  1: '+1 格',
  2: '+2 格'
}
const gutterSpacing = computed({
  get: () => normalizeGutterSpacing(settingsStore.displaySettings.gutterSpacing),
  set: (v) => settingsStore.setGutterSpacing(v)
})
const gutterSpacingLabel = computed(() => GUTTER_SPACING_LABELS[gutterSpacing.value] ?? '贴合')
const btnGroupPosition = computed({
  get: () => settingsStore.displaySettings.btnGroupPosition || 'top',
  set: (v) => settingsStore.setBtnGroupPosition(v)
})
const showSlider = computed({
  get: () => !!settingsStore.displaySettings.showSlider,
  set: (v) => settingsStore.toggleSlider(v)
})
const showNavBtn = computed({
  get: () => !!settingsStore.displaySettings.showNavBtn,
  set: (v) => settingsStore.toggleNavBtn(v)
})
const showCenterNextPrev = computed({
  get: () => !!settingsStore.displaySettings.showCenterNextPrev,
  set: (v) => settingsStore.toggleCenterNextPrev(v)
})

// 本书记录：必须走 readProgress（新键 + 旧键都能读），不能直接用 getPageRecord
// —— 后者只查历史裸键 `book`，新格式记录永远读不到，会一直显示「尚无阅读记录」。
// lib 传空 = 不限库（阅读页不知道当前书来自哪个库，两库都试）。
const saved = computed(() => readProgress(settingsStore, props.book, props.ep))
const hasRecord = computed(() => !!saved.value)
const recordLabel = computed(() => {
  const s = saved.value
  if (!s) return ''
  // v2：{v:2,page,pageTotal}；v1：纯图索引
  if (typeof s === 'object' && typeof s.page === 'number') {
    return `第 ${s.page + 1} 页${s.pageTotal ? ' / 共 ' + s.pageTotal + ' 页' : ''}`
  }
  if (typeof s === 'number') return `第 ${s + 1} 页（旧记录）`
  return ''
})

const clearRecord = () => {
  emit('clear-record', { book: props.book, ep: props.ep })
}
</script>

<style scoped lang="scss">
/* 阅读设置只保留本组件独有的部分；卡片行/分段胶囊/头部/容器等通用视觉
   已上提到 styles/fluent-dialog.scss（rvfd-*），由 FluentDialog.vue 统一提供。 */

/* 本书记录分组：与上一组之间加虚线分隔 */
.rsd-group--record {
  padding-top: 12px;
  border-top: 1px dashed var(--el-border-color-lighter, #ebeef5);
}

.rsd-record {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  min-height: 44px;
  padding: 0 12px;
  border-radius: 14px;
  background: var(--el-fill-color-light, #f5f7fa);
}

.rsd-record-text {
  font-size: var(--el-font-size-base);
  color: var(--el-text-color-primary);
}

.rsd-record-text--empty {
  color: var(--el-text-color-secondary);
}

/* pretty-grasshopper-57 (uiverse.io, MIT) 二改：清除钮 hover 底色滑入 */
.rsd-record :deep(.el-button.el-button--danger) {
  position: relative;
  overflow: hidden;
  transition: background-color 0.25s ease, color 0.25s ease;
}

.rsd-record :deep(.el-button.el-button--danger:not(:disabled):hover) {
  background: var(--el-fill-color, #f0f2f5);
}

/* 返回上级：与完成钮同高的朴素描边按钮，图标与文字留 6px 间距 */
.rsd-back {
  gap: 6px;
}

/* 中缝间距（rv-app R15 移植）：行首标题 + 行尾实时档位文案，滑杆独占一行。
   卡片外观与 rvfd-row 同源，避免滑杆悬空在分段胶囊之间。 */
.rvfd-slider {
  display: flex;
  flex-direction: column;
  gap: 2px;
  padding: 8px 12px;
  border-radius: 14px;
  background: var(--el-fill-color-blank, #fff);
  box-shadow: inset 0 0 0 1px var(--el-border-color-lighter, #ebeef5);
}

.rvfd-slider-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  font-size: var(--el-font-size-base);
  color: var(--el-text-color-primary);
}

.rvfd-slider-value {
  font-weight: 600;
  color: var(--el-color-primary);
}

/* 滑杆两端与卡片文字对齐：el-slider 自带 6px 左右内缩，这里收回 4px */
.rvfd-slider :deep(.el-slider) {
  padding: 0 4px;
}
</style>
