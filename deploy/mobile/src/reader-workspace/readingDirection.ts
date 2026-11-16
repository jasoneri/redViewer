// 翻页阅读方向语义模型 —— 从 rv-web `frontend/src/components/func/readingDirection.js` 移植
// （任务：.trellis/tasks/11-12-rvapp-spread-reading，PRD R6）
//
// 与 rv-web 的差异（PRD v6 R6 范围说明）：
//  - 不移植 `pageToSliderValue` / `sliderValueToPage`：rv-app 页模式没有进度滑块
//    （唯一的拖动控件 ReaderFloatingControl 只在滚动模式渲染），移植即死代码；
//  - `isPrevZone` 从对象方法（this.prevSide）改为闭包捕获（implement.md §1.2）。
// 键集：11 键 = 6 标量（direction/isRtl/nextSide/prevSide/firstPageSide/lastPageSide）
//      + 5 方法（sideActions/doublePageSlots/isPrevZone/isForwardSwipe/horizontalArrowAction）。

export type ReadingDirectionValue = 'ltr' | 'rtl'
export type ReadingSide = 'left' | 'right'
export type PageSlotAction = 'next' | 'prev'
// pageList 项（single 长度 1、double 长度 2），-1 为填充槽
export type PagePair = readonly number[]

export const READING_DIRECTION = {
  LTR: 'ltr', // 左开：阅读从左往右推进
  RTL: 'rtl', // 右开（日漫）：阅读从右往左推进
} as const

export const READING_SIDE = {
  LEFT: 'left',
  RIGHT: 'right',
} as const

export function normalizeReadingDirection(direction: unknown): ReadingDirectionValue {
  return direction === READING_DIRECTION.RTL ? READING_DIRECTION.RTL : READING_DIRECTION.LTR
}

export type ReadingDirectionModel = {
  direction: ReadingDirectionValue
  isRtl: boolean
  nextSide: ReadingSide
  prevSide: ReadingSide
  firstPageSide: ReadingSide
  lastPageSide: ReadingSide
  /** 物理左右槽位 → 该槽位承载的语义动作 */
  sideActions(): { left: PageSlotAction; right: PageSlotAction }
  /** 双页槽位镜像：rtl 时阅读顺序第一槽渲染在物理右侧 */
  doublePageSlots(page: PagePair | null | undefined): { leftIdx: number; rightIdx: number }
  /** 点击热区：落点是否属于「上一页」一侧 */
  isPrevZone(clickX: number, zoneWidth: number): boolean
  /** 水平滑动：deltaX 是否等于「翻到下一页」 */
  isForwardSwipe(deltaX: number): boolean
  /** 方向键：ArrowLeft/ArrowRight 在当前方向下的动作 */
  horizontalArrowAction(key: string): PageSlotAction | null
}

export function createReadingDirectionModel(direction: unknown): ReadingDirectionModel {
  const directionValue = normalizeReadingDirection(direction)
  const isRtl = directionValue === READING_DIRECTION.RTL
  const prevSideValue: ReadingSide = isRtl ? READING_SIDE.RIGHT : READING_SIDE.LEFT

  return {
    direction: directionValue,
    isRtl,

    // 物理左右习惯位：rtl（右开）时下一页在左、上一页在右
    nextSide: isRtl ? READING_SIDE.LEFT : READING_SIDE.RIGHT,
    prevSide: prevSideValue,

    // 首页/末页所在侧：首页在阅读起点端（= prev 侧），末页在阅读推进端（= next 侧）
    // 用于「跳首页 / 跳末页」按钮排布与箭头朝向（design.md §3 v5 补回的两个键）
    firstPageSide: isRtl ? READING_SIDE.RIGHT : READING_SIDE.LEFT,
    lastPageSide: isRtl ? READING_SIDE.LEFT : READING_SIDE.RIGHT,

    sideActions() {
      return {
        left: isRtl ? 'next' : 'prev',
        right: isRtl ? 'prev' : 'next',
      }
    },

    doublePageSlots(page) {
      if (!page) return { leftIdx: -1, rightIdx: -1 }
      return isRtl
        ? { leftIdx: page[1] ?? -1, rightIdx: page[0] ?? -1 }
        : { leftIdx: page[0] ?? -1, rightIdx: page[1] ?? -1 }
    },

    isPrevZone(clickX: number, zoneWidth: number) {
      const inRightHalf = clickX >= zoneWidth / 2
      return prevSideValue === READING_SIDE.RIGHT ? inRightHalf : !inRightHalf
    },

    isForwardSwipe(deltaX: number) {
      return isRtl ? deltaX > 0 : deltaX < 0
    },

    horizontalArrowAction(key: string) {
      if (key === 'ArrowRight') return isRtl ? 'prev' : 'next'
      if (key === 'ArrowLeft') return isRtl ? 'next' : 'prev'
      return null
    },
  }
}
