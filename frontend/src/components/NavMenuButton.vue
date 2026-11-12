<template>
  <!-- 窄屏全局导航入口。原先长在 AppHeader 的 nav-narrow 里，独占一条 40px 顶栏；
       现在收进面包屑行的左端，顶部不再有额外 header。宽屏仍由 AppHeader 的 nav-wide 承担。 -->
  <el-button text class="nav-menu-btn" :icon="MenuIcon" aria-label="菜单" @click="drawerOpen = true" />
  <el-drawer v-model="drawerOpen" title="导航" direction="ltr" size="220px" :append-to-body="true">
    <el-menu :default-active="activeKey" @select="onMenuSelect">
      <el-menu-item index="/">书库</el-menu-item>
      <el-menu-item v-if="kemonoReady" index="/kemono">Kemono</el-menu-item>
      <!-- 顶栏窄屏隐藏后「管理中心」的唯一入口，落在这里 -->
      <el-menu-item index="__admin">管理中心</el-menu-item>
    </el-menu>
  </el-drawer>
  <ConfigDialog :visible="adminOpen" @update:visible="adminOpen = $event" />
</template>

<script setup>
import { computed, ref, onMounted } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import axios from 'axios'
import { Menu as MenuIcon } from '@element-plus/icons-vue'
import { backend } from '@/static/store.js'
import ConfigDialog from '@/components/func/ConfigDialog.vue'

const ADMIN_ITEM_KEY = '__admin'

const route = useRoute()
const router = useRouter()
const drawerOpen = ref(false)
const adminOpen = ref(false)

// 管理中心是动作项而非路由，不参与 el-menu 的路由高亮
const activeKey = computed(() => route.path)

// Kemono 后端配置了路径才出导航项；404/错误视为未启用
const kemonoReady = ref(false)
onMounted(() => {
  axios.get(backend() + '/kemono/')
    .then(() => { kemonoReady.value = true })
    .catch(() => { kemonoReady.value = false })
})

// qa-ui 必改1（P0-1）：el-menu 默认不做路由跳转，@select 手动导航后再关抽屉
const onMenuSelect = (index) => {
  drawerOpen.value = false
  if (index === ADMIN_ITEM_KEY) {
    adminOpen.value = true
    return
  }
  if (index !== route.path) router.push(index)
}
</script>

<style scoped lang="scss">
@use '@/styles/breakpoints' as bp;

.nav-menu-btn {
  flex: 0 0 auto;
  /* 与面包屑同一行：按钮做成 28px 方形，图标 18px，既不顶高这一行又能点得中。
     el-button 默认带内边距和 32px 高，会把面包屑行撑开，所以尺寸与内边距都显式归零重设。 */
  width: 28px;
  height: 28px;
  padding: 0;

  :deep(.el-icon) {
    font-size: 18px;
  }
}

/* 宽屏用 AppHeader 的 nav-wide（书库 / Kemono / 管理中心都在顶部），
   本按钮只在窄屏顶栏被隐藏时才承担导航入口，避免同一事实出现两个可见控件 */
@include bp.above(sm) {
  .nav-menu-btn {
    display: none;
  }
}
</style>
