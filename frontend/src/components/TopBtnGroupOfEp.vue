<template>
  <el-button-group class="btn-group">
    <el-button type="info" style="flex: 1; height: 100%;" @click="goBack">
      <el-icon size="large"><BackIcon /></el-icon>
    </el-button>
    <el-button :type="isCompleteDel ? 'danger' : 'warning'" @click="switchDelMode" style="flex: 1; height: 100%;">
      <el-icon size="large"><Switch /></el-icon>
      <span class="btn-text">模式:{{ isCompleteDel ? '彻底删除' : '扔回收站' }}</span>
    </el-button>
    <el-button type="primary" style="flex: 1; height: 100%;" @click="props.previousSeries">
      <el-icon size="large"><ArrowLeft /></el-icon>
      <span class="btn-text">上一系列</span>
    </el-button>
    <el-dropdown trigger="click" placement="bottom-end" style="flex: 6; height: 100%;">
      <el-button class="book-name-btn" style="width: 100%; height: 100%;">{{ props.bookName }}</el-button>
      <template #dropdown>
        <div style="padding: 8px; border-bottom: 1px solid var(--el-border-color);">
          <el-input
            v-model="searchKeyword"
            placeholder="搜索系列..."
            clearable
            @click.stop
          />
        </div>
        <el-dropdown-menu style="max-height: 60vh; max-width: 50vw; overflow-y: auto;">
          <el-dropdown-item
            v-for="series in filteredSeriesList"
            :key="series.book"
            @click="handleSeriesClick(series.book)"
            :class="{ 'is-active': series.book === props.bookName }"
          >
            {{ series.book }}
          </el-dropdown-item>
          <el-dropdown-item v-if="filteredSeriesList.length === 0" disabled>
            无匹配结果
          </el-dropdown-item>
        </el-dropdown-menu>
      </template>
    </el-dropdown>
    <el-button type="primary" style="flex: 1; height: 100%;" @click="props.nextSeries">
      <span class="btn-text">下一系列</span>
      <el-icon size="large"><ArrowRight /></el-icon>
    </el-button>
  </el-button-group>
</template>

<script setup>
import { ref, computed } from 'vue';
import { BackIcon } from '@/icons';
import { Back, ArrowLeft, ArrowRight, Switch } from '@element-plus/icons-vue';
import { ElMessage } from 'element-plus';
import { useSettingsStore } from '@/static/store.js';
import { useRouter } from 'vue-router';

const router = useRouter();

const props = defineProps({
  bookName: { type: String, required: true },
  previousSeries: { type: Function, required: true },
  nextSeries: { type: Function, required: true },
  seriesList: { type: Array, required: true },
  // 信息架构（menu-ia-audit.md P0-3）：显式父级路由，不再写死 '/'
  backTo: { type: [Object, String], default: () => ({ path: '/' }) },
});

const goBack = () => router.push(props.backTo);

const searchKeyword = ref('');

const filteredSeriesList = computed(() => {
  if (!searchKeyword.value) return props.seriesList;
  const keyword = searchKeyword.value.toLowerCase();
  return props.seriesList.filter(series =>
    series.book.toLowerCase().includes(keyword)
  );
});

const settingsStore = useSettingsStore();
const isCompleteDel = computed(() => settingsStore.viewSettings.isCompleteDel);

const switchDelMode = () => {
  if (!settingsStore.viewSettings.isCompleteDel) {
    ElMessage({ message: `已切换至「彻底删除」模式，请谨慎操作`, type: 'warning', duration: 3500 });
  }
  settingsStore.toggleDeleteMode();
};

const handleSeriesClick = (bookName) => {
  router.push({ path: '/ep_list', query: { book: bookName } });
};
</script>

<style scoped lang="scss">
@use '@/styles/breakpoints' as bp;

.btn-group {
  display: flex;
  width: 100%;
  height: 100%;

  /* 长系列名（实测 134 字符）必须能收缩，否则顶破 header 出横向滚动条 */
  :deep(.el-dropdown) {
    min-width: 0;
  }
}
.book-name-btn {
  overflow: hidden;
  justify-content: flex-start;
  min-width: 0;

  /* EP 把按钮文案包在 <span>（inline-flex）里，省略号必须落在 span 上；button 自身的
     text-overflow 对 flex 子项无效 */
  :deep(span) {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
}

.is-active {
  background-color: var(--el-color-primary);
  color: var(--el-color-white);
}

@include bp.below(sm) {
  .btn-text {
    display: none;
  }
}
</style>