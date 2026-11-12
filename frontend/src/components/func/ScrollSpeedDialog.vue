<template>
  <FluentDialog
    v-model:visible="dialogVisible"
    title="调速"
    subtitle="自动下滑的节奏"
    width="min(92vw, 480px)"
  >
    <section class="rvfd-group">
      <h4 class="rvfd-label">间隔时间（毫秒）</h4>
      <el-input v-model="settingsStore.scrollConf.intervalTime" autocomplete="off" clearable />
    </section>

    <section class="rvfd-group">
      <h4 class="rvfd-label">下滑像素</h4>
      <el-input v-model="settingsStore.scrollConf.intervalPixel" autocomplete="off" clearable />
    </section>

    <section class="rvfd-group">
      <h4 class="rvfd-label">说明</h4>
      <div class="rvfd-row rvfd-row--static speed-hint">
        <span class="rvfd-row-text">
          <span class="rvfd-row-title">动画式：数值均设小，例如 15 ms / 1 px</span>
          <span class="rvfd-row-desc">PPT 式：跨度大、预留阅读时间，例如 3000 ms / 400 px</span>
          <span class="rvfd-row-desc">小于 20 px 且小于 200 ms 会被视为动画式</span>
        </span>
      </div>
    </section>

    <template #footer>
      <el-button class="rvfd-btn" @click="dialogVisible = false">取消</el-button>
      <div class="rvfd-foot-right">
        <el-button class="rvfd-btn rvfd-btn--primary" type="primary" @click="handleConfirm">确定</el-button>
      </div>
    </template>
  </FluentDialog>
</template>

<script setup>
import { computed } from 'vue'
import { useSettingsStore } from '@/static/store.js'
import FluentDialog from '@/components/func/FluentDialog.vue'

const props = defineProps({
  visible: { type: Boolean, default: false }
})

const emit = defineEmits(['update:visible'])

const settingsStore = useSettingsStore()

const dialogVisible = computed({
  get: () => props.visible,
  set: (val) => emit('update:visible', val)
})

const handleConfirm = () => {
  settingsStore.setScrollConf(settingsStore.scrollConf.intervalTime, settingsStore.scrollConf.intervalPixel)
  dialogVisible.value = false
}
</script>

<style scoped lang="scss">
/* 说明行只是信息卡片，多行文字需要左对齐并允许换行 */
.speed-hint {
  align-items: flex-start;

  .rvfd-row-title {
    white-space: normal;
  }
}
</style>
