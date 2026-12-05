package jsoneri.redviewer.mobile

import android.content.res.Configuration
import android.os.Bundle
import android.util.Log
import androidx.activity.enableEdgeToEdge

class MainActivity : TauriActivity() {
  override fun onCreate(savedInstanceState: Bundle?) {
    enableEdgeToEdge()
    super.onCreate(savedInstanceState)

    // 落盘日志先装：后面的任意生命周期回调、以及稍后才可能发生的 Java 崩溃都要留下现场。
    AppLogBridge.install(this)
    AppLogBridge.append(
      this,
      "INFO",
      "MainActivity.onCreate action=${intent?.action} restored=${savedInstanceState != null} " +
        "orientation=${resources.configuration.orientation}"
    )

    // Acquire multicast lock for UDP discovery
    Log.d("MainActivity", "Acquiring multicast lock for UDP discovery...")
    try {
      MulticastLockManager.acquire(this)
      Log.d("MainActivity", "Multicast lock acquired successfully")
    } catch (e: Exception) {
      Log.e("MainActivity", "Failed to acquire multicast lock", e)
      AppLogBridge.append(this, "ERROR", "MulticastLock 获取失败: ${e.message}")
    }
  }

  /**
   * `configChanges` 已在 Manifest 里声明（orientation|screenSize|screenLayout|smallestScreenSize），
   * Activity 不会因旋转重建 —— 所以这条回调就是「横屏切换」唯一的原生侧时间戳。
   *
   * 阅读器横屏的现场（视口高度、状态栏是否隐藏）前端自己会记；这里补的是 dp 与方向，
   * 用来判断究竟是 `dvh` 变了还是 CSS 边距算重了。
   */
  override fun onConfigurationChanged(newConfig: Configuration) {
    super.onConfigurationChanged(newConfig)
    val orientation = if (newConfig.orientation == Configuration.ORIENTATION_LANDSCAPE) "landscape" else "portrait"
    AppLogBridge.append(
      this,
      "INFO",
      "onConfigurationChanged orientation=$orientation " +
        "${newConfig.screenWidthDp}x${newConfig.screenHeightDp}dp smallest=${newConfig.smallestScreenWidthDp}dp"
    )
    // 旋转后系统会把 system bars 放回来：不重放就会「转一次屏状态栏又出现」。
    ReaderWindow.reapplyIfHidden(this)
  }

  /** 内存压力是「WebView 渲染进程被回收」在 Java 侧唯一的征兆，必须记。 */
  override fun onTrimMemory(level: Int) {
    super.onTrimMemory(level)
    AppLogBridge.append(this, "WARN", "onTrimMemory level=$level")
  }

  override fun onLowMemory() {
    super.onLowMemory()
    AppLogBridge.append(this, "WARN", "onLowMemory")
  }

  override fun onDestroy() {
    AppLogBridge.markCleanExit(this)
    super.onDestroy()
    MulticastLockManager.release()
  }
}