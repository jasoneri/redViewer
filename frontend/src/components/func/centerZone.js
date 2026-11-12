/**
 * 中央热区（reader 中央轻点 = 打开阅读设置）的唯一实现。
 *
 * 为什么单独成模块：PageReader（翻页模式）与 VirtualScrollReader（滚动模式，且是默认模式）
 * 曾各写一份判定，滚动模式那份只有横向比较、没有纵向约束，于是「中轴上任何高度点一下都弹
 * 设置面板」——用户体感就是「中间区域误触、上下各留 25% 失效」。判定只允许存在这一份，
 * 比例、坐标系、最小可点尺寸都在这里改，两个 reader 自动同步。
 *
 * 坐标系：调用方传**原始事件坐标**（clientX/clientY）+ 判定元素本身的 getBoundingClientRect()，
 * 由本模块内部减去 rect 偏移。不要在调用方先做 clientX - rect.left 再传进来：两种口径等价，
 * 但混用必然错位（一个减了、一个没减）。
 *
 * 比例出处：mihon@main 的 RightAndLeftNavigation.kt 把菜单区设成 33%~66% 宽 × 全高，长期被
 * 反馈误触（mihon#990）；LNavigation.kt 则把菜单压成中央 1/3 × 1/3。这里折中为「居中小矩形」：
 *   - 水平按指针精度分档：触摸更窄（手指落点粗），鼠标略大（可精准控制）
 *   - 垂直只占中间带，上下各留纯翻页/纯滚动区
 */
export const CENTER_ZONE_TOUCH = { widthRatio: 0.18, heightRatio: 0.5 }  // ≈9% 面积
export const CENTER_ZONE_MOUSE = { widthRatio: 0.24, heightRatio: 0.56 } // ≈13% 面积
export const CENTER_MIN_HALF_PX = 24

/**
 * 半宽/半高的下限（24px → 48px 边长，Material/Apple 建议 ≥44~48px）。
 *
 * 它只在容器极小时才会顶掉比例：高度 < 96px（触摸 24 ÷ 0.25）或 < 86px（鼠标 24 ÷ 0.28）。
 * 正常竖屏与桌面窗口都远大于此，所以触摸档「上下各 25%」在真实设备上成立；
 * 鼠标档是上下各 22%（heightRatio 0.56）——不要把 25% 当桌面验收标准。
 */
export function resolveCenterZone(coarsePointer = false) {
  return coarsePointer ? CENTER_ZONE_TOUCH : CENTER_ZONE_MOUSE
}

/** 热区几何（视口坐标）：供 isCenterTap 与调试/断言复用 */
export function centerZoneGeometry({ rect, coarsePointer = false }) {
  if (!rect) return null
  const zone = resolveCenterZone(coarsePointer)
  return {
    centerX: rect.left + rect.width * 0.5,
    centerY: rect.top + rect.height * 0.5,
    halfWidth: Math.max(CENTER_MIN_HALF_PX, rect.width * zone.widthRatio * 0.5),
    halfHeight: Math.max(CENTER_MIN_HALF_PX, rect.height * zone.heightRatio * 0.5)
  }
}

/**
 * 这次点击是否落在中央热区（= 打开设置面板而不是翻页/滚动）。
 * 两个 reader 都只允许调用它，不要各自内联矩形比较。
 */
export function isCenterTap({ clientX, clientY, rect, coarsePointer = false }) {
  const geometry = centerZoneGeometry({ rect, coarsePointer })
  if (!geometry) return false
  return (
    Math.abs(clientX - geometry.centerX) <= geometry.halfWidth &&
    Math.abs(clientY - geometry.centerY) <= geometry.halfHeight
  )
}
