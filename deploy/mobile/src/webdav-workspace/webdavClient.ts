/**
 * WebDAV client: remote tree browsing, download-to-disk, and the cached-reader bridge.
 *
 * The remote side is a plain WebDAV tree (RFC 4918). There is no manifest, no index, and
 * no state file at the remote root — the directory structure *is* the contract. Layout
 * seen in practice:
 *
 *     <root>/<mode>/<book>/<chapter>/<page files>
 *     <root>/<mode>/<book>/<chapter>.cbz
 *
 * Nothing here assumes `cgs-webdav` or any other namespace: `root` is whatever the user
 * configured, so this works against Nextcloud, Apache mod_dav, Synology, rclone, or
 * OpenList alike.
 *
 * All network access goes through the Rust side, because WebDAV servers do not send CORS
 * headers. Page bytes land in the app-private data dir and are handed to the reader as
 * `asset:` URLs, so they never cross the IPC boundary either.
 */
import { Channel, convertFileSrc, invoke } from '@tauri-apps/api/core'

import type { LibraryItem, LibraryMeta, WebDavConfigStorage } from '../mobileStore'

/** One entry as returned by `webdav_propfind`. PascalCase to match Rust's serde output. */
export type DavNode = {
  href: string
  name: string
  isDir: boolean
  size: number | null
  modified: string | null
  contentType: string | null
  etag: string | null
}

/**
 * Credentials plus preferences, as used for a request.
 *
 * The persisted preferences come from `localStorage`; the password is injected from the
 * platform secret store and exists only in memory for the life of the session.
 */
export type WebDavConfig = WebDavConfigStorage & {
  password: string
  /** host:port or a full URL; empty means connect directly. */
  proxy: string
}

/** Error kinds the UI branches on. Deliberately describes causes, not HTTP vocabulary. */
export type WebDavFailureKind =
  | 'unauthorized'
  | 'forbidden'
  | 'notFound'
  | 'unreachable'
  | 'serverError'
  | 'http'
  | 'badResponse'
  | 'invalidCbz'
  | 'io'
  | 'credential'

export type WebDavFailure = {
  kind: WebDavFailureKind
  status?: number
}

/**
 * Whether a failed request may be replayed.
 *
 * Reads (GET and PROPFIND) are safe methods, and RFC 9110 §9.2.2 states that safe request
 * methods are idempotent and "can be repeated automatically if a communication failure
 * occurs". So transport failures and 5xx are retried, while every 4xx is terminal: 401 and
 * 403 will not become correct by asking again, and under a standard tree 404 means the
 * configured path is wrong — a configuration error, not a transient condition. Retrying
 * those would only add latency to an outcome that cannot change.
 */
function isRetryable(failure: WebDavFailure): boolean {
  switch (failure.kind) {
    case 'unreachable':
    case 'serverError':
      return true
    default:
      // unauthorized / forbidden / notFound / http / badResponse / invalidCbz / io / credential
      return false
  }
}

const RETRY_ATTEMPTS = 3
const RETRY_BASE_MS = 800

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms)
  })
}

/**
 * Run a read request, replaying it on transport errors and 5xx with linear backoff.
 *
 * Page downloads are deliberately *not* wrapped: the Rust side already retries at the HTTP
 * layer and reports per-page failures, so retrying whole chapters here would multiply the
 * attempts and hide which page actually failed.
 */
export async function withRetry<T>(
  operation: () => Promise<T>,
  onRetry?: (attempt: number, failure: WebDavFailure) => void,
): Promise<T> {
  let lastFailure: WebDavFailure = { kind: 'unreachable' }

  for (let attempt = 1; attempt <= RETRY_ATTEMPTS; attempt += 1) {
    try {
      return await operation()
    } catch (error) {
      const failure = parseWebDavFailure(error)
      lastFailure = failure
      if (!isRetryable(failure) || attempt === RETRY_ATTEMPTS) throw error
      onRetry?.(attempt, failure)
      await sleep(RETRY_BASE_MS * attempt)
    }
  }

  throw Object.assign(new Error(describeFailure(lastFailure)), lastFailure)
}

/**
 * Parse the structured error the Rust side returns.
 *
 * Rust emits `{"kind":"...","status":n}` as JSON; anything that is not that shape (an
 * older binary, a panic message) degrades to `runtime` rather than throwing.
 */
export function parseWebDavFailure(error: unknown): WebDavFailure {
  const raw = error instanceof Error ? error.message : String(error)
  try {
    const parsed = JSON.parse(raw) as { kind?: string; status?: number }
    if (typeof parsed?.kind === 'string') {
      return { kind: parsed.kind as WebDavFailureKind, status: parsed.status }
    }
  } catch {
    // Not structured; fall through.
  }
  return { kind: 'unreachable' }
}

/**
 * User-facing copy for a failure.
 *
 * WCAG 3.3.1 requires that users can determine *what* is wrong; naming HTTP status codes
 * does not achieve that. Each message therefore states the cause and the fix.
 */
export function describeFailure(failure: WebDavFailure): string {
  switch (failure.kind) {
    case 'unauthorized':
      return '账号或密码不对，请重新输入'
    case 'forbidden':
      return '这个账号没有读取权限（OpenList 需开启「Webdav 读取」）'
    case 'notFound':
      return '路径不存在：检查端点与根路径'
    case 'unreachable':
      return '连不上服务器：确认手机与服务器在同一网络、地址端口正确'
    case 'serverError':
      return '服务器暂时出错，正在重试…'
    case 'badResponse':
      return '服务器返回了无法识别的内容：确认该地址是 WebDAV 服务'
    case 'invalidCbz':
      return '不是有效的 CBZ 文件：远端内容不是 ZIP 压缩包，请检查该文件是否已上传完成'
    case 'io':
      return '写入本地存储失败：检查剩余空间后重试'
    case 'credential':
      return '凭据读写失败（系统钥匙串），请重装或清除应用数据后重试'
    default:
      return `请求失败（${failure.status ?? '未知状态'}）`
  }
}

// ---------------------------------------------------------------------------
// Credentials
// ---------------------------------------------------------------------------

/** Read the WebDAV password from the platform secret store (Android Keystore on device). */
export async function loadPassword(): Promise<string> {
  return invoke<string>('webdav_load_password')
}

/** Write the WebDAV password to the platform secret store. */
export async function savePassword(password: string): Promise<void> {
  await invoke('webdav_save_password', { password })
}

// ---------------------------------------------------------------------------
// URL construction
// ---------------------------------------------------------------------------

function normalizeEndpoint(endpoint: string): string {
  return endpoint.trim().replace(/\/+$/, '')
}

/**
 * Percent-encode one path segment, matching `encode_path_segment` in Rust.
 *
 * `encodeURIComponent` would also escape `!'()*` and, more importantly, is not what the
 * Rust side produces; keeping one rule avoids paths that only one side can address.
 */
function encodeSegment(segment: string): string {
  const UNRESERVED = "-._~!$&'()*+,;=:@"
  const bytes = new TextEncoder().encode(segment)
  let out = ''
  for (const byte of bytes) {
    const char = String.fromCharCode(byte)
    if (/[A-Za-z0-9]/.test(char) || UNRESERVED.includes(char)) {
      out += char
    } else {
      out += `%${byte.toString(16).toUpperCase().padStart(2, '0')}`
    }
  }
  return out
}

/** Encode a whole remote path, keeping `/` separators. */
export function encodeRemotePath(remotePath: string): string {
  return remotePath
    .split('/')
    .filter((segment) => segment.length > 0)
    .map(encodeSegment)
    .join('/')
}

/**
 * Absolute URL for a remote path.
 *
 * `config.endpoint` is the whole address including any subdirectory, so the path is appended
 * directly with nothing to join. `remotePath` is normally a decoded path already returned by
 * the server in a `DavNode`, and is re-encoded before being sent back.
 */
export function buildWebDavUrl(config: WebDavConfig, remotePath: string): string {
  const base = normalizeEndpoint(config.endpoint)
  const path = encodeRemotePath(remotePath)
  return path ? `${base}/${path}` : base
}

// ---------------------------------------------------------------------------
// Remote tree access
// ---------------------------------------------------------------------------

/**
 * PROPFIND one level, retrying transient failures.
 *
 * Depth defaults to 1. `Depth: 0` is only used by the connection check, which needs just
 * the collection itself.
 */
export async function propfind(config: WebDavConfig, remotePath: string, depth: 0 | 1 = 1): Promise<DavNode[]> {
  return withRetry(() =>
    invoke<DavNode[]>('webdav_propfind', {
      url: buildWebDavUrl(config, remotePath),
      user: config.user,
      pass: config.password,
      proxy: config.proxy,
      depth,
    }),
  )
}

/** Verify the endpoint+credentials+root resolve to a readable collection. */
export async function verifyConnection(config: WebDavConfig): Promise<{ href: string; name: string }> {
  return withRetry(() =>
    invoke<{ href: string; name: string }>('webdav_verify', {
      url: buildWebDavUrl(config, ''),
      user: config.user,
      pass: config.password,
      proxy: config.proxy,
    }),
  )
}

/**
 * Remote children of one path, with the echoed self-entry and any nested items removed.
 *
 * `Depth: 1` responses include the requested collection itself; leaving it in would make
 * it look like a child of itself.
 */
export async function listChildren(config: WebDavConfig, remotePath: string): Promise<DavNode[]> {
  const nodes = await propfind(config, remotePath, 1)
  const selfPath = comparablePath(buildWebDavUrl(config, remotePath))
  return nodes
    .filter((node) => comparablePath(node.href) !== selfPath)
    .filter((node) => node.name.length > 0)
}

/**
 * Percent-decode URL text safely, preserving a literal `%` that is not valid hex.
 *
 * `decodeURIComponent` would throw on such input and on a non-UTF-8 escaped byte; the
 * path here is untrusted server output, so bad escapes must remain text, not an exception.
 */
export function decodePercentPath(path: string): string {
  const bytes: number[] = []
  const pushText = (text: string) => {
    for (const byte of new TextEncoder().encode(text)) bytes.push(byte)
  }
  let literalStart = 0
  for (let index = 0; index < path.length; index += 1) {
    if (path[index] !== '%') continue
    const hex = path.slice(index + 1, index + 3)
    if (!/^[0-9A-Fa-f]{2}$/.test(hex)) continue
    pushText(path.slice(literalStart, index))
    bytes.push(parseInt(hex, 16))
    index += 2
    literalStart = index + 1
  }
  pushText(path.slice(literalStart))
  return new TextDecoder().decode(new Uint8Array(bytes))
}

/**
 * Put a request URL / decoded href into one comparison form.
 *
 * `Depth: 1` echoes the requested collection. Rust already percent-decodes its `href`,
 * while `buildWebDavUrl()` re-encodes Unicode path segments. Comparing the raw strings
 * leaves a Chinese/Japanese directory as its own clickable child (qa-ui ⑤ FAIL).
 */
export function comparablePath(urlOrPath: string): string {
  return decodePercentPath(pathOf(urlOrPath)).replace(/\/+$/, '')
}

function pathOf(url: string): string {
  const scheme = url.indexOf('://')
  if (scheme < 0) return url
  const rest = url.slice(scheme + 3)
  const slash = rest.indexOf('/')
  return slash < 0 ? '/' : rest.slice(slash)
}

// ---------------------------------------------------------------------------
// Domain mapping
// ---------------------------------------------------------------------------

const IMAGE_EXTENSIONS = ['jpg', 'jpeg', 'png', 'webp', 'gif', 'bmp', 'avif', 'jxl']

function isImageName(name: string): boolean {
  const dot = name.lastIndexOf('.')
  if (dot < 0) return false
  return IMAGE_EXTENSIONS.includes(name.slice(dot + 1).toLowerCase())
}

/** A chapter as seen remotely: either a directory of pages, or one `.cbz` archive. */
export type RemoteChapter = {
  /** Display name, e.g. `第 3 话`. */
  title: string
  /** Remote directory that contains the chapter. */
  parentPath: string
  /** Remote path of the chapter itself (directory, or the `.cbz` file). */
  path: string
  isDir: boolean
  /** File name for `.cbz`; empty for directories. */
  fileName: string
  size: number | null
}

/** A book as seen remotely: a directory whose children are chapters. */
export type RemoteBook = {
  title: string
  path: string
  /** Chapter count, when it is cheap to know. */
  chapterCount: number
}

/**
 * Navigable directories in one listing.
 *
 * Walking is depth-first and lazy: a directory is only fetched when the user opens it.
 * `classifyListing()` is the single owner of the decision whether this level is a browse
 * level at all; when it is, every subdirectory becomes a card that drills one level down,
 * no matter how many grouping levels the remote tree has.
 */
export function booksFromListing(nodes: DavNode[], parentPath: string): RemoteBook[] {
  return nodes
    .filter((node) => node.isDir)
    .map((node) => ({
      title: node.name,
      path: joinPath(parentPath, node.name),
      chapterCount: 0,
    }))
}

/**
 * Downloadable `.cbz` chapters in one listing.
 *
 * Directories are deliberately absent: at a browse level they are navigation cards, not
 * chapters. Emitting a grouping directory as `RemoteChapter{isDir:true}` made tapping it
 * call `webdav_fetch_dir`, whose Rust side only accepts direct page files, so every such
 * tap produced a 0-page chapter (qa-ui ⑤ FAIL).
 */
export function chaptersFromListing(nodes: DavNode[], parentPath: string): RemoteChapter[] {
  return nodes
    .filter((node) => !node.isDir && node.name.toLowerCase().endsWith('.cbz'))
    .map((node) => ({
      title: node.name.replace(/\.cbz$/i, ''),
      parentPath,
      path: joinPath(parentPath, node.name),
      isDir: false,
      fileName: node.name,
      size: node.size,
    }))
}

/**
 * Whether a listing is a chapter directory (holds page files) rather than a set of
 * chapters.
 *
 * A real chapter directory holds only page files, never subdirectories. Any child
 * directory means this is a grouping level (books or chapters), regardless of how many
 * stray images sit alongside it — the WebDAV root in qc.json has 2 real directories plus
 * 7 historical test PNGs, and classifying it as a page directory would stop
 * `booksFromListing()` from ever running.
 *
 * With no subdirectories, the content decides: if most files are images, this is a
 * chapter.
 */
export function looksLikePageDirectory(nodes: DavNode[]): boolean {
  if (nodes.some((node) => node.isDir)) return false
  const files = nodes
  if (files.length === 0) return false
  const images = files.filter((node) => isImageName(node.name)).length
  return images > 0 && images >= files.length / 2
}

/** What one WebDAV listing means to the browse UI. */
export type WebdavListing =
  | { kind: 'browse'; books: RemoteBook[]; chapters: RemoteChapter[] }
  | { kind: 'pageDir'; chapter: RemoteChapter }
  | { kind: 'chapters'; chapters: RemoteChapter[] }
  | { kind: 'empty' }

/**
 * Classify a listing by its contents, never by its depth.
 *
 * The remote tree has no manifest and no fixed number of grouping levels, so a
 * depth-based split (root = books, everything else = chapters) breaks as soon as a real
 * collection nests deeper. One rule set covers every level:
 *
 * - any child directory  -> browse: directories drill down, sibling `.cbz` files download
 * - only page images     -> this directory IS one chapter; offer it for download
 * - only `.cbz` archives -> chapter list
 * - anything else        -> empty
 */
export function classifyListing(nodes: DavNode[], currentPath: string): WebdavListing {
  if (nodes.some((node) => node.isDir)) {
    return {
      kind: 'browse',
      books: booksFromListing(nodes, currentPath),
      chapters: chaptersFromListing(nodes, currentPath),
    }
  }

  if (looksLikePageDirectory(nodes)) {
    return {
      kind: 'pageDir',
      chapter: {
        title: lastPathSegment(currentPath) || '当前章节',
        parentPath: parentPathOf(currentPath),
        path: currentPath,
        isDir: true,
        fileName: '',
        size: null,
      },
    }
  }

  const chapters = chaptersFromListing(nodes, currentPath)
  return chapters.length > 0 ? { kind: 'chapters', chapters } : { kind: 'empty' }
}

function parentPathOf(path: string): string {
  const trimmed = path.replace(/\/+$/, '')
  const slash = trimmed.lastIndexOf('/')
  return slash < 0 ? '' : trimmed.slice(0, slash)
}

function lastPathSegment(path: string): string {
  const trimmed = path.replace(/\/+$/, '')
  return trimmed.slice(trimmed.lastIndexOf('/') + 1)
}

function joinPath(parent: string, child: string): string {
  const trimmed = parent.replace(/\/+$/, '')
  return trimmed ? `${trimmed}/${child}` : child
}

// ---------------------------------------------------------------------------
// Mapping to the shelf
// ---------------------------------------------------------------------------

/**
 * Build the `LibraryItem` the existing shelf and reader already understand.
 *
 * `id` is derived from the remote path so it stays stable across sessions without any
 * remote-side identifier; the shelf keys progress and caching off it.
 */
export function chapterToLibraryItem(
  config: WebDavConfig,
  bookTitle: string,
  chapter: RemoteChapter,
  meta?: Partial<LibraryMeta>,
): LibraryItem {
  return {
    id: `webdav:${normalizeEndpoint(config.endpoint)}:${chapter.path}`,
    book: bookTitle,
    ep: chapter.title,
    title: `${bookTitle} ${chapter.title}`.trim(),
    first_img: null,
    mtime: 0,
    ero: 0,
    meta: {
      artist: meta?.artist ?? null,
      source: meta?.source ?? 'WebDAV',
      preview_url: meta?.preview_url ?? null,
      public_date: meta?.public_date ?? null,
      tags: meta?.tags ?? [],
      pages: meta?.pages ?? null,
      btype: meta?.btype ?? null,
    },
  }
}

// ---------------------------------------------------------------------------
// Download
// ---------------------------------------------------------------------------

/** Progress events emitted by the Rust fetch commands. */
export type FetchEvent =
  | { type: 'started'; total: number }
  | { type: 'page'; done: number; total: number; name: string }
  | { type: 'failed'; name: string }

export type CachePaths = {
  rootId: string
  dir: string
  cbzDir: string
}

export async function cachePaths(
  config: WebDavConfig,
  book: string,
  chapter: string,
): Promise<CachePaths> {
  return invoke<CachePaths>('webdav_cache_paths', {
    endpoint: normalizeEndpoint(config.endpoint),
    book,
    chapter,
  })
}

/**
 * Progress channel for the fetch commands.
 *
 * Must be `new Channel()` — the real class serializes itself to `__CHANNEL__:ID`, which
 * the Rust side deserializes back into a live `tauri::ipc::Channel`. A plain
 * `{ onmessage }` object cannot survive the IPC boundary: `JSON.stringify` drops the
 * function, Rust sees an empty object, and the command rejects with
 * "invalid channel value". (The fixture integration tests never caught this because
 * they drive the WebDAV layer directly, past the command boundary.)
 */
function openEventChannel(onEvent: (event: FetchEvent) => void) {
  const channel = new Channel<FetchEvent>()
  channel.onmessage = onEvent
  return channel
}

export type FetchSummary = {
  downloaded: number
  skipped: number
  failed: string[]
}

/**
 * Download one chapter to app-private storage.
 *
 * Directories and `.cbz` archives are both accepted: the Rust side inspects the listing
 * and routes to the archive path automatically, so the caller does not need to know which
 * shape a chapter has.
 */
export async function downloadChapter(
  config: WebDavConfig,
  book: string,
  chapter: RemoteChapter,
  onEvent: (event: FetchEvent) => void,
): Promise<{ summary: FetchSummary; paths: CachePaths }> {
  const paths = await cachePaths(config, book, chapter.title)

  if (chapter.isDir) {
    const summary = await invoke<FetchSummary>('webdav_fetch_dir', {
      url: buildWebDavUrl(config, chapter.path),
      user: config.user,
      pass: config.password,
      proxy: config.proxy,
      rootId: paths.rootId,
      book,
      chapter: chapter.title,
      onEvent: openEventChannel(onEvent),
    })
    return { summary, paths }
  }

  const index = await invoke<{ pages: Array<{ name: string; size: number }> }>('webdav_fetch_cbz', {
    url: buildWebDavUrl(config, chapter.parentPath),
    user: config.user,
    pass: config.password,
    proxy: config.proxy,
    rootId: paths.rootId,
    book,
    chapter: chapter.title,
    file: chapter.fileName,
    onEvent: openEventChannel(onEvent),
  })

  return {
    summary: { downloaded: index.pages.length, skipped: 0, failed: [] },
    paths,
  }
}

/**
 * Turn local page files into URLs the reader can display.
 *
 * Bytes are served over the Tauri asset protocol rather than IPC, which is why the reader
 * needs no changes: it already consumes a `string[]` of URLs.
 */
export async function localPageUrls(
  config: WebDavConfig,
  book: string,
  chapter: string,
  fromCbz: boolean,
): Promise<string[]> {
  const paths = await cachePaths(config, book, chapter)
  const base = fromCbz ? paths.cbzDir : paths.dir
  const names = await invoke<string[]>('webdav_list_cached_pages', { dir: base })
  return names.map((name) => convertFileSrc(`${base}/${name}`))
}

/** Absolute local directory holding a chapter's pages. */
export async function chapterDirFor(
  config: WebDavConfig,
  book: string,
  chapter: string,
  fromCbz: boolean,
): Promise<string> {
  const paths = await cachePaths(config, book, chapter)
  return fromCbz ? paths.cbzDir : paths.dir
}

/** Bytes occupied by the whole WebDAV cache. */
export async function cacheSummary(): Promise<number> {
  return invoke<number>('webdav_cache_summary')
}

/** Drop one downloaded chapter. */
export async function removeChapter(
  config: WebDavConfig,
  book: string,
  chapter: string,
): Promise<void> {
  const paths = await cachePaths(config, book, chapter)
  await invoke('webdav_remove_chapter', {
    rootId: paths.rootId,
    book,
    chapter,
  })
}
