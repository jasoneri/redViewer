<template>
  <div>
  <!-- 筛选输入对话框 -->
  <FluentDialog
    v-model:visible="dialogVisible"
    title="筛选"
    subtitle="按书名关键字过滤书库"
    width="min(92vw, 560px)"
  >
    <section class="rvfd-group">
      <h4 class="rvfd-label">关键字</h4>
      <div class="filter-input-wrapper">
        <el-input v-model="filterInput" placeholder="大小写严格匹配" clearable />
        <!-- 历史关键字下拉：定位在输入框右端，只覆盖一个图标的位置 -->
        <el-dropdown
          popper-class="rvfd-popper"
          trigger="click"
          placement="bottom-end"
          max-height="55vh"
          @command="handleKeywordSelect"
        >
          <button type="button" class="rvfd-icon-btn rvfd-icon-btn--sm" aria-label="历史关键字">
            <el-icon><ArrowDown /></el-icon>
          </button>
          <template #dropdown>
            <el-dropdown-menu class="rvfd-menu keyword-dropdown">
              <el-dropdown-item v-for="keyword in keywordsList" :key="keyword" :command="keyword">
                {{ keyword }}
              </el-dropdown-item>
            </el-dropdown-menu>
          </template>
        </el-dropdown>
      </div>
    </section>

    <template #footer>
      <el-button class="rvfd-btn" @click="handleSeriesOnly">
        <el-icon><SeriesIcon /></el-icon>&nbsp;筛系列
      </el-button>
      <div class="rvfd-foot-right">
        <el-button class="rvfd-btn" type="success" @click="showBoardDialog">
          面板选择&nbsp;<el-icon><BoardIcon /></el-icon>
        </el-button>
        <el-button class="rvfd-btn rvfd-btn--primary" type="primary" @click="handleFilterConfirm">确认</el-button>
      </div>
    </template>
  </FluentDialog>

  <!-- 筛选面板对话框 -->
  <FluentDialog
    v-model:visible="boardDialogVisible"
    title="筛选面板"
    subtitle="点标签直接筛选"
    width="min(92vw, 640px)"
  >
    <section class="rvfd-group">
      <h4 class="rvfd-label">全部关键字</h4>
      <el-scrollbar class="filter-scrollbar">
        <div class="filter-tags-container">
          <el-tag
            v-for="keyword in keywordsList"
            :key="keyword"
            class="filter-tag"
            :effect="filterInput === keyword ? 'dark' : 'plain'"
            @click="handleTagClick(keyword)"
          >
            {{ keyword }}
          </el-tag>
        </div>
      </el-scrollbar>
    </section>
  </FluentDialog>
  </div>
</template>

<script setup>
import { ref, computed } from 'vue'
import { ArrowDown } from '@element-plus/icons-vue'
import { ElMessage } from 'element-plus'
import { SeriesIcon, BoardIcon } from '@/icons'
import FluentDialog from '@/components/func/FluentDialog.vue'

const props = defineProps({
  visible: { type: Boolean, default: false },
  keywordsList: { type: Array, default: () => [] }
})

const emit = defineEmits(['update:visible', 'filter', 'seriesOnly'])

const dialogVisible = computed({
  get: () => props.visible,
  set: (val) => emit('update:visible', val)
})

const boardDialogVisible = ref(false)
const filterInput = ref('')

const handleKeywordSelect = (keyword) => {
  filterInput.value = keyword
}

const handleFilterConfirm = () => {
  if (filterInput.value) {
    emit('filter', filterInput.value)
    dialogVisible.value = false
  } else {
    ElMessage.warning('请输入关键字')
  }
}

const showBoardDialog = () => {
  dialogVisible.value = false
  boardDialogVisible.value = true
}

const handleTagClick = (keyword) => {
  filterInput.value = keyword
  emit('filter', keyword)
  boardDialogVisible.value = false
}

const handleSeriesOnly = () => {
  emit('seriesOnly')
  dialogVisible.value = false
}
</script>

<style scoped lang="scss">
.filter-input-wrapper {
  position: relative;
  display: flex;
  align-items: center;

  .el-input {
    width: 100%;
  }

  /* 图标按钮压在输入框右端：输入框自身仍是矩形，圆角由 wrapper 拥有 */
  .el-dropdown {
    position: absolute;
    right: 6px;
  }
}

.keyword-dropdown {
  max-height: 45vh;
  overflow-y: auto;
  -webkit-overflow-scrolling: touch;
}

.filter-tags-container {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
}

.filter-tag {
  cursor: pointer;
  transition: all 0.3s;

  &:hover {
    transform: scale(1.05);
  }
}

.filter-scrollbar {
  /* 弹窗自身有视口高度上限，标签区再固定 60vh 会在矮屏上顶出弹窗 */
  height: min(60vh, 460px);
}
</style>
