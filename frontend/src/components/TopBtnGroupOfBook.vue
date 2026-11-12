<template>
  <div class="top-btn-wrapper">
  <el-button-group class="btn-group">
    <el-button style="flex: 1; height: 100%" type="info" @click="goBack">
      <el-icon size="large"><BackIcon /></el-icon>
    </el-button>
    <!-- 上一本/下一本整体槽位由 readingDirection.sideActions 决定：
         rtl（右开）时左槽=下一本（箭头←）、右槽=上一本（箭头→）；ltr 时左槽=上一本（←）、右槽=下一本（→）。
         「标签 + 箭头位 + 动作」绑定在同一个槽位对象里整体切换，不会出现文字/动作不一致。 -->
    <el-button
      v-for="navSlot in bookNavSlots"
      :key="navSlot.key"
      style="flex: 4; height: 100%"
      type="primary"
      @click="navSlot.action"
    >
      <el-icon v-if="navSlot.arrowSide === READING_SIDE.LEFT" class="el-icon--left" size="large"><ArrowLeft /></el-icon>
      <span>{{ navSlot.label }}</span>
      <el-icon v-if="navSlot.arrowSide === READING_SIDE.RIGHT" class="el-icon--right" size="large"><ArrowRight /></el-icon>
    </el-button>
  <!-- 阅读页：传了 onOpenSettings 就用齿轮按钮开中央设置对话框（reader-polish.md §1）；
       未传（kemono_book.vue）保留原 dropdown，行为不变 -->
  <el-button v-if="onOpenSettings" type="info" class="settings-entry" style="flex: 1; height: 100%;"
             title="阅读设置" aria-label="阅读设置" @click="onOpenSettings">
    <el-icon size="large"><SettingIcon /></el-icon>
  </el-button>
  <el-dropdown v-else trigger="click" style="flex: 1; height: 100%;" :placement="btnGroupPosition === 'top' ? 'bottom-end' : 'top-end'" size="large">
    <el-button type="info"  @click="menuVisible = true" style="width: 100%; height: 100%;">
      <el-icon size="large"><Operation /></el-icon>
    </el-button>
    <template #dropdown>
      <el-dropdown-menu>
        <el-dropdown-item>
          <el-radio-group v-model="btnGroupPosition">
            <el-radio-button value="top" round><el-icon><ToolBarTop /></el-icon>置顶</el-radio-button>
            <el-radio-button value="bottom" round><el-icon style="transform: rotate(180deg)"><ToolBarTop /></el-icon>置底</el-radio-button>
          </el-radio-group>
        </el-dropdown-item>
        <el-dropdown-item>
          <el-radio-group v-model="readingMode">
            <el-radio-button value="scroll" round><el-icon ><ArrowsVertical /></el-icon>滚动</el-radio-button>
            <el-radio-button value="page" round><el-icon ><ArrowsHorizontal /></el-icon>翻页</el-radio-button>
          </el-radio-group>
        </el-dropdown-item>
        <el-dropdown-item v-if="readingMode === 'page'">
          <el-radio-group v-model="pageLayout">
            <el-radio-button value="auto" round>自动</el-radio-button>
            <el-radio-button value="single" round>单页</el-radio-button>
            <el-radio-button value="double" round>双页</el-radio-button>
          </el-radio-group>
        </el-dropdown-item>
        <el-dropdown-item v-if="readingMode === 'page'">
          <el-radio-group v-model="readingDirection">
            <el-radio-button value="ltr" round>左开</el-radio-button>
            <el-radio-button value="rtl" round>右开(日漫)</el-radio-button>
          </el-radio-group>
        </el-dropdown-item>
        <el-dropdown-item :icon="ArrowDownBold" @click="showScrollConfDia">自动下滑设置</el-dropdown-item>
        <el-dropdown-item>
          <el-switch v-model="showSlider" :active-action-icon="View" :inactive-action-icon="Hide" active-text="页数滚动条"></el-switch>
        </el-dropdown-item>
        <el-dropdown-item>
          <el-switch v-model="showNavBtn" :active-action-icon="View" :inactive-action-icon="Hide" active-text="导航按钮"></el-switch>
        </el-dropdown-item>
        <el-dropdown-item>
          <el-switch v-model="showCenterNextPrev" :active-action-icon="View" :inactive-action-icon="Hide" active-text="页中翻书按钮"></el-switch>
        </el-dropdown-item>
      </el-dropdown-menu>
    </template>
  </el-dropdown>
  </el-button-group>
  <el-button-group v-if="showCenterNextPrev">
    <!-- 浮钮同侧习惯：左浮钮=左槽动作（rtl 时下一本）、右浮钮=右槽动作；箭头固定指向物理去向 -->
    <el-button class="float-btn left-btn" type="primary" :icon="ArrowLeft" @click="leftFloatAction" />
    <el-button class="float-btn right-btn" type="primary" :icon="ArrowRight" @click="rightFloatAction" />
  </el-button-group>
  <ScrollSpeedDialog v-if="!onOpenSettings" v-model:visible="dialogFormVisible" />
  </div>
</template>

<script setup>
import {ArrowDownBold, ArrowLeft, ArrowRight, Operation, Hide, View, Setting as SettingIcon} from "@element-plus/icons-vue";
import { ArrowsHorizontal, ArrowsVertical } from "@/icons"
import { BackIcon, ToolBarTop } from '@/icons';
import ScrollSpeedDialog from '@/components/func/ScrollSpeedDialog.vue';
import {ref, computed, watch} from "vue";
import {useSettingsStore} from "@/static/store.js";
import { useRouter } from 'vue-router';
import { ElMessage } from 'element-plus';
import { createReadingDirectionModel, READING_SIDE } from '@/components/func/readingDirection.js'

const router = useRouter();
const settingsStore = useSettingsStore()
const showCenterNextPrev = ref(settingsStore.displaySettings.showCenterNextPrev)
const showSlider = ref(settingsStore.displaySettings.showSlider)
const showNavBtn = ref(settingsStore.displaySettings.showNavBtn)
const readingMode = ref(settingsStore.displaySettings.readingMode || 'scroll')
const pageLayout = ref(settingsStore.displaySettings.pageLayout || 'auto')
// 方向改为 store 直接投影（可写 computed，与 ReaderSettingsDialog 同口径）：
// 中央设置对话框改方向时，本组件的槽位文案/箭头/动作必须即时镜像，不能停留在初始化快照
const readingDirection = computed({
  get: () => settingsStore.displaySettings.readingDirection || 'ltr',
  set: (value) => settingsStore.setReadingDirection(value)
})
const btnGroupPosition = ref(settingsStore.displaySettings.btnGroupPosition || 'top')

watch(readingMode, (newValue) => {
  settingsStore.setReadingMode(newValue)
})

watch(pageLayout, (newValue) => {
  settingsStore.setPageLayout(newValue)
})

watch(btnGroupPosition, (newValue) => {
  settingsStore.setBtnGroupPosition(newValue)
})

watch(showSlider, (newValue) => {
  settingsStore.toggleSlider(newValue)
  checkAllHidden()
})

watch(showNavBtn, (newValue) => {
  settingsStore.toggleNavBtn(newValue)
  checkAllHidden()
})

watch(showCenterNextPrev, (newValue) => {
  settingsStore.toggleCenterNextPrev(newValue)
  checkAllHidden()
})

const checkAllHidden = () => {
  if (!showSlider.value && !showNavBtn.value && !showCenterNextPrev.value) {
    ElMessage.warning('按钮全部隐藏时，页数过多将在中途无法快速处理，建议至少保留一项')
  }
}

const props = defineProps({
  previousBook:{type: Function, required: true},
  nextBook:{type: Function, required: true},
  // 信息架构（menu-ia-audit.md P0-3）：显式父级路由；不传时回退 router.back() 保持旧行为
  backTo:{type: [Object, String], default: null},
  // reader-polish.md §1：阅读页传此回调 → 齿轮按钮开中央设置对话框；不传则保留旧 dropdown
  onOpenSettings:{type: Function, default: null},
})

// ---------- 方向习惯位（readingDirection.js，与 PageReader 共用同一语义源） ----------
// 物理左/右槽位承载 next 还是 prev：rtl（右开，next=左）→ 左槽=下一本、右槽=上一本；ltr 相反。
const directionModel = computed(() => createReadingDirectionModel(readingDirection.value))
const sideActions = computed(() => directionModel.value.sideActions())
const BOOK_NAV_LABELS = { next: '下一本', prev: '上一本' }

// 槽位对象 = 标签 + 箭头位 + 动作，三者随方向整体切换（避免只换动作不换文本）
const bookNavSlots = computed(() => {
  const actions = sideActions.value
  return [
    {
      key: actions.left,
      label: BOOK_NAV_LABELS[actions.left],
      arrowSide: READING_SIDE.LEFT,
      action: actions.left === 'next' ? () => props.nextBook() : () => props.previousBook()
    },
    {
      key: actions.right,
      label: BOOK_NAV_LABELS[actions.right],
      arrowSide: READING_SIDE.RIGHT,
      action: actions.right === 'next' ? () => props.nextBook() : () => props.previousBook()
    }
  ]
})

// 左右浮钮：跟随同侧槽位动作；箭头固定指向物理去向（左钮← / 右钮→）
const leftFloatAction = computed(() => (sideActions.value.left === 'next' ? props.nextBook : props.previousBook))
const rightFloatAction = computed(() => (sideActions.value.right === 'next' ? props.nextBook : props.previousBook))

const dialogFormVisible = ref(false)

const showScrollConfDia = () => {
  dialogFormVisible.value = true
}

const goBack = () => {
  if (props.backTo) {
    router.push(props.backTo);
  } else {
    router.back();
  }
};
</script>

<style scoped lang="scss">
.top-btn-wrapper {
  display: contents;
}
.btn-group {
  display: flex;
  width: 100%;
  height: 100%;
}

@media (hover: none) and (pointer: coarse) {
  .float-btn {
    -webkit-tap-highlight-color: transparent !important;
    tap-highlight-color: transparent;
    
    &:active, &:focus {
      background-color: rgba(0,0,0,0.3) !important;
      opacity: 0.3 !important;
    }
  }
}
.float-btn {
  position: fixed;
  top: 60vh;
  transform: translateY(-50%);
  width: 10vw !important;
  height: 15vh !important;
  min-width: 60px;
  min-height: 60px;
  opacity: 0.3;
  z-index: 999;
  transition: all 0.3s;
  background-color: rgba(0,0,0,0.3);
  border: none;
  &:hover,
  &:active {
    opacity: 0.8;
    background-color: rgba(64, 158, 255, 0.5);
  }
  :deep(.el-icon) {
    font-size: 2.5rem;
  }

}
.left-btn {
  left: 0;
  border-radius: 0 8px 8px 0;
}
.right-btn {
  right: 0;
  border-radius: 8px 0 0 8px;
}
</style>
