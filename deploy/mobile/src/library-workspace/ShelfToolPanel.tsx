import { ArrowDownNarrowWide, ArrowDownWideNarrow, Eraser, Filter, FolderOpen, Search, Tags, X } from 'lucide-react'
import { useEffect, useState } from 'react'
import type { CSSProperties } from 'react'
import { CustomIcon } from '../icons/CustomIcon'
import type { SortMode } from './libraryCore'
import type { ShelfWorkspaceActions, ShelfWorkspaceView } from './LibraryWorkspace'

type ToolPanelViewport = { keyboardInset: number; visibleHeight: number }

function readToolPanelViewport(): ToolPanelViewport {
  if (typeof window === 'undefined') return { keyboardInset: 0, visibleHeight: 812 }
  const layoutHeight = window.innerHeight || 812
  const viewport = window.visualViewport
  const visibleHeight = viewport ? viewport.height : layoutHeight
  // 软键盘盖住 layout viewport 底部的高度。adjustResize 模式下 innerHeight 与
  // visualViewport.height 同步缩小，差值自然为 0：fixed 面板已随视口上移，无需再抬。
  const keyboardInset = Math.max(0, Math.round(layoutHeight - visibleHeight - (viewport?.offsetTop ?? 0)))
  return { keyboardInset, visibleHeight: Math.round(visibleHeight) }
}

/** 输入法弹出时把 fixed 工具面板抬到键盘上方，并给出可用的可视高度。 */
function useToolPanelViewport(): ToolPanelViewport {
  const [metrics, setMetrics] = useState<ToolPanelViewport>(readToolPanelViewport)
  useEffect(() => {
    const sync = () => {
      const next = readToolPanelViewport()
      setMetrics((prev) =>
        prev.keyboardInset === next.keyboardInset && prev.visibleHeight === next.visibleHeight ? prev : next,
      )
    }
    sync()
    window.addEventListener('resize', sync)
    window.visualViewport?.addEventListener('resize', sync)
    window.visualViewport?.addEventListener('scroll', sync)
    return () => {
      window.removeEventListener('resize', sync)
      window.visualViewport?.removeEventListener('resize', sync)
      window.visualViewport?.removeEventListener('scroll', sync)
    }
  }, [])
  return metrics
}

export function ShelfToolPanel({
  shelfView,
  shelfActions,
}: {
  shelfView: ShelfWorkspaceView
  shelfActions: ShelfWorkspaceActions
}) {
  const { keyboardInset, visibleHeight } = useToolPanelViewport()
  const panelStyle = {
    '--tool-panel-keyboard-inset': `${keyboardInset}px`,
    '--tool-panel-visible-height': `${visibleHeight}px`,
  } as CSSProperties
  return (
    <>
      <button className="tool-scrim" onClick={shelfActions.closeToolPanel} aria-label="关闭工具面板" />
      <section className={`tool-panel floating-tool-panel ${shelfView.activeToolPanel === 'filter' ? 'filter-panel' : 'sort-panel'}`} style={panelStyle} aria-label={shelfView.activeToolPanel === 'filter' ? '筛选' : '排序'}>
        {shelfView.activeToolPanel === 'filter' && (
          <div className="tool-panel-head">
            <div className="filter-head-left">
              <div className="btn-group filter-head-actions" aria-label="筛选动作">
                <button className={shelfView.seriesOnly ? 'active' : ''} onClick={shelfActions.toggleSeriesOnly} aria-pressed={shelfView.seriesOnly}>
                  <FolderOpen size={15} />
                  筛系列
                  <CustomIcon name="cursorPointer" className="filter-click-cue" size={28} />
                </button>
              </div>
            </div>
            <button className="icon-only" onClick={shelfActions.closeToolPanel} aria-label="关闭">
              <X size={16} />
            </button>
          </div>
        )}
        {shelfView.activeToolPanel === 'filter' ? (
          <>
            <label className="search-field filter-input-field">
              <Search size={17} />
              <input
                value={shelfView.filterDraft}
                onChange={(event) => shelfActions.setFilterDraft(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === 'Enter') shelfActions.applyFilterDraft()
                }}
                placeholder="大小写不敏感：书名 / 作者 / 标签 / 章节"
                autoFocus
              />
              <span className="filter-input-actions">
                <button className="icon-only primary-action filter-apply-button" onClick={shelfActions.applyFilterDraft} aria-label="确认筛选">
                  <Filter size={16} />
                </button>
                {shelfView.filterDraft && (
                  <button className="icon-only filter-clear-button" onClick={shelfActions.clearFilter} aria-label="清空筛选">
                    <Eraser className="clear-icon" size={16} />
                  </button>
                )}
              </span>
            </label>
            <div className="chip-row" aria-label="快捷筛选">
              {shelfView.quickFilterKeywords.map((keyword) => (
                <button className={shelfView.query === keyword ? 'active' : ''} key={keyword} onClick={() => shelfActions.selectFilterKeyword(keyword)}>
                  <Tags size={15} />
                  {keyword}
                </button>
              ))}
            </div>
            <div className="filter-section-title filter-board-count" aria-label="匹配数量">
              <small>{shelfView.filterBoardKeywords.length}</small>
            </div>
            {shelfView.filterBoardKeywords.length > 0 ? (
              <div className="filter-keyword-board" aria-label="筛选关键词面板">
                {shelfView.filterBoardKeywords.map((keyword) => (
                  <button
                    className={shelfView.query === keyword ? 'active' : ''}
                    key={keyword}
                    onClick={() => shelfActions.selectFilterKeyword(keyword)}
                    aria-pressed={shelfView.query === keyword}
                  >
                    {keyword}
                  </button>
                ))}
              </div>
            ) : (
              <p className="filter-empty-hint">没有匹配的关键词，可直接确认当前输入。</p>
            )}
          </>
        ) : (
          <div className="sort-panel-grid">
            {Object.entries(shelfView.sortLabels).map(([value, label]) => {
              const isDescending = value.endsWith('_desc')
              const SortIcon = isDescending ? ArrowDownWideNarrow : ArrowDownNarrowWide
              return (
                <button className={shelfView.sort === value ? 'active' : ''} key={value} onClick={() => void shelfActions.changeSort(value as SortMode)}>
                  <SortIcon size={16} />
                  {label}
                </button>
              )
            })}
          </div>
        )}
      </section>
    </>
  )
}
