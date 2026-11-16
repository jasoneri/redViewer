package jsoneri.redviewer.mobile

import android.app.Activity
import android.os.Looper
import android.util.Log
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit

/**
 * 窗口系统栏控制：隐藏 / 恢复系统状态栏（全应用，阅读器只是其中一个受益者）。
 *
 * 起因（RVLAY006）：rv-app 是 targetSdk 36 的 edge-to-edge 应用，Android 16 的状态栏常驻在
 * WebView 顶部，图书馆/详情/阅读器全部被它压掉一条，且内容没办法滚动绕过。
 *
 * **线程是这里最容易踩的坑**：Tauri 的 `run_on_main_thread` 在 Android 上并不保证落在 UI 线程
 * （真机日志实测回调跑在 `Thread-18`，`ViewRootImpl.checkThread` 直接抛
 * `CalledFromWrongThreadException: Only the original thread that created a view hierarchy
 * can touch its views`）。所以这里不再信任上游线程，自己用 `runOnUiThread` + latch 切换到 UI
 * 线程，并把结果同步带回去（前端要靠这个返回值决定能不能贴边）。
 *
 * 行为选 `BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE`：读者从顶部边缘下滑仍能临时唤出状态栏，
 * 不把系统信息做成「彻底消失」。
 */
object ReaderWindow {
  private const val TAG = "ReaderWindow"
  /** 等待 UI 线程的上限：主线程卡住时宁可返回 0（前端保留安全区），也不能把命令拖死。 */
  private const val UI_THREAD_TIMEOUT_MS = 600L

  /** 记住「用户希望的状态」：旋转/重建后系统会把状态栏放回来，需要重放一次。 */
  @Volatile
  private var desiredHidden: Boolean? = null

  /**
   * 返回 1 = 已在 UI 线程执行完控制器调用；0 = 失败/超时（前端必须继续保留安全区）。
   */
  @JvmStatic
  fun setStatusBarHidden(activity: Activity, hidden: Boolean): Int {
    desiredHidden = hidden
    if (Looper.myLooper() == Looper.getMainLooper()) {
      return applyNow(activity, hidden)
    }
    val latch = CountDownLatch(1)
    var result = 0
    activity.runOnUiThread {
      result = applyNow(activity, hidden)
      latch.countDown()
    }
    if (!latch.await(UI_THREAD_TIMEOUT_MS, TimeUnit.MILLISECONDS)) {
      Log.w(TAG, "setStatusBarHidden($hidden) 等待 UI 线程超时")
      AppLogBridge.append(activity, "WARN", "statusBar hidden=$hidden 等待 UI 线程超时")
      return 0
    }
    return result
  }

  /**
   * 配置变化（旋转）后重放：系统在 `configChanges` 场景下会把 system bars 重新显示，
   * 不重放就会出现「转一次屏状态栏又回来了」。
   */
  @JvmStatic
  fun reapplyIfHidden(activity: Activity) {
    val wanted = desiredHidden ?: return
    Log.d(TAG, "reapplyIfHidden($wanted) after configuration change")
    setStatusBarHidden(activity, wanted)
  }

  private fun applyNow(activity: Activity, hidden: Boolean): Int {
    return try {
      val controller = WindowCompat.getInsetsController(activity.window, activity.window.decorView)
      controller.systemBarsBehavior = WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
      if (hidden) {
        controller.hide(WindowInsetsCompat.Type.statusBars())
      } else {
        controller.show(WindowInsetsCompat.Type.statusBars())
      }
      AppLogBridge.append(activity, "INFO", "statusBar hidden=$hidden")
      1
    } catch (error: Throwable) {
      Log.e(TAG, "setStatusBarHidden($hidden) failed", error)
      AppLogBridge.append(activity, "WARN", "statusBar hidden=$hidden 失败", error)
      0
    }
  }
}