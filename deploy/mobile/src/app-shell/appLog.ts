// 前端 → 落盘日志桥（Rust 侧 `applog.rs` / Kotlin 侧 `AppLogBridge.kt`）。
//
// 为什么不是 console 就完事：wry 把 WebView 的 console 转发到 logcat 时受
// `BuildConfig.DEBUG` 门禁（`Logger.shouldLog()`），release/侧载包里前端日志一条都不落。
// 阅读器闪退这类「JS 异常 + 原生崩溃」混在一起的现场，必须由我们自己把行写到文件里。
//
// 纪律：
// - 一次 IPC 一批行（`app_log_append` 收数组），不做每行一次 invoke；
// - 每分钟上限 + 超限只留一条汇总，避免一个死循环把手机写满；
// - 任何一步失败都静默降级（控制台还在），日志系统本身绝不能成为新的崩溃源。

export type AppLogLevel = 'debug' | 'info' | 'warn' | 'error'

type LogEntry = { level: AppLogLevel; message: string }
type InvokeFn = (command: string, args?: Record<string, unknown>) => Promise<unknown>

const FLUSH_DELAY_MS = 400
const MAX_PENDING = 200
const MAX_LINES_PER_MINUTE = 600
const MAX_MESSAGE_LENGTH = 2000

const pending: LogEntry[] = []
let flushTimer: number | null = null
let installed = false
let invokeBroken = false
let invokePromise: Promise<InvokeFn | null> | null = null
let windowStart = Date.now()
let windowCount = 0
let windowDropped = 0

function hasTauriRuntime(): boolean {
  return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window
}

/** 动态 import：浏览器/纯 web 预览里没有原生命令，模块加载期不能因此炸掉。 */
function loadInvoke(): Promise<InvokeFn | null> {
  if (!hasTauriRuntime() || invokeBroken) return Promise.resolve(null)
  if (!invokePromise) {
    invokePromise = import('@tauri-apps/api/core')
      .then((module) => module.invoke as InvokeFn)
      .catch(() => {
        invokeBroken = true
        return null
      })
  }
  return invokePromise
}

function safeStringify(value: unknown): string {
  if (value === undefined) return ''
  if (typeof value === 'string') return value
  if (value instanceof Error) return `${value.name}: ${value.message}`
  try {
    const seen = new WeakSet<object>()
    return JSON.stringify(value, (_key, item) => {
      if (typeof item === 'object' && item !== null) {
        if (seen.has(item)) return '[circular]'
        seen.add(item)
      }
      return item
    }) ?? String(value)
  } catch {
    return String(value)
  }
}

function truncate(text: string): string {
  return text.length > MAX_MESSAGE_LENGTH ? `${text.slice(0, MAX_MESSAGE_LENGTH)}…(${text.length - MAX_MESSAGE_LENGTH} 字截断)` : text
}

/** 每分钟配额：超了只记一次汇总，下一次窗口重置时补记丢弃行数。 */
function consumeBudget(): boolean {
  const now = Date.now()
  if (now - windowStart >= 60_000) {
    if (windowDropped > 0) {
      push({ level: 'warn', message: `[applog] 前端日志限流丢弃 ${windowDropped} 行` })
    }
    windowStart = now
    windowCount = 0
    windowDropped = 0
  }
  if (windowCount >= MAX_LINES_PER_MINUTE) {
    windowDropped += 1
    return false
  }
  windowCount += 1
  return true
}

function push(entry: LogEntry, immediate = false) {
  pending.push({ level: entry.level, message: truncate(entry.message) })
  if (pending.length > MAX_PENDING) pending.splice(0, pending.length - MAX_PENDING)
  // 面包屑与 error 立即落盘：原生崩溃会把「还没 flush 的 ≤400ms」整批带走，
  // 而进入 reader 那一行面包屑恰好就落在这个窗口里。
  if (immediate) void flushAppLog()
  else scheduleFlush()
}

function scheduleFlush() {
  if (flushTimer !== null || typeof window === 'undefined') return
  flushTimer = window.setTimeout(() => {
    flushTimer = null
    void flushAppLog()
  }, FLUSH_DELAY_MS)
}

export async function flushAppLog(): Promise<void> {
  if (!pending.length) return
  const batch = pending.splice(0, pending.length)
  const invoke = await loadInvoke()
  if (!invoke) return
  try {
    await invoke('app_log_append', { entries: batch })
  } catch {
    // 一次失败就停用桥接：IPC 断了再重试只会把主线程拖慢。
    invokeBroken = true
  }
}

function write(level: AppLogLevel, message: string, immediate = false) {
  if (!consumeBudget()) return
  push({ level, message }, immediate || level === 'error')
}

/** 面包屑：关键路径的一行标记（进阅读器、切章、方向下发…），用来还原崩溃前的最后动作。 */
export function breadcrumb(name: string, data?: unknown) {
  const detail = data === undefined ? '' : ` ${safeStringify(data)}`
  write('info', `[crumb] ${name}${detail}`, true)
}

export function describeError(error: unknown): string {
  if (error instanceof Error) {
    return error.stack ? `${error.name}: ${error.message}\n${error.stack}` : `${error.name}: ${error.message}`
  }
  return safeStringify(error)
}

export const appLog = {
  debug(message: string, data?: unknown) {
    write('debug', data === undefined ? message : `${message} ${safeStringify(data)}`)
  },
  info(message: string, data?: unknown) {
    write('info', data === undefined ? message : `${message} ${safeStringify(data)}`)
  },
  warn(message: string, data?: unknown) {
    write('warn', data === undefined ? message : `${message} ${safeStringify(data)}`)
  },
  error(message: string, error?: unknown) {
    if (error === undefined) {
      write('error', message)
      return
    }
    write('error', `${message} :: ${describeError(error)}`)
  },
  breadcrumb,
  flush: flushAppLog,
}

/**
 * 视口/安全区快照。
 *
 * `env(safe-area-inset-*)` 没有 JS API，只能让一个探针元素吃掉它再读计算值。
 * 阅读器横屏「内容被压」这件事必须靠这组数字定位：dvh 有没有变、inset 是不是被算了两次。
 */
export function viewportSnapshot(): Record<string, string | number> {
  const snapshot: Record<string, string | number> = {
    innerW: typeof window === 'undefined' ? 0 : window.innerWidth,
    innerH: typeof window === 'undefined' ? 0 : window.innerHeight,
    dpr: typeof window === 'undefined' ? 0 : Math.round(window.devicePixelRatio * 100) / 100,
    screenW: typeof window === 'undefined' ? 0 : window.screen?.width ?? 0,
    screenH: typeof window === 'undefined' ? 0 : window.screen?.height ?? 0,
    visualW: typeof window === 'undefined' ? 0 : Math.round(window.visualViewport?.width ?? 0),
    visualH: typeof window === 'undefined' ? 0 : Math.round(window.visualViewport?.height ?? 0),
  }
  if (typeof document === 'undefined' || !document.body) {
    return snapshot
  }
  const probe = document.createElement('div')
  probe.style.cssText = [
    'position:fixed',
    'top:0',
    'left:0',
    'width:0',
    'height:0',
    'visibility:hidden',
    'pointer-events:none',
    'padding-top:env(safe-area-inset-top)',
    'padding-right:env(safe-area-inset-right)',
    'padding-bottom:env(safe-area-inset-bottom)',
    'padding-left:env(safe-area-inset-left)',
  ].join(';')
  document.body.appendChild(probe)
  const style = getComputedStyle(probe)
  const read = (value: string) => Math.round((Number.parseFloat(value) || 0) * 10) / 10
  snapshot.insetTop = read(style.paddingTop)
  snapshot.insetRight = read(style.paddingRight)
  snapshot.insetBottom = read(style.paddingBottom)
  snapshot.insetLeft = read(style.paddingLeft)
  snapshot.landscape = window.matchMedia('(min-aspect-ratio:1/1)').matches ? 1 : 0
  probe.remove()
  return snapshot
}

let consoleHooked = false

function hookConsole() {
  if (consoleHooked || typeof console === 'undefined') return
  consoleHooked = true
  const levels: Array<[AppLogLevel, 'debug' | 'info' | 'warn' | 'error']> = [
    ['debug', 'debug'],
    ['info', 'info'],
    ['warn', 'warn'],
    ['error', 'error'],
  ]
  for (const [level, method] of levels) {
    const original = console[method]?.bind(console)
    console[method] = ((...args: unknown[]) => {
      original?.(...args)
      write(level, args.map((arg) => safeStringify(arg)).join(' '))
    }) as (typeof console)['debug']
  }
}

/**
 * 安装全局采集：console.* / 未捕获异常 / 未处理的 Promise / 页面隐藏前落盘。
 * 重复调用安全（只装一次）。
 */
export function installAppLog() {
  if (installed || typeof window === 'undefined') return
  installed = true

  hookConsole()

  window.addEventListener('error', (event) => {
    const target = event.target as HTMLElement | null
    // 资源加载失败（img/script）没有 error 对象，target 上带 src 更直接。
    if (!(event instanceof ErrorEvent)) {
      const url = target instanceof HTMLImageElement ? target.currentSrc || target.src : ''
      write('error', `[resource] ${target?.tagName ?? 'unknown'} 加载失败 ${url}`)
      return
    }
    const stack = event.error instanceof Error ? describeError(event.error) : ''
    write(
      'error',
      `[window.onerror] ${event.message} @ ${event.filename}:${event.lineno}:${event.colno}${stack ? `\n${stack}` : ''}`,
    )
  }, true)

  window.addEventListener('unhandledrejection', (event) => {
    write('error', `[unhandledrejection] ${describeError(event.reason)}`)
  })

  // 后台/退出前把缓冲写下去：闪退时最后一批行往往就在缓冲里。
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') void flushAppLog()
  })
  window.addEventListener('pagehide', () => void flushAppLog())

  appLog.info('applog 前端桥接已安装', viewportSnapshot())
}