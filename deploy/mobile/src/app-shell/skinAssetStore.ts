/**
 * Skin asset cache: one IndexedDB blob per `<skinId>/<slot>`.
 *
 * Storage mechanics live in [`binaryAssetStore`](./binaryAssetStore.ts); this module owns
 * only the skin-specific slot list, the `SkinAssets` shape, and the one-shot migration of the
 * pre-IndexedDB `localStorage` bundle.
 *
 * Why not `localStorage`: skin images are bytes fetched from a public CDN, and the old
 * implementation kept all of them as one base64 bundle. That bundle competed with every
 * unrelated setting for the ~5 MB quota, and — worse — a failed download became `''` and was
 * written back over the good bytes, so a single offline launch permanently blanked every
 * skin image. See `.trellis/spec/mobile/client-cache-storage.md`.
 */

import {
  blobToDataUrl,
  clearAssetNamespace,
  dataUrlToBlob,
  hasIndexedDb,
  readAssetBlobs,
  removeLegacyKey,
  runSingleRequest,
  writeAssetBlob,
} from './binaryAssetStore'

/** Pre-IndexedDB bundle key; migrated once, then deleted. */
const LEGACY_BUNDLE_KEY = 'rv_mobile_skin_assets'

/** Every skin slot that is downloaded over the network. */
export const SKIN_ASSET_SLOTS = [
  'edge',
  'menu',
  'settings_bg',
  'edge_effect',
  'menu_effect',
  'toast_err',
  'toast_success',
  'toast_warn',
] as const

export type SkinAssetSlot = (typeof SKIN_ASSET_SLOTS)[number]

/** Legacy `SkinAssets` field name -> slot, used only by the one-shot migration. */
const LEGACY_FIELD_TO_SLOT: Record<string, SkinAssetSlot> = {
  edgeImgSrc: 'edge',
  menuImgSrc: 'menu',
  settingsBottomGifSrc: 'settings_bg',
  edgeEffectSrc: 'edge_effect',
  menuEffectSrc: 'menu_effect',
  toastErrIconSrc: 'toast_err',
  toastSuccessIconSrc: 'toast_success',
  toastWarnIconSrc: 'toast_warn',
}

function slotId(skinId: string, slot: SkinAssetSlot): string {
  return `${skinId}/${slot}`
}

/**
 * All cached blobs for one skin. Missing slots are simply absent from the result.
 *
 * Throws on a real read failure instead of reporting "nothing cached", so a transient error
 * cannot be mistaken for "this skin has no assets".
 */
export async function readCachedSkinBlobs(skinId: string): Promise<Partial<Record<SkinAssetSlot, Blob>>> {
  const all = await readAssetBlobs('skin')
  const prefix = `${skinId}/`
  const blobs: Partial<Record<SkinAssetSlot, Blob>> = {}
  for (const [id, blob] of Object.entries(all)) {
    if (!id.startsWith(prefix)) continue
    const slot = id.slice(prefix.length) as SkinAssetSlot
    if (!SKIN_ASSET_SLOTS.includes(slot)) continue
    blobs[slot] = blob
  }
  return blobs
}

/**
 * Persist one slot. Never called with an empty blob.
 *
 * Resolves `true` only when the transaction committed.
 */
export async function writeCachedSkinBlob(skinId: string, slot: SkinAssetSlot, blob: Blob): Promise<boolean> {
  return writeAssetBlob('skin', slotId(skinId, slot), blob)
}

/**
 * Drop every cached skin asset, including the pre-IndexedDB bundle.
 *
 * Resolves only after the IndexedDB clear commits, and reports whether it did. The legacy
 * `localStorage` key is removed only on success: deleting it after a failed clear would
 * destroy the last copy of the assets while leaving the IndexedDB rows in place, which is
 * strictly worse than doing nothing. Callers surface `false` instead of claiming success.
 */
export async function clearSkinAssetStore(): Promise<boolean> {
  const cleared = await clearAssetNamespace('skin')
  if (cleared) removeLegacyKey(LEGACY_BUNDLE_KEY)
  return cleared
}

let migrationPromise: Promise<void> | null = null

/**
 * Move a pre-IndexedDB `localStorage` bundle into the store, once per app launch.
 *
 * Existing rows win: a bundle written by an older build must not replace bytes this build
 * already refreshed. Both the "which rows exist" read and the writes happen in ONE
 * transaction, because a read-then-write pair across transactions lets another same-origin
 * webview commit a fresh row in between, which the migration would then overwrite with older
 * legacy bytes.
 *
 * The legacy key is removed only after the transaction commits. Any failure leaves it in
 * place and clears the memoized promise, so the next launch retries rather than dropping the
 * user's only offline copy.
 */
export function migrateLegacySkinBundle(): Promise<void> {
  if (migrationPromise) return migrationPromise

  migrationPromise = (async () => {
    if (typeof localStorage === 'undefined' || !hasIndexedDb()) return

    let raw: string | null = null
    try {
      raw = localStorage.getItem(LEGACY_BUNDLE_KEY)
    } catch {
      return
    }
    if (!raw) return

    let bundle: Record<string, Record<string, unknown>>
    try {
      const parsed = JSON.parse(raw)
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        removeLegacyKey(LEGACY_BUNDLE_KEY)
        return
      }
      bundle = parsed as Record<string, Record<string, unknown>>
    } catch {
      // A corrupt bundle is unusable; drop it rather than retrying forever.
      removeLegacyKey(LEGACY_BUNDLE_KEY)
      return
    }

    // Requests are chained synchronously so the transaction never goes inactive.
    try {
      await runSingleRequest(
        'readwrite',
        (store) => store.getAll(),
        (rows, store) => {
          const existing = new Set(
            ((rows as Array<{ key: string; blob?: Blob }>) ?? [])
              .filter((row) => row.blob && row.blob.size > 0)
              .map((row) => row.key),
          )
          for (const [skinId, assets] of Object.entries(bundle)) {
            if (!assets || typeof assets !== 'object') continue
            for (const [field, slot] of Object.entries(LEGACY_FIELD_TO_SLOT)) {
              const key = `skin:${slotId(skinId, slot)}`
              if (existing.has(key)) continue
              const value = assets[field]
              // Anything that is not a usable data URL cannot be migrated; it must not block
              // removing the key, or one bad slot would retry forever.
              if (typeof value !== 'string' || !value.startsWith('data:image/')) continue
              store.put({ key, blob: dataUrlToBlob(value), savedAt: Date.now() })
            }
          }
        },
      )
      // Reached only once the transaction committed, so the bytes are durable.
      removeLegacyKey(LEGACY_BUNDLE_KEY)
    } catch (error) {
      // Keep the legacy key and allow a later launch to retry.
      migrationPromise = null
      console.warn('[skin] 旧皮肤缓存迁移失败，下次启动重试', error)
    }
  })()

  return migrationPromise
}

export { blobToDataUrl, dataUrlToBlob }
