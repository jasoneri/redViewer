// 页表数据模型 —— 从 rv-web `frontend/src/components/func/twoPage/pageList.js` 逐条移植
// （任务：.trellis/tasks/11-12-rvapp-spread-reading，PRD R3；证据 research/2026-11-13-review-and-gap-research.md §0 实跑对照值）
//
// 约定（与 rv-web 逐字对齐，禁止"修正"）：
//  - 索引 -1 为填充槽；offset=1 时填充在【第一槽】（rv-web pageList.js:24 的 unshift 机制，
//    pageList[0] 必须逐值等于 [-1, 0]，PRD R3 明令禁止改写成 [0, -1]）；
//  - pageList 只存阅读顺序，rtl 镜像由渲染层做（readingDirection.ts）；
//  - 封面独占（offset=0 且第 0 张非跨页）、wide/long 独占、末页落单不成假对。

export type ImgType = 'normal' | 'wide' | 'long' | 'vertical' | 'unknown'
export type PageLayout = 'single' | 'double'
// 页项长度：single 恒为 1、double 恒为 2（PRD R3），故不能声明成二元组
export type PageListEntry = number[]

export type BuildPageListResult = {
  pageList: PageListEntry[]
  imgToPage: number[]
}

export function buildPageList(
  imgTypes: readonly ImgType[],
  { layout = 'single', offset = 0 }: { layout?: PageLayout; offset?: 0 | 1 } = {},
): BuildPageListResult {
  const n = imgTypes.length
  if (layout !== 'double') {
    return { pageList: imgTypes.map((_, i) => [i]), imgToPage: imgTypes.map((_, i) => i) }
  }
  const isSolo = (t: ImgType) => t === 'wide' || t === 'long'
  const items = imgTypes.map((t, i) => ({ idx: i, solo: isSolo(t) }))
  // P1-2 Double Page Offset：头插 offset 张虚拟普通图，取消「封面独占」相位
  for (let k = 0; k < offset; k++) items.unshift({ idx: -1, solo: false })

  const pageList: PageListEntry[] = []
  let pair: Array<{ idx: number; solo: boolean }> = []
  const flushPair = () => {
    if (pair.length === 0) return
    if (pair.length === 2) {
      pageList.push([pair[0].idx, pair[1].idx])
    } else {
      // 单张：填充页永远在阅读顺序第二槽（rv-web pageList.js:33 的落单分支语义）
      pageList.push([pair[0].idx, -1])
    }
    pair = []
  }

  items.forEach((it, pos) => {
    // 封面独占：offset=0 且第 0 张是真实图且非跨页
    const isCoverSolo = offset === 0 && pos === 0 && it.idx >= 0 && !it.solo
    if (it.solo || isCoverSolo) {
      flushPair()
      pageList.push([it.idx, -1])
      return
    }
    pair.push(it)
    if (pair.length === 2) flushPair()
  })
  flushPair() // 末页落单，不成假对

  const imgToPage = new Array<number>(n).fill(-1)
  pageList.forEach((page, pi) => {
    for (const idx of page) if (idx >= 0) imgToPage[idx] = pi
  })
  return { pageList, imgToPage }
}
