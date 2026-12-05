export type ConnectionState = 'unknown' | 'online' | 'backend_unreachable' | 'offline_cache_only'

export type LibraryItem = {
  id: string
  book: string
  ep: string
  title: string
  first_img: string | null
  mtime: number
  ero: number
  meta: LibraryMeta
}

export type LibraryMeta = {
  artist: string | null
  source: string | null
  preview_url: string | null
  public_date: string | null
  tags: string[]
  pages: number | null
  btype: string | null
}

export type ShelfBook = LibraryItem & {
  kind: 'single' | 'series'
  episode_count: number
  episodes: LibraryItem[]
}

export type LibraryResponse = {
  items?: LibraryItem[]
  books?: ShelfBook[]
  count: number
  book_count?: number
  ero: number
  path_configured?: boolean
}

import { invoke } from '@tauri-apps/api/core'
import {
  deleteConflicts,
  loadConflict,
  saveConflict,
  type ConflictRecord,
} from './reader-workspace/conflictStore'
import {
  advanceConflictAttempt,
  decideAfterRetryLimit,
  mergeConflict,
  mergedNeedsRepush,
  type ConflictAttemptState,
} from './reader-workspace/progressConflict'

export type Manifest = LibraryItem & {
  page_count: number
  pages: string[]
  version: string
}

/**
 * WebDAV preferences held in `localStorage`.
 *
 * `endpoint` is the whole address the user types, including any subdirectory, e.g.
 * `https://host/dav/openlist/cgs-webdav/manga`. It replaced a separate `root` field: the two
 * only ever concatenated into one URL, and two values that must be joined correctly are two
 * ways to produce a wrong address.
 *
 * The password is deliberately absent — see `webdav_save_password`.
 */
export type WebDavConfigStorage = {
  endpoint: string
  user: string
}

export type Progress = {
  book: string
  ep: string
  device_id: string
  page_index: number
  scroll_top: number
  reading_mode: 'scroll' | 'page'
  status: 'unread' | 'reading' | 'completed'
  updated_at: number
}

export type CachedItem = {
  id: string
  book: string
  ep: string
  title: string
  first_img: string | null
  meta: LibraryMeta
  page_count: number
  cached_pages: number
  cached_at: number
  version: string
  status: 'cached' | 'partial'
  pages: string[]
  /**
   * WebDAV dedupe fingerprint (`id|page count|total bytes`).
   *
   * The remote tree carries no checksums, so identity is taken from what the server does
   * report: the same path plus the same byte total means the same chapter.
   */
  webdav_sig?: string
}

type StoredCachedItem = Omit<CachedItem, 'meta'> & {
  meta?: Partial<LibraryMeta> | null
}

type StoredPageRow = {
  key: string
  blob?: Blob
}

export type OfflineCacheSummary = {
  bytes: number | null
  item_count: number
  page_count: number
  exact: boolean
  source: 'indexeddb' | 'storage_estimate' | 'unavailable'
}

export type OfflineCacheCleanupSummary = {
  removed_manifest_count: number
  removed_page_blob_count: number
  removed_manifest_ids: string[]
}

export type OfflineCacheClearSummary = {
  removed_item_count: number
}

export type OfflineReadCleanupConfig = {
  delAfterHours: number
}

export type OfflineReadCleanupResult = {
  removed: number
  removedIds: string[]
}

export type CgsSite = {
  site_index?: number
  index?: number
  spider_name?: string
  name?: string
}

export type CgsBook = {
  book_key?: string
  select_mode?: 'book' | 'chapters' | string
  title?: string
  name?: string
  source?: string
  artist?: string
  pages?: number
  page_count?: number
  btype?: string
  category?: string
  type?: string
  public_date?: string
  date?: string
  tags?: string[]
  cover_static_url?: string
  unsupported_reason?: string
  supported?: boolean
  [key: string]: unknown
}

export type CgsBookEpisode = {
  episode_key: string
  idx: number | string | null
  name: string
  downloaded?: boolean
  [key: string]: unknown
}

export type CgsConfig = {
  downloaded_handle: string
  downloaded_handle_options?: string[]
  proxies: string[]
  sv_path: string
}

const DB_NAME = 'redviewer-mobile'
const DB_VERSION = 1
const META_STORE = 'items'
const PAGE_STORE = 'pages'
const PROGRESS_STORE = 'progress'
const QUEUE_STORE = 'pendingProgress'

export const DEVICE_ID_KEY = 'rv_mobile_device_id'
export const BACKEND_URL_KEY = 'rv_mobile_backend_url'
export const OFFLINE_READ_CLEANUP_HOURS_KEY = 'rv_mobile_offline_read_cleanup_hours'

const OFFLINE_READ_CLEANUP_COMPLETED_AT_KEY = 'rv_mobile_offline_read_cleanup_completed_at'

export const DEFAULT_OFFLINE_READ_CLEANUP_CONFIG: OfflineReadCleanupConfig = {
  delAfterHours: 0,
}

export const EMPTY_LIBRARY_META: LibraryMeta = {
  artist: null,
  source: null,
  preview_url: null,
  public_date: null,
  tags: [],
  pages: null,
  btype: null,
}

let dbPromise: Promise<IDBDatabase> | null = null

function openDb(): Promise<IDBDatabase> {
  if (dbPromise) return dbPromise
  dbPromise = new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION)
    request.onerror = () => reject(request.error)
    request.onsuccess = () => resolve(request.result)
    request.onupgradeneeded = () => {
      const db = request.result
      if (!db.objectStoreNames.contains(META_STORE)) {
        db.createObjectStore(META_STORE, { keyPath: 'id' })
      }
      if (!db.objectStoreNames.contains(PAGE_STORE)) {
        db.createObjectStore(PAGE_STORE, { keyPath: 'key' })
      }
      if (!db.objectStoreNames.contains(PROGRESS_STORE)) {
        db.createObjectStore(PROGRESS_STORE, { keyPath: 'key' })
      }
      if (!db.objectStoreNames.contains(QUEUE_STORE)) {
        db.createObjectStore(QUEUE_STORE, { keyPath: 'key' })
      }
    }
  })
  return dbPromise
}

function txStore<T>(
  storeName: string,
  mode: IDBTransactionMode,
  run: (store: IDBObjectStore) => IDBRequest<T>,
): Promise<T> {
  return openDb().then(
    (db) =>
      new Promise((resolve, reject) => {
        const tx = db.transaction(storeName, mode)
        const store = tx.objectStore(storeName)
        const request = run(store)
        request.onsuccess = () => resolve(request.result)
        request.onerror = () => reject(request.error)
        tx.onerror = () => reject(tx.error)
      }),
  )
}

function txStores<T>(
  storeNames: string[],
  mode: IDBTransactionMode,
  run: (stores: Record<string, IDBObjectStore>) => Promise<T>,
): Promise<T> {
  return openDb().then(
    (db) =>
      new Promise((resolve, reject) => {
        const tx = db.transaction(storeNames, mode)
        const stores = Object.fromEntries(storeNames.map((name) => [name, tx.objectStore(name)]))
        run(stores)
          .then((result) => {
            tx.oncomplete = () => resolve(result)
          })
          .catch((error) => {
            tx.abort()
            reject(error)
          })
        tx.onerror = () => reject(tx.error)
        tx.onabort = () => reject(tx.error)
      }),
  )
}

function requestToPromise<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
  })
}

export function normalizeBackendUrl(value: string): string {
  return value.trim().replace(/\/+$/, '')
}

export function buildUrl(backendUrl: string, path: string): string {
  if (!path) return ''
  if (path.startsWith('http://') || path.startsWith('https://') || path.startsWith('blob:')) return path
  return `${backendUrl}${path.startsWith('/') ? path : `/${path}`}`
}

export function ensureDeviceId(): string {
  const existing = localStorage.getItem(DEVICE_ID_KEY)
  if (existing) return existing
  const id = crypto.randomUUID?.() ?? fallbackUUID()
  localStorage.setItem(DEVICE_ID_KEY, id)
  return id
}

function clampOfflineReadCleanupHours(value: unknown): number {
  const parsed = typeof value === 'number' ? value : Number(value)
  if (!Number.isFinite(parsed) || parsed <= 0) return 0
  return Math.min(Math.floor(parsed), 9999)
}

export function loadOfflineReadCleanupConfig(): OfflineReadCleanupConfig {
  if (typeof localStorage === 'undefined') return DEFAULT_OFFLINE_READ_CLEANUP_CONFIG
  return {
    delAfterHours: clampOfflineReadCleanupHours(localStorage.getItem(OFFLINE_READ_CLEANUP_HOURS_KEY)),
  }
}

export function saveOfflineReadCleanupConfig(config: OfflineReadCleanupConfig): OfflineReadCleanupConfig {
  const next = { delAfterHours: clampOfflineReadCleanupHours(config.delAfterHours) }
  if (typeof localStorage !== 'undefined') {
    localStorage.setItem(OFFLINE_READ_CLEANUP_HOURS_KEY, String(next.delAfterHours))
  }
  return next
}

function loadOfflineReadCleanupCompletedAt(): Record<string, number> {
  if (typeof localStorage === 'undefined') return {}
  try {
    const raw = localStorage.getItem(OFFLINE_READ_CLEANUP_COMPLETED_AT_KEY)
    const parsed = raw ? JSON.parse(raw) : {}
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    return Object.fromEntries(
      Object.entries(parsed).filter((entry): entry is [string, number] => {
        const [key, value] = entry
        return Boolean(key) && typeof value === 'number' && Number.isFinite(value) && value > 0
      }),
    )
  } catch {
    return {}
  }
}

function saveOfflineReadCleanupCompletedAt(value: Record<string, number>): void {
  if (typeof localStorage === 'undefined') return
  localStorage.setItem(OFFLINE_READ_CLEANUP_COMPLETED_AT_KEY, JSON.stringify(value))
}

function markOfflineReadCleanupProgress(progress: Progress): void {
  const key = progressKey(progress.book, progress.ep)
  const completedAt = loadOfflineReadCleanupCompletedAt()
  if (progress.status === 'completed') {
    if (!completedAt[key]) {
      completedAt[key] = progress.updated_at || Date.now()
      saveOfflineReadCleanupCompletedAt(completedAt)
    }
    return
  }
  if (completedAt[key]) {
    delete completedAt[key]
    saveOfflineReadCleanupCompletedAt(completedAt)
  }
}

function fallbackUUID(): string {
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, c => {
    const r = (Math.random() * 16) | 0
    const v = c === 'x' ? r : (r & 0x3) | 0x8
    return v.toString(16)
  })
}

/**
 * Structured non-2xx failure for the `api*` helpers.
 *
 * `message` is deliberately identical to the previous `${status} ${body}` text: eight
 * call sites across `libraryCore` / `acquireCore` / `useAcquireWorkspaceController` /
 * `useAppShellController` branch on that exact string (e.g. `isMissingMobileContract`),
 * so reformatting it breaks contract detection chain-wide. New code must read `status`
 * and `detail` instead of parsing `message`.
 */
export class ApiError extends Error {
  readonly status: number
  /**
   * Parsed JSON body: FastAPI's `detail` payload when the envelope carries one (409s are
   * `{"detail": {"code": "progress_conflict", "server_progress": ...}}`), the whole parsed
   * body otherwise, `undefined` when the body is not JSON.
   */
  readonly detail: unknown

  constructor(status: number, body: string, detail: unknown) {
    super(`${status} ${body}`)
    this.name = 'ApiError'
    this.status = status
    this.detail = detail
  }
}

/** Parse an error body into the `detail` payload, tolerating non-JSON bodies. */
function parseApiErrorDetail(body: string): unknown {
  try {
    const parsed: unknown = JSON.parse(body)
    if (parsed !== null && typeof parsed === 'object' && 'detail' in parsed) {
      return (parsed as { detail: unknown }).detail
    }
    return parsed
  } catch {
    return undefined
  }
}

/** Read a failed response body once and wrap it in an `ApiError`. */
async function toApiError(response: Response): Promise<ApiError> {
  const body = await response.text()
  return new ApiError(response.status, body, parseApiErrorDetail(body))
}

export async function apiGet<T>(
  backendUrl: string,
  path: string,
  headers: Record<string, string> = {},
  signal?: AbortSignal,
): Promise<T> {
  const response = await fetch(buildUrl(backendUrl, path), signal ? { headers, signal } : { headers })
  if (!response.ok) throw await toApiError(response)
  return response.json() as Promise<T>
}

export async function apiPost<T>(
  backendUrl: string,
  path: string,
  body: unknown,
  headers: Record<string, string> = {},
): Promise<T> {
  const response = await fetch(buildUrl(backendUrl, path), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body),
  })
  if (!response.ok) throw await toApiError(response)
  return response.json() as Promise<T>
}

export async function apiPut<T>(
  backendUrl: string,
  path: string,
  body: unknown,
  headers: Record<string, string> = {},
): Promise<T> {
  const response = await fetch(buildUrl(backendUrl, path), {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body),
  })
  if (!response.ok) throw await toApiError(response)
  return response.json() as Promise<T>
}

export async function apiPatch<T>(
  backendUrl: string,
  path: string,
  body: unknown,
  headers: Record<string, string> = {},
): Promise<T> {
  const response = await fetch(buildUrl(backendUrl, path), {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body),
  })
  if (!response.ok) throw await toApiError(response)
  return response.json() as Promise<T>
}

export async function apiDelete<T>(
  backendUrl: string,
  path: string,
  headers: Record<string, string> = {},
): Promise<T> {
  const response = await fetch(buildUrl(backendUrl, path), { method: 'DELETE', headers })
  if (!response.ok) throw await toApiError(response)
  return response.json() as Promise<T>
}

function normalizeNullableString(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value : null
}

function normalizeNullableNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

export function normalizeLibraryMeta(meta: Partial<LibraryMeta> | null | undefined): LibraryMeta {
  return {
    artist: normalizeNullableString(meta?.artist),
    source: normalizeNullableString(meta?.source),
    preview_url: normalizeNullableString(meta?.preview_url),
    public_date: normalizeNullableString(meta?.public_date),
    tags: Array.isArray(meta?.tags) ? meta.tags.filter((tag): tag is string => typeof tag === 'string' && Boolean(tag.trim())) : [],
    pages: normalizeNullableNumber(meta?.pages),
    btype: normalizeNullableString(meta?.btype),
  }
}

function normalizeCachedItem(row: StoredCachedItem): CachedItem {
  return {
    ...row,
    meta: normalizeLibraryMeta(row.meta),
  }
}

export async function loadCachedItems(): Promise<CachedItem[]> {
  const rows = await txStore<StoredCachedItem[]>(META_STORE, 'readonly', (store) => store.getAll())
  return rows.map(normalizeCachedItem).sort((a, b) => b.cached_at - a.cached_at)
}

export async function getCachedItem(id: string): Promise<CachedItem | undefined> {
  const row = await txStore<StoredCachedItem | undefined>(META_STORE, 'readonly', (store) => store.get(id))
  return row ? normalizeCachedItem(row) : undefined
}

export async function updateCachedItemMeta(id: string, meta: Partial<LibraryMeta>): Promise<CachedItem | undefined> {
  const row = await txStore<StoredCachedItem | undefined>(META_STORE, 'readonly', (store) => store.get(id))
  if (!row) return undefined
  const next = normalizeCachedItem({ ...row, meta: normalizeLibraryMeta(meta) })
  await txStore(META_STORE, 'readwrite', (store) => store.put(next))
  return next
}

export async function getCachedPages(item: CachedItem): Promise<string[]> {
  // A WebDAV chapter keeps its pages as files and records their names in `pages`, with no
  // `PAGE_STORE` rows at all. That is deliberate: a chapter's bytes are 20-50 MB, and
  // holding them as page blobs would pin the whole chapter in memory while the reader
  // shows one page. Reading them back is a filesystem listing plus `convertFileSrc`.
  if (item.pages.length > 0 && item.status === 'cached' && item.pages.every((page) => page.startsWith('webdav:'))) {
    return getWebdavCachedPages(item)
  }

  const db = await openDb()
  const tx = db.transaction(PAGE_STORE, 'readonly')
  const store = tx.objectStore(PAGE_STORE)
  const blobs = await Promise.all(
    item.pages.map((_, index) => requestToPromise<StoredPageRow | undefined>(store.get(pageKey(item.id, index)))),
  )
  return blobs.map((row, index) => {
    if (!row?.blob) {
      throw new Error(`cached page blob missing: ${item.id} page ${index + 1}/${item.pages.length}`)
    }
    return URL.createObjectURL(row.blob)
  })
}

/**
 * Resolve a WebDAV chapter's page URLs.
 *
 * Each marker in `item.pages` encodes the book, chapter, and archive shape, so the local
 * directory can be rebuilt from the row alone — no absolute path is stored in IndexedDB,
 * which would break if the app's data directory ever moved.
 */
async function getWebdavCachedPages(item: CachedItem): Promise<string[]> {
  const { localPageUrls, loadPassword } = await import('./webdav-workspace/webdavClient')
  const marker = item.pages.find((page) => page.startsWith(WEBDAV_PAGE_PREFIX))
  if (!marker) throw new Error(`WebDAV page marker missing: ${item.id}`)

  // Shape: webdav:<book>|<chapter>|<dir|cbz>. Only the archive shape is needed here;
  // book and chapter come from the row, which is authoritative.
  const fromCbz = marker.endsWith('|cbz')
  const { loadWebDavProxy } = await import('./webdav-workspace/WebdavWorkspace')
  const config = { ...loadWebDavConfig(), password: await loadPassword(), proxy: loadWebDavProxy() }
  return localPageUrls(config, item.book, item.ep, fromCbz)
}

export async function getCachedCover(item: Pick<CachedItem, 'id' | 'cached_pages'> & Partial<Pick<CachedItem, 'book' | 'ep' | 'pages'>>): Promise<string> {
  if (item.cached_pages <= 0) return ''

  // WebDAV chapters have no page blobs; their first page file serves as the cover, which
  // is the same image the blob path would have produced.
  if (item.pages && isWebdavItem(item as CachedItem) && item.book && item.ep) {
    try {
      const { localPageUrls, loadPassword } = await import('./webdav-workspace/webdavClient')
      const fromCbz = item.pages.some((page) => page.endsWith('|cbz'))
      const { loadWebDavProxy } = await import('./webdav-workspace/WebdavWorkspace')
  const config = { ...loadWebDavConfig(), password: await loadPassword(), proxy: loadWebDavProxy() }
      const urls = await localPageUrls(config, item.book, item.ep, fromCbz)
      return urls[0] ?? ''
    } catch {
      // A missing directory just means no cover; the shelf already handles an empty URL.
      return ''
    }
  }

  const row = await txStore<StoredPageRow | undefined>(PAGE_STORE, 'readonly', (store) => store.get(pageKey(item.id, 0)))
  return row?.blob ? URL.createObjectURL(row.blob) : ''
}

export async function saveProgress(progress: Progress): Promise<void> {
  const key = progressKey(progress.book, progress.ep)
  await txStore(PROGRESS_STORE, 'readwrite', (store) => store.put({ ...progress, key }))
  markOfflineReadCleanupProgress(progress)
}

export async function loadProgress(book: string, ep: string): Promise<Progress | undefined> {
  const row = await txStore<(Progress & { key: string }) | undefined>(PROGRESS_STORE, 'readonly', (store) =>
    store.get(progressKey(book, ep)),
  )
  if (!row) return undefined
  const { key: _key, ...progress } = row
  return progress
}

export async function loadAllProgress(): Promise<Progress[]> {
  const rows = await txStore<(Progress & { key: string })[]>(PROGRESS_STORE, 'readonly', (store) => store.getAll())
  return rows.map(({ key: _key, ...progress }) => progress)
}

export async function queueProgress(progress: Progress): Promise<void> {
  const key = progressKey(progress.book, progress.ep)
  await txStore(QUEUE_STORE, 'readwrite', (store) => store.put({ ...progress, key }))
}

export async function syncProgress(backendUrl: string, progress: Progress): Promise<void> {
  await apiPost(backendUrl, '/mobile/progress', progress)
  await txStore(QUEUE_STORE, 'readwrite', (store) => store.delete(progressKey(progress.book, progress.ep)))
}

/** Replay outcome of one `syncPendingProgress` pass — the app shell reports it (PRD R9 双重静默). */
export type ProgressReplayResult = {
  synced: number
  failed: number
  /** 409 conflicts recorded below the retry ceiling; the queue row stays replayable. */
  conflicts: number
  /** Conflicts given up after the ceiling (server kept moving) or a lost clamped repush. */
  abandoned: number
}

/**
 * 409 triple check (PRD R9): `status === 409` AND `detail.code === 'progress_conflict'`
 * AND a numeric `server_progress.updated_at`. Only a genuine progress conflict may enter
 * the state machine; anything else (CGS `job_running`, 400s, dirty bodies) keeps the
 * plain `failed` path. Reading `ApiError.detail` — never the `message` text.
 */
export function conflictServerProgress(error: unknown): Progress | null {
  if (!(error instanceof ApiError) || error.status !== 409) return null
  const detail = error.detail
  if (!detail || typeof detail !== 'object') return null
  const payload = detail as { code?: unknown; server_progress?: Partial<Progress> | null }
  if (payload.code !== 'progress_conflict') return null
  const server = payload.server_progress
  if (!server || typeof server.updated_at !== 'number') return null
  return server as Progress
}

/**
 * Record / advance one genuine 409 conflict for a queued row.
 *
 * Below the retry ceiling the queue row is never touched (PRD R9 "队列行不丢"): only the
 * attempt bookkeeping and the merged row (`mergeConflict`) land in the conflict store.
 * At the ceiling, `decideAfterRetryLimit` splits give-up vs a single clamped repush.
 */
async function trackProgressConflict(
  backendUrl: string,
  local: Progress,
  server: Progress,
  ownDeviceId: string,
): Promise<'wait' | 'repushed' | 'abandoned'> {
  const key = progressKey(local.book, local.ep)
  const existing = await loadConflict(key)
  // `loadConflict` returns the whole `ConflictRecord` (payload/local/server/note/…) or
  // `undefined`, while `advanceConflictAttempt` takes only the attempt bookkeeping shape —
  // map explicitly; `undefined` becomes `null`, i.e. "first conflict → attempt 1".
  const previous: ConflictAttemptState | null = existing
    ? { attempts: existing.attempts, last_server_updated_at: existing.last_server_updated_at }
    : null
  const plan = advanceConflictAttempt(previous, server)
  const merge = mergeConflict(local, server, ownDeviceId)

  const record = (patch: Partial<ConflictRecord>): ConflictRecord => ({
    key,
    book: local.book,
    ep: local.ep,
    kind: 'conflict',
    payload: merge.merged,
    local,
    server,
    needs_repush: mergedNeedsRepush(merge.merged, server),
    note: merge.note,
    attempts: plan.attempts,
    last_server_updated_at: plan.last_server_updated_at,
    first_seen_at: existing?.first_seen_at ?? Date.now(),
    ...patch,
  })

  if (!plan.exhausted) {
    await saveConflict(record({}))
    return 'wait'
  }

  const decision = decideAfterRetryLimit(plan.serverMoved, local, server, merge.merged)
  if (decision.action === 'give-up') {
    // Another device is actively advancing: stop auto-retrying and keep both rows in the
    // conflict record for the UI. The queue row is dropped so future replays stop re-
    // hitting the same 409; its content lives on as `record.local`.
    await saveConflict(
      record({ kind: 'give-up', note: `${merge.note} | give-up: server moved between replay attempts` }),
    )
    await txStore(QUEUE_STORE, 'readwrite', (store) => store.delete(key))
    return 'abandoned'
  }

  // Server row static but the merge verdict adopted it (same-device newer session, LWW,
  // full tie — mergedNeedsRepush is false): repushing the loser would only undo the
  // verdict. Close the conflict with the merged row; the server already holds that data.
  if (decision.action === 'server-won') {
    await saveConflict(record({ kind: 'give-up', payload: decision.next, needs_repush: false }))
    await txStore(QUEUE_STORE, 'readwrite', (store) => store.delete(key))
    return 'abandoned'
  }

  // Server row static and the local side won the merge → the local clock lags. Repush
  // exactly once with `updated_at` clamped to the server row (backend compares strictly
  // `>`, so equality passes). Never refresh to `Date.now()`.
  await saveConflict(record({ payload: decision.next, needs_repush: true }))
  try {
    await apiPost(backendUrl, '/mobile/progress', decision.next)
    await txStore(QUEUE_STORE, 'readwrite', (store) => store.delete(key))
    try {
      // A clean push closes the conflict; cleanup must not turn success into failure.
      await deleteConflicts([key])
    } catch {
      // Side table leftover is harmless compared to losing the replay result.
    }
    return 'repushed'
  } catch (error) {
    if (conflictServerProgress(error)) {
      // The server moved between decision and repush — give up instead of looping.
      await saveConflict(
        record({ kind: 'give-up', payload: decision.next, note: `${merge.note} | give-up: clamped repush lost the race` }),
      )
      await txStore(QUEUE_STORE, 'readwrite', (store) => store.delete(key))
      return 'abandoned'
    }
    // Network/storage failure: the queue row survives for the next replay.
    return 'wait'
  }
}

export async function syncPendingProgress(backendUrl: string): Promise<ProgressReplayResult> {
  const rows = await txStore<(Progress & { key: string })[]>(QUEUE_STORE, 'readonly', (store) => store.getAll())
  if (!rows.length) return { synced: 0, failed: 0, conflicts: 0, abandoned: 0 }
  const ownDeviceId = ensureDeviceId()
  let synced = 0
  let failed = 0
  let conflicts = 0
  let abandoned = 0
  for (const row of rows) {
    const { key: _key, ...progress } = row
    try {
      await syncProgress(backendUrl, progress)
      synced += 1
      // A clean push makes any leftover conflict record for this chapter pointless.
      try {
        await deleteConflicts([progressKey(progress.book, progress.ep)])
      } catch {
        // Side table cleanup is best-effort; the replay result must not depend on it.
      }
    } catch (error) {
      const server = conflictServerProgress(error)
      if (!server) {
        failed += 1
        continue
      }
      try {
        const outcome = await trackProgressConflict(backendUrl, progress, server, ownDeviceId)
        if (outcome === 'repushed') synced += 1
        else if (outcome === 'abandoned') abandoned += 1
        else conflicts += 1
      } catch {
        // A conflict-store failure must not abort the replay or surface as offline.
        failed += 1
      }
    }
  }
  return { synced, failed, conflicts, abandoned }
}

/** The single abort shape this module throws, so callers can test it without string matching. */
export function abortError(): Error {
  const error = new Error('aborted')
  error.name = 'AbortError'
  return error
}

/**
 * Download one chapter's pages into `PAGE_STORE`.
 *
 * `signal` makes the download cancellable — used by the offline cache queue when the user
 * clears the queue. Only the in-flight `fetch` is interrupted; page blobs already committed
 * stay, and the meta row keeps `status: 'partial'` with the count it reached, which is the
 * same state a failed page produces. That keeps one partial-cache shape in the app instead
 * of a second "cancelled" variant every reader would have to understand.
 */
export async function cacheManifest(
  backendUrl: string,
  manifest: Manifest,
  onProgress: (done: number, total: number) => void,
  signal?: AbortSignal,
): Promise<CachedItem> {
  const cached: CachedItem = {
    id: manifest.id,
    book: manifest.book,
    ep: manifest.ep,
    title: manifest.title,
    first_img: manifest.first_img,
    meta: normalizeLibraryMeta({ ...manifest.meta, pages: manifest.meta?.pages ?? manifest.page_count }),
    page_count: manifest.page_count,
    cached_pages: 0,
    cached_at: Date.now(),
    version: manifest.version,
    status: 'partial',
    pages: manifest.pages,
  }

  await txStore(META_STORE, 'readwrite', (store) => store.put(cached))

  for (let index = 0; index < manifest.pages.length; index += 1) {
    if (signal?.aborted) throw abortError()
    const pageUrl = buildUrl(backendUrl, manifest.pages[index])
    const response = await fetch(pageUrl, signal ? { signal } : undefined)
    if (!response.ok) throw new Error(`page ${index + 1}: ${response.status}`)
    const blob = await response.blob()
    if (signal?.aborted) throw abortError()
    await txStore(PAGE_STORE, 'readwrite', (store) => store.put({ key: pageKey(manifest.id, index), blob }))
    cached.cached_pages = index + 1
    cached.status = cached.cached_pages === manifest.page_count ? 'cached' : 'partial'
    await txStore(META_STORE, 'readwrite', (store) => store.put({ ...cached }))
    onProgress(cached.cached_pages, manifest.page_count)
  }

  return cached
}

export const WEBDAV_CONFIG_KEY = 'rv_mobile_webdav_config'

/**
 * Marker prefix for a WebDAV chapter's `pages` entries.
 *
 * The offline shelf stores page *names* for WebDAV rows rather than blob keys, so the
 * reader can tell a file-backed chapter from a blob-backed one without a schema change.
 * Shape: `webdav:<book>|<chapter>|<dir|cbz>`.
 */
export const WEBDAV_PAGE_PREFIX = 'webdav:'

/** Build the single marker entry a WebDAV `CachedItem` carries in `pages`. */
export function webdavPageMarker(book: string, chapter: string, fromCbz: boolean): string {
  return `${WEBDAV_PAGE_PREFIX}${book}|${chapter}|${fromCbz ? 'cbz' : 'dir'}`
}

/**
 * Record a downloaded WebDAV chapter in the offline shelf.
 *
 * Only metadata goes to IndexedDB; the page bytes are already on disk. `cached_pages`
 * is set to the page count so the shelf's existing "downloaded" affordances work, and
 * `pages` holds the marker that `getCachedPages` resolves back to file URLs.
 */
export async function registerWebdavChapter(input: {
  id: string
  book: string
  ep: string
  title: string
  meta: Partial<LibraryMeta>
  pageCount: number
  fromCbz: boolean
  signature?: string
}): Promise<CachedItem> {
  const row: CachedItem = {
    id: input.id,
    book: input.book,
    ep: input.ep,
    title: input.title,
    first_img: null,
    meta: normalizeLibraryMeta({ ...input.meta, pages: input.meta.pages ?? input.pageCount }),
    page_count: input.pageCount,
    cached_pages: input.pageCount,
    cached_at: Date.now(),
    version: 'webdav',
    status: 'cached',
    pages: [webdavPageMarker(input.book, input.ep, input.fromCbz)],
    webdav_sig: input.signature,
  }
  await txStore(META_STORE, 'readwrite', (store) => store.put(row))
  return row
}

/**
 * Remove a WebDAV chapter's metadata row.
 *
 * Its pages are files rather than `PAGE_STORE` rows, so `deleteCachedItem`'s blob loop
 * would be a no-op; the caller removes the directory through the Rust side instead.
 */
export async function forgetWebdavChapter(id: string): Promise<void> {
  await txStore(META_STORE, 'readwrite', (store) => store.delete(id))
}

export function isWebdavItem(item: Pick<CachedItem, 'pages'>): boolean {
  return item.pages.some((page) => page.startsWith(WEBDAV_PAGE_PREFIX))
}

/**
 * WebDAV preferences held in `localStorage`.
 *
 * The password is deliberately absent: it lives in the platform secret store (see
 * `webdav_save_password`). `WebDavConfig` in the webdav workspace adds it in memory only
 * for the duration of a session.
 */
export type WebDavConfig = WebDavConfigStorage

export const DEFAULT_WEBDAV_CONFIG: WebDavConfig = {
  endpoint: '',
  user: '',
}

/**
 * Read the stored preferences.
 *
 * A `password` field written by an older build is dropped here rather than returned, and
 * the caller migrates it into the secret store once. A `root` written by the older
 * two-field model is folded back into `endpoint`, so an existing configuration keeps
 * working instead of silently pointing at the wrong place.
 */
export function loadWebDavConfig(): WebDavConfig {
  if (typeof localStorage === 'undefined') return { ...DEFAULT_WEBDAV_CONFIG }
  const raw = localStorage.getItem(WEBDAV_CONFIG_KEY)
  if (!raw) return { ...DEFAULT_WEBDAV_CONFIG }
  try {
    // `root` and `password` belonged to older shapes of this record and are not part of the
    // current type, so they are read from a loosely typed view rather than widening it.
    const parsed = JSON.parse(raw) as Partial<WebDavConfig> & { password?: unknown; root?: unknown }
    const endpoint = typeof parsed?.endpoint === 'string' ? parsed.endpoint : ''
    const legacyRoot = typeof parsed?.root === 'string' ? parsed.root.trim().replace(/^\/+|\/+$/g, '') : ''
    return {
      // Only append a legacy root that the endpoint does not already end with, or a stored
      // `endpoint` that already contains it would be duplicated.
      endpoint: legacyRoot && !endpoint.endsWith(`/${legacyRoot}`)
        ? `${endpoint.replace(/\/+$/, '')}/${legacyRoot}`
        : endpoint,
      user: typeof parsed?.user === 'string' ? parsed.user : '',
    }
  } catch {
    return { ...DEFAULT_WEBDAV_CONFIG }
  }
}

/** Persist preferences. Never writes a password. */
export function saveWebDavConfig(config: WebDavConfig): WebDavConfig {
  const next: WebDavConfig = {
    endpoint: config.endpoint.trim().replace(/\/+$/, ''),
    user: config.user,
  }
  if (typeof localStorage !== 'undefined') {
    localStorage.setItem(WEBDAV_CONFIG_KEY, JSON.stringify(next))
  }
  return next
}

/**
 * A password left in `localStorage` by a build from before the secret store was used.
 *
 * Returned once so it can be migrated, after which the caller strips it. Without this the
 * plaintext copy would survive every upgrade.
 */
export function takeLegacyWebDavPassword(): string {
  if (typeof localStorage === 'undefined') return ''
  const raw = localStorage.getItem(WEBDAV_CONFIG_KEY)
  if (!raw) return ''
  try {
    const parsed = JSON.parse(raw) as { password?: unknown }
    return typeof parsed?.password === 'string' ? parsed.password : ''
  } catch {
    return ''
  }
}


export async function deleteCachedItem(item: CachedItem): Promise<void> {
  const readCleanupKey = progressKey(item.book, item.ep)

  if (isWebdavItem(item)) {
    // A WebDAV chapter's bytes are files, so the blob loop below would delete nothing and
    // silently leave the download on disk. Its directory is removed through the Rust side
    // instead. Handling it here covers every deletion path — single item, whole series,
    // and the scheduled offline cleanup — so no caller needs to know which kind it holds.
    await removeWebdavChapterFiles(item)
  } else {
    await txStores([META_STORE, PAGE_STORE, PROGRESS_STORE, QUEUE_STORE], 'readwrite', async (stores) => {
      stores[META_STORE].delete(item.id)
      stores[PROGRESS_STORE].delete(readCleanupKey)
      stores[QUEUE_STORE].delete(readCleanupKey)
      for (let index = 0; index < item.pages.length; index += 1) {
        stores[PAGE_STORE].delete(pageKey(item.id, index))
      }
    })
  }

  // Ghost-row guard (PRD R9): the chapter's conflict record must go with the cache entry.
  try {
    await deleteConflicts([readCleanupKey])
  } catch {
    // Side table: cleanup failure must not abort the user's deletion.
  }

  await forgetWebdavChapter(item.id)

  const completedAt = loadOfflineReadCleanupCompletedAt()
  if (completedAt[readCleanupKey]) {
    delete completedAt[readCleanupKey]
    saveOfflineReadCleanupCompletedAt(completedAt)
  }
}

/** Delete the on-disk directory for one WebDAV chapter. */
async function removeWebdavChapterFiles(item: CachedItem): Promise<void> {
  const { removeChapter, loadPassword } = await import('./webdav-workspace/webdavClient')
  const { loadWebDavProxy } = await import('./webdav-workspace/WebdavWorkspace')
  const config = { ...loadWebDavConfig(), password: await loadPassword(), proxy: loadWebDavProxy() }
  await removeChapter(config, item.book, item.ep)
}

export async function clearOfflineCache(): Promise<OfflineCacheClearSummary> {
  const cachedItems = await loadCachedItems()

  // WebDAV chapters keep their bytes as files, which `PAGE_STORE.clear()` cannot reach.
  // Without this, "clear cache" would report success while leaving every download on disk.
  for (const item of cachedItems) {
    if (!isWebdavItem(item)) continue
    try {
      await removeWebdavChapterFiles(item)
    } catch {
      // A missing directory is the normal case on a second run; nothing to report.
    }
  }

  await txStores([META_STORE, PAGE_STORE, PROGRESS_STORE, QUEUE_STORE], 'readwrite', async (stores) => {
    stores[META_STORE].clear()
    stores[PAGE_STORE].clear()
    for (const item of cachedItems) {
      const key = progressKey(item.book, item.ep)
      stores[PROGRESS_STORE].delete(key)
      stores[QUEUE_STORE].delete(key)
    }
  })
  // Ghost-row guard (PRD R9): drop the conflict records of every cleared chapter too.
  try {
    await deleteConflicts(cachedItems.map((item) => progressKey(item.book, item.ep)))
  } catch {
    // Side table: cleanup failure must not abort the whole-cache clear.
  }
  saveOfflineReadCleanupCompletedAt({})
  return { removed_item_count: cachedItems.length }
}

export async function cleanupExpiredOfflineReadCache(
  config: OfflineReadCleanupConfig = loadOfflineReadCleanupConfig(),
): Promise<OfflineReadCleanupResult> {
  const delAfterHours = clampOfflineReadCleanupHours(config.delAfterHours)
  if (delAfterHours <= 0) return { removed: 0, removedIds: [] }

  const cachedItems = await loadCachedItems()
  if (!cachedItems.length) return { removed: 0, removedIds: [] }

  const progressRows = await loadAllProgress()
  const progressByKey = new Map(progressRows.map((progress) => [progressKey(progress.book, progress.ep), progress]))
  const completedAt = loadOfflineReadCleanupCompletedAt()
  const cacheKeys = new Set(cachedItems.map((item) => progressKey(item.book, item.ep)))
  const cutoff = Date.now() - delAfterHours * 60 * 60 * 1000
  const removedIds: string[] = []
  let completedAtChanged = false

  for (const key of Object.keys(completedAt)) {
    const progress = progressByKey.get(key)
    if (!cacheKeys.has(key) || progress?.status !== 'completed') {
      delete completedAt[key]
      completedAtChanged = true
    }
  }

  for (const item of cachedItems) {
    const key = progressKey(item.book, item.ep)
    const progress = progressByKey.get(key)
    if (progress?.status !== 'completed') continue

    const completedTime = completedAt[key] || progress.updated_at || Date.now()
    if (!completedAt[key]) {
      completedAt[key] = completedTime
      completedAtChanged = true
    }
    if (completedTime > cutoff) continue

    await deleteCachedItem(item)
    // `deleteCachedItem` already clears the conflict record; repeat idempotently so this
    // path stays ghost-free even if that helper changes (PRD R9).
    try {
      await deleteConflicts([key])
    } catch {
      // Side table: cleanup failure must not abort the scheduled cleanup.
    }
    removedIds.push(item.id)
    delete completedAt[key]
    completedAtChanged = true
  }

  if (completedAtChanged) saveOfflineReadCleanupCompletedAt(completedAt)
  return { removed: removedIds.length, removedIds }
}

export async function getOfflineCacheSummary(): Promise<OfflineCacheSummary> {
  let itemCount = 0

  try {
    const manifests = await txStore<StoredCachedItem[]>(META_STORE, 'readonly', (store) => store.getAll())
    itemCount = manifests.length
    const pageRows = await txStore<StoredPageRow[]>(PAGE_STORE, 'readonly', (store) => store.getAll())
    const bytes = pageRows.reduce((total, row) => total + (row.blob?.size || 0), 0)
    return {
      bytes,
      item_count: itemCount,
      page_count: pageRows.length,
      exact: true,
      source: 'indexeddb',
    }
  } catch {
    if (typeof navigator !== 'undefined' && typeof navigator.storage?.estimate === 'function') {
      try {
        const estimate = await navigator.storage.estimate()
        return {
          bytes: typeof estimate.usage === 'number' ? estimate.usage : null,
          item_count: itemCount,
          page_count: 0,
          exact: false,
          source: 'storage_estimate',
        }
      } catch {
        // Fall through to unavailable below.
      }
    }

    return {
      bytes: null,
      item_count: itemCount,
      page_count: 0,
      exact: false,
      source: 'unavailable',
    }
  }
}

export async function cleanupInvalidOfflineCache(): Promise<OfflineCacheCleanupSummary> {
  const manifests = await txStore<StoredCachedItem[]>(META_STORE, 'readonly', (store) => store.getAll())
  const pageRows = await txStore<StoredPageRow[]>(PAGE_STORE, 'readonly', (store) => store.getAll())
  const pageKeys = new Set(pageRows.map((row) => row.key).filter(Boolean))
  const pageRowsByItemId = new Map<string, StoredPageRow[]>()

  for (const row of pageRows) {
    const itemId = pageItemId(row.key)
    if (!itemId) continue
    const existing = pageRowsByItemId.get(itemId)
    if (existing) existing.push(row)
    else pageRowsByItemId.set(itemId, [row])
  }

  const removedManifestIds = new Set<string>()
  const removedPageKeys = new Set<string>()
  const manifestRowsById = new Map<string, StoredCachedItem>()

  for (const manifest of manifests) {
    const itemId = typeof manifest.id === 'string' ? manifest.id : ''
    if (itemId) manifestRowsById.set(itemId, manifest)

    if (isInvalidManifestRow(manifest, pageKeys)) {
      if (itemId) removedManifestIds.add(itemId)
      const relatedPages = pageRowsByItemId.get(itemId) || []
      for (const pageRow of relatedPages) {
        removedPageKeys.add(pageRow.key)
      }
    }
  }

  for (const pageRow of pageRows) {
    const itemId = pageItemId(pageRow.key)
    if (!itemId || !manifestRowsById.has(itemId) || removedManifestIds.has(itemId)) {
      removedPageKeys.add(pageRow.key)
    }
  }

  if (!removedManifestIds.size && !removedPageKeys.size) {
    return {
      removed_manifest_count: 0,
      removed_page_blob_count: 0,
      removed_manifest_ids: [],
    }
  }

  await txStores([META_STORE, PAGE_STORE, PROGRESS_STORE, QUEUE_STORE], 'readwrite', async (stores) => {
    for (const manifestId of removedManifestIds) {
      stores[META_STORE].delete(manifestId)
      const manifest = manifestRowsById.get(manifestId)
      if (manifest && typeof manifest.book === 'string' && typeof manifest.ep === 'string') {
        const key = progressKey(manifest.book, manifest.ep)
        stores[PROGRESS_STORE].delete(key)
        stores[QUEUE_STORE].delete(key)
      }
    }

    for (const pageKeyValue of removedPageKeys) {
      stores[PAGE_STORE].delete(pageKeyValue)
    }

    return undefined
  })

  return {
    removed_manifest_count: removedManifestIds.size,
    removed_page_blob_count: removedPageKeys.size,
    removed_manifest_ids: Array.from(removedManifestIds),
  }
}

function isInvalidManifestRow(row: StoredCachedItem, pageKeys: Set<string>): boolean {
  const id = typeof row.id === 'string' ? row.id.trim() : ''
  const book = typeof row.book === 'string' ? row.book.trim() : ''
  const ep = typeof row.ep === 'string' ? row.ep : null
  const title = typeof row.title === 'string' ? row.title.trim() : ''
  const pageCount = typeof row.page_count === 'number' ? row.page_count : NaN
  const cachedPages = typeof row.cached_pages === 'number' ? row.cached_pages : NaN
  const pages = row.pages

  if (!id || !book || ep === null || !title) return true
  if (!Number.isInteger(pageCount) || pageCount <= 0) return true
  if (!Array.isArray(pages) || pages.length !== pageCount || pages.some((page) => typeof page !== 'string')) return true
  if (!Number.isInteger(cachedPages) || cachedPages < 0 || cachedPages > pageCount) return true
  if (row.status !== 'cached' && row.status !== 'partial') return true
  if (row.status === 'cached') {
    for (let index = 0; index < pageCount; index += 1) {
      if (!pageKeys.has(pageKey(id, index))) return true
    }
  }
  return false
}

function pageItemId(key: string): string {
  if (!key) return ''
  const separatorIndex = key.lastIndexOf(':')
  return separatorIndex <= 0 ? '' : key.slice(0, separatorIndex)
}

function pageKey(itemId: string, index: number): string {
  return `${itemId}:${index}`
}

function progressKey(book: string, ep: string): string {
  return `${book}::${ep || ''}`
}
