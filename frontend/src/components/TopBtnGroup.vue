<template>
  <div class="top-btn-wrapper">
  <el-button-group class="btn-group">
    <el-button text class="switch" :class="isDark ? 'isDark-switch' : 'noDark-switch'" style="flex: 1; height: 100%" @click="toggleDark">
      <el-icon v-if="!isDark" size="large"><SunIcon /></el-icon>
      <el-icon v-else size="large"><MoonIcon /></el-icon>
    </el-button>
    <el-button v-if="showViewToggle" type="info" style="flex: 1; height: 100%" @click="toggleViewMode">
      <el-icon v-if="isListMode" size="large"><ListIcon /></el-icon>
      <el-icon v-else size="large"><Grid /></el-icon>
    </el-button>
    <el-button type="primary" :icon="RefreshRight" @click="props.reload(true)"
               style="flex: 7; height: 100%; font-size: 15px">
      重新加载</el-button>

    <el-dropdown trigger="click" style="flex: 1; height: 100%;" placement="bottom-end" size="large" popper-class="rvfd-popper">
      <el-button type="success" @click="menuVisible = true" style="width: 100%; height: 100%;">
        <el-icon size="large"><Menu /></el-icon>
      </el-button>
        <template #dropdown>
          <el-dropdown-menu class="rvfd-menu">
            <el-dropdown-item :icon="Operation" @click="showConfDialog">配置</el-dropdown-item>
            <el-dropdown-item :icon="Filter" @click="open_filter">筛选</el-dropdown-item>
            <el-dropdown-item :icon="Switch" @click="switchDelMode">删除模式</el-dropdown-item>
            <el-dropdown-item @click="switchEroMode">
              <el-icon><DoujinIcon /></el-icon>&nbsp;切换同人志</el-dropdown-item>
            <!-- 排序：下拉菜单里的二级弹层，同样走 rvfd-popper 视觉层 -->
            <el-select v-model="select_value" placeholder="排序" placement="left-start" popper-class="rvfd-popper">
              <el-option
                v-for="item in select_options" style="height: 100%" :icon="Sort"
                :key="item.value" :label="item.label" :value="item.value"
                @click="handleSortChange(item.value)"
              />
              <template #footer>
                <el-button v-if="!isAdding" text bg size="small" @click="onAddOption">
                  自定义排序
                </el-button>
                <template v-else>
                  <el-input
                    v-model="optionName" class="option-input" size="small"
                    placeholder="自定义: 'time/name'+'_'+'asc/desc'"
                  />
                  <el-button type="primary" size="small" @click="onConfirm">confirm</el-button>
                  <el-button size="small" @click="clear">cancel</el-button>
                </template>
              </template>
            </el-select>
          </el-dropdown-menu>
        </template>
      </el-dropdown>
  </el-button-group>

  <ConfigDialog
    :visible="dialogVisible"
    @update:visible="dialogVisible = $event"
    @submit="onConfSubmit"
    @rescan-finished="props.reload()"
  />

  <FilterDialog
    :visible="filterDialogVisible"
    :keywords-list="props.keywords_list"
    @update:visible="filterDialogVisible = $event"
    @filter="handleFilter"
    @series-only="handleSeriesOnly"
  />
  </div>
</template>

<script setup>
import {ref, onMounted, computed} from 'vue'
import {Filter, RefreshRight, Menu, Sort, Operation, Switch, Grid} from "@element-plus/icons-vue";
import {ElMessage} from 'element-plus'
import { useSettingsStore } from "@/static/store.js"
import { SunIcon, MoonIcon, ListIcon, DoujinIcon } from "@/icons"
import ConfigDialog from '@/components/func/ConfigDialog.vue'
import FilterDialog from '@/components/func/FilterDialog.vue'

const props = defineProps({
  // 信息架构（menu-ia-audit.md P1-2）：kemono 页无列表/网格双视图，不传 modelValue 并以 show-view-toggle=false 隐藏切换钮
  modelValue: {type: Boolean, default: true},
  reload:{type: Function, required: true},
  items: {type: Object, required: false},
  filteredItems: {type: Object, required: false},
  handleFilter: {type: Function, required: false},
  keywords_list: {type: Array, required: false},
  showViewToggle: {type: Boolean, default: true}
})

const emit = defineEmits(['send_sort', 'update:modelValue', 'switchEro'])

const settingsStore = useSettingsStore()
const isListMode = computed(() => settingsStore.viewSettings.isListMode)
const isDark = computed(() => settingsStore.viewSettings.isDark)
const select_value = computed({
  get: () => settingsStore.sortValue,
  set: (value) => settingsStore.setSortValue(value)
})
const select_options = computed(() => [
  {value: 'time_desc', label: '时间倒序'},
  {value: 'name_asc', label: '名字顺序'},
  ...settingsStore.customSorts
])

// 暗色 class 的初始化已上提到 main.js（src/static/darkTheme.js）——全路由生效，
// 直链进 /book 也有 html.dark。本组件只保留开关动作，不再自建 useDark 实例
// （两处初始化会双实例抢默认值，且列表页以外根本挂载不到）。
onMounted(() => {
  emit('update:modelValue', isListMode.value)
})

const toggleDark = () => {
  // 改设置即唯一真源：darkTheme.js 里的 watch 会把 class 同步过去
  settingsStore.toggleDark()
}

const toggleViewMode = () => {
  settingsStore.toggleListMode()
  emit('update:modelValue', isListMode.value)
}

const switchDelMode = () => {
  if (settingsStore.viewSettings.isCompleteDel === false) {
    ElMessage ({
      message: `已切换至「彻底删除」模式，请谨慎操作`,
      type: 'warning',
      duration: 3500
    })
  }
  settingsStore.toggleDeleteMode()
}

const switchEroMode = () => {
  const newValue = !settingsStore.viewSettings.isEro
  emit('switchEro', newValue)
}

const dialogVisible = ref(false);
const isAdding = ref(false)
const optionName = ref('')

const filterDialogVisible = ref(false)

const open_filter = () => {
  filterDialogVisible.value = true
}

const handleFilter = (keyword) => {
  if (props.handleFilter) {
    props.handleFilter(keyword)
  } else {
    props.filteredItems.arr = props.items.arr.filter(item => item.book_name.includes(keyword))
  }
}

const showConfDialog = () => {
  dialogVisible.value = true
}

const onConfSubmit = () => {
  if (props.handleFilter) props.handleFilter('')
  props.reload()
}
const onAddOption = () => {
  isAdding.value = true
}
const onConfirm = () => {
  if (optionName.value) {
    const newOption = {
      label: optionName.value,
      value: optionName.value,
    }
    settingsStore.addCustomSort(newOption)
    clear()
  }
}
const clear = () => {
  optionName.value = ''
  isAdding.value = false
}

const handleSortChange = (value) => {
  select_value.value = value
  emit('send_sort', value)
}

const handleSeriesOnly = () => {
  settingsStore.setSeriesOnly(true)
  props.filteredItems.arr = props.items.arr.filter(item => item.eps)
}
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

.switch {
  width: 40px;
  height: 20px;
  // 全部走 el 变量：暗色下不再出现刺眼白底（原 #fff !important 硬编码）
  border: 1px solid var(--el-border-color, #dcdfe6);
  border-radius: 10px;
  box-sizing: border-box;
  cursor: pointer;
  padding-bottom: 0;
  padding-top: 0;
  background-color: var(--el-fill-color-blank, #fff) !important;
  font-size: 12px;
}

.isDark-switch {
  background-color: var(--el-bg-color-page, #080808) !important;
  .el-icon {
    color: var(--el-text-color-primary, #fff);
    margin-left: 15px;
  }
}

.noDark-switch {
  background-color: var(--el-fill-color-dark, #ebeef5) !important;
  .el-icon {
    background-color: var(--el-bg-color, #fff) !important;
    padding: 2px;
    border-radius: 50%;
    color: var(--el-text-color-primary, #000);
    margin-left: -8px;
  }
}

</style>
