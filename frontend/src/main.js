import { createApp } from 'vue'

// 引入element-puls
import ElementPlus from 'element-plus'
import 'element-plus/dist/index.css'
import 'element-plus/theme-chalk/dark/css-vars.css'
import './style.css'
// qfluent 对话框/菜单共享视觉层（全局：el-dialog 与 dropdown 弹层 teleport 到 body）
import './styles/fluent-dialog.scss'
import App from './App.vue'
import { createPinia, setActivePinia } from 'pinia'
// 引入vue-router
import router from './router'
import { initBackend, useSettingsStore } from './static/store'
import { initDarkTheme } from './static/darkTheme'

// 初始化后端配置后再挂载应用
initBackend().then(() => {
  const pinia = createPinia()
  // 暗色 class 全路由唯一初始化点（先于 mount，首帧即为正确明暗，不闪亮色）。
  // 原实现写在 TopBtnGroup.vue 里，只被列表页挂载 → 直链进 /book、/ep_list 拿不到 html.dark。
  setActivePinia(pinia)
  initDarkTheme(useSettingsStore())

  createApp(App)
    .use(router)
    .use(ElementPlus)
    .use(pinia)
    .mount('#app')
})
