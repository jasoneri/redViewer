// 双页阅读模型 hook：把「视口 + 页表 + 方向」收敛成运行时与渲染层共同消费的对象。
// 任务：.trellis/tasks/11-12-rvapp-spread-reading（PRD R2 / R3 / R5 / R6 / R7）。
//
// 派生触发源只用 `window.resize`（必要时叠 `visualViewport.resize`），**禁用 `orientationchange`**
//  —— 清单 AndroidManifest.xml:17 已含 `orientation|screenSize|screenLayout`，Activity 不重建，
//  旋转后 WebView 只发 resize（PRD R2 判据「切换不依赖页面重载」）。
import { useEffect, useMemo, useState } from 'react'
import type { ReaderPageLayout, ReaderPageOffset, ReaderReadingDirection } from './readerCore'
import { createReadingDirectionModel, type ReadingDirectionModel } from './readingDirection'
import { buildPageList, type ImgType } from './spreadPages'
import { currentPageFromImage, layoutFallbackNotice, resolveLayout } from './readerSpreadCore'

/** 与 team-lead 定死的契约逐字对齐（rv-conflict 的渲染层只读这个形状）。 */
export type ReaderSpreadModel = {
  resolvedLayout: 'single' | 'double'
  pageList: number[][]
  imgToPage: number[]
  currentPage: number
  pageTotal: number
  layoutNotice: string | null
  direction: ReadingDirectionModel
}

export type ReaderSpreadInput = {
  /** 图片宽高比分类；懒探测未接线前调用方可全给 'normal'（PRD R4 下一批）。 */
  imgTypes: readonly ImgType[]
  pageLayout: ReaderPageLayout
  pageOffset: ReaderPageOffset
  readingDirection: ReaderReadingDirection
  /** 当前图索引（`Progress.page_index` 语义，恒为图索引）。 */
  imagePageIndex: number
}

type ViewportSize = { width: number; height: number }

function readViewportSize(): ViewportSize {
  if (typeof window === 'undefined') return { width: 0, height: 0 }
  return { width: window.innerWidth, height: window.innerHeight }
}

export function useReaderSpread({
  imgTypes,
  pageLayout,
  pageOffset,
  readingDirection,
  imagePageIndex,
}: ReaderSpreadInput): ReaderSpreadModel {
  // 初始值同步读取一次，避免首帧按 0×0 判成单页后闪一下双页（PRD R4「首屏不闪双页」同源问题）。
  const [viewport, setViewport] = useState<ViewportSize>(readViewportSize)

  // 有意取舍（team-lead 批准）：监听挂在 app model 层而非阅读视图内——阅读器未打开时也有一条
  // 空转 resize 监听，换来的是「不把 hook 挪进 ReaderWorkspace（另一个 owner 的文件）」，
  // 避免跨 owner 双写同一处。单条监听、开销可忽略。
  useEffect(() => {
    const syncViewport = () => {
      const next = readViewportSize()
      setViewport((previous) => (previous.width === next.width && previous.height === next.height ? previous : next))
    }
    window.addEventListener('resize', syncViewport)
    const visualViewport = window.visualViewport
    visualViewport?.addEventListener('resize', syncViewport)
    syncViewport()
    return () => {
      window.removeEventListener('resize', syncViewport)
      visualViewport?.removeEventListener('resize', syncViewport)
    }
  }, [])

  const resolvedLayout = resolveLayout(pageLayout, viewport.width, viewport.height)
  const { pageList, imgToPage } = useMemo(
    () => buildPageList(imgTypes, { layout: resolvedLayout, offset: pageOffset }),
    [imgTypes, pageOffset, resolvedLayout],
  )
  const pageTotal = pageList.length
  const currentPage = currentPageFromImage(imagePageIndex, imgToPage)
  const layoutNotice = layoutFallbackNotice(pageLayout, resolvedLayout)
  const direction = useMemo(() => createReadingDirectionModel(readingDirection), [readingDirection])

  return {
    resolvedLayout,
    pageList,
    imgToPage,
    currentPage,
    pageTotal,
    layoutNotice,
    direction,
  }
}