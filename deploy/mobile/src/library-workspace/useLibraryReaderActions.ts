import { useRef, type Dispatch, type MutableRefObject, type PointerEvent, type SetStateAction } from 'react'
import {
  chromeVisibleForPage,
  type ReaderItem,
  type ReaderMode,
  type ReaderProgress,
  type ReaderSettings,
} from '../reader-workspace/readerCore'
import { clampCgsSubmitPosition, loadCgsSubmitPosition, saveCgsSubmitPosition, MULTI_CHECK_FLOAT_POSITION_KEY } from '../acquire-workspace/acquireCore'
import {
  isMissingMobileContract,
  legacyItemId,
  mergeLibraryMeta,
  needsCaching,
  MULTI_CHECK_PRIMARY_BATCH_ACTIONS,
  type MultiCheckBatchAction,
  type SortMode,
} from './libraryCore'
import {
  type CachedItem,
  type ConnectionState,
  type LibraryItem,
  type Manifest,
  type ShelfBook,
  abortError,
  apiGet,
  apiPost,
  buildUrl,
  cacheManifest,
  deleteCachedItem,
  getCachedItem,
  getCachedPages,
  loadProgress,
} from '../mobileStore'
import { enqueue } from '../offline-cache/cacheQueue'
import { appLog, viewportSnapshot } from '../app-shell/appLog'

type View = 'library' | 'downloads' | 'reader' | 'acquire' | 'webdav'
type ShelfSource = 'library' | 'downloads'
type BookHandle = 'save' | 'remove' | 'del'
type ShowToast = (tone: 'ok' | 'warn' | 'error', text: string) => void
type MultiCheckFloatDragState = {
  pointerId: number
  startX: number
  startY: number
  originX: number
  originY: number
  lastPosition: { x: number; y: number }
}

type LibraryReaderActionsDeps = {
  activeItem: ReaderItem | null
  backendUrl: string
  cached: CachedItem[]
  cachedById: Map<string, CachedItem>
  connection: ConnectionState
  deleteHardMode: boolean
  episodePageSize: number
  filteredLibraryShelf: ShelfBook[]
  filteredOfflineShelf: ShelfBook[]
  offlineShelf: ShelfBook[]
  multiCheckMode: boolean
  multiCheckedIds: string[]
  multiCheckFloatPosition: { x: number; y: number }
  readerReturnView: View
  readerSettings: ReaderSettings
  readerShelfSource: ShelfSource
  selectedBook: ShelfBook | null
  shelf: ShelfBook[]
  sort: SortMode
  pendingReaderProgressRef: MutableRefObject<ReaderProgress>
  readerInitialRestorePendingRef: MutableRefObject<boolean>
  readerUserScrolledRef: MutableRefObject<boolean>
  restoredScrollRef: MutableRefObject<string>
  addAttachedBooksFromShelf: (books: ShelfBook[]) => Promise<void> | void
  refreshCache: () => Promise<CachedItem[]>
  refreshLibrary: (url?: string, nextSort?: SortMode, resetPage?: boolean, showLoading?: boolean, sync?: boolean) => Promise<ShelfBook[]>
  restoreReaderScrollTop: () => void
  show: ShowToast
  stopReaderAutoScroll: () => void
  setActiveItem: Dispatch<SetStateAction<ReaderItem | null>>
  setBusy: Dispatch<SetStateAction<string>>
  setEpisodePage: Dispatch<SetStateAction<number>>
  setPageIndex: Dispatch<SetStateAction<number>>
  setMultiCheckMode: Dispatch<SetStateAction<boolean>>
  setMultiCheckedIds: Dispatch<SetStateAction<string[]>>
  setMultiCheckFloatPosition: Dispatch<SetStateAction<{ x: number; y: number }>>
  setReaderChromeVisible: Dispatch<SetStateAction<boolean>>
  setReaderLoadedImages: Dispatch<SetStateAction<number>>
  setReaderMaxScrollTop: Dispatch<SetStateAction<number>>
  setReaderMode: Dispatch<SetStateAction<ReaderMode>>
  setReaderPageJumpOpen: Dispatch<SetStateAction<boolean>>
  setReaderPages: Dispatch<SetStateAction<string[]>>
  setReaderReturnView: Dispatch<SetStateAction<View>>
  setReaderScrollTop: Dispatch<SetStateAction<number>>
  setReaderSettingsOpen: Dispatch<SetStateAction<boolean>>
  setReaderShelfSource: Dispatch<SetStateAction<ShelfSource>>
  setSelectedBook: Dispatch<SetStateAction<ShelfBook | null>>
  setSelectedShelfSource: Dispatch<SetStateAction<ShelfSource>>
  setView: Dispatch<SetStateAction<View>>
}

export function useLibraryReaderActions(deps: LibraryReaderActionsDeps) {
  function showBookHandleResult(handle: BookHandle) {
    if (handle === 'save') deps.show('ok', '已移至保留')
    else deps.show(handle === 'del' ? 'error' : 'warn', handle === 'del' ? '已彻底删除' : '已移至回收')
  }

  async function applyBookHandle(item: LibraryItem, handle: BookHandle) {
    await apiPost(deps.backendUrl, '/comic/handle', {
      handle,
      book: item.book,
      ep: item.ep || null,
    })
  }

  function isSeriesShelfBook(item: LibraryItem): item is ShelfBook {
    return (item as ShelfBook).kind === 'series'
  }

  async function applyShelfBookHandle(item: LibraryItem, handle: BookHandle) {
    if (!isSeriesShelfBook(item)) {
      await applyBookHandle(item, handle)
      return
    }
    if (!item.episodes.length) throw new Error(`系列 ${item.book} 没有可操作章节`)
    for (const episode of item.episodes) await applyBookHandle(episode, handle)
  }

  async function handleBookAction(item: LibraryItem, handle: BookHandle) {
    deps.setBusy(`handle:${item.id}:${handle}`)
    try {
      await applyShelfBookHandle(item, handle)
      await deps.refreshLibrary(deps.backendUrl, deps.sort, false, false)
      if (deps.selectedBook?.book === item.book) deps.setSelectedBook(null)
      showBookHandleResult(handle)
    } catch (error) {
      deps.show('error', error instanceof Error ? error.message : '操作失败')
    } finally {
      deps.setBusy('')
    }
  }

  async function handleDetailBookAction(item: LibraryItem, handle: BookHandle) {
    const nextEpisodes = deps.selectedBook?.book === item.book
      ? deps.selectedBook.episodes.filter((episode) => episode.id !== item.id && !(episode.book === item.book && episode.ep === item.ep))
      : null
    deps.setBusy(`handle:${item.id}:${handle}`)
    try {
      await applyBookHandle(item, handle)
      await deps.refreshLibrary(deps.backendUrl, deps.sort, false, false)
      if (nextEpisodes) {
        if (nextEpisodes.length > 0) {
          deps.setSelectedBook((current) => current?.book === item.book ? { ...current, episodes: nextEpisodes, episode_count: nextEpisodes.length } : current)
          deps.setEpisodePage((page) => Math.min(page, Math.max(1, Math.ceil(nextEpisodes.length / deps.episodePageSize))))
        } else {
          deps.setSelectedBook(null)
          deps.setEpisodePage(1)
        }
      }
      showBookHandleResult(handle)
    } catch (error) {
      deps.show('error', error instanceof Error ? error.message : '操作失败')
    } finally {
      deps.setBusy('')
    }
  }

  async function loadManifest(item: LibraryItem, signal?: AbortSignal): Promise<Manifest> {
    try {
      return await apiGet<Manifest>(
        deps.backendUrl,
        `/mobile/manifest?book=${encodeURIComponent(item.book)}&ep=${encodeURIComponent(item.ep || '')}`,
        {},
        signal,
      )
    } catch (error) {
      if (!isMissingMobileContract(error)) throw error
      const pages = await apiGet<string[]>(
        deps.backendUrl,
        `/comic/${encodeURIComponent(item.book)}?ep=${encodeURIComponent(item.ep || '')}`,
        {},
        signal,
      )
      return {
        ...item,
        id: item.id || legacyItemId(item.book, item.ep),
        page_count: pages.length,
        pages,
        version: `comic:${item.mtime || 0}:${pages.length}`,
      }
    }
  }

  /**
   * Run one chapter's download on behalf of the queue.
   *
   * The library item is resolved from the closure's map rather than re-derived from the task:
   * meta merging needs the shelf row, and the task only carries identity.
   */
  async function fetchAndCache(
    item: LibraryItem,
    signal: AbortSignal,
    onProgress: (done: number, total: number) => void,
  ) {
    // The manifest request honours the signal too: without it a cancel left one request running
    // to completion and widened the window in which a re-enqueue could race the old task.
    const manifest = await loadManifest(item, signal)
    if (signal.aborted) throw abortError()
    const mergedManifest: Manifest = {
      ...manifest,
      meta: mergeLibraryMeta(manifest.meta, item.meta, manifest.page_count),
    }
    return cacheManifest(deps.backendUrl, mergedManifest, onProgress, signal)
  }

  /**
   * Hand chapters to the background queue and return immediately.
   *
   * Nothing here awaits a page: the caller's click is done. The queue reports progress
   * through its own subscription and calls the drain hook below exactly once per batch.
   */
  function enqueueCacheBatch(items: LibraryItem[]) {
    // A selection whose chapters are all cached resolves to an empty batch. Saying "already in
    // the queue" here would be false — nothing was queued, and the queue may be empty.
    if (!items.length) {
      deps.show('ok', '已全部缓存')
      return
    }
    const itemById = new Map(items.map((item) => [item.id, item]))
    const result = enqueue(
      items.map((item) => ({ id: item.id, book: item.book, ep: item.ep, title: item.title })),
      async (task, signal, onProgress) => {
        const item = itemById.get(task.id)
        if (!item) throw new Error(`缓存任务缺少书目：${task.title || task.id}`)
        await fetchAndCache(item, signal, onProgress)
      },
    )
    if (!result.added) {
      deps.show('ok', '已在缓存队列中')
      return
    }
    deps.show(
      'ok',
      result.skipped ? `已加入缓存队列 ${result.added} 章，${result.skipped} 章已在队列` : `已加入缓存队列 ${result.added} 章`,
    )
  }

  // Not `async`: these hand off to the queue and return, so a promise would be a lie about work
  // that is still pending. Callers already use `void`.
  function cacheItem(item: LibraryItem) {
    enqueueCacheBatch([item])
  }

  function cacheSeries(book: ShelfBook) {
    const targets = book.episodes.filter((item) => needsCaching(deps.cachedById.get(item.id)))
    if (!targets.length) {
      deps.show('ok', '已全部缓存')
      return
    }
    enqueueCacheBatch(targets)
  }

  const multiCheckDragRef = useRef<MultiCheckFloatDragState | null>(null)

  async function runMultiCheckBatch(action: MultiCheckBatchAction) {
    const books = deps.filteredLibraryShelf.filter((book) => deps.multiCheckedIds.includes(book.id))
    if (!books.length) {
      if (deps.multiCheckedIds.length) {
        deps.setMultiCheckedIds([])
        deps.show('warn', '选中项已失效')
      }
      return
    }
    if (action === 'attachAdd') {
      // if (deps.connection !== 'online') { 没有不在线的场景
      await deps.addAttachedBooksFromShelf(books)
      return
    }
    // Cache downloads go to the queue, so the float stays interactive and the selection is
    // cleared right away — there is no per-book result to report here; the drain does that.
    if (action === 'cacheAdd') {
      // `needsCaching`, not `cachedById.has`: a cancelled chapter leaves a `partial` row, and
      // since the queue is cancellable that is a normal outcome rather than a rare failure.
      // `has` would drop exactly those chapters from the batch and then report "queued 0".
      enqueueCacheBatch(books.flatMap((book) => (
        book.kind === 'series'
          ? book.episodes.filter((episode) => needsCaching(deps.cachedById.get(episode.id)))
          : needsCaching(deps.cachedById.get(book.id)) ? [book] : []
      )))
      deps.setMultiCheckedIds([])
      return
    }
    // Save / remove / delete are single request round-trips: they keep the request-level
    // `busy` lock and the per-batch summary, which is still the cheapest truthful feedback.
    deps.setBusy('multi-check')
    let ok = 0
    let fail = 0
    try {
      for (const book of books) {
        try {
          const handle: BookHandle = action === 'save' ? 'save' : deps.deleteHardMode ? 'del' : 'remove'
          await applyShelfBookHandle(book, handle)
          ok += 1
        } catch (error) {
          console.error(error)
          fail += 1
        }
      }
      await deps.refreshLibrary(deps.backendUrl, deps.sort, false, false)
      const label = action === 'save' ? '保留' : deps.deleteHardMode ? '删除' : '移除'
      deps.show(fail ? 'warn' : 'ok', fail ? `${label}成功 ${ok}，失败 ${fail}` : `已${label} ${ok} 项`)
    } catch (error) {
      deps.show('error', error instanceof Error ? error.message : '刷新失败')
    } finally {
      deps.setMultiCheckedIds([])
      deps.setBusy('')
    }
  }

  function startMultiCheckDrag(event: PointerEvent<HTMLButtonElement>) {
    event.preventDefault()
    const origin = clampCgsSubmitPosition(deps.multiCheckFloatPosition, MULTI_CHECK_PRIMARY_BATCH_ACTIONS.length)
    multiCheckDragRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      originX: origin.x,
      originY: origin.y,
      lastPosition: origin,
    }
    event.currentTarget.setPointerCapture(event.pointerId)
  }

  function moveMultiCheckDrag(event: PointerEvent<HTMLButtonElement>) {
    const drag = multiCheckDragRef.current
    if (!drag || drag.pointerId !== event.pointerId) return
    event.preventDefault()
    const next = clampCgsSubmitPosition({
      x: drag.originX + event.clientX - drag.startX,
      y: drag.originY + event.clientY - drag.startY,
    }, MULTI_CHECK_PRIMARY_BATCH_ACTIONS.length)
    drag.lastPosition = next
    deps.setMultiCheckFloatPosition(next)
  }

  function finishMultiCheckDrag(event: PointerEvent<HTMLButtonElement>) {
    const drag = multiCheckDragRef.current
    if (!drag || drag.pointerId !== event.pointerId) return
    multiCheckDragRef.current = null
    deps.setMultiCheckFloatPosition(saveCgsSubmitPosition(drag.lastPosition, MULTI_CHECK_FLOAT_POSITION_KEY, MULTI_CHECK_PRIMARY_BATCH_ACTIONS.length))
    if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId)
  }

  function findShelfBookForItem(item: ReaderItem | LibraryItem): ShelfBook | undefined {
    const filteredShelf = deps.readerShelfSource === 'downloads' ? deps.filteredOfflineShelf : deps.filteredLibraryShelf
    return filteredShelf.find((book) => {
      if (book.kind === 'single') return book.book === item.book && book.ep === item.ep
      return book.book === item.book && book.episodes.some((episode) => episode.ep === item.ep)
    })
  }

  function findReaderNeighbor(direction: -1 | 1): LibraryItem | null {
    if (!deps.activeItem) return null
    const currentBook = findShelfBookForItem(deps.activeItem)
    if (currentBook?.kind === 'series') {
      const index = currentBook.episodes.findIndex((episode) => episode.ep === deps.activeItem?.ep)
      const next = currentBook.episodes[index + direction]
      return next || null
    }
    const filteredShelf = deps.readerShelfSource === 'downloads' ? deps.filteredOfflineShelf : deps.filteredLibraryShelf
    const singles = filteredShelf.filter((book) => book.kind === 'single')
    const index = singles.findIndex((book) => book.book === deps.activeItem?.book && book.ep === deps.activeItem?.ep)
    return singles[index + direction] || null
  }

  async function openReaderNeighbor(direction: -1 | 1) {
    const target = findReaderNeighbor(direction)
    if (!target) {
      deps.show('warn', direction > 0 ? '没有下一本' : '没有上一本')
      return
    }
    deps.stopReaderAutoScroll()
    await openSourceItem(target, deps.readerShelfSource)
  }

  async function readerBookHandle(handle: BookHandle) {
    if (!deps.activeItem) return
    if (deps.readerShelfSource === 'downloads') {
      if (handle === 'save') {
        deps.show('warn', '离线阅读不支持远程保留')
        return
      }
      const cachedActive = deps.cached.find((item) => item.id === deps.activeItem?.id || (item.book === deps.activeItem?.book && item.ep === deps.activeItem?.ep))
      if (!cachedActive) {
        deps.show('warn', '当前缓存不存在')
        return
      }
      const nextTarget = findReaderNeighbor(1)
      await removeCached(cachedActive)
      if (nextTarget) await openSourceItem(nextTarget, 'downloads')
      else {
        deps.setActiveItem(null)
        deps.setReaderPages([])
        deps.setSelectedBook(null)
        deps.setView('downloads')
      }
      return
    }
    const nextTarget = findReaderNeighbor(1)
    deps.setBusy(`handle:${deps.activeItem.id}:${handle}`)
    try {
      await apiPost(deps.backendUrl, '/comic/handle', {
        handle,
        book: deps.activeItem.book,
        ep: deps.activeItem.ep || null,
      })
      deps.stopReaderAutoScroll()
      await deps.refreshLibrary(deps.backendUrl, deps.sort, false, false)
      await deps.refreshCache()
      deps.setSelectedBook(null)
      showBookHandleResult(handle)
      if (nextTarget) await openLibraryItem(nextTarget)
      else {
        deps.setActiveItem(null)
        deps.setReaderPages([])
        deps.setView(deps.readerReturnView === 'reader' ? 'library' : deps.readerReturnView)
      }
    } catch (error) {
      deps.show('error', error instanceof Error ? error.message : '操作失败')
    } finally {
      deps.setBusy('')
    }
  }

  async function openLibraryItem(item: LibraryItem) {
    const cachedItem = deps.cachedById.get(item.id)
    if (cachedItem) {
      await openCachedReader(cachedItem, 'library')
      return
    }
    if (deps.connection !== 'online') {
      deps.show('warn', '当前没有本地缓存')
      return
    }
    await openRemoteReader(item)
  }

  async function openSourceItem(item: LibraryItem, source: ShelfSource) {
    if (source === 'downloads') {
      const cachedItem = deps.cachedById.get(item.id) || deps.cached.find((row) => row.book === item.book && row.ep === item.ep)
      if (!cachedItem) {
        deps.show('warn', '当前章节没有本地缓存')
        return
      }
      await openCachedReader(cachedItem, 'downloads')
      return
    }
    await openLibraryItem(item)
  }

  function openShelfBook(book: ShelfBook, source: ShelfSource) {
    deps.setSelectedShelfSource(source)
    if (book.kind === 'single') void openSourceItem(book, source)
    else {
      deps.setSelectedBook(book)
      deps.setEpisodePage(1)
    }
  }

  function findShelfItemByIdentity(book: string, ep: string): LibraryItem | undefined {
    for (const shelfBook of deps.shelf) {
      if (shelfBook.book !== book) continue
      if (shelfBook.kind === 'single' && shelfBook.ep === ep) return shelfBook
      const episode = shelfBook.episodes.find((row) => row.ep === ep)
      if (episode) return episode
    }
    return undefined
  }

  function openReader(
    item: ReaderItem,
    pages: string[],
    progress: Awaited<ReturnType<typeof loadProgress>> | null,
    source: ReaderItem['source'],
    returnView: View,
  ) {
    // 取证：detail → reader 是用户报告闪退的那一步，进视图前把身份与视口写下来。
    appLog.breadcrumb('open-reader', {
      book: item.book,
      ep: item.ep,
      source,
      returnView,
      pages: pages.length,
      viewport: viewportSnapshot(),
    })
    const nextMode = deps.readerSettings.readingMode
    const nextPageIndex = Math.min(progress?.page_index || 0, Math.max(pages.length - 1, 0))
    const nextScrollTop = progress?.reading_mode === 'scroll' ? progress.scroll_top || 0 : 0
    deps.setActiveItem({ ...item, source })
    deps.setReaderPages(pages)
    deps.setPageIndex(nextPageIndex)
    deps.setReaderMode(nextMode)
    deps.setReaderScrollTop(nextScrollTop)
    deps.setReaderMaxScrollTop(0)
    deps.setReaderLoadedImages(0)
    deps.setReaderPageJumpOpen(false)
    deps.pendingReaderProgressRef.current = { page_index: nextPageIndex, scroll_top: nextScrollTop, reading_mode: nextMode }
    deps.restoredScrollRef.current = ''
    deps.readerInitialRestorePendingRef.current = nextMode === 'scroll'
    deps.readerUserScrolledRef.current = false
    // R16：进入阅读器也属于「自动」——关闭自动显隐时**显式置 false**（常隐，靠手动临时唤出）。
    // R16(v20)：进入阅读器按「前 N 页/张显示」判据决定显隐——0→隐藏、∞→显示、N→恢复进度所在
    // 索引 < N 则显示。两种模式共用同一判据（`nextPageIndex` 即恢复后的顶部图索引）。
    deps.setReaderChromeVisible(chromeVisibleForPage(nextPageIndex, deps.readerSettings.chromeHideAfterPages))
    if (nextMode === 'scroll') window.setTimeout(() => deps.restoreReaderScrollTop(), 0)
    deps.setReaderShelfSource(returnView === 'downloads' ? 'downloads' : 'library')
    deps.setReaderReturnView(returnView)
    deps.setReaderSettingsOpen(false)
    deps.setView('reader')
  }

  async function openRemoteReader(item: LibraryItem) {
    deps.setBusy(`reader:${item.id}`)
    try {
      const manifest = await loadManifest(item)
      const progress = await loadProgress(manifest.book, manifest.ep)
      const pages = manifest.pages.map((page) => buildUrl(deps.backendUrl, page))
      const meta = mergeLibraryMeta(manifest.meta, item.meta, manifest.page_count)
      openReader({
        id: manifest.id,
        book: manifest.book,
        ep: manifest.ep,
        title: manifest.title,
        page_count: manifest.page_count,
        source: 'remote',
        meta,
      }, pages, progress, 'remote', 'library')
    } catch (error) {
      appLog.error(`[open-reader] 远程章节打开失败 book=${item.book} ep=${item.ep}`, error)
      deps.show('error', error instanceof Error ? error.message : '打开失败')
    } finally {
      deps.setBusy('')
    }
  }

  async function openCachedReader(item: CachedItem, returnView: View = 'downloads') {
    deps.setBusy(`reader:${item.id}`)
    try {
      const latest = (await getCachedItem(item.id)) || item
      const pages = await getCachedPages(latest)
      const progress = await loadProgress(latest.book, latest.ep)
      const fallbackItem = findShelfItemByIdentity(latest.book, latest.ep)
      const meta = mergeLibraryMeta(latest.meta, fallbackItem?.meta, latest.page_count)
      openReader({
        id: latest.id,
        book: latest.book,
        ep: latest.ep,
        title: latest.title,
        page_count: latest.page_count,
        source: 'cache',
        meta,
      }, pages, progress, 'cache', returnView)
    } catch (error) {
      appLog.error(`[open-reader] 本地缓存打开失败 book=${item.book} ep=${item.ep}`, error)
      deps.show('error', error instanceof Error ? error.message : '打开缓存失败')
    } finally {
      deps.setBusy('')
    }
  }

  async function removeCached(item: CachedItem) {
    await deleteCachedItem(item)
    await deps.refreshCache()
    deps.show('ok', '缓存已删除')
  }

  async function removeCachedBook(book: ShelfBook) {
    const targets = book.kind === 'single'
      ? [deps.cachedById.get(book.id)].filter((item): item is CachedItem => Boolean(item))
      : book.episodes.map((episode) => deps.cachedById.get(episode.id)).filter((item): item is CachedItem => Boolean(item))
    if (!targets.length) {
      deps.show('warn', '没有可删除的本地缓存')
      return
    }
    for (const item of targets) await deleteCachedItem(item)
    await deps.refreshCache()
    if (deps.selectedBook?.id === book.id) deps.setSelectedBook(null)
    deps.show('ok', targets.length > 1 ? `已删除 ${targets.length} 个缓存` : '缓存已删除')
  }

  return {
    cacheItem,
    cacheSeries,
    finishMultiCheckDrag,
    handleBookAction,
    handleDetailBookAction,
    loadManifest,
    moveMultiCheckDrag,
    openReaderNeighbor,
    openShelfBook,
    openSourceItem,
    readerBookHandle,
    removeCached,
    removeCachedBook,
    runMultiCheckBatch,
    startMultiCheckDrag,
  }
}
