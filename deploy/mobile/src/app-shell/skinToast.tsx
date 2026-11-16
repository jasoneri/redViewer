import type { ToastTone } from './useMobileAppModel'
import type { SkinAssets } from './appMeta'

export const SKIN_TOAST_HEIGHT = 42
export const SKIN_TOAST_BORDER_WIDTH = 3
export const TOAST_ICON_RATIO = 1.6
export const TOAST_ICON_LEFT_OFFSET = -28
export const TOAST_TEXT_LEFT_DISTANCE = 30
export const TOAST_MIN_WIDTH = 140
export const TOAST_MAX_WIDTH_RATIO = 0.88
export const TOAST_RIGHT_PADDING = 20
/**
 * Longest a message may grow before wrapping is capped.
 *
 * A toast reports something the user must be able to read; the previous single-line layout
 * clipped anything wider than `75vw` with an ellipsis and offered no way to see the rest,
 * so a message like an error explanation lost its actionable half.
 */
export const TOAST_MAX_LINES = 3
export const TOAST_LINE_HEIGHT = 17

let cachedCanvas: HTMLCanvasElement | null = null

function getCanvasContext(): CanvasRenderingContext2D | null {
  if (typeof window === 'undefined') return null
  if (!cachedCanvas) {
    cachedCanvas = document.createElement('canvas')
  }
  return cachedCanvas.getContext('2d')
}

function measureTextWidthCanvas(text: string, fontSize: number, fontWeight: number): number {
  const ctx = getCanvasContext()
  if (!ctx) return estimateTextWidthFallback(text, fontSize)
  ctx.font = `${fontWeight} ${fontSize}px system-ui, -apple-system, sans-serif`
  return ctx.measureText(text).width
}

function estimateTextWidthFallback(text: string, fontSize: number): number {
  let width = 0
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i)
    if (code >= 0x4e00 && code <= 0x9fff) {
      width += fontSize
    } else if (code >= 0x30 && code <= 0x39) {
      width += fontSize * 0.5
    } else if ((code >= 0x41 && code <= 0x5a) || (code >= 0x61 && code <= 0x7a)) {
      width += fontSize * 0.55
    } else {
      width += fontSize * 0.4
    }
  }
  return width
}

/**
 * Slack added to the measured text width before sizing the pill.
 *
 * Canvas `measureText` reports a few percent less than the rendered run for mixed CJK and
 * digits (the fallback font's digit advance differs from the text font). The old code sized
 * the box from the raw measurement, so a borderline message wrapped to a second line inside a
 * box whose height was computed for one — the second line was then clipped. Widening the
 * measurement is the correct direction: a few extra pixels of padding instead of a taller,
 * icon-overlapping pill.
 */
const TOAST_MEASURE_SAFETY_RATIO = 1.06

/**
 * Width the toast should occupy for `text`.
 *
 * Bounded by the same 75vw ceiling the CSS applies, so a short message keeps the pill shape
 * while a long one wraps inside a box that never exceeds the viewport. The measured width is
 * only a starting point; the box grows vertically when the text needs more than one line.
 */
export function measureToastWidth(text: string): number {
  const fontSize = 13
  const fontWeight = 800
  const textWidth = measureTextWidthCanvas(text, fontSize, fontWeight) * TOAST_MEASURE_SAFETY_RATIO
  const totalWidth = TOAST_TEXT_LEFT_DISTANCE + textWidth + TOAST_RIGHT_PADDING
  const maxWidth = typeof window === 'undefined' ? totalWidth : window.innerWidth * 0.75
  return Math.min(Math.max(totalWidth, TOAST_MIN_WIDTH), maxWidth)
}

/**
 * Height for `text` given the width it will be laid out in.
 *
 * The toast used to be a fixed 42px tall, which is what forced text onto one clipped line.
 * Height is now derived from the line count the message actually needs, capped at
 * [`TOAST_MAX_LINES`] so an unusually long message cannot cover the screen.
 */
export function measureToastHeight(text: string, width: number): number {
  const fontSize = 13
  const fontWeight = 800
  const available = Math.max(width - TOAST_TEXT_LEFT_DISTANCE - TOAST_RIGHT_PADDING, 1)
  const chars = Math.max(measureTextWidthCanvas(text, fontSize, fontWeight) / available, 0)
  const lines = Math.min(Math.max(Math.ceil(chars), 1), TOAST_MAX_LINES)

  const padding = SKIN_TOAST_BORDER_WIDTH * 2
  const single = SKIN_TOAST_HEIGHT
  return lines <= 1 ? single : padding + lines * TOAST_LINE_HEIGHT + 12
}

export function toastStyleVars(text: string) {
  const width = measureToastWidth(text)
  return {
    '--skin-toast-height': `${measureToastHeight(text, width)}px`,
    '--skin-toast-border-width': `${SKIN_TOAST_BORDER_WIDTH}px`,
    '--skin-toast-width': `${width}px`,
    '--toast-text-left-distance': `${TOAST_TEXT_LEFT_DISTANCE}px`,
    '--toast-icon-ratio': TOAST_ICON_RATIO.toString(),
    '--toast-icon-left-offset': `${TOAST_ICON_LEFT_OFFSET}px`,
    maxWidth: '75vw',
  } as React.CSSProperties
}

export function getSkinToastIconSrc(tone: ToastTone, skinAssets: SkinAssets): string {
  if (tone === 'ok') return skinAssets.toastSuccessIconSrc
  if (tone === 'warn') return skinAssets.toastWarnIconSrc
  return skinAssets.toastErrIconSrc
}

/**
 * Inline SVG for a toast tone, used when no cached skin icon exists.
 *
 * The skin icons are downloaded from a CDN, so a first launch on a LAN-only network has no
 * bytes for them. Without this the toast reserved space for a `.toast-icon` that never
 * rendered and the message arrived with an empty notch; `RvAgentInfoCardIcon` already falls
 * back this way, so the two surfaces stay visually consistent.
 */
export function getToastFallbackIconSvg(tone: ToastTone): string {
  const circle = tone === 'ok' ? '#1f8a4c' : tone === 'warn' ? '#b47125' : '#b3402a'
  const glyph = tone === 'ok'
    ? '<path d="M14 26l8 8 16-16" stroke="#fff" stroke-width="5" fill="none" stroke-linecap="round" stroke-linejoin="round"/>'
    : tone === 'warn'
      ? '<path d="M26 14v18M26 39v3" stroke="#fff" stroke-width="5" stroke-linecap="round"/>'
      : '<path d="M17 17l18 18M35 17L17 35" stroke="#fff" stroke-width="5" stroke-linecap="round"/>'
  // 0.7 inset mimics the transparent margin of the skin PNGs. Without it the full-bleed
  // fallback circle reaches past TOAST_TEXT_LEFT_DISTANCE and covers the first glyph.
  return `<svg xmlns="http://www.w3.org/2000/svg" width="52" height="52" viewBox="0 0 52 52"><g transform="translate(26 26) scale(0.7) translate(-26 -26)"><circle cx="26" cy="26" r="25" fill="${circle}"/>${glyph}</g></svg>`
}

/** `data:` URL form of [`getToastFallbackIconSvg`], ready for an `img.src`. */
export function getToastFallbackIconSrc(tone: ToastTone): string {
  return `data:image/svg+xml;utf8,${encodeURIComponent(getToastFallbackIconSvg(tone))}`
}
