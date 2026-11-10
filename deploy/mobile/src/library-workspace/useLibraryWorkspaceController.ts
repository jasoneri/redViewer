import type { Dispatch, SetStateAction } from 'react'
import type { EdgeAction } from './EdgeTools'
import { coverUrl, ensureMeta, type SortMode } from './libraryCore'
import { createCgsMcpSessionId, cgsMcpSearchBookPreferenceKind, mergeCgsAttachedBookList } from '../acquire-workspace/acquireCore'
import type { CgsAttachedBook, CgsSearchCandidate, CgsSearchBookInfo } from '../acquire-workspace/acquireTypes'
import type { CgsBook, ShelfBook } from '../mobileStore'
import { apiPost, buildUrl } from '../mobileStore'
import { rootSecretHeaders } from '../app-shell/useAppShellController'
import { WEBDAV_ENTRY_ENABLED } from '../app-shell/appMeta'

type View = 'library' | 'downloads' | 'reader' | 'acquire' | 'webdav'
type ShelfSource = 'library' | 'downloads'
type ShowToast = (tone: 'ok' | 'warn' | 'error', text: string) => void
type StatusInfo = {
  path_configured?: boolean
  ero?: boolean | number
  mobile_contract?: boolean
}

function preferredCgsSearchCandidate(candidates: CgsSearchCandidate[]): CgsSearchCandidate | undefined {
  return candidates.find((candidate) => candidate.key === 'title') || candidates[0]
}

type LibraryWorkspaceControllerDeps = {
  activeSourceIsOffline: boolean
  supportsMultiCheck: boolean
  backendUrl: string
  busy: string
  deleteHardMode: boolean
  doujinTagPanel: { selectedTag: string } | null
  episodePageCount: number
  filterDraft: string
  query: string
  libraryPageCount: number
  nextSeriesBook: ShelfBook | null
  previousSeriesBook: ShelfBook | null
  authorizeAcquire: () => Promise<boolean>
  selectedBook: ShelfBook | null
  selectedShelfSource: ShelfSource
  seriesBooks: ShelfBook[]
  sort: SortMode
  statusInfo: StatusInfo
  view: View
  cgsSessionId: string
  refreshCache: () => Promise<unknown>
  refreshLibrary: (url?: string, nextSort?: SortMode, resetPage?: boolean, showLoading?: boolean, sync?: boolean) => Promise<ShelfBook[]>
  show: ShowToast
  setActiveToolPanel: Dispatch<SetStateAction<'filter' | 'sort' | null>>
  setBusy: Dispatch<SetStateAction<string>>
  setCgsAttachedBookList: Dispatch<SetStateAction<CgsAttachedBook[]>>
  setCgsPendingAttachBookId: Dispatch<SetStateAction<string | null>>
  setCgsBooks: Dispatch<SetStateAction<CgsBook[]>>
  setCgsSearchBookInfo: Dispatch<SetStateAction<CgsSearchBookInfo | null>>
  setCgsSessionId: Dispatch<SetStateAction<string>>
  setSubscribeBookInfo: Dispatch<SetStateAction<CgsSearchBookInfo | null>>
  setSubscribeSheetOpen: Dispatch<SetStateAction<boolean>>
  setDeleteHardMode: Dispatch<SetStateAction<boolean>>
  setDoujinTagPanel: Dispatch<SetStateAction<{
    bookId: string
    bookTitle: string
    tags: string[]
    selectedTag: string
    mode?: 'filter' | 'preview'
  } | null>>
  setDrawerOpen: Dispatch<SetStateAction<boolean>>
  setEpisodePage: Dispatch<SetStateAction<number>>
  setFilterDraft: Dispatch<SetStateAction<string>>
  setKeyword: Dispatch<SetStateAction<string>>
  setLibraryPage: Dispatch<SetStateAction<number>>
  setMultiCheckMode: Dispatch<SetStateAction<boolean>>
  setMultiCheckedIds: Dispatch<SetStateAction<string[]>>
  setQuery: Dispatch<SetStateAction<string>>
  setSelectedBook: Dispatch<SetStateAction<ShelfBook | null>>
  setSelectedShelfSource: Dispatch<SetStateAction<ShelfSource>>
  setSeriesOnly: Dispatch<SetStateAction<boolean>>
  setSort: Dispatch<SetStateAction<SortMode>>
  setStatusInfo: Dispatch<SetStateAction<StatusInfo>>
  setToolMenuOpen: Dispatch<SetStateAction<boolean>>
  setView: Dispatch<SetStateAction<View>>
}

export function useLibraryWorkspaceController(deps: LibraryWorkspaceControllerDeps) {
  function changeQuery(next: string) {
    deps.setQuery(next)
    deps.setLibraryPage(1)
  }

  async function changeSortImpl(next: SortMode) {
    deps.setSort(next)
    deps.setLibraryPage(1)
    if (deps.view === 'downloads') {
      deps.setActiveToolPanel(null)
      return
    }
    await deps.refreshLibrary(deps.backendUrl, next)
  }

  function clearFilter() {
    deps.setFilterDraft('')
    deps.setQuery('')
    deps.setSeriesOnly(false)
    deps.setLibraryPage(1)
  }

  function applyFilterDraft(closePanel = true) {
    changeQuery(deps.filterDraft.trim())
    if (closePanel) deps.setActiveToolPanel(null)
  }

  function selectFilterKeyword(keyword: string) {
    deps.setFilterDraft(keyword)
    changeQuery(keyword)
    deps.setActiveToolPanel(null)
  }

  function closeDoujinTagPanel() {
    deps.setDoujinTagPanel(null)
  }

  function openDoujinTagPanel(book: ShelfBook) {
    const tags = ensureMeta(book.meta).tags.filter(Boolean)
    if (!tags.length) {
      deps.show('warn', '没有可筛选的标签')
      return
    }
    deps.setDoujinTagPanel({
      bookId: book.id,
      bookTitle: book.title || book.book,
      tags,
      selectedTag: tags[0],
    })
  }

  function openCgsTagPanel(bookId: string, bookTitle: string, tags: string[]) {
    const cleanTags = tags.filter(Boolean)
    if (!cleanTags.length) {
      deps.show('warn', '没有可选择的标签')
      return
    }
    deps.setDoujinTagPanel({
      bookId,
      bookTitle,
      tags: cleanTags,
      selectedTag: cleanTags[0],
      mode: 'preview',
    })
  }

  function selectDoujinTag(tag: string) {
    deps.setDoujinTagPanel((current) => (current ? { ...current, selectedTag: tag } : current))
  }

  function applyDoujinTagFilter() {
    if (!deps.doujinTagPanel?.selectedTag) return
    const selectedTag = deps.doujinTagPanel.selectedTag
    deps.setDoujinTagPanel(null)
    changeQuery(selectedTag)
  }

  function toggleSeriesOnly() {
    deps.setSeriesOnly((value) => !value)
    deps.setLibraryPage(1)
  }

  function changeLibraryPage(next: number) {
    deps.setLibraryPage(Math.min(Math.max(next, 1), deps.libraryPageCount))
  }

  function changeEpisodePage(next: number) {
    deps.setEpisodePage(Math.min(Math.max(next, 1), deps.episodePageCount))
  }

  function selectDetailSeries(bookId: string) {
    const target = deps.seriesBooks.find((book) => book.id === bookId)
    if (!target) return
    deps.setSelectedBook(target)
    deps.setSelectedShelfSource(deps.selectedShelfSource)
    deps.setEpisodePage(1)
  }

  function openPreviousDetailSeries() {
    if (!deps.previousSeriesBook) return
    deps.setSelectedBook(deps.previousSeriesBook)
    deps.setSelectedShelfSource(deps.selectedShelfSource)
    deps.setEpisodePage(1)
  }

  function openNextDetailSeries() {
    if (!deps.nextSeriesBook) return
    deps.setSelectedBook(deps.nextSeriesBook)
    deps.setSelectedShelfSource(deps.selectedShelfSource)
    deps.setEpisodePage(1)
  }

  function openSettingsDrawer() {
    deps.setDrawerOpen(true)
  }

  function openToolPanel(panel: 'filter' | 'sort') {
    if (panel === 'filter') deps.setFilterDraft(deps.query)
    deps.setActiveToolPanel(panel)
    deps.setToolMenuOpen(false)
  }

  function toggleDeleteMode() {
    const next = !deps.deleteHardMode
    deps.setDeleteHardMode(next)
    localStorage.setItem('rv_mobile_delete_mode', next ? 'del' : 'remove')
    deps.show(next ? 'error' : 'warn', next ? '删除模式：彻底删除' : '删除模式：移至回收')
  }

  async function switchDoujinMode() {
    const next = !Boolean(deps.statusInfo.ero)
    exitMultiCheck()
    deps.setBusy('switch-ero')
    try {
      const response = await fetch(buildUrl(deps.backendUrl, `/comic/switch_ero?enable=${String(next)}`), { method: 'POST' })
      if (!response.ok) throw new Error(`${response.status} ${await response.text()}`)
      deps.setStatusInfo((state) => ({ ...state, ero: next }))
      deps.setSelectedBook(null)
      await deps.refreshLibrary(deps.backendUrl, deps.sort)
    } catch (error) {
      deps.show('error', error instanceof Error ? error.message : '切换失败')
    } finally {
      deps.setBusy('')
    }
  }

  function exitMultiCheck() {
    deps.setMultiCheckMode(false)
    deps.setMultiCheckedIds([])
  }

  function toggleMultiCheckMode() {
    deps.setMultiCheckMode((prev) => {
      if (prev) deps.setMultiCheckedIds([])
      return !prev
    })
  }

  function toggleMultiCheckId(id: string) {
    deps.setMultiCheckedIds((ids) => (ids.includes(id) ? ids.filter((value) => value !== id) : [...ids, id]))
  }

  function clearMultiCheck() {
    deps.setMultiCheckedIds([])
  }

  function selectAllCurrentPage(pageIds: string[]) {
    if (!pageIds.length) return
    deps.setMultiCheckedIds((current) => {
      const allSelected = pageIds.every((id) => current.includes(id))
      if (allSelected) {
        const pageSet = new Set(pageIds)
        return current.filter((id) => !pageSet.has(id))
      }
      const merged = new Set(current)
      pageIds.forEach((id) => merged.add(id))
      return [...merged]
    })
  }

  function runEdgeAction(action: EdgeAction) {
    if (action === 'filter' || action === 'sort') {
      openToolPanel(action)
      return
    }
    // 下拉手势复用同一个槽函数：把 refresh 的 Promise 透出去，指示器才知道何时结束。
    if (action === 'refresh' && deps.activeSourceIsOffline) return deps.refreshCache()
    if (action === 'refresh' && !deps.activeSourceIsOffline && deps.busy !== 'library') return deps.refreshLibrary()
    if (action === 'delete-mode') toggleDeleteMode()
    if (action === 'doujin') void switchDoujinMode()
    if (action === 'multi-check') {
      if (!deps.supportsMultiCheck) return
      toggleMultiCheckMode()
    }
  }

  function openEdgeMenu() {
    deps.setToolMenuOpen(true)
  }

  function closeEdgeMenu() {
    deps.setToolMenuOpen(false)
  }

  function openTab(next: View) {
    exitMultiCheck()
    // 「接收」入口关闭时在这里封死：openTab 是抽屉/边缘菜单/书架跳转的唯一出口，
    // 守卫放在这一处，调用方不必各自记得过滤。功能代码保留，见 WEBDAV_ENTRY_ENABLED。
    if (next === 'webdav' && !WEBDAV_ENTRY_ENABLED) return
    if (next === 'acquire') {
      void openAcquireTab()
      return
    }
    deps.setView(next)
    deps.setSelectedBook(null)
    if (next === 'downloads') deps.setSelectedShelfSource('downloads')
    if (next === 'library') deps.setSelectedShelfSource('library')
  }

  async function openAcquireTab() {
    if (!(await deps.authorizeAcquire())) return
    deps.setView('acquire')
    deps.setSelectedBook(null)
  }

  function openDrawerTab(next: View) {
    openTab(next)
  }

  function buildCgsSearchBookInfo(book: ShelfBook): CgsSearchBookInfo {
    const meta = ensureMeta(book.meta)
    const title = book.title || book.book
    const rawCandidates: CgsSearchCandidate[] = [
      ...(meta.artist ? [{ key: 'artist', label: '作者', value: meta.artist }] : []),
      ...(title ? [{ key: 'title', label: '标题', value: title }] : []),
      ...meta.tags.map((tag, index) => ({ key: `tag:${index}`, label: tag, value: tag })),
    ]
    const seen = new Set<string>()
    const candidates = rawCandidates.filter((candidate) => {
      const value = candidate.value.trim()
      if (!value || seen.has(value)) return false
      seen.add(value)
      return true
    })
    return {
      id: book.id,
      book: book.book,
      title,
      artist: meta.artist,
      source: meta.source,
      tags: meta.tags,
      cover_url: coverUrl(deps.backendUrl, book.first_img, deps.activeSourceIsOffline ? 'offline_cache_only' : 'online') || null,
      episode_count: book.kind === 'series' ? book.episode_count : null,
      btype: meta.btype,
      category: null,
      type: null,
      book_kind: book.kind === 'series' ? 'manga' : 'unknown',
      local_library_kind: book.kind,
      candidates,
    }
  }

  function ensureCgsMcpSessionId(): string {
    if (deps.cgsSessionId) return deps.cgsSessionId
    const sessionId = createCgsMcpSessionId()
    deps.setCgsSessionId(sessionId)
    return sessionId
  }

  async function attachCgsSearchBookInfo(bookInfo: CgsSearchBookInfo): Promise<CgsAttachedBook> {
    const response = await apiPost<{ attach_book_id: string; title?: string; book?: string }>(
      deps.backendUrl,
      '/root/cgs/mcp/attach-book',
      {
        session_id: ensureCgsMcpSessionId(),
        id: bookInfo.id,
        title: bookInfo.title,
      },
      await rootSecretHeaders(),
    )
    return {
      attach_book_id: response.attach_book_id,
      id: bookInfo.id,
      book: response.book || bookInfo.book,
      title: response.title || bookInfo.title || bookInfo.book,
      source: bookInfo.source,
      book_kind: cgsMcpSearchBookPreferenceKind(bookInfo),
      searchInfo: bookInfo,
    }
  }

  async function addAttachedBooksFromShelf(books: ShelfBook[]) {
    const infos = books.map(buildCgsSearchBookInfo).filter((info) => info.candidates.length > 0)
    if (!infos.length) {
      deps.show('warn', '选中作品无可搜索信息')
      return
    }
    deps.setBusy('multi-check')
    deps.setCgsPendingAttachBookId(infos[0].id)
    try {
      const attachedBooks: CgsAttachedBook[] = []
      for (const info of infos) attachedBooks.push(await attachCgsSearchBookInfo(info))
      // Single-entry attach replaces; multi-check is the only path that can set a multi-book list.
      deps.setCgsAttachedBookList(mergeCgsAttachedBookList([], attachedBooks))
      deps.setCgsSearchBookInfo(infos[0])
      deps.setKeyword(infos[0].candidates[0].value)
      deps.setView('acquire')
      deps.setSelectedBook(null)
      deps.setMultiCheckedIds([])
      deps.setMultiCheckMode(false)
      deps.show('ok', `已附加 ${attachedBooks.length} 项`)
    } catch (error) {
      deps.show('error', error instanceof Error ? error.message : '附加失败')
    } finally {
      deps.setCgsPendingAttachBookId(null)
      deps.setBusy('')
    }
  }

  function selectCgsSearchCandidate(candidate: CgsSearchCandidate) {
    deps.setKeyword(candidate.value)
  }

  function openCgsSearchFromBook(book: ShelfBook) {
    const bookInfo = buildCgsSearchBookInfo(book)
    const defaultCandidate = bookInfo.candidates[0]
    if (!defaultCandidate) {
      deps.show('warn', '该作品无可搜索信息')
      return
    }
    deps.setCgsSearchBookInfo(bookInfo)
    // RVUX001: CGS acquire entry is an explicit attachedBook attach/replace event.
    deps.setCgsPendingAttachBookId(book.id)
    deps.setKeyword(defaultCandidate.value)
    openTab('acquire')
  }

  async function openSubscribeSheetFromBook(book: ShelfBook) {
    const bookInfo = buildCgsSearchBookInfo(book)
    const defaultCandidate = preferredCgsSearchCandidate(bookInfo.candidates)
    if (!defaultCandidate) {
      deps.show('warn', '该作品无可搜索信息')
      return
    }
    deps.setSubscribeBookInfo(bookInfo)
    deps.setCgsSearchBookInfo(bookInfo)
    deps.setCgsBooks([])
    deps.setKeyword(defaultCandidate.value)
    deps.setSubscribeSheetOpen(true)
    await openTab('acquire')
  }

  return {
    applyDoujinTagFilter,
    applyFilterDraft,
    changeEpisodePage,
    changeLibraryPage,
    changeSort: changeSortImpl,
    clearFilter,
    closeDoujinTagPanel,
    closeEdgeMenu,
    addAttachedBooksFromShelf,
    openCgsSearchFromBook,
    openSubscribeSheetFromBook,
    openCgsTagPanel,
    openDrawerTab,
    openDoujinTagPanel,
    openEdgeMenu,
    openNextDetailSeries,
    openPreviousDetailSeries,
    openSettingsDrawer,
    runEdgeAction,
    selectCgsSearchCandidate,
    selectDetailSeries,
    selectDoujinTag,
    selectFilterKeyword,
    openTab,
    toggleDeleteMode,
    toggleMultiCheckId,
    toggleMultiCheckMode,
    toggleSeriesOnly,
    clearMultiCheck,
    exitMultiCheck,
    selectAllCurrentPage,
  }
}
