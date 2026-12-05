import { useMemo, useRef, useState, type SetStateAction } from 'react'
import type { CgsBook, CgsBookEpisode, CgsConfig, CgsSite, ConnectionState, CachedItem, ShelfBook } from '../mobileStore'
import type { CgsAttachedBook } from '../acquire-workspace/acquireTypes'
import { BACKEND_URL_KEY, ensureDeviceId } from '../mobileStore'
import type {
  CgsConfigDraft,
  CgsConnectionState,
  CgsEpisodeLoadState,
  CgsGateFlight,
  CgsGatePhase,
  CgsMcpLlmConfig,
  CgsMcpPreferenceState,
  CgsSubscriptionConfig,
  RvAgentJobDetailState,
  RvAgentRepairState,
  RvAgentJobSnapshot,
  RvAgentTimelineItem,
  CgsModeSwap,
  CgsRunBadge,
  CgsSearchBookInfo,
  CgsSubmitDragState,
  CgsSubmitPosition,
  CgsWorkspaceMode,
} from '../acquire-workspace/acquireTypes'
import { loadCgsMcpLlmConfig, loadCgsMcpPreferenceState, loadCgsMcpPromptHistory, loadCgsSubmitPosition, mergeCgsAttachedBookList, MULTI_CHECK_FLOAT_POSITION_KEY } from '../acquire-workspace/acquireCore'
import { MULTI_CHECK_PRIMARY_BATCH_ACTIONS, type ProgressMap, type SortMode } from '../library-workspace/libraryCore'
import type {
  ReaderFit,
  ReaderFloatingControlPosition,
  ReaderItem,
  ReaderMode,
  ReaderPageFlipState,
  ReaderProgress,
  ReaderSettings,
} from '../reader-workspace/readerCore'
import { loadReaderFloatingControlPosition, loadReaderSettings } from '../reader-workspace/readerCore'
import type { ImgType } from '../reader-workspace/spreadPages'
import {
  APP_VERSION_FALLBACK,
  DEFAULT_BACKEND,
  EMPTY_SKIN_ASSETS,
  readStoredAuthorAvatar,
  type SkinAssets,
} from './appMeta'
import { getSelectedSkinId } from './customSettingsStorage'
import {
  hasRootSecret,
  loadBackendUrlHistory,
  type AppShellComicConfig as ComicConfig,
  type AppShellStatusInfo as StatusInfo,
  type FilesystemNode,
  type FilesystemSegment,
} from './useAppShellController'

export type View = 'library' | 'downloads' | 'reader' | 'acquire' | 'webdav'
export type ShelfSource = 'library' | 'downloads'
export type DoujinTagPanel = {
  bookId: string
  bookTitle: string
  tags: string[]
  selectedTag: string
  mode?: 'filter' | 'preview'
}

export function useAppState() {
  const [backendUrl, setBackendUrl] = useState(localStorage.getItem(BACKEND_URL_KEY) || DEFAULT_BACKEND)
  const [backendDraft, setBackendDraft] = useState(backendUrl)
  const [rootSecretDraft, setRootSecretDraft] = useState('')
  const [rootSecretConfigured, setRootSecretConfigured] = useState(hasRootSecret())
  const [rootSecretAuthorized, setRootSecretAuthorized] = useState(false)
  const [rootSecretHelpOpen, setRootSecretHelpOpen] = useState(false)
  const [backendUrlHistory, setBackendUrlHistory] = useState(() => loadBackendUrlHistory(backendUrl))
  const [deviceId] = useState(ensureDeviceId())
  const [view, setView] = useState<View>('library')
  const [connection, setConnection] = useState<ConnectionState>('unknown')
  const [statusInfo, setStatusInfo] = useState<StatusInfo>({})
  const [shelf, setShelf] = useState<ShelfBook[]>([])
  const [selectedBook, setSelectedBook] = useState<ShelfBook | null>(null)
  const [selectedShelfSource, setSelectedShelfSource] = useState<ShelfSource>('library')
  const [doujinTagPanel, setDoujinTagPanel] = useState<DoujinTagPanel | null>(null)
  const [openOpsId, setOpenOpsId] = useState('')
  const [cached, setCached] = useState<CachedItem[]>([])
  const [offlineCoverUrls, setOfflineCoverUrls] = useState<Record<string, string>>({})
  const [activeItem, setActiveItem] = useState<ReaderItem | null>(null)
  const [readerPages, setReaderPages] = useState<string[]>([])
  const [pageIndex, setPageIndex] = useState(0)
  const [readerReturnView, setReaderReturnView] = useState<View>('library')
  const [readerShelfSource, setReaderShelfSource] = useState<ShelfSource>('library')
  const initialReaderSettings = useMemo(() => loadReaderSettings(), [])
  const [readerSettings, setReaderSettings] = useState<ReaderSettings>(initialReaderSettings)
  const [readerMode, setReaderMode] = useState<ReaderMode>(initialReaderSettings.readingMode)
  const [readerFit, setReaderFit] = useState<ReaderFit>('contain')
  const [readerChromeVisible, setReaderChromeVisible] = useState(true)
  const [readerSettingsOpen, setReaderSettingsOpen] = useState(false)
  // R4 懒探测：按图索引稀疏存储的宽高比分类；缺省位一律按 'normal' 消费（见 readerSpreadCore.resolveImgTypePatch）。
  // 这里只持有状态，不挂任何副作用——重置由 useReaderRuntime 在换书/换章时执行。
  const [readerImgTypes, setReaderImgTypes] = useState<ImgType[]>([])
  // R1：方向锁定被系统忽略/命令失败时的可见降级文案（null = 无降级）。
  const [readerOrientationNotice, setReaderOrientationNotice] = useState<string | null>(null)
  const [readerScrollTop, setReaderScrollTop] = useState(0)
  const [readerMaxScrollTop, setReaderMaxScrollTop] = useState(0)
  const [readerLoadedImages, setReaderLoadedImages] = useState(0)
  const [readerAutoScrolling, setReaderAutoScrolling] = useState(false)
  const [readerPageJumpOpen, setReaderPageJumpOpen] = useState(false)
  const [readerPageFlip, setReaderPageFlip] = useState<ReaderPageFlipState | null>(null)
  const [readerScrollRenderNonce, setReaderScrollRenderNonce] = useState(0)
  const [readerFloatingControlPosition, setReaderFloatingControlPosition] = useState<ReaderFloatingControlPosition>(() => loadReaderFloatingControlPosition())
  const [busy, setBusy] = useState('')
  const [episodePageCounts, setEpisodePageCounts] = useState<Record<string, number>>({})
  const [progressByKey, setProgressByKey] = useState<ProgressMap>({})
  const [query, setQuery] = useState('')
  const [filterDraft, setFilterDraft] = useState('')
  const [sort, setSort] = useState<SortMode>('time_desc')
  const [seriesOnly, setSeriesOnly] = useState(false)
  const [libraryPage, setLibraryPage] = useState(1)
  const [episodePage, setEpisodePage] = useState(1)
  const [drawerOpen, setDrawerOpen] = useState(false)
  const [toolMenuOpen, setToolMenuOpen] = useState(false)
  const [activeToolPanel, setActiveToolPanel] = useState<'filter' | 'sort' | null>(null)
  const [comicConfig, setComicConfig] = useState<ComicConfig | null>(null)
  const [comicPathDraft, setComicPathDraft] = useState('')
  const [pathBusy, setPathBusy] = useState('')
  const [pathSegments, setPathSegments] = useState<FilesystemSegment[]>([])
  const [filesystemTree, setFilesystemTree] = useState<FilesystemNode[]>([])
  const [filesystemExpandedKeys, setFilesystemExpandedKeys] = useState<string[]>([])
  const [filesystemBusy, setFilesystemBusy] = useState(false)
  const [deleteHardMode, setDeleteHardMode] = useState(localStorage.getItem('rv_mobile_delete_mode') === 'del')
  const [sites, setSites] = useState<CgsSite[]>([])
  const [selectedSite, setSelectedSite] = useState('')
  const [keyword, setKeyword] = useState('')
  const [cgsSearchBookInfo, setCgsSearchBookInfo] = useState<CgsSearchBookInfo | null>(null)
  const [cgsAttachedBookList, setCgsAttachedBookList] = useState<CgsAttachedBook[]>([])
  const cgsAttachedBook = cgsAttachedBookList[0] || null
  const setCgsAttachedBook = (value: SetStateAction<CgsAttachedBook | null>) => {
    setCgsAttachedBookList((current) => {
      const next = typeof value === 'function' ? value(current[0] || null) : value
      return next ? mergeCgsAttachedBookList([], [next]) : []
    })
  }
  const [cgsPendingAttachBookId, setCgsPendingAttachBookId] = useState<string | null>(null)
  const [autoOpenConsumed, setAutoOpenConsumed] = useState(false)
  const [cgsBooks, setCgsBooks] = useState<CgsBook[]>([])
  const [selectedKeys, setSelectedKeys] = useState<string[]>([])
  const [selectedEpisodeKeysByBook, setSelectedEpisodeKeysByBook] = useState<Record<string, string[]>>({})
  const [episodesByBook, setEpisodesByBook] = useState<Record<string, CgsBookEpisode[]>>({})
  const [episodeLoadByBook, setEpisodeLoadByBook] = useState<Record<string, CgsEpisodeLoadState>>({})
  const [chapterPanelBookKey, setChapterPanelBookKey] = useState('')
  const [cgsSessionId, setCgsSessionId] = useState('')
  const [cgsCurrentPage, setCgsCurrentPage] = useState(1)
  const [cgsStatus, setCgsStatus] = useState<Record<string, unknown> | null>(null)
  const [cgsSubmitStatusInfoOpen, setCgsSubmitStatusInfoOpen] = useState(false)
  const [cgsSubmitStatusInfoText, setCgsSubmitStatusInfoText] = useState('')
  const [cgsConfig, setCgsConfig] = useState<CgsConfig | null>(null)
  const [cgsConfigDraft, setCgsConfigDraft] = useState<CgsConfigDraft>({ downloaded_handle: '-', proxies_text: '', sv_path: '' })
  const [cgsConfigBusy, setCgsConfigBusy] = useState('')
  const [subscribeSheetOpen, setSubscribeSheetOpen] = useState(false)
  const [subscribeBookInfo, setSubscribeBookInfo] = useState<CgsSearchBookInfo | null>(null)
  const [subscriptionConfig, setSubscriptionConfig] = useState<CgsSubscriptionConfig | null>(null)
  const [subscriptionDraft, setSubscriptionDraft] = useState<CgsSubscriptionConfig | null>(null)
  const [subscriptionBusy, setSubscriptionBusy] = useState('')
  const [subscriptionError, setSubscriptionError] = useState('')
  const [cgsConnection, setCgsConnection] = useState<CgsConnectionState>('unknown')
  const [cgsWorkspaceMode, setCgsWorkspaceMode] = useState<CgsWorkspaceMode | null>(null)
  const [cgsGatePhase, setCgsGatePhase] = useState<CgsGatePhase>('idle')
  const [cgsGateLoadingMode, setCgsGateLoadingMode] = useState<CgsWorkspaceMode | null>(null)
  const [cgsGateFlight, setCgsGateFlight] = useState<CgsGateFlight | null>(null)
  const [cgsHeadGateFlight, setCgsHeadGateFlight] = useState<CgsGateFlight | null>(null)
  const [cgsModeSwap, setCgsModeSwap] = useState<CgsModeSwap | null>(null)
  const [cgsSubmitPosition, setCgsSubmitPosition] = useState<CgsSubmitPosition>(() => loadCgsSubmitPosition())
  const [multiCheckMode, setMultiCheckMode] = useState(false)
  const [multiCheckedIds, setMultiCheckedIds] = useState<string[]>([])
  const [multiCheckFloatPosition, setMultiCheckFloatPosition] = useState<CgsSubmitPosition>(() => loadCgsSubmitPosition(MULTI_CHECK_FLOAT_POSITION_KEY, MULTI_CHECK_PRIMARY_BATCH_ACTIONS.length))
  const [cgsMcpLlmConfig, setCgsMcpLlmConfig] = useState<CgsMcpLlmConfig>(() => loadCgsMcpLlmConfig())
  const [cgsMcpLlmDraft, setCgsMcpLlmDraft] = useState<CgsMcpLlmConfig>(() => loadCgsMcpLlmConfig())
  const [rvAgentModelHelpOpen, setRvAgentModelHelpOpen] = useState(false)
  const [rvAgentPrompt, setRvAgentPrompt] = useState('')
  const [rvAgentPromptHistory, setRvAgentPromptHistory] = useState<string[]>(loadCgsMcpPromptHistory)
  const [rvAgentHistoryOpen, setRvAgentHistoryOpen] = useState(false)
  const [rvAgentPreferenceOpen, setRvAgentPreferenceOpen] = useState(false)
  const [rvAgentPreferenceState, setRvAgentPreferenceState] = useState<CgsMcpPreferenceState>(loadCgsMcpPreferenceState)
  const [rvAgentExpandedToolId, setRvAgentExpandedToolId] = useState<string | null>(null)
  const [rvAgentTimeline, setRvAgentTimeline] = useState<RvAgentTimelineItem[]>([])
  const [rvAgentJobs, setRvAgentJobs] = useState<RvAgentJobSnapshot[]>([])
  const [rvAgentJobDetails, setRvAgentJobDetails] = useState<Record<string, RvAgentJobDetailState>>({})
  const [rvAgentJobsLoading, setRvAgentJobsLoading] = useState(false)
  const [rvAgentJobsError, setRvAgentJobsError] = useState('')
  const [rvAgentRunning, setRvAgentRunning] = useState(false)
  const [rvAgentLibrarySyncing, setRvAgentLibrarySyncing] = useState(false)
  const [rvAgentRepair, setRvAgentRepair] = useState<RvAgentRepairState | null>(null)
  const [appVersion, setAppVersion] = useState(APP_VERSION_FALLBACK)
  // The avatar is a cached remote image held in IndexedDB, which cannot be read
  // synchronously during the first render; `useAppWorkspaceLifecycle` hydrates it.
  const [authorAvatarSrc, setAuthorAvatarSrc] = useState('')
  const [selectedSkin, setSelectedSkin] = useState(() => getSelectedSkinId())
  const [customSettingsModalOpen, setCustomSettingsModalOpen] = useState(false)
  const [settingsBottomClickCount, setSettingsBottomClickCount] = useState(0)
  const [settingsBottomClickTimer, setSettingsBottomClickTimer] = useState<number | null>(null)
  // Skin bytes live in IndexedDB, which cannot be read synchronously during the first
  // render; `useAppWorkspaceLifecycle` hydrates this from cache before any network attempt.
  const [skinAssets, setSkinAssets] = useState<SkinAssets>(EMPTY_SKIN_ASSETS)
  const [cacheSummaryText, setCacheSummaryText] = useState('--')
  const [cacheSummaryHint, setCacheSummaryHint] = useState('离线缓存占用')
  const [storageBusy, setStorageBusy] = useState('')
  const scrollReaderRef = useRef<HTMLDivElement | null>(null)
  const scrollProgressTimerRef = useRef<number | null>(null)
  const pendingReaderProgressRef = useRef<ReaderProgress>({ page_index: 0, scroll_top: 0, reading_mode: 'scroll' })
  const restoredScrollRef = useRef('')
  const readerInitialRestorePendingRef = useRef(false)
  const readerUserScrolledRef = useRef(false)
  const readerProgrammaticScrollRef = useRef(false)
  const pageTouchStartRef = useRef({ x: 0, y: 0 })
  const pageTouchSuppressClickRef = useRef(false)
  const readerPageFlipActiveRef = useRef(false)
  const readerPageFlipKeyRef = useRef(0)
  const autoScrollingRef = useRef(false)
  const autoScrollFrameRef = useRef<number | null>(null)
  const autoScrollIntervalRef = useRef<number | null>(null)
  const backendInputRef = useRef<HTMLInputElement | null>(null)
  const doujinTagLinkButtonRef = useRef<HTMLButtonElement | null>(null)
  const cgsManualGateRef = useRef<HTMLButtonElement | null>(null)
  const rvAgentGateRef = useRef<HTMLButtonElement | null>(null)
  const cgsStatusDotRef = useRef<HTMLSpanElement | null>(null)
  const cgsStatusHeadRef = useRef<HTMLButtonElement | null>(null)
  const cgsSubmitDragRef = useRef<CgsSubmitDragState | null>(null)
  const rvAgentAbortRef = useRef<AbortController | null>(null)
  const rvAgentComposerRef = useRef(false)
  const rvAgentScrollRef = useRef<HTMLDivElement | null>(null)
  const rvAgentSubmittedRef = useRef(false)
  const rvAgentFailedRef = useRef(false)
  const rvAgentLastRunRef = useRef<{ prompt: string; attachedBookList: CgsAttachedBook[] } | null>(null)
  const rvAgentLastSubmitBadgesRef = useRef<CgsRunBadge[]>([])
  const offlineCoverUrlsRef = useRef<Record<string, string>>({})

  return {
    activeItem, activeToolPanel, appVersion, authorAvatarSrc, autoOpenConsumed, autoScrollFrameRef, autoScrollIntervalRef, autoScrollingRef,
    backendDraft, backendInputRef, backendUrl, backendUrlHistory, busy, cached, cacheSummaryHint, cacheSummaryText,
    cgsBooks, cgsConfig, cgsConfigBusy, cgsConfigDraft, cgsConnection, cgsGateFlight, cgsGateLoadingMode, cgsGatePhase, cgsHeadGateFlight,
    subscribeBookInfo, subscribeSheetOpen, subscriptionBusy, subscriptionConfig, subscriptionDraft, subscriptionError,
    chapterPanelBookKey, customSettingsModalOpen, episodeLoadByBook, episodesByBook,
    cgsManualGateRef, rvAgentAbortRef, rvAgentComposerRef, rvAgentExpandedToolId, rvAgentFailedRef, rvAgentGateRef, rvAgentHistoryOpen,
    cgsAttachedBook, cgsAttachedBookList, rvAgentJobDetails, rvAgentJobs, rvAgentJobsError, rvAgentJobsLoading, rvAgentLibrarySyncing, cgsMcpLlmConfig, cgsMcpLlmDraft, rvAgentModelHelpOpen, rvAgentPreferenceOpen, rvAgentPreferenceState, rvAgentPrompt, rvAgentPromptHistory, rvAgentRunning, rvAgentScrollRef,
    cgsPendingAttachBookId,
    cgsCurrentPage, cgsSubmitStatusInfoOpen, cgsSubmitStatusInfoText, rvAgentLastRunRef, rvAgentLastSubmitBadgesRef, rvAgentRepair, rvAgentSubmittedRef, rvAgentTimeline, cgsModeSwap, cgsSearchBookInfo, cgsSessionId, cgsStatus, cgsStatusDotRef, cgsStatusHeadRef,
    cgsSubmitDragRef, cgsSubmitPosition, cgsWorkspaceMode, comicConfig, comicPathDraft, connection, deleteHardMode, deviceId,
    doujinTagLinkButtonRef, doujinTagPanel, drawerOpen, episodePage, episodePageCounts,
    filesystemBusy, filesystemExpandedKeys, filesystemTree, filterDraft, keyword, libraryPage, multiCheckFloatPosition, multiCheckedIds, multiCheckMode, offlineCoverUrls, offlineCoverUrlsRef,
    openOpsId, pageIndex, pageTouchStartRef, pageTouchSuppressClickRef, pathBusy, pathSegments, pendingReaderProgressRef,
    progressByKey, query, readerAutoScrolling, readerChromeVisible, readerFit, readerFloatingControlPosition,
    readerImgTypes, readerInitialRestorePendingRef, readerLoadedImages, readerMaxScrollTop, readerMode, readerOrientationNotice, readerPageFlip,
    readerPageFlipActiveRef, readerPageFlipKeyRef, readerPageJumpOpen, readerPages, readerProgrammaticScrollRef, readerReturnView,
    readerScrollRenderNonce, readerScrollTop, readerSettings, readerSettingsOpen, readerShelfSource, readerUserScrolledRef,
    restoredScrollRef, rootSecretAuthorized, rootSecretConfigured, rootSecretDraft, rootSecretHelpOpen, scrollProgressTimerRef, scrollReaderRef, selectedBook,
    selectedEpisodeKeysByBook, selectedKeys, selectedShelfSource, selectedSite, selectedSkin, seriesOnly, setActiveItem, setActiveToolPanel, setAppVersion, setAuthorAvatarSrc,
    setAutoOpenConsumed, setBackendDraft, setBackendUrl, setBackendUrlHistory, setBusy, setCached, setCacheSummaryHint,
    setCacheSummaryText, setCgsBooks, setCgsConfig, setCgsConfigBusy, setCgsConfigDraft, setCgsConnection, setCgsGateFlight,
    setSubscribeBookInfo, setSubscribeSheetOpen, setSubscriptionBusy, setSubscriptionConfig, setSubscriptionDraft, setSubscriptionError,
    setCgsAttachedBook, setCgsAttachedBookList, setCgsGateLoadingMode, setCgsGatePhase, setCgsHeadGateFlight, setRvAgentExpandedToolId, setRvAgentHistoryOpen, setCgsMcpLlmConfig,
    setRvAgentJobDetails, setRvAgentJobs, setRvAgentJobsError, setRvAgentJobsLoading, setRvAgentLibrarySyncing, setCgsMcpLlmDraft, setRvAgentModelHelpOpen, setRvAgentPreferenceOpen, setRvAgentPreferenceState, setRvAgentPrompt, setRvAgentPromptHistory, setRvAgentRepair, setRvAgentRunning, setRvAgentTimeline,
    setChapterPanelBookKey, setCgsCurrentPage, setCgsPendingAttachBookId, setCgsSubmitStatusInfoOpen, setCgsSubmitStatusInfoText, setCgsModeSwap, setCgsSearchBookInfo, setCgsSessionId, setCgsStatus, setCgsSubmitPosition, setCgsWorkspaceMode, setComicConfig,
    setComicPathDraft, setConnection, setCustomSettingsModalOpen, setDeleteHardMode, setDoujinTagPanel, setDrawerOpen, setEpisodePage,
    setEpisodeLoadByBook, setEpisodePageCounts, setEpisodesByBook, setFilesystemBusy, setFilesystemExpandedKeys, setFilesystemTree, setFilterDraft, setKeyword, setLibraryPage,
    setMultiCheckFloatPosition, setMultiCheckedIds, setMultiCheckMode, setOfflineCoverUrls, setOpenOpsId, setPageIndex, setPathBusy, setPathSegments, setProgressByKey, setQuery, setReaderAutoScrolling,
    setReaderChromeVisible, setReaderFit, setReaderFloatingControlPosition, setReaderImgTypes, setReaderLoadedImages,
    setReaderMaxScrollTop, setReaderMode, setReaderOrientationNotice, setReaderPageFlip, setReaderPageJumpOpen, setReaderPages, setReaderReturnView,
    setReaderScrollTop, setReaderSettings, setReaderSettingsOpen, setReaderShelfSource, setRootSecretAuthorized, setRootSecretConfigured, setRootSecretDraft,
    setRootSecretHelpOpen, setSelectedBook, setSelectedEpisodeKeysByBook, setSelectedKeys, setSelectedShelfSource, setSelectedSite, setSelectedSkin, setSeriesOnly, setSettingsBottomClickCount, setSettingsBottomClickTimer, setShelf, setSites,
    setSkinAssets, setSort, setStatusInfo, setStorageBusy, setToolMenuOpen, setView, settingsBottomClickCount, settingsBottomClickTimer, shelf, sites, skinAssets, sort, statusInfo, storageBusy, toolMenuOpen, view,
  }
}

export type AppState = ReturnType<typeof useAppState>
