/**
 * 应用内检查更新：读 Tauri updater 的静态 feed，比对版本后给出结论。
 *
 * 纯 TS + 全局 `fetch`，刻意不 import react/antd/tauri，也不引 semver 包：
 * 这样 `node --test` 里的 ts-harness 能直接加载本文件跑单元测试，
 * 而 WebView 里同一份逻辑不用多打一个依赖（比较规则只覆盖 SemVer 的常规子集）。
 */

/** feed 里单个平台的签名与下载地址（桌面 updater 与移动端共用同一份 update.json）。 */
export type UpdaterFeedPlatform = { signature: string; url: string }

export type UpdaterFeed = {
  version: string
  notes?: string
  pub_date?: string
  platforms: Record<string, UpdaterFeedPlatform>
  /**
   * 安卓安装包地址（本项目自定义字段，不是 Tauri updater schema 的一部分）。
   *
   * 指向「该版本 release」里的不可变资产，避免所有人都去抢 `rv.apk` 这个可变槽位
   * （旧的固定 URL 会被下一版覆盖，且每版都得重复存一份同名资产）。
   * 桌面端的 Tauri updater 会忽略未知字段，因此可以和桌面 feed 共用一个文件。
   */
  android?: { url: string; sha256?: string }
}

// 构建期覆盖钩子：vite define 注入（模拟器/联调时把 feed 指向本机 mock 服务）。
// 未注入时 `typeof` 对未声明标识符返回 'undefined'，node --test 里也安全。
declare const __RV_UPDATE_FEED_URL__: string | undefined
declare const __RV_UPDATE_APK_URL__: string | undefined

const FEED_URL_OVERRIDE = typeof __RV_UPDATE_FEED_URL__ === 'string' ? __RV_UPDATE_FEED_URL__ : ''
const APK_URL_OVERRIDE = typeof __RV_UPDATE_APK_URL__ === 'string' ? __RV_UPDATE_APK_URL__ : ''

/** updater 标签下的静态 feed：固定 URL，避免依赖 GitHub API 的匿名配额与限流。 */
export const UPDATE_FEED_URL =
  FEED_URL_OVERRIDE || 'https://github.com/jasoneri/redViewer/releases/download/updater/update.json'

/**
 * APK 下载地址兜底常量（updater 标签随每次发版覆盖，是个可变槽位）。
 *
 * 仅用于「旧 feed 没有 `android.url`」时的兼容兜底，等下个版本周期的 feed 全部带上
 * 版本化地址后即可删除。
 */
export const APK_DOWNLOAD_URL =
  APK_URL_OVERRIDE || 'https://github.com/jasoneri/redViewer/releases/download/updater/rv.apk'

type ParsedVersion = {
  core: [number, number, number]
  /** 预发布标识；正式版为空数组。 */
  prerelease: string[]
}

/**
 * 解析严格 SemVer（`MAJOR.MINOR.PATCH[-prerelease][+build]`）。
 *
 * 不带 `v` 前缀、不允许缺段（`1.8` 视为非法）：feed 的 version 由发版脚本按
 * package.json 生成，出现这两种形状基本说明读到了错误的东西，按非法处理更省事。
 * build 元数据（`+xxx`）不参与比较，解析时直接丢弃。
 */
function parseVersion(version: string): ParsedVersion | null {
  const match = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/.exec(
    version.trim(),
  )
  if (!match) return null
  return {
    core: [Number(match[1]), Number(match[2]), Number(match[3])],
    prerelease: match[4] ? match[4].split('.') : [],
  }
}

/** SemVer 预发布标识逐段比较：数字段按数值、字母段按 ASCII、数字段小于字母段。 */
function comparePrerelease(a: string[], b: string[]): number {
  // 没有预发布标识的版本更高（1.8.0 > 1.8.0-beta）。
  if (!a.length && !b.length) return 0
  if (!a.length) return 1
  if (!b.length) return -1
  const length = Math.min(a.length, b.length)
  for (let index = 0; index < length; index += 1) {
    const left = a[index]
    const right = b[index]
    if (left === right) continue
    const leftNumeric = /^\d+$/.test(left)
    const rightNumeric = /^\d+$/.test(right)
    if (leftNumeric && rightNumeric) return Number(left) < Number(right) ? -1 : 1
    if (leftNumeric) return -1
    if (rightNumeric) return 1
    return left < right ? -1 : 1
  }
  // 前缀相同则段数少的更小（1.8.0-beta < 1.8.0-beta.1）。
  if (a.length === b.length) return 0
  return a.length < b.length ? -1 : 1
}

/**
 * 标准 SemVer 比较：`a < b` 返回 -1、相等 0、`a > b` 返回 1。
 *
 * 任一版本非法时返回 `NaN`——调用方用 `> 0` 判断，NaN 会自然落到「不更新」，
 * 不会把坏数据当成新版本推给用户。
 */
export function compareVersions(a: string, b: string): number {
  const left = parseVersion(a)
  const right = parseVersion(b)
  if (!left || !right) return Number.NaN
  for (let index = 0; index < 3; index += 1) {
    if (left.core[index] === right.core[index]) continue
    return left.core[index] < right.core[index] ? -1 : 1
  }
  return comparePrerelease(left.prerelease, right.prerelease)
}

export type UpdateCheckResult =
  | { status: 'upToDate'; current: string; latest: string }
  | { status: 'updateAvailable'; current: string; latest: string; downloadUrl: string; expectedSha256?: string }

/**
 * 纯函数：feed 版本高于当前版本才算有更新。
 *
 * 下载地址优先取 feed 的 `android.url`（该版本 release 的不可变资产）；只有字段缺失、
 * 不是字符串或不是 https 时才回落到 APK 常量。这样旧 feed 仍能工作，新 feed 也不会
 * 因为所有人共用 `rv.apk` 可变槽位而在发版瞬间下到错版本。
 */
export function decideUpdate(current: string, feed: UpdaterFeed): UpdateCheckResult {
  const latest = feed.version
  if (compareVersions(latest, current) > 0) {
    const fromFeed = feed.android?.url?.trim()
    const usesFeedUrl = Boolean(fromFeed && /^https:\/\//.test(fromFeed))
    const downloadUrl = usesFeedUrl ? fromFeed! : APK_DOWNLOAD_URL
    const rawSha = usesFeedUrl ? feed.android?.sha256?.trim().toLowerCase() : undefined
    if (rawSha && !/^[0-9a-f]{64}$/.test(rawSha)) {
      throw new Error('检查更新失败：安装包校验摘要格式无效')
    }
    return {
      status: 'updateAvailable',
      current,
      latest,
      downloadUrl,
      ...(rawSha ? { expectedSha256: rawSha } : {}),
    }
  }
  return { status: 'upToDate', current, latest }
}

/**
 * 拉 feed 并给出结论。
 *
 * `cache: 'no-store'` 是必须的：WebView 会把 update.json 缓存住，发版后仍报「已是最新」。
 * 网络错误原样抛出（调用方兜底提示），只有「拿到了但不是有效 feed」才在本地换成人话。
 *
 * `timeoutMs` 可选：给了才挂 AbortController。WebView 里被墙/stalled 的 HTTPS 连接
 * 不会自己失败，没有 deadline 时按钮点下去会一直「没反应」；超时统一报「请求超时」，
 * 而不是把 AbortError 原样漏给用户。
 */
export async function checkForUpdate(opts: {
  currentVersion: string
  feedUrl?: string
  fetchImpl?: typeof fetch
  timeoutMs?: number
  /**
   * 直接给出 feed 原始 JSON 文本的加载器（Tauri 内走 Rust reqwest）。
   *
   * GitHub Release 资产的下载链接会 302 到 `release-assets.githubusercontent.com`，
   * 该跳转不带 CORS 头，WebView 里 fetch 必失败；Rust 侧没有同源限制。
   */
  loadFeedText?: () => Promise<string>
}): Promise<UpdateCheckResult> {
  const feedUrl = opts.feedUrl || UPDATE_FEED_URL
  const feedText = opts.loadFeedText ? await opts.loadFeedText() : null
  if (feedText !== null) {
    let feed: UpdaterFeed
    try {
      feed = JSON.parse(feedText) as UpdaterFeed
    } catch {
      throw new Error('检查更新失败：响应格式无效')
    }
    if (!feed || typeof feed.version !== 'string' || Number.isNaN(compareVersions(feed.version, feed.version))) {
      throw new Error('检查更新失败：版本号无效')
    }
    return decideUpdate(opts.currentVersion, feed)
  }
  const fetchImpl = opts.fetchImpl ?? fetch
  const timeoutMs = opts.timeoutMs ?? 0
  const controller = timeoutMs > 0 ? new AbortController() : null
  let timedOut = false
  const timer = controller
    ? setTimeout(() => {
      timedOut = true
      controller.abort()
    }, timeoutMs)
    : null

  try {
    const response = await fetchImpl(feedUrl, controller
      ? { cache: 'no-store', signal: controller.signal }
      : { cache: 'no-store' })
    if (timedOut) throw new Error('检查更新失败：请求超时')
    if (!response.ok) throw new Error(`检查更新失败：HTTP ${response.status}`)

    let feed: UpdaterFeed
    try {
      feed = (await response.json()) as UpdaterFeed
    } catch (error) {
      // 中止请求同样表现为 json() 抛错，先按超时归类，再谈格式问题。
      if (timedOut) throw error
      throw new Error('检查更新失败：响应格式无效')
    }
    // 结构化校验只认 version：缺字段、非字符串、非合法 SemVer 一律当作坏 feed。
    if (!feed || typeof feed.version !== 'string' || Number.isNaN(compareVersions(feed.version, feed.version))) {
      throw new Error('检查更新失败：版本号无效')
    }
    return decideUpdate(opts.currentVersion, feed)
  } catch (error) {
    if (timedOut) throw new Error('检查更新失败：请求超时')
    throw error
  } finally {
    if (timer !== null) clearTimeout(timer)
  }
}