<template>
  <header v-if="visible" class="app-header">
    <nav class="nav-wide" aria-label="全局导航">
      <router-link to="/" class="brand" :class="{ active: route.path === '/' }">书库</router-link>
      <router-link v-if="kemonoReady" to="/kemono" class="brand" :class="{ active: route.path.startsWith('/kemono') }">Kemono</router-link>
      <el-button text class="admin-entry" @click="adminOpen = true">管理中心</el-button>
    </nav>
  </header>

  <ConfigDialog :visible="adminOpen" @update:visible="adminOpen = $event" />
</template>

<script setup>
import { computed, ref } from 'vue'
import { useRoute } from 'vue-router'
import axios from 'axios'
import { backend } from '@/static/store.js'
import ConfigDialog from '@/components/func/ConfigDialog.vue'

const route = useRoute()
const adminOpen = ref(false)

// Kemono 后端配置了路径才出导航项；404/错误视为未启用
const kemonoReady = ref(false)
axios.get(backend() + '/kemono/').then(() => { kemonoReady.value = true }).catch(() => { kemonoReady.value = false })

// 阅读器页（/book /kemono_book）全屏，不占顶部空间；返回走页内返回按钮
const visible = computed(() => !['/book', '/kemono_book'].includes(route.path))
</script>

<style scoped lang="scss">
.app-header {
  display: flex;
  align-items: center;
  justify-content: center;
  position: relative;
  min-height: 40px;
}

.brand {
  font-size: var(--el-font-size-medium);
  color: var(--el-text-color-primary);
  text-decoration: none;
  padding: 4px 12px;
  border-radius: var(--el-border-radius-base);

  &:hover { color: var(--el-color-primary); }

  &.active { color: var(--el-color-primary); font-weight: bold; }
}

.admin-entry {
  position: absolute;
  right: 8px;
}

/* 窄屏不再有独立顶栏：唯一的入口（菜单）已移进页面面包屑行左侧（NavMenuButton），
   顶部因此不占任何高度。 */
@media (max-width: 767.98px) {
  .app-header { display: none; }
}
</style>
