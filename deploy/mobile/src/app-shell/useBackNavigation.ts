import { useEffect, useRef } from 'react'

/**
 * Android 系统返回手势（含边缘侧滑）接管。
 *
 * Tauri 2 的 Android AppPlugin 以「有没有 back-button 监听者」决定是否把返回交给前端：
 * 没有监听者时它直接 activity.onBackPressed()，也就是退出 app —— 这正是抽屉/侧边栏
 * 打开时侧滑却直接退出的原因。因此只在应用内确实有可关闭层时注册监听；所有层都
 * 关掉后注销，把返回交还系统默认行为（首页退出）。
 *
 * 每次渲染刷新 handlerRef，但 listener 只在 active 翻转时注册/注销：既避免重复注册，
 * 也保证回调永远读到最新的 UI 状态，不依赖 effect 重新挂载。
 */
export function useBackNavigation(options: {
  /** 当前是否存在应用内可关闭层；false 时交还系统默认返回（退出）。 */
  active: boolean
  /** 返回 true 表示本次返回已被应用消费；false 表示交还系统。 */
  handleBack: () => boolean
}) {
  const handlerRef = useRef(options.handleBack)
  const activeRef = useRef(options.active)

  useEffect(() => {
    handlerRef.current = options.handleBack
    activeRef.current = options.active
  })

  useEffect(() => {
    if (!options.active) return
    let disposed = false
    let unregister: (() => Promise<void>) | null = null

    void (async () => {
      try {
        const { onBackButtonPress } = await import('@tauri-apps/api/app')
        if (disposed) return
        const listener = await onBackButtonPress(() => {
          // 注销是异步的：若这一帧已经没有任何层，别吞掉这次返回。
          if (!activeRef.current) return
          handlerRef.current()
        })
        if (disposed) {
          void listener.unregister()
          return
        }
        unregister = () => listener.unregister()
      } catch {
        // 浏览器开发态 / 桌面 Tauri 没有 Android app 插件，本来就没有返回手势。
      }
    })()

    return () => {
      disposed = true
      if (unregister) void unregister()
    }
  }, [options.active])
}
