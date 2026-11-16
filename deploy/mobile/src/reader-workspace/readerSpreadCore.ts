// 双页阅读的「布局 / 页索引」纯函数层（零 DOM、零 React）。
// 任务：.trellis/tasks/11-12-rvapp-spread-reading（PRD R2 / R3 / R7）。
//
// 不变式（写错会连环错）：
//  - `Progress.page_index` 恒为**图索引**；页索引只活在翻页模式的渲染与 UI 层，
//    写回时由 `firstImgOfPage(pageList[page])` 反算（PRD R7）；
//  - `auto` 严格 `vw > vh` 才双页（照 Kavita `innerWidth > innerHeight`，PRD R2）；
//  - 显式 `double` 在竖屏/宽度不足时也回落单页，并给一次可见提示（PRD R2）。
import type { ReaderPageLayout } from './readerCore'
import type { ImgType, PageLayout } from './spreadPages'

/** 当前实际生效的布局（派生值，不持久化）。非有限视口尺寸一律按单页处理。 */
export function resolveLayout(pageLayout: ReaderPageLayout, vw: number, vh: number): PageLayout {
  if (!Number.isFinite(vw) || !Number.isFinite(vh)) return 'single'
  if (pageLayout === 'single') return 'single'
  // auto 与 double 共用同一条硬判据：宽 > 高（严格大于）才横排
  return vw > vh ? 'double' : 'single'
}

/**
 * 显式 `double` 被回落成 `single` 时的**界面可见**提示文案（PRD R2：「提示不可只在 logcat」）。
 * `auto` 的回落是正常行为，不提示；`single` 无回落概念。
 */
export function layoutFallbackNotice(pageLayout: ReaderPageLayout, resolved: PageLayout): string | null {
  if (pageLayout === 'double' && resolved === 'single') return '当前视口不足以并排双页，已回落单页显示'
  return null
}

/** 图索引 → 页索引；映射失败（越界/填充槽/非法值）回落 0，不抛错。 */
export function currentPageFromImage(imgIdx: number, imgToPage: readonly number[]): number {
  if (!Number.isInteger(imgIdx) || imgIdx < 0 || imgIdx >= imgToPage.length) return 0
  const page = imgToPage[imgIdx]
  return typeof page === 'number' && page >= 0 && Number.isInteger(page) ? page : 0
}

/**
 * 页内第一张实图的图索引 —— 即写回 `Progress.page_index` 的锚点（PRD R7）。
 * `-1` 填充槽可能出现在任一槽（offset=1 时首槽，PRD R3），无实图时返回 -1。
 */
export function firstImgOfPage(page: readonly number[] | undefined): number {
  if (!page) return -1
  for (const idx of page) {
    if (Number.isInteger(idx) && idx >= 0) return idx
  }
  return -1
}

// ---------------- R4 图类型稀疏存储 ----------------

/**
 * 把「图索引 → 分类」写进稀疏数组：缺省位一律 `'normal'`（PRD R4 探测失败/未探测的保守语义），
 * 同索引同类型返回 `null` 表示无需更新（运行时据此跳过 setState，做到「同索引同类型不重触发」）。
 * 非法索引（负数/非整数）同样返回 null，不抛错。
 */
export function resolveImgTypePatch(
  imgTypes: readonly ImgType[],
  imgIdx: number,
  nextType: ImgType,
): ImgType[] | null {
  if (!Number.isInteger(imgIdx) || imgIdx < 0) return null
  // 缺省位语义就是 'normal'：往空洞里写 'normal' 不算变化（否则每次都会多一次 setState 与数组增长）
  if ((imgTypes[imgIdx] ?? 'normal') === nextType) return null
  const next = imgTypes.slice()
  // 稀疏填充：中间没探测过的图保持 'normal'（宽高比分类缺席时按单页处理）
  while (next.length <= imgIdx) next.push('normal')
  next[imgIdx] = nextType
  return next
}

/** 是否已翻到最后一页（`completed` 判定用，PRD R7：页模式必须用页索引比较）。 */
export function pageIsLast(pageIdx: number, pageTotal: number): boolean {
  if (!Number.isFinite(pageTotal) || pageTotal <= 0) return false
  return pageIdx >= pageTotal - 1
}