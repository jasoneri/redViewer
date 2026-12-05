// 暗色 class 的**唯一**初始化点（全路由生效）。
//
// 病根（证据图 d2-10 / d2-13）：原实现把 useDark 写在 TopBtnGroup.vue 里，而它只被
// 书库 / Kemono 列表页挂载；直链进 /book、/ep_list 时 html 上永远没有 dark class，
// 页面只渲染了一半暗色（顶部工具条、底部滑块条仍是浅色白底）。初始化随组件挂载 =
// 架构性错误，因此上提到 main.js，挂载前调用一次。
//
// 口径（既有两条约束保持不变，qa-ui 已验收的口径不倒退）：
// - storageKey: null → 不落 vueuse 自己的键，持久化仍归 settingsStore.viewSettings.isDark
// - valueLight: 'light' → 保留原实现会加的 html.light class，历史行为零漂移
//
// 坑一（@vueuse/core 12.8.2）：useDark() 返回的是 **boolean computed**（index.mjs:2261-2273），
// 不是 mode 字符串；往里写 'light' 这种真值字符串会被当成 true → 永远暗色。
// 故本模块对外只收 boolean，'dark'/'light' 字符串只用于 options.initialValue。
//
// 坑二（同一 setter，index.mjs:2265-2271）：显式写 true 且系统当前就是暗色时，
// setter 走 `if (system.value === modeVal) mode.value = "auto"` —— mode 退化成 "auto"
// 而非 "dark"。此后用户切亮色、系统再变暗，isDark 会被系统反向覆盖。
// 因此「用户的显式选择」必须以 store 的 isDark 为真源（本模块的 watch 单向推送），
// 不要绕过 store 直接写 useDark。
import { effectScope, watch } from 'vue'
import { useDark } from '@vueuse/core'

let darkRef = null

/**
 * 全局初始化一次。main.js 在 app.mount() 之前调用，之后任何路由（含直链 /book）都已有正确暗色 class。
 * 幂等：HMR 或重复调用复用同一个 useDark 实例，不会出现第二个实例抢默认值。
 *
 * @param {{viewSettings: {isDark: boolean}}} settingsStore pinia 的 settings store
 */
export function initDarkTheme(settingsStore) {
  const read = () => !!settingsStore.viewSettings.isDark

  if (darkRef) {
    darkRef.value = read()
    return darkRef
  }

  // main.js 里没有活跃组件实例，useDark 放进独立 effect scope，避免其副作用无处归属
  const scope = effectScope(true)
  darkRef = scope.run(() =>
    useDark({
      selector: 'html',
      storageKey: null,
      valueDark: 'dark',
      valueLight: 'light',
      // initialValue 是 useColorMode 的 mode 字符串，只有这一处需要 'dark'/'light'
      initialValue: read() ? 'dark' : 'light',
    })
  )
  // 挂载前先落一次：首帧即正确明暗，不闪一下亮色
  darkRef.value = read()

  // 设置项是单一真源：任何地方改 viewSettings.isDark（开关、store 直接赋值、恢复存档）都同步 class
  // 不保留 stop 句柄：initDarkTheme 幂等（已有 darkRef 即早退），不会重复注册 watcher。
  watch(read, (isDark) => {
    if (darkRef) darkRef.value = isDark
  })
  return darkRef
}

/** 供界面开关调用：把设置值同步到 html class（全站只有这一个 useDark 实例）。 */
export function applyDark(isDark) {
  if (darkRef) darkRef.value = !!isDark
}
