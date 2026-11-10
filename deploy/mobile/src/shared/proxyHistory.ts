/**
 * Proxy value history, shared by the CGS configuration panel and the WebDAV panel.
 *
 * Both panels let the user type a proxy and both want the recently used values offered back
 * through `InputHistoryMenu`. This lived inside `CgsServerPanel.tsx` first; it is generic, so
 * it lives here rather than being copied into each new panel that needs it.
 */

const PROXY_HISTORY_KEY = 'redviewer:cgs-proxy-history'
const PROXY_HISTORY_LIMIT = 8

function normalize(value: string): string {
  return value.trim()
}

function dedupe(values: string[]): string[] {
  const seen = new Set<string>()
  const result: string[] = []
  for (const value of values) {
    const normalized = normalize(value)
    if (!normalized || seen.has(normalized)) continue
    seen.add(normalized)
    result.push(normalized)
    if (result.length >= PROXY_HISTORY_LIMIT) break
  }
  return result
}

export function readProxyHistory(): string[] {
  if (typeof window === 'undefined') return []
  try {
    const raw = window.localStorage.getItem(PROXY_HISTORY_KEY)
    if (!raw) return []
    const parsed = JSON.parse(raw)
    return Array.isArray(parsed)
      ? dedupe(parsed.filter((item): item is string => typeof item === 'string'))
      : []
  } catch {
    return []
  }
}

export function saveProxyHistory(value: string, currentHistory: string[]): string[] {
  const normalized = normalize(value)
  if (!normalized) return currentHistory
  const nextHistory = dedupe([normalized, ...currentHistory])
  if (typeof window !== 'undefined') {
    try {
      window.localStorage.setItem(PROXY_HISTORY_KEY, JSON.stringify(nextHistory))
    } catch {
      // Ignore storage quota or privacy-mode failures; the input still works.
    }
  }
  return nextHistory
}

/**
 * Accept the bare `host:port` habit as well as a full URL.
 *
 * Matches `normalize_proxy_url` on the Rust side so the value the user sees and the value
 * that is dialed can never disagree about the shape.
 */
export function normalizeProxyUrl(proxy: string): string {
  const trimmed = proxy.trim()
  if (!trimmed) return ''
  return trimmed.includes('://') ? trimmed : `http://${trimmed}`
}
