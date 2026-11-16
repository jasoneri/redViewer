//! 落盘日志（rv-app 自建，Android 上取代「只有 logcat」的现状）。
//!
//! 为什么需要它：
//! - Rust 侧 `android_logger` 只写 logcat（tag `RustRedViewer`），进程一死、手机一拔线，
//!   证据就没了；logcat 需要 adb，非 root 拿不到 tombstone。
//! - wry 把 WebView 的 `console.*` 转发到 logcat 时受 `Logger.shouldLog()` 门禁，
//!   而它读的是 `BuildConfig.DEBUG` —— **release/侧载包里的前端日志一条都不落**。
//! - panic 只写 stderr，Android 上不可靠。
//!
//! 落盘位置（Android）：`getExternalFilesDir(null)/logs`，即
//! `/sdcard/Android/data/jsoneri.redviewer.mobile/files/logs/`。选外部私有目录而不是
//! `filesDir`，是因为前者无需 root、无需 debuggable 就能 `adb pull`。
//!
//! 文件分工（两边各自轮转，互不抢锁）：
//! - `rv.log`   ← 本模块（Rust + 前端桥接）
//! - `java.log` ← `AppLogBridge.kt`（生命周期 / Java 崩溃前的现场）
//! - `crash-*.txt` ← Java 未捕获异常、panic 现场
//! - `session.open` 残留 = 上一次进程非正常结束（原生崩溃、被系统杀）
//!
//! 保留策略（不是「无限写」）：单文件 1 MiB 轮转 × 5 份，整个目录 **7 天 / 8 MiB 双上限**，
//! 超了删最旧的非活动文件。这两个数字取的是滚动日志的主流区间（1–5 MB × 3–5 份、7 天），
//! 对取证够用，对手机存储可以忽略。
use std::fs::{self, File, OpenOptions};
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant, SystemTime};

use log::{Level, LevelFilter, Log, Metadata, Record};

/// 单个日志文件上限。超过就轮转，避免长跑把手机存储写满。
const MAX_BYTES: u64 = 1024 * 1024;
/// 保留的历史文件数（`rv.log` + `rv.1.log` … `rv.{KEEP}.log`）。
const KEEP_FILES: usize = 4;
/// 保留天数：超过这个时间的非活动日志直接删（覆盖 `crash-*` / `rv-share-*` 这类散文件）。
const RETENTION_DAYS: u64 = 7;
/// 整个日志目录的总预算。轮转只保证「单文件不超」，多份 × 两个写入方仍会叠加，
/// 所以再加一道目录级上限：超了从最旧的非活动文件开始删。
const MAX_TOTAL_BYTES: u64 = 8 * 1024 * 1024;
/// 正在写的文件：按体积轮转控制，**不参与**按年龄删除（删掉写入中的 inode 会静默丢日志）。
const ACTIVE_FILES: [&str; 2] = ["rv.log", "java.log"];
/// 前端桥接的限流：一个窗口内最多接收这么多行，超出的丢弃并汇总。
const WEB_BURST: u32 = 240;
const WEB_WINDOW: Duration = Duration::from_secs(5);

const SESSION_FILE: &str = "session.open";
const PANIC_FILE: &str = "panic.log";
/// 启动诊断：目录解析的每一步结果（真机上出现过 rv.log 整个缺席，只有这个文件能说话）。
const BOOT_FILE: &str = "boot.txt";

static SINK: OnceLock<Arc<Sink>> = OnceLock::new();
static LOG_DIR: OnceLock<PathBuf> = OnceLock::new();
static STARTED: AtomicBool = AtomicBool::new(false);

struct SinkState {
  file: Option<File>,
  bytes: u64,
}

struct RateState {
  window: Instant,
  count: u32,
  dropped: u32,
}

pub struct Sink {
  dir: PathBuf,
  state: Mutex<SinkState>,
  rate: Mutex<RateState>,
}

impl Sink {
  fn new(dir: PathBuf) -> Self {
    Self {
      dir,
      state: Mutex::new(SinkState { file: None, bytes: 0 }),
      rate: Mutex::new(RateState { window: Instant::now(), count: 0, dropped: 0 }),
    }
  }

  fn path(&self, index: usize) -> PathBuf {
    if index == 0 {
      self.dir.join("rv.log")
    } else {
      self.dir.join(format!("rv.{index}.log"))
    }
  }

  fn open(&self, state: &mut SinkState) {
    let path = self.path(0);
    let bytes = fs::metadata(&path).map(|meta| meta.len()).unwrap_or(0);
    match OpenOptions::new().create(true).append(true).open(&path) {
      Ok(file) => {
        state.file = Some(file);
        state.bytes = bytes;
      }
      Err(_) => {
        state.file = None;
        state.bytes = 0;
      }
    }
  }

  fn rotate(&self, state: &mut SinkState) {
    state.file = None;
    let _ = fs::remove_file(self.path(KEEP_FILES));
    for index in (1..KEEP_FILES).rev() {
      let from = self.path(index);
      if from.exists() {
        let _ = fs::rename(&from, self.path(index + 1));
      }
    }
    if self.path(0).exists() {
      let _ = fs::rename(self.path(0), self.path(1));
    }
    state.bytes = 0;
  }

  fn write_line(&self, line: &str) {
    let rotated = {
      // 日志里再次 panic 不能把进程锁死：锁中毒时取回内部值继续写。
      let mut state = self.state.lock().unwrap_or_else(|poison| poison.into_inner());
      if state.file.is_none() {
        self.open(&mut state);
      }
      let need = line.len() as u64 + 1;
      let mut rotated = false;
      if state.bytes + need > MAX_BYTES {
        self.rotate(&mut state);
        self.open(&mut state);
        rotated = true;
      }
      if let Some(file) = state.file.as_mut() {
        // 每行 flush：崩溃前最后一行必须已经在磁盘上，这是这套日志唯一的意义。
        if file.write_all(line.as_bytes()).is_ok() && file.write_all(b"\n").is_ok() {
          let _ = file.flush();
          state.bytes += need;
        }
      }
      rotated
    };
    // 轮转后顺手执行目录级清理（锁已释放，避免在持锁期间做一串 fs 调用）。
    if rotated {
      let _ = prune_in(&self.dir);
    }
  }

  /// 前端桥接的入口。限流只对 web 侧生效，Rust 自己的日志不丢。
  fn write_web(&self, level: Level, message: &str) {
    // 窗口到期时把上一窗口的丢弃数补一条 WARN，现场能看出「日志被截过」。
    let mut dropped_summary: Option<u32> = None;
    let allowed = {
      let mut rate = self.rate.lock().unwrap_or_else(|poison| poison.into_inner());
      if rate.window.elapsed() >= WEB_WINDOW {
        if rate.dropped > 0 {
          dropped_summary = Some(rate.dropped);
        }
        rate.dropped = 0;
        rate.count = 0;
        rate.window = Instant::now();
      }
      if rate.count >= WEB_BURST {
        rate.dropped += 1;
        false
      } else {
        rate.count += 1;
        true
      }
    };
    if let Some(dropped) = dropped_summary {
      self.write_line(&format_line(Level::Warn, "applog", 0, &format!("web 日志限流丢弃 {dropped} 行")));
    }
    if allowed {
      self.write_line(&format_line(level, "web", 0, message));
    }
  }
}

fn timestamp() -> String {
  use time::macros::format_description;
  static FORMAT: &[time::format_description::BorrowedFormatItem<'static>] =
    format_description!("[year]-[month]-[day] [hour]:[minute]:[second].[subsecond digits:3]");
  let now = time::OffsetDateTime::now_local().unwrap_or_else(|_| time::OffsetDateTime::now_utc());
  now.format(FORMAT).unwrap_or_else(|_| String::from("0000-00-00 00:00:00.000"))
}

/// 给启动诊断（boot.txt）用的同一格式时间戳，避免两边时间口径不一致。
pub fn now_text() -> String {
  timestamp()
}

/// `2026-11-15 22:41:03.123  INFO  reader-workspace/useReaderRuntime.rs:120  文本`
fn format_line(level: Level, module: &str, line: u32, message: &str) -> String {
  let thread = std::thread::current();
  let name = thread.name().unwrap_or("main");
  if line > 0 {
    format!("{} {:5} [{}] {}:{} {}", timestamp(), level.as_str(), name, module, line, message)
  } else {
    format!("{} {:5} [{}] {} {}", timestamp(), level.as_str(), name, module, message)
  }
}

struct TeeLogger {
  sink: Arc<Sink>,
  #[cfg(target_os = "android")]
  android: android_logger::AndroidLogger,
}

impl Log for TeeLogger {
  fn enabled(&self, metadata: &Metadata<'_>) -> bool {
    metadata.level() <= Level::Debug
  }

  fn log(&self, record: &Record<'_>) {
    if !self.enabled(record.metadata()) {
      return;
    }
    // 先落盘再进 logcat：logcat 只是顺手，磁盘才是取证依据。
    self.sink.write_line(&format_line(
      record.level(),
      record.module_path().unwrap_or("-"),
      record.line().unwrap_or(0),
      &record.args().to_string(),
    ));
    #[cfg(target_os = "android")]
    self.android.log(record);
  }

  fn flush(&self) {}
}

/// 初始化：确定目录、装 logger、装 panic hook、处理上次会话残留标记。
///
/// `dir` 由调用方给出（Android 走 `AppLogBridge.logDir`，其它平台走 `app_log_dir()`）。
/// 重复调用是安全的（返回上一次的结果）。
pub fn init(dir: PathBuf) {
  if STARTED.swap(true, Ordering::SeqCst) {
    return;
  }
  // 目录建不出来也要装 logger：logcat 是上一版唯一的取证通道，不能因为落盘失败一起丢掉。
  let file_ready = fs::create_dir_all(&dir).is_ok();
  let dir = dir.canonicalize().unwrap_or(dir);
  let _ = LOG_DIR.set(dir.clone());
  let sink = Arc::new(Sink::new(dir.clone()));
  let _ = SINK.set(Arc::clone(&sink));

  let logger = TeeLogger {
    sink: Arc::clone(&sink),
    #[cfg(target_os = "android")]
    android: android_logger::AndroidLogger::new(
      android_logger::Config::default()
        .with_max_level(LevelFilter::Debug)
        .with_tag("RustRedViewer"),
    ),
  };
  // 注册失败就是「rv.log 一个字都不会写」，必须留痕（真机上出现过只有 java.log 的情况）。
  let registered = log::set_boxed_logger(Box::new(logger)).is_ok();
  if registered {
    log::set_max_level(LevelFilter::Debug);
  }
  {
    let boot = dir.join(BOOT_FILE);
    if let Ok(mut file) = OpenOptions::new().create(true).append(true).open(&boot) {
      let _ = writeln!(file, "logger_registered: {registered}\ndir_writable: {file_ready}");
      let _ = file.flush();
    }
  }

  install_panic_hook();

  // 每次启动先按「7 天 / 8 MiB」清一遍：用户可能几个月不打开日志面板，
  // 清理不能只依赖「打开面板」或「轮转」这两个稀疏时机。
  let pruned = prune_in(&dir);

  let session = dir.join(SESSION_FILE);
  if let Ok(previous) = fs::read_to_string(&session) {
    log::error!(
      "上一次会话未正常结束（session.open 起始于 {}），上一进程可能崩溃或被系统杀死",
      previous.trim()
    );
  }
  let _ = fs::write(&session, timestamp());

  if !file_ready {
    log::warn!("applog 目录不可写，落盘日志降级为仅 logcat：{}", dir.display());
  }
  log::info!(
    "applog 就绪：{}（单文件 {} 字节 × {} 份；保留 {} 天 / 总上限 {} 字节；启动清理 {} 个文件、释放 {} 字节）",
    dir.display(),
    MAX_BYTES,
    KEEP_FILES + 1,
    RETENTION_DAYS,
    MAX_TOTAL_BYTES,
    pruned.removed,
    pruned.freed
  );
  log_environment();
}

fn log_environment() {
  log::info!(
    "env os={} arch={} target={} profile={}",
    std::env::consts::OS,
    std::env::consts::ARCH,
    std::env::consts::FAMILY,
    if cfg!(debug_assertions) { "debug" } else { "release" }
  );
}

/// panic 必须留下现场：默认 hook 在 Android 上只写 stderr，logcat 里不可靠。
/// 这里额外直写 `panic.log`（不走日志锁 —— 若 panic 发生在持有日志锁时，走锁会死锁）。
fn install_panic_hook() {
  let default_hook = std::panic::take_hook();
  std::panic::set_hook(Box::new(move |info| {
    let location = info
      .location()
      .map(|loc| format!("{}:{}", loc.file(), loc.line()))
      .unwrap_or_else(|| String::from("<unknown>"));
    let payload = info
      .payload()
      .downcast_ref::<&str>()
      .map(|text| (*text).to_string())
      .or_else(|| info.payload().downcast_ref::<String>().cloned())
      .unwrap_or_else(|| String::from("<non-string panic payload>"));
    let backtrace = std::backtrace::Backtrace::force_capture().to_string();
    let report = format!(
      "===== rv panic =====\nwhen: {}\nwhere: {}\npayload: {}\nbacktrace:\n{}\n",
      timestamp(),
      location,
      payload,
      backtrace
    );
    if let Some(dir) = LOG_DIR.get() {
      if let Ok(mut file) = OpenOptions::new().create(true).append(true).open(dir.join(PANIC_FILE)) {
        let _ = file.write_all(report.as_bytes());
        let _ = file.flush();
      }
    }
    // 保持原行为：stderr/logcat 里仍然能看到 panic 首行。
    default_hook(info);
  }));
}

/// 正常退出：删掉会话标记，另存一次退出时间。
pub fn mark_clean_exit() {
  if let Some(dir) = LOG_DIR.get() {
    let _ = fs::remove_file(dir.join(SESSION_FILE));
    let _ = fs::write(dir.join("last-exit.txt"), timestamp());
    log::info!("applog 正常退出标记已写入");
  }
  // 退出也清一遍：启动清理只在进程起来时跑，长期「打开即锁屏」的机器也该收敛。
  let (removed, freed) = prune();
  if removed > 0 {
    log::info!("applog 退出清理：{} 个文件 / {} 字节", removed, freed);
  }
}

/// 前端桥接入口（`app_log_append`）。等级用前端那套小写字符串，非法值按 info。
pub fn append_from_web(entries: Vec<(String, String)>) {
  let Some(sink) = SINK.get() else { return };
  for (level, message) in entries {
    let level = match level.as_str() {
      "debug" => Level::Debug,
      "warn" => Level::Warn,
      "error" => Level::Error,
      _ => Level::Info,
    };
    sink.write_web(level, &message);
  }
}

pub fn dir() -> Option<PathBuf> {
  LOG_DIR.get().cloned()
}

/// 目录内属于这套日志体系、可以被清理的文件名。
fn is_managed(name: &str) -> bool {
  if ACTIVE_FILES.contains(&name) || name == PANIC_FILE || name == BOOT_FILE {
    return true;
  }
  if name.starts_with("crash-") && name.ends_with(".txt") {
    return true;
  }
  if name.starts_with("rv-share-") && name.ends_with(".log") {
    return true;
  }
  let rotated = |prefix: &str| {
    name
      .strip_prefix(prefix)
      .and_then(|rest| rest.strip_suffix(".log"))
      .map(|digits| !digits.is_empty() && digits.chars().all(|ch| ch.is_ascii_digit()))
      .unwrap_or(false)
  };
  rotated("rv.") || rotated("java.")
}

struct PruneReport {
  removed: usize,
  freed: u64,
}

/// 目录级清理：先按年龄（`RETENTION_DAYS`），再按总预算（`MAX_TOTAL_BYTES`）。
///
/// 返回删了多少、省了多少字节 —— 由调用方决定要不要写日志
/// （在 `write_line` 里清理时不能再记日志，否则轮转 → 清理 → 写日志 会自激）。
fn prune_in(dir: &Path) -> PruneReport {
  let now = SystemTime::now();
  let retention = Duration::from_secs(RETENTION_DAYS * 24 * 60 * 60);
  let mut report = PruneReport { removed: 0, freed: 0 };
  let mut kept: Vec<(SystemTime, u64, PathBuf, bool)> = Vec::new();

  for entry in fs::read_dir(dir).into_iter().flatten().flatten() {
    let name = match entry.file_name().into_string() {
      Ok(name) => name,
      Err(_) => continue,
    };
    if !is_managed(&name) {
      continue;
    }
    let metadata = match entry.metadata() {
      Ok(metadata) if metadata.is_file() => metadata,
      _ => continue,
    };
    let size = metadata.len();
    let modified = metadata.modified().unwrap_or(now);
    let active = ACTIVE_FILES.contains(&name.as_str());
    let expired = !active && now.duration_since(modified).map(|age| age > retention).unwrap_or(false);
    if expired {
      if fs::remove_file(entry.path()).is_ok() {
        report.removed += 1;
        report.freed += size;
      }
      continue;
    }
    kept.push((modified, size, entry.path(), active));
  }

  let mut total: u64 = kept.iter().map(|(_, size, _, _)| *size).sum();
  if total > MAX_TOTAL_BYTES {
    // 非活动文件先删、同组内最旧先删；活动文件只靠自身轮转收缩。
    kept.sort_by_key(|(modified, _, _, active)| (std::cmp::Reverse(*active), *modified));
    for (_, size, path, active) in &kept {
      if total <= MAX_TOTAL_BYTES {
        break;
      }
      if *active {
        continue;
      }
      if fs::remove_file(path).is_ok() {
        total = total.saturating_sub(*size);
        report.removed += 1;
        report.freed += *size;
      }
    }
  }

  report
}

/// 对外的清理入口（命令 / 启动时用），返回 (删除数, 释放字节)。
pub fn prune() -> (usize, u64) {
  LOG_DIR
    .get()
    .map(|dir| {
      let report = prune_in(dir);
      (report.removed, report.freed)
    })
    .unwrap_or((0, 0))
}

/// 保留策略（给 UI 显示，避免前端另写一份会漂移的数字）。
pub struct Policy {
  pub retention_days: u64,
  pub max_total_bytes: u64,
  pub max_file_bytes: u64,
  pub files_per_log: usize,
}

pub fn policy() -> Policy {
  Policy {
    retention_days: RETENTION_DAYS,
    max_total_bytes: MAX_TOTAL_BYTES,
    max_file_bytes: MAX_BYTES,
    // 当前文件 + KEEP_FILES 份历史（`rv.log` + `rv.1..4.log`）。
    files_per_log: KEEP_FILES + 1,
  }
}

fn files_in(dir: &Path) -> Vec<PathBuf> {
  let mut result = Vec::new();
  for name in ["rv.log", "java.log", PANIC_FILE, BOOT_FILE] {
    let path = dir.join(name);
    if path.exists() {
      result.push(path);
    }
  }
  for index in 1..=KEEP_FILES {
    for name in [format!("rv.{index}.log"), format!("java.{index}.log")] {
      let path = dir.join(name);
      if path.exists() {
        result.push(path);
      }
    }
  }
  // crash-*.txt 没有固定序号，按修改时间新→旧排。
  let mut crashes: Vec<(SystemTime, PathBuf)> = fs::read_dir(dir)
    .into_iter()
    .flatten()
    .flatten()
    .filter_map(|entry| {
      let path = entry.path();
      let name = path.file_name()?.to_string_lossy().to_string();
      if !name.starts_with("crash-") || !name.ends_with(".txt") {
        return None;
      }
      let modified = entry.metadata().ok()?.modified().ok()?;
      Some((modified, path))
    })
    .collect();
  crashes.sort_by(|left, right| right.0.cmp(&left.0));
  result.extend(crashes.into_iter().take(3).map(|(_, path)| path));
  result
}

/// 按「从新到旧」的顺序列出可读日志文件（含 panic/crash），供分享与查看。
pub fn files() -> Vec<PathBuf> {
  LOG_DIR.get().map(|dir| files_in(dir)).unwrap_or_default()
}

pub fn current_bytes() -> u64 {
  files().iter().filter_map(|path| fs::metadata(path).ok()).map(|meta| meta.len()).sum()
}

/// 读尾部 `max_lines` 行。跨 `rv.log` 与历史文件按「新→旧」拼，够数就停。
pub fn tail(max_lines: usize) -> String {
  LOG_DIR.get().map(|dir| tail_in(dir, max_lines)).unwrap_or_default()
}

fn tail_in(dir: &Path, max_lines: usize) -> String {
  let mut collected: Vec<String> = Vec::new();
  for path in files_in(dir) {
    if collected.len() >= max_lines {
      break;
    }
    let Ok(mut file) = File::open(&path) else { continue };
    let size = file.metadata().map(|meta| meta.len()).unwrap_or(0);
    if size == 0 {
      continue;
    }
    // 每行平均 120 字节足够覆盖；读不到再从文件头补一块。
    let window = (max_lines.saturating_sub(collected.len()) as u64 * 240).min(size);
    let offset = size.saturating_sub(window);
    if file.seek(SeekFrom::Start(offset)).is_err() {
      continue;
    }
    let mut buffer = Vec::new();
    if file.read_to_end(&mut buffer).is_err() {
      continue;
    }
    let text = String::from_utf8_lossy(&buffer).to_string();
    let mut lines: Vec<String> = text.lines().map(|line| line.to_string()).collect();
    // 从中间截断时，第一行大概率是残行，丢掉。
    if offset > 0 && lines.len() > 1 {
      lines.remove(0);
    }
    lines.reverse();
    let mut chunk = lines;
    chunk.truncate(max_lines.saturating_sub(collected.len()));
    collected.extend(chunk);
  }
  collected.reverse();
  collected.join("\n")
}

pub fn clear() -> Result<(), String> {
  let dir = dir().ok_or_else(|| String::from("日志目录尚未初始化"))?;
  let mut failures = Vec::new();
  // 先拆掉 sink 持有的活动文件句柄：删除被打开的 rv.log 会 unlink 该 inode，
  // 而 write_line 只在 file.is_none() 时重开 —— 不重置的话，清空后的 Rust 日志会
  // 一直写进已删除的 inode，直到下一次 1 MiB 轮转才恢复，现场证据静默丢失。
  // （Kotlin 侧 AppLogBridge 每次 append 都重开文件，无需同等处理。）
  if let Some(sink) = SINK.get() {
    let mut state = sink.state.lock().unwrap_or_else(|poison| poison.into_inner());
    state.file = None;
    state.bytes = 0;
  }
  for entry in fs::read_dir(&dir).map_err(|err| format!("读取日志目录失败: {err}"))?.flatten() {
    let path = entry.path();
    if !path.is_file() {
      continue;
    }
    let name = path.file_name().map(|name| name.to_string_lossy().to_string()).unwrap_or_default();
    let managed = name.ends_with(".log") || name.starts_with("crash-") || name == SESSION_FILE;
    if !managed {
      continue;
    }
    // 句柄已重置，下一次 write_line 会重新创建并从头计数。
    if let Err(err) = fs::remove_file(&path) {
      failures.push(format!("{name}: {err}"));
    }
  }
  if failures.is_empty() {
    Ok(())
  } else {
    Err(failures.join("; "))
  }
}

/// 分享前把「所有日志」拼成一份快照，避免 ACTION_SEND 带一堆文件。
pub fn snapshot() -> Result<PathBuf, String> {
  let dir = dir().ok_or_else(|| String::from("日志目录尚未初始化"))?;
  let stamp = timestamp().replace([' ', ':', '.'], "-");
  let target = dir.join(format!("rv-share-{stamp}.log"));
  let mut file = File::create(&target).map_err(|err| format!("创建日志快照失败: {err}"))?;
  let header = format!(
    "rv-app log snapshot\ncreated: {}\nfiles: rv.log / java.log / panic.log / crash-*.txt\n\n",
    timestamp()
  );
  file.write_all(header.as_bytes()).map_err(|err| err.to_string())?;
  for path in files() {
    let name = path.file_name().map(|name| name.to_string_lossy().to_string()).unwrap_or_default();
    if name.starts_with("rv-share-") {
      continue;
    }
    let _ = writeln!(file, "\n===== {name} =====");
    match fs::read(&path) {
      Ok(bytes) => {
        let _ = file.write_all(&bytes);
      }
      Err(err) => {
        let _ = writeln!(file, "<read failed: {err}>");
      }
    }
  }
  let _ = file.flush();
  Ok(target)
}

/// 清掉旧的分享快照（保留最近 3 份，避免目录膨胀）。
pub fn prune_snapshots() {
  let Some(dir) = dir() else { return };
  let mut snapshots: Vec<(SystemTime, PathBuf)> = fs::read_dir(&dir)
    .into_iter()
    .flatten()
    .flatten()
    .filter_map(|entry| {
      let path = entry.path();
      let name = path.file_name()?.to_string_lossy().to_string();
      if !name.starts_with("rv-share-") {
        return None;
      }
      Some((entry.metadata().ok()?.modified().ok()?, path))
    })
    .collect();
  snapshots.sort_by(|left, right| right.0.cmp(&left.0));
  for (_, path) in snapshots.into_iter().skip(3) {
    let _ = fs::remove_file(path);
  }
}

#[allow(dead_code)]
fn ensure_dir(path: &Path) -> bool {
  fs::create_dir_all(path).is_ok()
}

#[cfg(test)]
mod tests {
  use super::*;

  fn temp_dir(tag: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!("rv-applog-test-{tag}-{}", std::process::id()));
    let _ = fs::remove_dir_all(&dir);
    fs::create_dir_all(&dir).unwrap();
    dir
  }

  #[test]
  fn rotation_keeps_bounded_files() {
    let dir = temp_dir("rotate");
    let sink = Sink::new(dir.clone());
    // 每行 64 KiB：必须真的超过 MAX_BYTES 才会走到轮转分支（早先写成 8×2 KiB 是空转）。
    let line = "x".repeat(64 * 1024);
    for _ in 0..24 {
      sink.write_line(&format!("{} {}", timestamp(), line));
    }
    let newest = fs::metadata(dir.join("rv.log")).unwrap().len();
    assert!(newest <= MAX_BYTES, "活动文件 {newest} 超过单文件上限 {MAX_BYTES}");
    assert!(dir.join("rv.1.log").exists(), "轮转后应产生 rv.1.log");
    let _ = fs::remove_dir_all(dir);
  }

  #[test]
  fn prune_removes_expired_inactive_files() {
    let dir = temp_dir("prune-age");
    let old = dir.join("rv.1.log");
    fs::write(&old, b"old").unwrap();
    {
      let file = OpenOptions::new().write(true).open(&old).unwrap();
      file
        .set_times(
          fs::FileTimes::new()
            .set_modified(SystemTime::now() - Duration::from_secs(8 * 24 * 60 * 60)),
        )
        .unwrap();
    }
    let active = dir.join("rv.log");
    fs::write(&active, b"fresh").unwrap();

    let report = prune_in(&dir);
    assert_eq!(report.removed, 1);
    assert!(!old.exists(), "超过 7 天的历史文件应被删除");
    // 活动文件（写入中的 inode）绝不能按年龄删：删了会静默丢日志。
    assert!(active.exists(), "活动文件不能参与年龄清理");
    let _ = fs::remove_dir_all(dir);
  }

  #[test]
  fn prune_respects_total_budget_without_touching_active() {
    let dir = temp_dir("prune-budget");
    for index in 1..=10u32 {
      fs::write(dir.join(format!("rv.{index}.log")), vec![b'x'; 1024 * 1024]).unwrap();
    }
    let active = dir.join("rv.log");
    fs::write(&active, vec![b'y'; 1024 * 1024]).unwrap();

    prune_in(&dir);

    let total: u64 = fs::read_dir(&dir)
      .unwrap()
      .flatten()
      .filter_map(|entry| entry.metadata().ok())
      .map(|metadata| metadata.len())
      .sum();
    assert!(total <= MAX_TOTAL_BYTES, "清理后总占用 {total} 仍超预算 {MAX_TOTAL_BYTES}");
    assert!(active.exists(), "活动文件不能参与预算清理");
    let _ = fs::remove_dir_all(dir);
  }

  #[test]
  fn tail_reads_newest_lines_last() {
    let dir = temp_dir("tail");
    let sink = Sink::new(dir.clone());
    for index in 0..6 {
      sink.write_line(&format!("line-{index}"));
    }
    let text = tail_in(&dir, 3);
    let lines: Vec<&str> = text.lines().collect();
    assert_eq!(lines.len(), 3);
    assert!(lines[2].ends_with("line-5"));
    let _ = fs::remove_dir_all(dir);
  }
}