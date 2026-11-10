import { buildUrl } from '../mobileStore'
import { load as loadYaml } from 'js-yaml'
import skinYmlRaw from './skin.yml?raw'
import {
  blobToDataUrl,
  clearSkinAssetStore,
  dataUrlToBlob,
  migrateLegacySkinBundle,
  readCachedSkinBlobs,
  writeCachedSkinBlob,
  type SkinAssetSlot,
} from './skinAssetStore'
import { readAssetBlob, removeLegacyKey, writeAssetBlob } from './binaryAssetStore'

const APP_AUTHOR_AVATAR_URL = 'https://avatars.githubusercontent.com/u/47016274'
/** Legacy `localStorage` key for the avatar; migrated into IndexedDB once. */
const APP_AUTHOR_AVATAR_STORAGE_KEY = 'rv_mobile_author_github_avatar'
/** Single IndexedDB row id for the author avatar. */
const AUTHOR_AVATAR_ASSET_ID = 'author'

/**
 * How long one skin asset download may take before the cached copy is used instead.
 *
 * A LAN-only session does not fail fast: the CDN host resolves but the connection stalls,
 * so without a deadline the warm-up would keep the UI on local fallbacks for minutes.
 */
const SKIN_ASSET_FETCH_TIMEOUT_MS = 8000

export const DEFAULT_BACKEND = 'http://127.0.0.1:12345'
export const EDGE_LOGO_SRC = './assets/edge.png'
export const MENU_LOGO_SRC = './assets/menu.png'
export const APP_VERSION_FALLBACK = '0.1.0'
export const APP_AUTHOR = 'jsoneri'
export const DOCS_URL = 'https://rv.101114105.xyz/guide/mobile'
export const CHANGELOG_URL = 'https://rv.101114105.xyz/changelog'
export const FAQ_URL = 'https://rv.101114105.xyz/faq'
export const RELEASES_URL = 'https://github.com/jasoneri/redViewer/releases'
export const ISSUES_URL = 'https://github.com/jasoneri/redViewer/issues'
export const CURRENT_LANGUAGE_LABEL = '简体中文'

/**
 * 「接收」(WebDAV) 入口开关。
 *
 * 功能代码（webdav-workspace / Tauri webdav 命令 / 抽屉配置卡）全部保留，仅关闭 UI 入口：
 * 当前 WebDAV 界面体验未达发布标准，先做代码占位。恢复只需把这里改回 `true`：
 * drawer-nav 会重新渲染该 tab，`useLibraryWorkspaceController.openTab` 的守卫同时放行。
 *
 * 注意守卫只覆盖 `openTab` 这一条路由出口；若以后新增直接 `setView('webdav')` 的调用点，
 * 需要自行判断本开关。
 */
export const WEBDAV_ENTRY_ENABLED = false

type SkinBaseAsset = string | [string, number?]
type SkinTimedAsset = string | [string, number?]

export type SkinEntry = {
  _act?: {
    edge?: SkinTimedAsset
    menu?: SkinTimedAsset
  }
  edge: SkinBaseAsset
  menu: SkinBaseAsset
  settings_bg: string
  toast_err?: string
  toast_success?: string
  toast_warn?: string
}

export type SkinConfig = {
  skinBaseUrl: string
  skin: Record<string, SkinEntry>
}

export type SkinAssets = {
  edgeImgSrc: string
  edgeVisiblePercent: number
  edgeEffectSrc: string
  edgeEffectDuration: number
  menuImgSrc: string
  menuVisiblePercent: number
  menuEffectSrc: string
  menuEffectDuration: number
  settingsBottomGifSrc: string
  toastErrIconSrc: string
  toastSuccessIconSrc: string
  toastWarnIconSrc: string
}

export const MOBILE_SKIN_CONFIG: SkinConfig = loadYaml(skinYmlRaw) as SkinConfig
export const AVAILABLE_SKINS = Object.keys(MOBILE_SKIN_CONFIG.skin)

export const EMPTY_SKIN_ASSETS: SkinAssets = {
  edgeImgSrc: '',
  edgeVisiblePercent: 50,
  edgeEffectSrc: '',
  edgeEffectDuration: 1000,
  menuImgSrc: '',
  menuVisiblePercent: 50,
  menuEffectSrc: '',
  menuEffectDuration: 1000,
  settingsBottomGifSrc: '',
  toastErrIconSrc: '',
  toastSuccessIconSrc: '',
  toastWarnIconSrc: '',
}

export function queryParam(name: string): string {
  if (typeof window === 'undefined') return ''
  return new URLSearchParams(window.location.search).get(name)?.trim() || ''
}

/**
 * Read the cached author avatar.
 *
 * The avatar is a remote image, i.e. bytes from an external link, so it lives in IndexedDB
 * (`binaryAssetStore`) rather than `localStorage`. Resolves `''` when nothing is cached or
 * the read failed — the drawer simply omits the `<img>`.
 */
export async function readStoredAuthorAvatar(): Promise<string> {
  try {
    await migrateLegacyAuthorAvatar()
    const blob = await readAssetBlob('avatar', AUTHOR_AVATAR_ASSET_ID)
    return blob ? await blobToDataUrl(blob) : ''
  } catch (error) {
    console.warn('[avatar] 读取作者头像缓存失败', error)
    return ''
  }
}

async function fetchAuthorAvatarBlob(url: string): Promise<Blob> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), SKIN_ASSET_FETCH_TIMEOUT_MS)
  try {
    const response = await fetch(url, { cache: 'no-store', signal: controller.signal })
    if (!response.ok) throw new Error(`作者头像下载失败: ${response.status}`)
    const contentType = response.headers.get('content-type') || ''
    if (contentType && !contentType.startsWith('image/')) throw new Error('作者头像响应不是图片')
    const blob = await response.blob()
    if (blob.size === 0) throw new Error('作者头像响应为空')
    return blob
  } finally {
    clearTimeout(timer)
  }
}

let avatarMigration: Promise<void> | null = null

/**
 * Move a pre-IndexedDB `localStorage` avatar into the store, once per launch.
 *
 * The legacy key is removed only after the write commits, so a failed migration keeps the
 * only copy instead of losing it.
 */
function migrateLegacyAuthorAvatar(): Promise<void> {
  if (avatarMigration) return avatarMigration
  avatarMigration = (async () => {
    if (typeof localStorage === 'undefined') return
    let legacy = ''
    try {
      legacy = localStorage.getItem(APP_AUTHOR_AVATAR_STORAGE_KEY) || ''
    } catch {
      return
    }
    if (!legacy.startsWith('data:image/')) return

    const existing = await readAssetBlob('avatar', AUTHOR_AVATAR_ASSET_ID)
    if (existing) {
      removeLegacyKey(APP_AUTHOR_AVATAR_STORAGE_KEY)
      return
    }
    try {
      const wrote = await writeAssetBlob('avatar', AUTHOR_AVATAR_ASSET_ID, dataUrlToBlob(legacy))
      if (wrote) removeLegacyKey(APP_AUTHOR_AVATAR_STORAGE_KEY)
    } catch (error) {
      avatarMigration = null
      console.warn('[avatar] 旧头像缓存迁移失败，下次启动重试', error)
    }
  })()
  return avatarMigration
}

/**
 * Download the author avatar and cache it.
 *
 * A failed download must not clear the cached avatar: it throws, and the caller keeps
 * whatever is already on screen. The backend CGS proxy is tried first (it is reachable on a
 * LAN-only network), then the GitHub origin directly.
 */
export async function downloadAuthorAvatar(backendUrl: string): Promise<string> {
  const proxyUrl = buildUrl(backendUrl, `/root/cgs/avatar?url=${encodeURIComponent(APP_AUTHOR_AVATAR_URL)}`)
  const blob = await fetchAuthorAvatarBlob(proxyUrl).catch(() => fetchAuthorAvatarBlob(APP_AUTHOR_AVATAR_URL))
  await writeAssetBlob('avatar', AUTHOR_AVATAR_ASSET_ID, blob)
  return blobToDataUrl(blob)
}

/**
 * Download one skin image as a Blob.
 *
 * The timeout matters more than it looks: with no deadline a stalled CDN connection keeps
 * the promise pending indefinitely, and the whole warm-up (previously one `Promise.all`
 * over every slot) would never resolve or persist anything.
 */
async function fetchSkinBlob(url: string, label: string): Promise<Blob> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), SKIN_ASSET_FETCH_TIMEOUT_MS)
  try {
    const response = await fetch(url, { cache: 'no-store', signal: controller.signal })
    if (!response.ok) throw new Error(`${label}下载失败: ${response.status}`)
    const contentType = response.headers.get('content-type') || ''
    if (contentType && !contentType.startsWith('image/')) throw new Error(`${label}响应不是图片`)
    const blob = await response.blob()
    if (blob.size === 0) throw new Error(`${label}响应为空`)
    return blob
  } finally {
    clearTimeout(timer)
  }
}

function resolveAssetUrl(path: string, baseUrl: string): string {
  const assetPath = path.trim()
  if (!assetPath) return ''
  if (/^https?:\/\//i.test(assetPath)) return assetPath
  return `${baseUrl.replace(/\/+$/, '')}/${assetPath.replace(/^\/+/, '')}`
}

function clampPercent(value: number): number {
  if (!Number.isFinite(value)) return 50
  return Math.min(Math.max(value, 1), 100)
}

function resolveSkinBaseAsset(asset: SkinBaseAsset): { path: string; visiblePercent: number } {
  const [path, visiblePercent] = Array.isArray(asset) ? asset : [asset, 50]
  return {
    path,
    visiblePercent: clampPercent(visiblePercent ?? 50),
  }
}

type SkinSlotSpec = {
  slot: SkinAssetSlot
  url: string
  /** Read by the UI only when the CDN is unreachable; kept even when the slot is optional. */
  required: boolean
}

/** Geometry/labels from `skin.yml`, independent of whether any image bytes are available. */
function skinGeometry(entry: SkinEntry) {
  const edgeAsset = resolveSkinBaseAsset(entry.edge)
  const menuAsset = resolveSkinBaseAsset(entry.menu)

  const actEdge = entry._act?.edge
  const [, edgeEffectDuration] = Array.isArray(actEdge) ? actEdge : [actEdge || '', 1000]
  const actMenu = entry._act?.menu
  const [, menuEffectDuration] = Array.isArray(actMenu) ? actMenu : [actMenu || '', 1000]

  return {
    edgeVisiblePercent: edgeAsset.visiblePercent,
    menuVisiblePercent: menuAsset.visiblePercent,
    edgeEffectDuration: edgeEffectDuration || 1000,
    menuEffectDuration: menuEffectDuration || 1000,
  }
}

/** Every network-backed slot for one skin, resolved to an absolute URL. */
function skinSlotSpecs(entry: SkinEntry, skinId: string): SkinSlotSpec[] {
  const baseUrl = `${MOBILE_SKIN_CONFIG.skinBaseUrl}/${skinId}`
  const edgeAsset = resolveSkinBaseAsset(entry.edge)
  const menuAsset = resolveSkinBaseAsset(entry.menu)

  const actEdge = entry._act?.edge
  const [edgeEffectPath] = Array.isArray(actEdge) ? actEdge : [actEdge || '']
  const actMenu = entry._act?.menu
  const [menuEffectPath] = Array.isArray(actMenu) ? actMenu : [actMenu || '']

  const specs: SkinSlotSpec[] = [
    { slot: 'edge', url: resolveAssetUrl(edgeAsset.path, baseUrl), required: true },
    { slot: 'menu', url: resolveAssetUrl(menuAsset.path, baseUrl), required: true },
    { slot: 'settings_bg', url: resolveAssetUrl(entry.settings_bg, baseUrl), required: true },
    { slot: 'edge_effect', url: edgeEffectPath ? resolveAssetUrl(edgeEffectPath, baseUrl) : '', required: false },
    { slot: 'menu_effect', url: menuEffectPath ? resolveAssetUrl(menuEffectPath, baseUrl) : '', required: false },
    { slot: 'toast_err', url: entry.toast_err ? resolveAssetUrl(entry.toast_err, baseUrl) : '', required: false },
    { slot: 'toast_success', url: entry.toast_success ? resolveAssetUrl(entry.toast_success, baseUrl) : '', required: false },
    { slot: 'toast_warn', url: entry.toast_warn ? resolveAssetUrl(entry.toast_warn, baseUrl) : '', required: false },
  ]
  return specs.filter((spec) => Boolean(spec.url))
}

function assetsFromDataUrls(
  geometry: ReturnType<typeof skinGeometry>,
  urls: Partial<Record<SkinAssetSlot, string>>,
): SkinAssets {
  return {
    edgeImgSrc: urls.edge || '',
    edgeVisiblePercent: geometry.edgeVisiblePercent,
    edgeEffectSrc: urls.edge_effect || '',
    edgeEffectDuration: geometry.edgeEffectDuration,
    menuImgSrc: urls.menu || '',
    menuVisiblePercent: geometry.menuVisiblePercent,
    menuEffectSrc: urls.menu_effect || '',
    menuEffectDuration: geometry.menuEffectDuration,
    settingsBottomGifSrc: urls.settings_bg || '',
    toastErrIconSrc: urls.toast_err || '',
    toastSuccessIconSrc: urls.toast_success || '',
    toastWarnIconSrc: urls.toast_warn || '',
  }
}

async function blobsToDataUrls(
  blobs: Partial<Record<SkinAssetSlot, Blob>>,
): Promise<Partial<Record<SkinAssetSlot, string>>> {
  const entries = await Promise.all(
    (Object.entries(blobs) as Array<[SkinAssetSlot, Blob]>).map(async ([slot, blob]) => {
      try {
        return [slot, await blobToDataUrl(blob)] as const
      } catch {
        return [slot, ''] as const
      }
    }),
  )
  return Object.fromEntries(entries.filter(([, value]) => Boolean(value)))
}

/**
 * Cached bytes only. This is the offline path: it resolves without touching the network,
 * so a LAN-only launch paints the real skin immediately instead of waiting for a timeout.
 */
export async function readCachedSkinAssets(skinId: string): Promise<SkinAssets | null> {
  const entry = MOBILE_SKIN_CONFIG.skin[skinId]
  if (!entry) return null
  // One-shot: moves a pre-IndexedDB `localStorage` bundle into the store so an upgrading
  // user keeps their offline copy. Memoized, so every caller can await it freely.
  await migrateLegacySkinBundle()
  let blobs: Partial<Record<SkinAssetSlot, Blob>>
  try {
    blobs = await readCachedSkinBlobs(skinId)
  } catch (error) {
    // A broken read is not the same as an empty cache. Reporting `null` keeps whatever the
    // UI already has instead of replacing it with blank images.
    console.warn(`[skin] 读取 ${skinId} 缓存失败`, error)
    return null
  }
  if (!Object.keys(blobs).length) return null
  return assetsFromDataUrls(skinGeometry(entry), await blobsToDataUrls(blobs))
}

/**
 * Refresh one skin from the CDN, writing each slot as it arrives.
 *
 * A slot whose download fails keeps whatever was already cached: the store is never written
 * with an empty value, which is what previously let an offline launch overwrite a complete
 * bundle with empty strings and leave every image permanently blank.
 *
 * Returns `null` when the cached bytes could not be read *and* the CDN produced nothing, so
 * the caller keeps the assets it already rendered rather than blanking a working skin.
 */
export async function refreshSkinAssets(skinId: string): Promise<SkinAssets | null> {
  const entry = MOBILE_SKIN_CONFIG.skin[skinId]
  if (!entry) return null

  const geometry = skinGeometry(entry)
  const specs = skinSlotSpecs(entry, skinId)

  let cached: Partial<Record<SkinAssetSlot, Blob>> = {}
  let cacheReadFailed = false
  try {
    cached = await readCachedSkinBlobs(skinId)
  } catch (error) {
    cacheReadFailed = true
    console.warn(`[skin] 读取 ${skinId} 缓存失败，仅使用网络结果`, error)
  }

  const resolved: Partial<Record<SkinAssetSlot, Blob>> = { ...cached }
  await Promise.all(
    specs.map(async (spec) => {
      try {
        const blob = await fetchSkinBlob(spec.url, `${skinId}/${spec.slot}`)
        resolved[spec.slot] = blob
        await writeCachedSkinBlob(skinId, spec.slot, blob)
      } catch (error) {
        // Optional slots are allowed to be absent from the CDN; required slots that fail
        // simply keep their cached bytes (or stay blank on a first-ever offline launch).
        if (spec.required && !cached[spec.slot]) {
          console.warn(`[skin] ${skinId}/${spec.slot} 不可用且无本地缓存`, error)
        }
      }
    }),
  )

  // Nothing cached *and* nothing downloaded, with the cache itself unreadable: this is a
  // transient failure, not evidence that the skin is empty.
  if (cacheReadFailed && !Object.keys(resolved).length) return null

  return assetsFromDataUrls(geometry, await blobsToDataUrls(resolved))
}

/**
 * Overlay `next` onto `prev`, keeping any non-empty value from `prev` when `next` lacks it.
 *
 * A refresh can legitimately produce a partial map (one FileReader hiccup, one unreadable
 * cache slot, a CDN that answered for some slots only). Applying that map wholesale would
 * blank slots the UI had already painted, so partial results are merged instead.
 */
export function mergeSkinAssets(prev: SkinAssets, next: SkinAssets): SkinAssets {
  const pick = (nextValue: string, prevValue: string) => nextValue || prevValue
  return {
    edgeImgSrc: pick(next.edgeImgSrc, prev.edgeImgSrc),
    edgeVisiblePercent: next.edgeVisiblePercent,
    edgeEffectSrc: pick(next.edgeEffectSrc, prev.edgeEffectSrc),
    edgeEffectDuration: next.edgeEffectDuration,
    menuImgSrc: pick(next.menuImgSrc, prev.menuImgSrc),
    menuVisiblePercent: next.menuVisiblePercent,
    menuEffectSrc: pick(next.menuEffectSrc, prev.menuEffectSrc),
    menuEffectDuration: next.menuEffectDuration,
    settingsBottomGifSrc: pick(next.settingsBottomGifSrc, prev.settingsBottomGifSrc),
    toastErrIconSrc: pick(next.toastErrIconSrc, prev.toastErrIconSrc),
    toastSuccessIconSrc: pick(next.toastSuccessIconSrc, prev.toastSuccessIconSrc),
    toastWarnIconSrc: pick(next.toastWarnIconSrc, prev.toastWarnIconSrc),
  }
}

/** Drop every cached skin asset, including the pre-IndexedDB bundle. Reports success. */
export async function clearSkinAssetsCache(): Promise<boolean> {
  return clearSkinAssetStore()
}
