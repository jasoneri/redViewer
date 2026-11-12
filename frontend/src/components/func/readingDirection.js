// 翻页阅读方向语义模型（reader 域专用；list 页面不感知）。
// 所有「下一页/上一页落在物理哪一侧」的习惯问题都收敛到 createReadingDirectionModel
// 返回的语义对象里，组件内不再散落 `direction === 'rtl' ? a : b` 三元式。

export const READING_DIRECTION = {
  LTR: 'ltr', // 左开：阅读从左往右推进
  RTL: 'rtl'  // 右开（日漫）：阅读从右往左推进
}

export const READING_SIDE = {
  LEFT: 'left',
  RIGHT: 'right'
}

export function normalizeReadingDirection(direction) {
  return direction === READING_DIRECTION.RTL ? READING_DIRECTION.RTL : READING_DIRECTION.LTR
}

/**
 * 方向语义对象：给定一个方向值，回答「next/prev 在哪侧」「滑块数值/双页槽位/
 * 点击热区/滑动/方向键如何映射」。纯数据 + 纯函数，不依赖 Vue 与具体组件，
 * PageReader（滑块/热区/手势）与 TopBtnGroupOfBook（上一本/下一本按钮排布）共用同一套语义。
 */
export function createReadingDirectionModel(direction) {
  const directionValue = normalizeReadingDirection(direction)
  const isRtl = directionValue === READING_DIRECTION.RTL

  return {
    direction: directionValue,
    isRtl,

    // 物理左右习惯位：rtl（右开）时下一页在左、上一页在右
    nextSide: isRtl ? READING_SIDE.LEFT : READING_SIDE.RIGHT,
    prevSide: isRtl ? READING_SIDE.RIGHT : READING_SIDE.LEFT,

    // 首页/末页所在侧：首页在阅读起点端（= prev 侧），末页在阅读推进端（= next 侧）
    // 用于页数指示器旁的「跳首页 / 跳末页」按钮排布与箭头朝向
    firstPageSide: isRtl ? READING_SIDE.RIGHT : READING_SIDE.LEFT,
    lastPageSide: isRtl ? READING_SIDE.LEFT : READING_SIDE.RIGHT,

    /**
     * 物理左右槽位 → 该槽位承载的语义动作（'next' | 'prev'）。
     * 与「下一页」同侧习惯：rtl（右开）时左槽 = next、右槽 = prev；ltr 相反。
     * 按钮组用它一次性决定「标签 + 动作 + 箭头」，不会出现只换逻辑不换文案。
     */
    sideActions() {
      return {
        left: isRtl ? 'next' : 'prev',
        right: isRtl ? 'prev' : 'next'
      }
    },

    // ---- 滑块数值镜像：ltr 下 value === page；rtl 下轨道左端 = 末页、右端 = 首页（进度起点） ----
    pageToSliderValue(page, pageTotal) {
      return isRtl ? pageTotal - 1 - page : page
    },
    sliderValueToPage(value, pageTotal) {
      return isRtl ? pageTotal - 1 - value : value
    },

    // ---- 双页槽位镜像：rtl 时阅读顺序第一槽渲染在物理右侧 ----
    // page 为 pageList 项 [firstIdx, secondIdx]，-1/undefined 为填充槽
    doublePageSlots(page) {
      if (!page) return { leftIdx: -1, rightIdx: -1 }
      return isRtl
        ? { leftIdx: page[1] ?? -1, rightIdx: page[0] ?? -1 }
        : { leftIdx: page[0] ?? -1, rightIdx: page[1] ?? -1 }
    },

    // ---- 点击热区：落点（相对阅读区左缘的 x 与总宽）是否属于「上一页」一侧 ----
    isPrevZone(clickX, zoneWidth) {
      const inRightHalf = clickX >= zoneWidth / 2
      return this.prevSide === READING_SIDE.RIGHT ? inRightHalf : !inRightHalf
    },

    // ---- 水平滑动：deltaX 是否等于「翻到下一页」 ----
    isForwardSwipe(deltaX) {
      return isRtl ? deltaX > 0 : deltaX < 0
    },

    // ---- 方向键：ArrowLeft/ArrowRight 在当前方向下的动作（'next' | 'prev' | null） ----
    horizontalArrowAction(key) {
      if (key === 'ArrowRight') return isRtl ? 'prev' : 'next'
      if (key === 'ArrowLeft') return isRtl ? 'next' : 'prev'
      return null
    }
  }
}
