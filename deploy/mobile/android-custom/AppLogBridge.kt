package jsoneri.redviewer.mobile

import android.app.Activity
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.util.Log
import androidx.core.content.FileProvider
import java.io.File
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale

/**
 * Java/Kotlin 侧落盘日志。
 *
 * Rust 侧（`applog.rs`）写 `rv.log`，这里写 `java.log` —— 两套轮转各管各的文件，不抢锁。
 * 分工是刻意的：Java 未捕获异常发生在进程块死之前（Rust 的 panic hook 抓不到），
 * 而 WebView 渲染进程被 OOM 杀死时，只有生命周期/TriMemory 这些 Java 回调还留着最后一帧线索。
 *
 * 目录与 Rust 一致：`getExternalFilesDir(null)/logs`，无需 root 即可 `adb pull`。
 * 分享走 `cacheDir` + FileProvider：`filesDir`/外部私有目录在 Android 11+ 的文件管理器里
 * 用户根本进不去，分享面板是唯一不依赖 adb 的取走方式。
 */
object AppLogBridge {
  private const val TAG = "rv-applog"
  private const val DIR_NAME = "logs"
  private const val JAVA_LOG = "java.log"
  private const val MAX_BYTES = 1024L * 1024L
  private const val KEEP_FILES = 4
  private const val SESSION_FILE = "session.open"
  private const val CRASH_TAIL_LINES = 40
  /** 与 Rust `applog::RETENTION_DAYS` 同口径：Java 侧只管自己的文件，不动 rv*.log。 */
  private const val RETENTION_DAYS = 7L
  private const val MAX_CRASH_FILES = 5

  private val lock = Any()
  private val stamp = object : ThreadLocal<SimpleDateFormat>() {
    override fun initialValue(): SimpleDateFormat = SimpleDateFormat("yyyy-MM-dd HH:mm:ss.SSS", Locale.US)
  }
  private val fileStamp = object : ThreadLocal<SimpleDateFormat>() {
    override fun initialValue(): SimpleDateFormat = SimpleDateFormat("yyyyMMdd-HHmmss", Locale.US)
  }

  private fun now(): String = stamp.get()?.format(Date()) ?: "?"

  /** Rust 在 setup 阶段通过 JNI 取这个目录；创建失败也要返回一个可用路径。 */
  @JvmStatic
  fun logDir(context: Context): String {
    val base = context.getExternalFilesDir(null) ?: context.filesDir
    val dir = File(base, DIR_NAME)
    if (!dir.isDirectory) dir.mkdirs()
    return dir.absolutePath
  }

  /**
   * 装未捕获异常处理器 + 写会话头。
   *
   * 必须链到原处理器：不链的话系统不会弹出/记录崩溃，反而更难查。写盘失败也不能吃掉原异常。
   */
  @JvmStatic
  fun install(context: Context) {
    val previous = Thread.getDefaultUncaughtExceptionHandler()
    Thread.setDefaultUncaughtExceptionHandler { thread, error ->
      try {
        writeCrash(context, thread, error)
      } catch (inner: Throwable) {
        Log.e(TAG, "writeCrash failed", inner)
      }
      previous?.uncaughtException(thread, error)
    }
    pruneOldFiles(context)
    append(context, "INFO", "session start device=${Build.MANUFACTURER} ${Build.MODEL} release=${Build.VERSION.RELEASE} api=${Build.VERSION.SDK_INT} display=${Build.DISPLAY}")
  }

  /**
   * 启动清理：崩场文件只留最近 5 份、轮转历史超过 7 天就删。
   *
   * 只处理 `java.*` 与 `crash-*`，把 `rv*.log` 留给 Rust 侧（各自管理自己的写入句柄，
   * 互相删会把正在写的文件变成「已 unlink 的 inode」，日志会静默消失）。
   */
  private fun pruneOldFiles(context: Context) {
    try {
      val dir = File(logDir(context))
      val files = dir.listFiles()?.filter { it.isFile } ?: return
      files.filter { it.name.startsWith("crash-") && it.name.endsWith(".txt") }
        .sortedByDescending { it.lastModified() }
        .drop(MAX_CRASH_FILES)
        .forEach { it.delete() }
      val cutoff = System.currentTimeMillis() - RETENTION_DAYS * 24L * 60L * 60L * 1000L
      files.filter { it.name.startsWith("java.") && it.name.endsWith(".log") && it.lastModified() < cutoff }
        .forEach { it.delete() }
    } catch (error: Throwable) {
      Log.e(TAG, "pruneOldFiles failed", error)
    }
  }

  /**
   * 生命周期 / 渲染进程 / 内存压力日志。
   *
   * 这几类事件是「闪退但没有任何 JS 异常」时唯一能对上的时间线：
   * WebView 渲染进程被系统回收时，主进程只会收到 onTrimMemory，不会有 JS 栈。
   *
   * `error` 不为空时把栈的前几帧压进同一行：满屏 `javaClass: message` 没法定位，而完整栈
   * 只进 logcat（还得连电脑）。
   */
  @JvmStatic
  fun append(context: Context, level: String, message: String, error: Throwable? = null) {
    try {
      val detail = error
        ?.stackTraceToString()
        ?.lineSequence()
        ?.filter { it.isNotBlank() }
        ?.take(4)
        ?.joinToString(" ⏵ ")
      write(context, level, if (detail.isNullOrBlank()) message else "$message ⏵ $detail")
    } catch (inner: Throwable) {
      Log.e(TAG, "append failed: $message", inner)
    }
  }

  /** 正常退出：删掉会话标记（Rust 的 RunEvent::Exit 之外的第二道保险）。 */
  @JvmStatic
  fun markCleanExit(context: Context) {
    try {
      val marker = File(logDir(context), SESSION_FILE)
      if (marker.exists()) marker.delete()
      append(context, "INFO", "session end (activity destroyed)")
    } catch (error: Throwable) {
      Log.e(TAG, "markCleanExit failed", error)
    }
  }

  /**
   * 分享一份日志给外部应用（微信/邮件/文件传输）。
   *
   * 先用 `cacheDir` 做副本：FileProvider 的 `cache-path` 是模板自带的，比把外部私有目录
   * 直接暴露给 provider 更保险（gen/ 每次重生成都会回到模板）。
   */
  @JvmStatic
  fun share(activity: Activity, path: String): String {
    val source = File(path)
    if (!source.exists()) return "日志文件不存在：$path"
    return try {
      // 只允许分享日志目录内的真实文件：canonicalFile 解析符号链接/相对跳转后仍须
      // 落在 logDir 之内。用 File 层级判断而不是字符串前缀，否则 `logDir-evil` 这种
      // 兄弟目录会被误放行。
      val logRoot = File(logDir(activity)).canonicalFile
      val canonical = source.canonicalFile
      var cursor: File? = canonical
      var inside = false
      while (cursor != null) {
        if (cursor == logRoot) { inside = true; break }
        cursor = cursor.parentFile
      }
      if (!inside) {
        Log.w(TAG, "share rejected, outside logDir: $path")
        return "仅允许分享应用日志目录内的文件"
      }
      val shareDir = File(activity.cacheDir, "log-share").apply { mkdirs() }
      // 只留最近 3 份缓存副本，避免分享目录自己膨胀。
      shareDir.listFiles()?.sortedByDescending { it.lastModified() }?.drop(2)?.forEach { it.delete() }
      val target = File(shareDir, canonical.name)
      canonical.copyTo(target, overwrite = true)

      val authority = activity.packageName + ".fileprovider"
      val uri: Uri = FileProvider.getUriForFile(activity, authority, target)
      val intent = Intent(Intent.ACTION_SEND).apply {
        type = "text/plain"
        putExtra(Intent.EXTRA_STREAM, uri)
        putExtra(Intent.EXTRA_SUBJECT, "rv-app 运行日志")
        addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
      }
      activity.startActivity(Intent.createChooser(intent, "分享运行日志"))
      append(activity, "INFO", "日志分享面板已打开：${target.name}")
      "已打开分享面板（${target.name}）"
    } catch (error: Throwable) {
      Log.e(TAG, "share failed", error)
      append(activity, "ERROR", "日志分享失败：${error.javaClass.simpleName}: ${error.message}")
      "分享失败：${error.message ?: error.javaClass.simpleName}（文件在 $path）"
    }
  }

  private fun write(context: Context, level: String, message: String) {
    synchronized(lock) {
      val dir = File(logDir(context))
      val current = File(dir, JAVA_LOG)
      if (current.length() > MAX_BYTES) rotate(dir)
      current.appendText("${now()} $level $message\n")
    }
  }

  /**
   * 轮转命名必须和 Rust 侧 `applog::files_in` 对齐（`java.1.log`…`java.4.log`），
   * 否则分享快照会漏掉 Java 侧的历史文件。
   */
  private fun rotate(dir: File) {
    File(dir, "java.$KEEP_FILES.log").delete()
    for (index in KEEP_FILES - 1 downTo 1) {
      val from = File(dir, "java.$index.log")
      if (from.exists()) from.renameTo(File(dir, "java.${index + 1}.log"))
    }
    val current = File(dir, JAVA_LOG)
    if (current.exists()) current.renameTo(File(dir, "java.1.log"))
  }

  private fun writeCrash(context: Context, thread: Thread, error: Throwable) {
    synchronized(lock) {
      val dir = File(logDir(context))
      val file = File(dir, "crash-${fileStamp.get()?.format(Date()) ?: System.currentTimeMillis()}.txt")
      val tail = File(dir, JAVA_LOG).takeIf { it.exists() }?.readLines()?.takeLast(CRASH_TAIL_LINES)
      val report = buildString {
        appendLine("===== rv java crash =====")
        appendLine("when: ${now()}")
        appendLine("thread: ${thread.name}")
        appendLine(
          "device: ${Build.MANUFACTURER} ${Build.MODEL} / Android ${Build.VERSION.RELEASE} (API ${Build.VERSION.SDK_INT}) / ${Build.DISPLAY}"
        )
        appendLine("exception: ${error.javaClass.name}: ${error.message}")
        appendLine("stack:")
        error.stackTraceToString().let { appendLine(it) }
        if (!tail.isNullOrEmpty()) {
          appendLine("----- java.log tail -----")
          tail.forEach { appendLine(it) }
        }
      }
      file.writeText(report)
      // 崩溃现场同时抄一份到 java.log：分享时不用再单独挑文件。
      File(dir, JAVA_LOG).appendText("${now()} ERROR crash captured → ${file.name}\n")
      // 会话标记留着：下次启动 Rust 侧会据此报「上一次会话未正常结束」。
      File(dir, SESSION_FILE).writeText(now())
    }
  }
}