// pageList 数据模型（two-page-reader.md P0-1，纯函数，无框架依赖）
// 设计出处与用例：test/__temp/rv-web-mvp/pageList.test.mjs（node 跑通后原样迁入本文件）

/**
 * pageList 数据模型：每页是阅读顺序上的 [firstIdx, secondIdx]。
 * 约定：
 *  - 索引 -1 为填充页（渲染层画底色/书脊）；
 *  - pageList 只存「阅读顺序」，rtl 镜像（槽位↔物理左右、点击/滑动热区）由渲染层做，
 *    因此 direction 不进入本模块（two-page-reader.md P0-5 归 PageReader.vue）；
 *  - 首页（封面）永远独占（Komga 规则，出处 two-page-reader.md §1.4），
 *    跨页图 wide/long 永远独占，末页落单不成假对。
 * @param {Array<'normal'|'wide'|'long'|'vertical'|'unknown'>} imgTypes
 * @param {{layout?: 'single'|'double', offset?: 0|1}} opts
 * @returns {{pageList: Array<[number, number]>, imgToPage: number[]}}
 */
export function buildPageList(imgTypes, { layout = 'single', offset = 0 } = {}) {
  const n = imgTypes.length
  if (layout !== 'double') {
    return { pageList: imgTypes.map((_, i) => [i]), imgToPage: imgTypes.map((_, i) => i) }
  }
  const isSolo = (t) => t === 'wide' || t === 'long'
  const items = imgTypes.map((t, i) => ({ idx: i, solo: isSolo(t) }))
  // P1-2 Double Page Offset：头插 offset 张虚拟普通图，取消「封面独占」相位
  for (let k = 0; k < offset; k++) items.unshift({ idx: -1, solo: false })

  const pageList = []
  let pair = []
  const flushPair = (isBookEnd) => {
    if (pair.length === 0) return
    if (pair.length === 2) {
      pageList.push([pair[0].idx, pair[1].idx])
    } else {
      // 单张：填充页永远在阅读顺序第二槽（物理左右由渲染层按方向镜像）
      pageList.push([pair[0].idx, -1])
    }
    pair = []
  }

  items.forEach((it, pos) => {
    // 封面独占：offset=0 且第 0 张是真实图且非跨页
    const isCoverSolo = offset === 0 && pos === 0 && it.idx >= 0 && !it.solo
    if (it.solo || isCoverSolo) {
      flushPair(false)
      pageList.push([it.idx, -1])
      return
    }
    pair.push(it)
    if (pair.length === 2) flushPair(false)
  })
  flushPair(true) // 末页落单，不成假对

  const imgToPage = new Array(n).fill(-1)
  pageList.forEach((page, pi) => {
    for (const idx of page) if (idx >= 0) imgToPage[idx] = pi
  })
  return { pageList, imgToPage }
}

/** 旧进度（图索引）→ 新页索引；越界/缺失回退首尾，不静默丢弃 */
export function legacyPageToNew(legacyImgIdx, imgToPage, pageTotal) {
  if (pageTotal <= 0) return 0
  const mapped = imgToPage[legacyImgIdx]
  if (mapped >= 0) return Math.min(mapped, pageTotal - 1)
  return legacyImgIdx >= imgToPage.length ? pageTotal - 1 : 0
}
