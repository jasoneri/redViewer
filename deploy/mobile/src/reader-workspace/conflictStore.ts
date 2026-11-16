/**
 * R9 conflict side storage: a SEPARATE IndexedDB database (`redviewer-mobile-conflicts`).
 *
 * Why a new database instead of extending `redviewer-mobile` (PRD R9 "IndexedDB 版本策略"):
 * adding a store to the existing DB is an irreversible one-way gate — bumping its
 * `DB_VERSION` makes old builds throw `VersionError` against a v2 database and their
 * cached rejected `dbPromise` kills shelf/progress for the whole session. A new database
 * is simply never opened by old code, so rollback risk is zero.
 *
 * The rows must also never leak into `pendingProgress`: that store is replayed as raw
 * `Progress` payloads (a conflict row would 422), and a prefixed key would escape the
 * `progressKey` delete sites. Hence one store in one new database, keyed by the same
 * `book::ep` identity.
 *
 * This module stays import-safe under `node --test`: nothing touches `indexedDB` at
 * module scope (the connection opens lazily), because `mobileStore.ts` imports it
 * statically and the pure-function suites load `mobileStore.ts`.
 */
import type { Progress } from '../mobileStore'

export const CONFLICT_DB_NAME = 'redviewer-mobile-conflicts'
export const CONFLICT_DB_VERSION = 1
export const CONFLICT_STORE_NAME = 'progressConflicts'

/** Prompt text shown whenever the browser blocks the open — must never be silent (PRD R9). */
export const CONFLICT_STORE_BLOCKED_MESSAGE = '请关闭其它阅读页面后重试'

export type ConflictKind = 'conflict' | 'give-up'

export type ConflictRecord = {
  /** Same `${book}::${ep}` identity as `mobileStore.progressKey`, but in this database. */
  key: string
  book: string
  ep: string
  /** `conflict` while replay keeps retrying; `give-up` once the retry ceiling was reached. */
  kind: ConflictKind
  /** Merged row from `mergeConflict` — what the app believes should survive. */
  payload: Progress
  /** The queued row that hit the 409, kept verbatim so neither side is lost. */
  local: Progress
  /** Raw `server_progress` from the 409 body. */
  server: Progress
  /** True when the merged row still has to win on the backend (local side won). */
  needs_repush: boolean
  /** `mergeConflict` trace — the `migration_note` equivalent. */
  note: string
  /** Replay attempts seen for this chapter (1-based). */
  attempts: number
  /** `server_progress.updated_at` of the latest 409. */
  last_server_updated_at: number
  /** Epoch ms of the first recorded conflict; never overwritten by later attempts. */
  first_seen_at: number
}

/** Same key shape as `mobileStore.progressKey` — one identity, two databases. */
export function conflictKey(book: string, ep: string): string {
  return `${book}::${ep || ''}`
}

let dbPromise: Promise<IDBDatabase> | null = null
let blockedHandler: ((message: string) => void) | null = null

/**
 * Register the UI surface for the blocked-upgrade prompt (e.g. a toast). Without a
 * handler the message still reaches `console.warn` — waiting silently is not an option.
 */
export function setConflictStoreBlockedHandler(handler: ((message: string) => void) | null): void {
  blockedHandler = handler
}

function notifyBlocked(): void {
  if (blockedHandler) {
    blockedHandler(CONFLICT_STORE_BLOCKED_MESSAGE)
    return
  }
  console.warn(`[conflictStore] ${CONFLICT_STORE_BLOCKED_MESSAGE}`)
}

function openConflictDb(): Promise<IDBDatabase> {
  if (dbPromise) return dbPromise
  dbPromise = new Promise((resolve, reject) => {
    const request = indexedDB.open(CONFLICT_DB_NAME, CONFLICT_DB_VERSION)
    request.onupgradeneeded = () => {
      const db = request.result
      if (!db.objectStoreNames.contains(CONFLICT_STORE_NAME)) {
        db.createObjectStore(CONFLICT_STORE_NAME, { keyPath: 'key' })
      }
    }
    request.onsuccess = () => {
      const db = request.result
      // Release the connection when another page asks for a newer version — a page that
      // never closes its connection blocks every future upgrade permanently.
      db.onversionchange = () => {
        db.close()
        dbPromise = null
        notifyBlocked()
      }
      resolve(db)
    }
    request.onerror = () => {
      // Do not cache the rejection: the next call must retry a fresh open.
      dbPromise = null
      reject(request.error)
    }
    request.onblocked = () => {
      // Another tab still holds an old connection. Surface the prompt immediately and
      // drop the pending open so the next call retries instead of waiting forever.
      dbPromise = null
      notifyBlocked()
      reject(new Error(CONFLICT_STORE_BLOCKED_MESSAGE))
    }
  })
  return dbPromise
}

function runStore<T>(mode: IDBTransactionMode, run: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  return openConflictDb().then(
    (db) =>
      new Promise<T>((resolve, reject) => {
        const tx = db.transaction(CONFLICT_STORE_NAME, mode)
        const request = run(tx.objectStore(CONFLICT_STORE_NAME))
        // Writes must resolve on `tx.oncomplete`, never on `request.onsuccess`: a write is
        // only durable once the transaction commits (spec `client-cache-storage.md` 铁律 2).
        // Resolving earlier lets the caller drop its source row (give-up path in
        // `mobileStore.ts`) before the commit — an abort after that loses BOTH copies,
        // which is exactly what R9 forbids. Reads resolve at the request (the value is
        // immutable once fetched) but still surface transaction failures.
        if (mode === 'readonly') {
          request.onsuccess = () => resolve(request.result)
          request.onerror = () => reject(request.error)
          tx.onabort = () => reject(tx.error ?? request.error)
          tx.oncomplete = () => resolve(request.result as T)
        } else {
          tx.oncomplete = () => resolve(request.result as T)
          request.onerror = () => reject(request.error)
          tx.onerror = () => reject(tx.error)
          tx.onabort = () => reject(tx.error ?? request.error)
        }
      }),
  )
}

export async function loadConflict(key: string): Promise<ConflictRecord | undefined> {
  return runStore<ConflictRecord | undefined>('readonly', (store) => store.get(key))
}

export async function saveConflict(record: ConflictRecord): Promise<void> {
  await runStore('readwrite', (store) => store.put(record))
}

/**
 * Delete conflict records by key. Called from every cache-deletion path in
 * `mobileStore.ts` (`deleteCachedItem` / `clearOfflineCache` /
 * `cleanupExpiredOfflineReadCache`) so a deleted chapter cannot leave a ghost conflict.
 */
export async function deleteConflicts(keys: string[]): Promise<void> {
  const unique = Array.from(new Set(keys.filter((key) => key)))
  if (!unique.length) return
  const db = await openConflictDb()
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(CONFLICT_STORE_NAME, 'readwrite')
    const store = tx.objectStore(CONFLICT_STORE_NAME)
    for (const key of unique) store.delete(key)
    tx.oncomplete = () => resolve()
    tx.onerror = () => reject(tx.error)
    tx.onabort = () => reject(tx.error)
  })
}