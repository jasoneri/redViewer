import { clearAssetNamespace } from './binaryAssetStore'
import { clearSkinAssetStore } from './skinAssetStore'

const CLEARABLE_KEYS = [
  'rv_mobile_backend_url',
  'rv_mobile_backend_url_history',
  'rootSecret',
  'rv_mobile_reader_settings',
  'rv_mobile_reader_floating_control_position',
  'rv_mobile_delete_mode',
  'rv_mobile_cgs_submit_position',
  'rv_mobile_multicheck_float_position',
  'rv_mobile_cgs_mcp_llm',
  'rv_mobile_cgs_mcp_prompt_history',
  'redviewer:cgs-mcp-baseurl-history',
  'redviewer:cgs-mcp-model-history',
  'redviewer:cgs-mcp-preference-tags',
  'redviewer:cgs-proxy-history',
  'rv_mobile_author_github_avatar',
  'rv_mobile_selected_skin',
] as const

const PRESERVED_KEYS = [
  'rv_mobile_device_id',
] as const

export const CUSTOM_SETTINGS_RESTORED_EVENT = 'rv-mobile:custom-settings-restored'

export function restoreCustomSettingsStorage(): void {
  if (typeof window === 'undefined' || !window.localStorage) return

  CLEARABLE_KEYS.forEach((key) => {
    try {
      localStorage.removeItem(key)
    } catch (error) {
      console.warn(`Failed to remove localStorage key: ${key}`, error)
    }
  })
  window.dispatchEvent(new Event(CUSTOM_SETTINGS_RESTORED_EVENT))
}

/**
 * Drop every cached binary asset (skin images and the author avatar).
 *
 * Binary resources live in IndexedDB (see `binaryAssetStore`), not in the `localStorage`
 * bundle this used to clear, so "还原设置" has to await the IndexedDB delete or the images
 * survive the reset. Imported from the store rather than `appMeta` to keep this module free
 * of the skin manifest / network layer.
 *
 * Returns `false` when either delete did not commit, so the caller can report a real failure
 * instead of reloading as though the reset had succeeded.
 */
export async function clearSkinAssetsCache(): Promise<boolean> {
  const skinCleared = await clearSkinAssetStore()
  const avatarCleared = await clearAssetNamespace('avatar')
  return skinCleared && avatarCleared
}

export function getSelectedSkinId(): string {
  if (typeof window === 'undefined') return 'default'
  try {
    return localStorage.getItem('rv_mobile_selected_skin') || 'default'
  } catch {
    return 'default'
  }
}

export function setSelectedSkinId(skinId: string): void {
  if (typeof window === 'undefined') return
  try {
    localStorage.setItem('rv_mobile_selected_skin', skinId)
  } catch (error) {
    console.warn('Failed to save selected skin ID', error)
  }
}
