package jsoneri.redviewer.mobile

import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.provider.Settings
import android.util.Log
import androidx.core.content.FileProvider
import java.io.File

/**
 * 应用内升级的最后一步：把下载好的 APK 交给系统安装器。
 *
 * 为什么不是 `ACTION_VIEW` + `file://`：Android 7（API 24）起向别的应用暴露 `file://`
 * 会抛 `FileUriExposedException`，必须走 FileProvider 的 `content://`。路径复用
 * `AppLogBridge.share` 已经在用的 `cacheDir` + `<cache-path>`（`res/xml/file_paths.xml`），
 * authority 与 gen 模板里的 provider 一致（`${applicationId}.fileprovider`）。
 *
 * 三个方法都是 `@JvmStatic`：Rust 侧用 `call_static_method` 按名字调用（见 lib.rs
 * `install_apk_on_main_thread`），release 构建 `isMinifyEnabled = true`，所以
 * `scripts/android-tools.ps1` 的 keep 规则里必须带上本类，否则只在 release 里
 * NoSuchMethodError。
 *
 * 所有入口都在 Android 主线程被调用（Rust 用 `run_on_main_thread` 调度）：
 * `startActivity` 从后台线程发起虽然不崩，但会让安装器抢焦点时机的行为变得不可预期。
 */
object ApkInstaller {
  private const val TAG = "ApkInstaller"
  private const val APK_MIME = "application/vnd.android.package-archive"

  /**
   * 当前应用是否被允许安装未知来源应用。
   *
   * API 26 起是逐应用授权（`canRequestPackageInstalls`），低版本由系统设置里的全局开关
   * 控制、系统自己也查不出来，所以一律返回 true —— 让安装器自己去弹提示，比在这里
   * 误判成「没权限」而把用户挡在设置页更好。
   */
  @JvmStatic
  fun canInstall(context: Context): Boolean {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return true
    return try {
      context.packageManager.canRequestPackageInstalls()
    } catch (error: Throwable) {
      Log.e(TAG, "canRequestPackageInstalls failed", error)
      AppLogBridge.append(context, "WARN", "查询安装未知应用权限失败：${error.javaClass.simpleName}: ${error.message}")
      // 查不出来时不要谎报「可以装」：调用方会因此直接拉起安装器，失败后用户拿不到任何入口。
      false
    }
  }

  /** 打开本应用的「安装未知应用」设置页（带包名，用户不用自己找）。 */
  @JvmStatic
  fun openInstallSettings(context: Context) {
    try {
      val intent = Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES).apply {
        data = Uri.parse("package:${context.packageName}")
        addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
      }
      context.startActivity(intent)
      AppLogBridge.append(context, "INFO", "已打开「安装未知应用」设置页")
    } catch (error: Throwable) {
      Log.e(TAG, "openInstallSettings failed", error)
      AppLogBridge.append(context, "ERROR", "打开安装权限设置失败：${error.javaClass.simpleName}: ${error.message}")
      throw IllegalStateException("无法打开「安装未知应用」设置页：${error.message ?: error.javaClass.simpleName}", error)
    }
  }

  /**
   * 拉起系统安装器。文件必须位于 FileProvider 声明过的目录（这里是 `cacheDir` 根）。
   *
   * `FLAG_ACTIVITY_NEW_TASK` 是给「Context 不是 Activity」的兜底；真正发起的调用来自
   * Activity 时它也不会改变行为。失败一律抛 `IllegalStateException`：Rust 侧会把
   * JNI 异常转成 `Err` 字符串，前端就能提示具体原因，而不是静默什么都没发生。
   */
  @JvmStatic
  fun install(context: Context, apkPath: String) {
    val file = File(apkPath)
    if (!file.isFile || file.length() <= 0L) {
      AppLogBridge.append(context, "ERROR", "安装包不存在或为空：$apkPath")
      throw IllegalStateException("安装包不存在或为空：$apkPath")
    }
    try {
      val authority = context.packageName + ".fileprovider"
      val uri = FileProvider.getUriForFile(context, authority, file)
      val intent = Intent(Intent.ACTION_VIEW).apply {
        setDataAndType(uri, APK_MIME)
        addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
        addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
      }
      context.startActivity(intent)
      AppLogBridge.append(context, "INFO", "已拉起系统安装器：${file.name}（${file.length()} 字节）")
    } catch (error: Throwable) {
      Log.e(TAG, "install failed", error)
      AppLogBridge.append(context, "ERROR", "拉起安装器失败：${error.javaClass.simpleName}: ${error.message}")
      throw IllegalStateException("拉起安装器失败：${error.message ?: error.javaClass.simpleName}", error)
    }
  }
}