// 图片宽高比分类与探测缓存 —— 阈值移植 rv-web `frontend/src/components/func/PageReader.vue:143-149`
// （任务：.trellis/tasks/11-12-rvapp-spread-reading，PRD R4）
//
// ratio = naturalWidth / naturalHeight（PageReader.vue:156 原文口径）。
// 阈值出处 ComicReadScript imageType.ts（rv-web two-page-reader.md §1.1 优点 3）。
// 本模块保持零 DOM 依赖：真正的 Image 探测 hook（懒测 3 跨页 ±1、并发 2）在实施第 5 步接入，
// 这里只提供纯分类函数。

export type ImgType = 'normal' | 'wide' | 'long' | 'vertical' | 'unknown'

export const IMG_TYPE_RATIOS = {
  long: 1.778,
  wide: 0.889,
  vertical: 0.444,
} as const

export function classifyRatio(ratio: number): ImgType {
  if (!Number.isFinite(ratio) || ratio <= 0) return 'unknown'
  if (ratio > IMG_TYPE_RATIOS.long) return 'long' // 超宽跨页
  if (ratio > IMG_TYPE_RATIOS.wide) return 'wide' // 普通宽页/横幅
  if (ratio < IMG_TYPE_RATIOS.vertical) return 'vertical' // 条漫长图
  return 'normal'
}

export function classifyImage(width: number, height: number): ImgType {
  // 尺寸缺失（naturalWidth/Height 为 0）属探测失败：保留 unknown 按单页处理（PRD R4），不沿用
  // PageReader.vue:156 的 Math.max(height,1) 口径——那会把坏图误判成 long 并错误独占一页。
  if (!(width > 0) || !(height > 0)) return 'unknown'
  return classifyRatio(width / height)
}
