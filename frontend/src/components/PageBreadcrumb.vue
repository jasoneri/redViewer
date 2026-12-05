<template>
  <!-- 信息架构（menu-ia-audit.md P1-1）：items 空数组 = 不渲染，阅读页自行传 aria 层级 -->
  <div v-if="items.length" class="page-breadcrumb-row">
    <!-- 左侧插槽：窄屏全局导航入口（NavMenuButton）。放进内容行而不是顶栏，
         窄屏顶部因此不再有额外 header 条，也就不会再占掉首屏高度。 -->
    <slot name="leading" />
    <el-breadcrumb class="page-breadcrumb" separator="/">
      <el-breadcrumb-item v-for="(item, idx) in items" :key="idx" :to="item.to">
        {{ item.label }}
      </el-breadcrumb-item>
    </el-breadcrumb>
  </div>
</template>

<script setup>
import { computed } from 'vue'

const props = defineProps({
  // [{ label, to? }]；to 为空 = 当前层（不可点）
  items: { type: Array, default: () => [] },
})

const items = computed(() => props.items.filter(i => i && i.label))
</script>

<style scoped lang="scss">
.page-breadcrumb-row {
  display: flex;
  align-items: center;
  gap: 4px;
  margin: 0 0 4px;
  min-height: 22px;
}

.page-breadcrumb {
  /* min-width:0 才能让 flex 子项收缩到容器宽，长书名才有机会走省略号 */
  min-width: 0;
  flex: 1 1 auto;
  min-height: 22px;
  line-height: 22px;
  /* 单行不换行：长书名（实测 134 字符）走省略号，不允许换行/横向溢出 */
  display: flex;
  flex-wrap: nowrap;
  align-items: center;
  overflow: hidden;

  /* EP 的 item 是 inline-flex + float:left；只让「当前层」（末项）收缩截断，
     前面的短层级（如「书库」）保持原宽，不被长书名挤扁 */
  :deep(.el-breadcrumb__item) {
    flex: 0 0 auto;
    max-width: 100%;
    display: inline-flex;
    align-items: center;
  }

  :deep(.el-breadcrumb__item:last-child) {
    flex: 0 1 auto;
    min-width: 0;
  }

  /* inner 默认 inline，text-overflow 无效；转 block 才能真正截断 */
  :deep(.el-breadcrumb__inner) {
    display: block;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  :deep(.el-breadcrumb__separator) {
    flex: 0 0 auto;
  }
}
</style>
