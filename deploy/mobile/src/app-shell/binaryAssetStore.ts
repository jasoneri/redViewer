/**
 * Durable IndexedDB cache for binary resources fetched from outside the LAN backend.
 *
 * Scope rule: anything whose *payload is bytes* (images, gifs, fonts, audio) and whose
 * origin is an external link belongs here, not in `localStorage`. `localStorage` is a
 * synchronous string store with a ~5 MB origin quota shared by every setting, so a handful
 * of base64 images can evict unrelated preferences and a quota failure is indistinguishable
 * from "nothing was ever cached". IndexedDB stores Blobs natively, has a much larger quota,
 * and can be written per resource instead of as one all-or-nothing bundle.
 *
 * See `.trellis/spec/mobile/client-cache-storage.md` for the full classification.
 *
 * Two invariants keep a LAN-only launch from destroying good bytes:
 *
 * 1. A failed download is a *read*, never a write. Callers keep the cached blob when the
 *    network fails; this module never stores an empty value.
 * 2. Writes resolve only once their transaction *committed*. Resolving on `request.onsuccess`
 *    would let a later abort (quota, disk, process kill) discard the write silently.
 *
 * Rows are keyed `<namespace>:<id>` so one store serves every resource family (skin slots,
 * author avatar, ...) while each family stays independently readable and clearable.
 */

const DB_NAME = 'redviewer-mobile-assets'
const DB_VERSION = 1
const STORE_NAME = 'assets'

export type AssetNamespace = 'skin' | 'avatar'

type StoredAssetRow = {
  key: string
  blob: Blob
  savedAt: number
  /**
   * The URL these bytes were downloaded from.
   *
   * Skin asset filenames are timestamp-prefixed and bundled at build time (`skin.yml`), so a
   * given URL is immutable. Storing it lets a reader decide "these bytes are still the ones
   * this URL points at" and skip the network entirely, instead of re-downloading every launch.
   */
  sourceUrl?: string
}

/** A cached blob plus the URL it came from, so callers can revalidate without a request. */
export type CachedAsset = {
  blob: Blob
  sourceUrl?: string
  savedAt: number
}

let dbPromise: Promise<IDBDatabase> | null = null

export function hasIndexedDb(): boolean {
  return typeof indexedDB !== 'undefined'
}

function openDb(): Promise<IDBDatabase> {
  if (dbPromise) return dbPromise
  dbPromise = new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION)
    request.onerror = () => {
      dbPromise = null
      reject(request.error)
    }
    request.onsuccess = () => resolve(request.result)
    request.onupgradeneeded = () => {
      const db = request.result
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        db.createObjectStore(STORE_NAME, { keyPath: 'key' })
      }
    }
  })
  return dbPromise
}

function rowKey(namespace: AssetNamespace, id: string): string {
  return `${namespace}:${id}`
}

/**
 * Run a single-request operation and resolve only after the transaction commits.
 *
 * `body` must issue its request synchronously: awaiting a promise between two requests in
 * the same transaction deactivates it and the second request throws `TransactionInactiveError`.
 *
 * `onRequestSuccess` runs inside the still-active transaction, immediately after the request
 * succeeds and before commit. That is the only safe place to queue follow-up requests (e.g.
 * the legacy migration reading existing keys, then putting missing ones) — do not assign
 * `request.onsuccess` yourself, or the result capture below is lost.
 */
export function runSingleRequest<T>(
  mode: IDBTransactionMode,
  body: (store: IDBObjectStore) => IDBRequest<T>,
  onRequestSuccess?: (result: T, store: IDBObjectStore) => void,
): Promise<T> {
  return openDb().then(
    (db) =>
      new Promise<T>((resolve, reject) => {
        const tx = db.transaction(STORE_NAME, mode)
        const store = tx.objectStore(STORE_NAME)
        const request = body(store)
        let result: T
        let settled = false

        const fail = (error: unknown) => {
          if (settled) return
          settled = true
          reject(error instanceof Error ? error : new Error(String(error ?? 'IndexedDB 事务失败')))
        }

        request.onsuccess = () => {
          result = request.result
          if (!onRequestSuccess) return
          try {
            onRequestSuccess(result, store)
          } catch (error) {
            fail(error)
            try {
              tx.abort()
            } catch {
              // Already finishing; the rejection above is the outcome that matters.
            }
          }
        }
        request.onerror = () => fail(request.error)
        tx.oncomplete = () => {
          if (settled) return
          settled = true
          resolve(result)
        }
        tx.onerror = () => fail(tx.error)
        tx.onabort = () => fail(tx.error ?? new Error('IndexedDB 事务被中止'))
      }),
  )
}

/** One cached blob, or `null` when absent. Throws only on a real storage failure. */
export async function readAssetBlob(namespace: AssetNamespace, id: string): Promise<Blob | null> {
  if (!hasIndexedDb()) return null
  const row = (await runSingleRequest('readonly', (store) =>
    store.get(rowKey(namespace, id)),
  )) as StoredAssetRow | undefined
  return row?.blob && row.blob.size > 0 ? row.blob : null
}

/**
 * Every cached blob in a namespace, keyed by its id (without the namespace prefix).
 *
 * Throws on a real read failure instead of reporting "nothing cached": callers must be able
 * to tell an empty cache apart from a broken one, or a transient read error would be treated
 * as "this resource has no bytes" and blank the UI.
 */
export async function readAssetBlobs(namespace: AssetNamespace): Promise<Record<string, Blob>> {
  if (!hasIndexedDb()) return {}
  const rows = (await runSingleRequest('readonly', (store) =>
    store.getAll(IDBKeyRange.bound(`${namespace}:`, `${namespace}:\uffff`)),
  )) as StoredAssetRow[]

  const prefix = `${namespace}:`
  const blobs: Record<string, Blob> = {}
  for (const row of rows) {
    if (!row.blob || row.blob.size === 0) continue
    blobs[row.key.slice(prefix.length)] = row.blob
  }
  return blobs
}

/**
 * Persist one blob. Never called with an empty blob — see the module comment.
 *
 * Resolves `true` only when the transaction committed. Callers that must not lose data
 * (migrations) act on the result; the refresh path only logs.
 */
export async function writeAssetBlob(namespace: AssetNamespace, id: string, blob: Blob): Promise<boolean> {
  if (!hasIndexedDb() || blob.size === 0) return false
  try {
    await runSingleRequest('readwrite', (store) =>
      store.put({ key: rowKey(namespace, id), blob, savedAt: Date.now() } satisfies StoredAssetRow),
    )
    return true
  } catch (error) {
    console.warn(`[assets] 写入 ${namespace}/${id} 失败`, error)
    return false
  }
}

/**
 * Delete every blob in a namespace. Resolves after the clear commits.
 *
 * Reports whether it committed so callers can surface a real failure instead of reloading as
 * though the reset had succeeded.
 */
export async function clearAssetNamespace(namespace: AssetNamespace): Promise<boolean> {
  if (!hasIndexedDb()) return true
  try {
    const prefix = `${namespace}:`
    await runSingleRequest('readwrite', (store) =>
      store.delete(IDBKeyRange.bound(prefix, `${prefix}\uffff`)),
    )
    return true
  } catch (error) {
    console.warn(`[assets] 清空 ${namespace} 失败`, error)
    return false
  }
}

/** Data URL string -> Blob. Only used to import legacy `localStorage` payloads. */
export function dataUrlToBlob(dataUrl: string): Blob {
  const commaIndex = dataUrl.indexOf(',')
  if (commaIndex < 0) throw new Error('不是合法的 data URL')
  const header = dataUrl.slice(0, commaIndex)
  const body = dataUrl.slice(commaIndex + 1)
  const mime = /data:([^;]+)/.exec(header)?.[1] || 'application/octet-stream'
  if (!header.includes(';base64')) {
    return new Blob([decodeURIComponent(body)], { type: mime })
  }
  const binary = atob(body)
  const bytes = new Uint8Array(binary.length)
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index)
  }
  return new Blob([bytes], { type: mime })
}

/** Blob -> data URL string, for `<img src>` consumers that expect a plain string. */
export function blobToDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onloadend = () => resolve(String(reader.result || ''))
    reader.onerror = () => reject(reader.error ?? new Error('Failed to read blob'))
    reader.readAsDataURL(blob)
  })
}

/** Remove a legacy `localStorage` key without letting a throwing store break the caller. */
export function removeLegacyKey(key: string): void {
  if (typeof localStorage === 'undefined') return
  try {
    localStorage.removeItem(key)
  } catch {
    // The key is already gone, or storage is unavailable; nothing left to do.
  }
}
