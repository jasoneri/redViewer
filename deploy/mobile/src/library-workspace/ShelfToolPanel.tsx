import { ArrowDownNarrowWide, ArrowDownWideNarrow, Eraser, Filter, FolderOpen, Search, Tags, X } from 'lucide-react'
import { useEffect, useState } from 'react'
import type { CSSProperties, MouseEvent as ReactMouseEvent } from 'react'
import { CustomIcon } from '../icons/CustomIcon'
import type { SortMode } from './libraryCore'
import type { ShelfWorkspaceActions, ShelfWorkspaceView } from './LibraryWorkspace'

type ToolPanelViewport = { keyboardInset: number; offsetTop: number; visibleHeight: number }

function isEditableFocused(): boolean {
  const active = document.activeElement
  if (!(active instanceof HTMLElement)) return false
  return active.isContentEditable || active.matches('input, textarea, select')
}

function readToolPanelViewport(): ToolPanelViewport {
  if (typeof window === 'undefined') return { keyboardInset: 0, offsetTop: 0, visibleHeight: 812 }
  const layoutHeight = window.innerHeight || 812
  const viewport = window.visualViewport
  const visibleHeight = viewport ? viewport.height : layoutHeight
  // 软键盘盖住 layout viewport 底部的高度。adjustResize 模式下 innerHeight 与
  // visualViewport.height 同步缩小，差值自然为 0：fixed 面板已随视口上移，无需再抬。
  // 只有「可编辑元素聚焦 + 差值足够大」才认作键盘：URL 栏收起/捏合缩放会改
  // visualViewport，但它们不是键盘，不能让底部面板跟着抖。
  const offsetTop = Math.max(0, Math.round(viewport?.offsetTop ?? 0))
  const rawInset = Math.max(0, Math.round(layoutHeight - visibleHeight - offsetTop))
  const keyboardInset = isEditableFocused() && rawInset > 80 ? rawInset : 0
  return { keyboardInset, offsetTop, visibleHeight: Math.round(visibleHeight) }
}

/** 输入法弹出时把 fixed 工具面板抬到键盘上方，并给出可用的可视高度。 */
function useToolPanelViewport(): ToolPanelViewport {
  const [metrics, setMetrics] = useState<ToolPanelViewport>(readToolPanelViewport)
  useEffect(() => {
    const sync = () => {
      const next = readToolPanelViewport()
      setMetrics((prev) =>
        prev.keyboardInset === next.keyboardInset
          && prev.offsetTop === next.offsetTop
          && prev.visibleHeight === next.visibleHeight
          ? prev
          : next,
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
  const { keyboardInset, offsetTop, visibleHeight } = useToolPanelViewport()
  const panelStyle = {
    '--tool-panel-keyboard-inset': `${keyboardInset}px`,
    '--tool-panel-visible-offset-top': `${offsetTop}px`,
    '--tool-panel-visible-height': `${visibleHeight}px`,
  } as CSSProperties
  // 横屏面板不再根据输入焦点换位，但 mousedown 的默认行为仍会先 blur 输入框：
  // 保留焦点能让「点按钮」在第一次按下就完成，而不是先收键盘、再点第二次。
  const keepInputFocusWhilePressing = (event: ReactMouseEvent<HTMLElement>) => {
    const target = event.target
    if (target instanceof Element && target.closest('button')) event.preventDefault()
  }
  const closePanel = shelfActions.closeToolPanel
  return (
    <>
      <button
        className="tool-scrim"
        onPointerDown={(event) => {
          // pointerdown 早于输入法收起/焦点丢失：遮罩第一次按下就关面板。
          event.preventDefault()
          closePanel()
        }}
        onClick={closePanel}
        aria-label="关闭工具面板"
      />
      <section
        className={`tool-panel floating-tool-panel ${shelfView.activeToolPanel === 'filter' ? 'filter-panel' : 'sort-panel'}`}
        style={panelStyle}
        role="dialog"
        aria-modal="true"
        aria-label={shelfView.activeToolPanel === 'filter' ? '筛选' : '排序'}
        onMouseDown={keepInputFocusWhilePressing}
      >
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
            <button className="icon-only" onClick={closePanel} aria-label="关闭筛选面板">
              <X size={16} />
            </button>
          </div>
        )}
        {shelfView.activeToolPanel === 'filter' ? (
          <>
            {/* 不能再用 <label> 包按钮：label 只应绑定一个表单控件，按钮会竞争 label 激活，
                在部分浏览器里又回到「先失焦、再点一次」。输入框自带 aria-label。 */}
            <div className="search-field filter-input-field" role="search">
              <Search size={17} aria-hidden="true" />
              <input
                value={shelfView.filterDraft}
                onChange={(event) => shelfActions.setFilterDraft(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === 'Enter') shelfActions.applyFilterDraft()
                  if (event.key === 'Escape') closePanel()
                }}
                placeholder="大小写不敏感：书名 / 作者 / 标签 / 章节"
                aria-label="筛选书架"
                enterKeyHint="search"
                inputMode="search"
                autoComplete="off"
                spellCheck={false}
                autoFocus
              />
              <span className="filter-input-actions">
                <button className="icon-only primary-action filter-apply-button" onClick={() => shelfActions.applyFilterDraft()} aria-label="应用筛选">
                  <Filter size={16} />
                </button>
                {(shelfView.filterActive || shelfView.filterDraft) && (
                  <button className="icon-only filter-clear-button" onClick={shelfActions.clearFilter} aria-label="清除筛选并恢复全部">
                    <Eraser className="clear-icon" size={16} />
                  </button>
                )}
              </span>
            </div>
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
