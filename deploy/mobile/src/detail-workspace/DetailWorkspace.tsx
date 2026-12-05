import { Image, Tag } from 'antd'
import { BellPlus, BookOpen, ChevronsLeft, ChevronsRight, Download, LoaderCircle, Trash2 } from 'lucide-react'
import { CustomIcon } from '../icons/CustomIcon'
import { renderCoverOverlayTag, type CoverOverlayTag } from '../shared/Cover'
import { NativeSelectMenu } from '../shared/NativeDropdownMenu'
import type { CachedItem, ConnectionState, LibraryItem, LibraryMeta, Progress, ShelfBook } from '../mobileStore'
import { useCacheProgressLabel, useCacheTaskCount, useCacheTaskPhase } from '../offline-cache/useCacheTask'
import { EpisodePanel } from './EpisodePanel'

type ShelfSource = 'library' | 'downloads'
type MaybePromise = void | Promise<void>

export type DetailView = {
  busy: string
  /** Non-queue fallback label (`缓存` / `已缓存` / `done/total`); the queue overrides it. */
  cacheProgressValue: string
  cachedBookAvailable: boolean
  connection: ConnectionState
  deleteHardMode: boolean
  detailSourceIsOffline: boolean
  episodePageCount: number
  episodePageSafe: number
  episodePageSize: number
  infoTiles: Array<{ label: string; value: string }>
  kindOverlayTags: CoverOverlayTag[]
  meta: LibraryMeta
  nextSeriesBook: ShelfBook | null
  offlineLine: string
  openOpsId: string
  pagedEpisodes: LibraryItem[]
  previousSeriesBook: ShelfBook | null
  selectedBook: ShelfBook
  selectedSeriesValue: string
  selectedShelfSource: ShelfSource
  seriesBooks: ShelfBook[]
  /** 需求⑤（修订）：继续阅读目标 = updated_at 最大的 episode；无记录时 toolbar 内的 icon-only 按钮不渲染。 */
  continueReadingItem: LibraryItem | null
  summary: string | null
}

export type DetailSelectors = {
  cachedEpisode: (episode: LibraryItem) => CachedItem | undefined
  detailCoverSrc: (book: ShelfBook) => string
  episodeCoverOverlayTags: (pageCount: number | null) => CoverOverlayTag[]
  episodeCoverSrc: (episode: LibraryItem) => string
  episodePageCount: (episode: LibraryItem, cachedEpisode?: CachedItem) => number | null
  episodeProgress: (episode: LibraryItem) => Progress | undefined
  progressMeterValue: (progress: Progress, pageCount?: number) => number
}

export type DetailActions = {
  backToShelf: () => void
  cacheItem: (item: LibraryItem) => MaybePromise
  cacheSeries: (book: ShelfBook) => MaybePromise
  changeEpisodePage: (page: number) => void
  closeOps: () => void
  handleDetailBookAction: (item: LibraryItem, handle: 'save' | 'remove' | 'del') => MaybePromise
  openCgsSearchFromBook: (book: ShelfBook) => void
  openSubscribeSheetFromBook: (book: ShelfBook) => MaybePromise
  openNextDetailSeries: () => void
  openPreviousDetailSeries: () => void
  openSourceItem: (item: LibraryItem, source: ShelfSource) => MaybePromise
  removeCached: (item: CachedItem) => MaybePromise
  removeCachedBook: (book: ShelfBook) => MaybePromise
  selectDetailSeries: (bookId: string) => void
  toggleDeleteMode: () => void
  toggleOps: (itemId: string) => void
}

export type DetailWorkspaceProps = {
  detailView: DetailView
  detailSelectors: DetailSelectors
  detailActions: DetailActions
}

function DetailToolbar({
  detailView,
  detailActions,
}: {
  detailView: DetailView
  detailActions: DetailActions
}) {
  const { selectedBook } = detailView
  // 继续阅读的槽函数从 info-block 胶囊按钮迁到 toolbar 的 icon-only 按钮；无记录时不渲染。
  const continueReadingItem = detailView.continueReadingItem
  const seriesOptions = [
    ...(selectedBook.kind !== 'series' ? [{ value: selectedBook.id, label: selectedBook.book }] : []),
    ...detailView.seriesBooks.map((book) => ({ value: book.id, label: book.book })),
  ]

  return (
    <div className="detail-toolbar-wrap">
      <div className="detail-toolbar-row btn-group" aria-label="系列导航与模式">
        <button className="detail-toolbar-button tone-info" type="button" onClick={detailActions.backToShelf} aria-label="返回书架">
          <CustomIcon name="refundBack" size={17} />
        </button>
        {continueReadingItem && (
          <button
            className="detail-toolbar-button tone-continue continue-icon-only"
            type="button"
            onClick={() => void detailActions.openSourceItem(continueReadingItem, detailView.selectedShelfSource)}
            aria-label={`继续阅读 ${continueReadingItem.ep || selectedBook.book}`}
          >
            {/* plans/refer/icon.md · continue：24×24 线性 SVG，icon-only 无文字。 */}
            <svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M15 5h3a3 3 0 0 1 3 3v9a3 3 0 0 1 -3 3H6a3 3 0 0 1 -3 -3V8a3 3 0 0 1 3 -3h3" />
              <path d="m12 2 3 3 -3 3" />
              <path d="m8 9 3 3 -3 3" />
              <path d="m13 9 3 3 -3 3" />
            </svg>
          </button>
        )}
        <button
          className={`detail-toolbar-button tone-delete ${detailView.deleteHardMode ? 'is-hard' : 'is-soft'}`}
          type="button"
          onClick={detailActions.toggleDeleteMode}
          aria-label={`删除模式：${detailView.deleteHardMode ? '彻底删除' : '扔回收站'}`}
        >
          <Trash2 size={16} />
        </button>
        <button
          className="detail-toolbar-button tone-primary"
          type="button"
          onClick={detailActions.openPreviousDetailSeries}
          disabled={!detailView.previousSeriesBook}
          aria-label="上一系列"
        >
          <ChevronsLeft size={18} />
        </button>
        <div className="detail-series-picker">
          <CustomIcon name="bookList" className="detail-series-picker-icon" size={17} />
          <NativeSelectMenu
            className="detail-series-select"
            value={detailView.selectedSeriesValue}
            onValueChange={detailActions.selectDetailSeries}
            disabled={!detailView.seriesBooks.length}
            aria-label={`选择系列：${selectedBook.book}`}
            options={seriesOptions}
            menuClassName="detail-series-select-dropdown"
          />
        </div>
        <button
          className="detail-toolbar-button tone-primary"
          type="button"
          onClick={detailActions.openNextDetailSeries}
          disabled={!detailView.nextSeriesBook}
          aria-label="下一系列"
        >
          <ChevronsRight size={18} />
        </button>
      </div>
    </div>
  )
}

/**
 * "Cache the whole series" control.
 *
 * The queue subscription lives here rather than in the shelf model on purpose: that model runs at
 * the App root, so a per-page `done/total` change there would re-render the entire tree — exactly
 * the cost this task set out to remove. Scoping the hook to this button means one page commit
 * re-renders one button.
 */
function SeriesCacheButton({ detailView, detailActions }: { detailView: DetailView; detailActions: DetailActions }) {
  const { selectedBook } = detailView
  const queuedChapters = useCacheTaskCount(selectedBook.episodes.map((episode) => episode.id))

  return (
    <button
      className="compact-button icon-only detail-cache-button"
      type="button"
      onClick={() => void detailActions.cacheSeries(selectedBook)}
      disabled={detailView.connection !== 'online' || queuedChapters > 0}
      aria-label={`缓存全集 ${selectedBook.book}`}
    >
      {queuedChapters > 0
        ? <LoaderCircle className="spin" size={16} />
        : <CustomIcon name="cacheAdd" size={16} className="cache-add-icon" />}
    </button>
  )
}

function DetailHero({
  detailView,
  detailSelectors,
  detailActions,
}: {
  detailView: DetailView
  detailSelectors: DetailSelectors
  detailActions: DetailActions
}) {
  const { selectedBook } = detailView

  return (
    <section className="detail-hero" aria-label="作品详情">
      <div className="detail-cover-stack">
        <div className="detail-cover-frame">
          <Image
            src={detailSelectors.detailCoverSrc(selectedBook)}
            alt={selectedBook.book}
            fallback="/empty.png"
            preview={false}
          />
          <div className="cover-overlay-stack top-right" aria-hidden="true">
            {detailView.kindOverlayTags.map(renderCoverOverlayTag)}
          </div>
        </div>
        <p className="detail-offline-line">{detailView.offlineLine}</p>
      </div>
      <div id="info-block" className="detail-info-block">
        <div id="info" className="detail-info-content">
          <div className="detail-heading-row">
            <div className="detail-heading-copy">
              <h2 className="detail-title">{selectedBook.book}</h2>
              {detailView.summary && <p className="detail-summary">{detailView.summary}</p>}
            </div>
            {selectedBook.kind === 'series' && !detailView.detailSourceIsOffline && (
              <div className="btn-group detail-heading-actions" aria-label={`${selectedBook.book} 详情操作`}>
                <button
                  className="compact-button icon-only detail-subscribe-button"
                  type="button"
                  onClick={() => void detailActions.openSubscribeSheetFromBook(selectedBook)}
                  disabled={!!detailView.busy}
                  aria-label={`订阅 ${selectedBook.book}`}
                >
                  <BellPlus size={16} />
                </button>
                <button
                  className="compact-button icon-only detail-cgs-search-button"
                  type="button"
                  onClick={() => detailActions.openCgsSearchFromBook(selectedBook)}
                  disabled={!!detailView.busy}
                  aria-label={`CGS 搜索 ${selectedBook.book}`}
                >
                  <CustomIcon name="detailSearch" size={16} />
                </button>
                <SeriesCacheButton detailView={detailView} detailActions={detailActions} />
              </div>
            )}
          </div>
          <section id="tags" className="detail-info-meta" aria-label="作品信息">
            {detailView.infoTiles.map((item) => (
              <div className="tag-container field-name detail-info-field" key={`${selectedBook.id}-${item.label}`}>
                <span className="detail-info-label">{item.label}:</span>
                <span className="tags detail-info-values">
                  <Tag>{item.value}</Tag>
                </span>
              </div>
            ))}
            {detailView.meta.tags.length > 0 && (
              <div className="tag-container field-name detail-info-field detail-info-field-tags">
                <span className="detail-info-label">标签:</span>
                <span className="tags detail-info-values">
                  {detailView.meta.tags.map((tag) => (
                    <Tag key={`detail-${selectedBook.id}-${tag}`}>{tag}</Tag>
                  ))}
                </span>
              </div>
            )}
          </section>
        </div>
      </div>
    </section>
  )
}

function SingleBookActions({
  detailView,
  detailActions,
}: {
  detailView: DetailView
  detailActions: DetailActions
}) {
  const { selectedBook } = detailView
  const cachePhase = useCacheTaskPhase(selectedBook.id)
  // Owned here, not in the shelf model: see `SeriesCacheButton`.
  const queueLabel = useCacheProgressLabel(selectedBook.id)

  return (
    <div className="overview-actions">
      <button className="primary-wide" onClick={() => void detailActions.openSourceItem(selectedBook, detailView.selectedShelfSource)}>
        <BookOpen size={17} />
        {detailView.detailSourceIsOffline || detailView.cachedBookAvailable ? '阅读缓存' : '在线阅读'}
      </button>
      <button
        className={`ghost ${detailView.detailSourceIsOffline ? 'danger' : ''}`}
        onClick={() => detailView.detailSourceIsOffline ? void detailActions.removeCachedBook(selectedBook) : void detailActions.cacheItem(selectedBook)}
        disabled={!detailView.detailSourceIsOffline && (detailView.connection !== 'online' || Boolean(cachePhase))}
      >
        {cachePhase === 'running'
          ? <LoaderCircle className="spin" size={17} />
          : detailView.detailSourceIsOffline ? <Trash2 size={17} /> : <Download size={17} />}
        {detailView.detailSourceIsOffline ? '删除缓存' : queueLabel || detailView.cacheProgressValue}
      </button>
    </div>
  )
}

export function DetailWorkspace({
  detailView,
  detailSelectors,
  detailActions,
}: DetailWorkspaceProps) {
  const { selectedBook } = detailView

  return (
    <section className="detail-workspace">
      {/* R11：横屏下左右两栏由 CSS 媒体查询决定（.detail-info-panel / .detail-ep-panel），竖屏仍是单列堆叠。 */}
      <div className="detail-info-panel">
        <DetailToolbar detailView={detailView} detailActions={detailActions} />
        {/* R11 横屏：.detail-info-block 在列内撑满并 space-between 分布（hero 居上、操作区贴底），
            避免右列填满后左列底部留一大片空白。竖屏由基础 gap:8px 保持原有间距。 */}
        <div className="detail-info-block">
          <DetailHero detailView={detailView} detailSelectors={detailSelectors} detailActions={detailActions} />
          {selectedBook.kind === 'single' && (
            <SingleBookActions detailView={detailView} detailActions={detailActions} />
          )}
        </div>
      </div>

      {selectedBook.kind !== 'single' && (
        <div className="detail-ep-panel">
          <EpisodePanel detailView={detailView} detailSelectors={detailSelectors} detailActions={detailActions} />
        </div>
      )}
    </section>
  )
}
