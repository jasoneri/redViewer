<template>
  <!-- qfluent 风格对话框壳：容器/头部/三段式高度分配由 styles/fluent-dialog.scss 持有，
       这里只负责结构。el-dialog 会 teleport 到 body，所以容器样式必须是全局层。 -->
  <el-dialog
    v-model="open"
    class="rvfd"
    :width="width"
    align-center
    :show-close="false"
    :append-to-body="appendToBody"
    :destroy-on-close="destroyOnClose"
  >
    <template #header>
      <div class="rvfd-head">
        <div class="rvfd-head-text">
          <span class="rvfd-title">{{ title }}</span>
          <span v-if="subtitle" class="rvfd-sub">{{ subtitle }}</span>
        </div>
        <slot name="header-actions" />
        <button
          type="button"
          class="rvfd-icon-btn"
          :aria-label="`关闭${title}`"
          @click="open = false"
        >
          <el-icon :size="18"><Close /></el-icon>
        </button>
      </div>
    </template>

    <div class="rvfd-body" :class="bodyClass">
      <slot />
    </div>

    <template v-if="$slots.footer" #footer>
      <div class="rvfd-foot">
        <slot name="footer" />
      </div>
    </template>
  </el-dialog>
</template>

<script setup>
import { computed } from 'vue'
import { Close } from '@element-plus/icons-vue'

defineOptions({ inheritAttrs: true })

const props = defineProps({
  // v-model:visible，与项目其它对话框的受控写法一致
  visible: { type: Boolean, default: false },
  title: { type: String, default: '' },
  subtitle: { type: String, default: '' },
  // 内容宽度上限；移动端由 92vw 兜底
  width: { type: String, default: 'min(92vw, 560px)' },
  bodyClass: { type: [String, Array, Object], default: '' },
  appendToBody: { type: Boolean, default: true },
  destroyOnClose: { type: Boolean, default: true }
})

const emit = defineEmits(['update:visible'])

const open = computed({
  get: () => props.visible,
  set: (value) => emit('update:visible', value)
})
</script>
