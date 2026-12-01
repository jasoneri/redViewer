import { invoke } from '@tauri-apps/api/core'
import { listen, type UnlistenFn } from '@tauri-apps/api/event'
import { createElement, useEffect, useMemo, useRef, useState } from 'react'
import { appLog } from './appLog'
import type { AppState } from './useAppState'
import { useMobileWorkspaceLifecycleModel } from './useAppWorkspaceLifecycle'
import { useMicroHeaderStatus } from './useMicroHeaderStatus'
import { useBackNavigation } from './useBackNavigation'
import type { LeftDrawerProps } from './LeftDrawer'
import {
  APP_AUTHOR,
  CHANGELOG_URL,
  CURRENT_LANGUAGE_LABEL,
  DEFAULT_BACKEND,
  DOCS_URL,
  FAQ_URL,
  ISSUES_URL,
  MENU_LOGO_SRC,
  WEBDAV_ENTRY_ENABLED,
} from './appMeta'
import { UPDATE_FEED_URL, checkForUpdate } from './updateCheck'
import { compactPathTail, useMobileAppShellControllerModel } from './useAppShellController'
import { clearSkinAssetsCache, restoreCustomSettingsStorage, setSelectedSkinId } from './customSettingsStorage'
import { getCgsStatusKey, getCgsStatusPercent, loadCgsMcpLlmConfig, loadCgsMcpPreferenceState } from '../acquire-workspace/acquireCore'
import { AcquireDrawerSettings } from '../acquire-workspace/AcquireWorkspace'
import { useMobileAcquireModel } from '../acquire-workspace/useMobileAcquireModel'
import type { RvAgentSuccessTarget } from '../acquire-workspace/acquireTypes'
import type { ReaderWorkspaceProps } from '../reader-workspace/ReaderWorkspace'
import { READER_PAGE_FLIP_DURATION_BOUNDS, readerGutterOffsetPx, readerIntervalTimeBoundsForMode, resolveNeighborAvailability } from '../reader-workspace/readerCore'
import { useMobileReaderRuntimeModel } from '../reader-workspace/useReaderRuntime'
import { useReaderSpread } from '../reader-workspace/useReaderSpread'
import type { ImgType } from '../reader-workspace/spreadPages'
import { useMobileShelfModel } from '../library-workspace/useMobileShelfModel'
import { WebdavDrawerSettings, useWebdavController } from '../webdav-workspace/WebdavWorkspace'
import {
  cleanupExpiredOfflineReadCache,
  DEFAULT_OFFLINE_READ_CLEANUP_CONFIG,
  loadOfflineReadCleanupConfig,
  saveOfflineReadCleanupConfig,
} from '../mobileStore'
import { onDrain } from '../offline-cache/cacheQueue'

export type ToastTone = 'ok' | 'warn' | 'error'
type Toast = { tone: ToastTone; text: string } | null

const OFFLINE_READ_CLEANUP_SWEEP_MS = 5 * 60 * 1000

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max)
}

/** Host of the configured WebDAV endpoint, for the 接收 status rail. */
function webdavHeaderLabel(endpoint: string): string {
  const trimmed = endpoint.trim()
  if (!trimmed) return ''
  // Show the host only; the full URL does not fit the rail and the host is what identifies
  // which server the app is talking to.
  return trimmed.replace(/^https?:\/\//i, '').replace(/\/.*$/, '')
}

function formatCacheBytes(bytes: number): string {
  if (bytes >= 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024 * 1024)).toFixed(1)} GB`
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(0)} MB`
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(0)} KB`
  return `${bytes} B`
}

/** 返回手势只处理「当前 view 之上」的浮层；导航层级由调用方继续判断。 */
export type BackOverlayState = {
  customSettingsOpen: boolean
  locksOpen: boolean
  drawerOpen: boolean
  toolMenuOpen: boolean
  toolPanelOpen: boolean
  opsOpen: boolean
  multiCheckOpen: boolean
  doujinTagOpen: boolean
  subscribeSheetOpen: boolean
  cgsSubmitStatusOpen: boolean
  chapterPanelOpen: boolean
  cgsSearchInfoOpen: boolean
  rvAgentHistoryOpen: boolean
  rvAgentPreferenceOpen: boolean
  rvAgentModelHelpOpen: boolean
  rvAgentRepairOpen: boolean
  rvAgentExpandedToolOpen: boolean
  readerPageJumpOpen: boolean
  readerSettingsOpen: boolean
  rootSecretHelpOpen: boolean
  /** 当前 view 是否属于非默认 tab（返回优先回书架）。 */
  nonDefaultView: boolean
}

type BackOverlayActions = {
  closeCustomSettings: () => void
  closeLocks: () => void
  closeDrawer: () => void
  closeToolMenu: () => void
  closeToolPanel: () => void
  closeOps: () => void
  exitMultiCheck: () => void
  closeDoujinTag: () => void
  closeSubscribeSheet: () => void
  closeCgsSubmitStatus: () => void
  closeChapterPanel: () => void
  closeCgsSearchInfo: () => void
  closeRvAgentHistory: () => void
  closeRvAgentPreference: () => void
  closeRvAgentModelHelp: () => void
  closeRvAgentRepair: () => void
  closeRvAgentExpandedTool: () => void
  closeReaderPageJump: () => void
  closeReaderSettings: () => void
  closeRootSecretHelp: () => void
  goLibrary: () => void
  backReaderToReturnView: () => void
  backDetailToShelf: () => void
}

/** 从最上层到最底层逐层关闭；一次返回只关一层，避免肌肉记忆连滑把整页关穿。 */
function handleAppBack(
  state: BackOverlayState,
  actions: BackOverlayActions,
  view: string,
  selectedBook: unknown,
): boolean {
  const layers: Array<[boolean, () => void]> = [
    [state.customSettingsOpen, actions.closeCustomSettings],
    [state.locksOpen, actions.closeLocks],
    [state.drawerOpen, actions.closeDrawer],
    [state.rootSecretHelpOpen, actions.closeRootSecretHelp],
    [state.readerPageJumpOpen, actions.closeReaderPageJump],
    [state.readerSettingsOpen, actions.closeReaderSettings],
    [state.rvAgentExpandedToolOpen, actions.closeRvAgentExpandedTool],
    [state.rvAgentRepairOpen, actions.closeRvAgentRepair],
    [state.rvAgentModelHelpOpen, actions.closeRvAgentModelHelp],
    [state.rvAgentPreferenceOpen, actions.closeRvAgentPreference],
    [state.rvAgentHistoryOpen, actions.closeRvAgentHistory],
    [state.cgsSearchInfoOpen, actions.closeCgsSearchInfo],
    [state.chapterPanelOpen, actions.closeChapterPanel],
    [state.cgsSubmitStatusOpen, actions.closeCgsSubmitStatus],
    [state.subscribeSheetOpen, actions.closeSubscribeSheet],
    [state.doujinTagOpen, actions.closeDoujinTag],
    [state.multiCheckOpen, actions.exitMultiCheck],
    [state.opsOpen, actions.closeOps],
    [state.toolPanelOpen, actions.closeToolPanel],
    [state.toolMenuOpen, actions.closeToolMenu],
  ]
  for (const [open, close] of layers) {
    if (!open) continue
    close()
    return true
  }
  if (view === 'reader') {
    actions.backReaderToReturnView()
    return true
  }
  if (selectedBook) {
    actions.backDetailToShelf()
    return true
  }
  if (state.nonDefaultView) {
    actions.goLibrary()
    return true
  }
  return false
}

const TOAST_BASE_MS = 2600
const TOAST_MAX_MS = 4200
const TOAST_MS_PER_EXTRA_CHAR = 80

function useToastController() {
  const [toast, setToast] = useState<Toast>(null)
  const cgsStatusToastKeyRef = useRef('')
  const hideTimerRef = useRef<number | null>(null)

  useEffect(() => {
    return () => {
      if (hideTimerRef.current === null) return
      window.clearTimeout(hideTimerRef.current)
      hideTimerRef.current = null
    }
  }, [])

  function show(tone: ToastTone, text: string) {
    setToast({ tone, text })
    // 每次提示都重置同一个定时器；旧实现在连续 show 时留下多个 setTimeout，
    // 前一条的定时器会把后一条提前抹掉（筛选 → 清除 → 刷新时最容易撞上）。
    if (hideTimerRef.current !== null) window.clearTimeout(hideTimerRef.current)
    const duration = Math.min(TOAST_MAX_MS, TOAST_BASE_MS + Math.max(0, text.length - 12) * TOAST_MS_PER_EXTRA_CHAR)
    hideTimerRef.current = window.setTimeout(() => {
      hideTimerRef.current = null
      setToast(null)
    }, duration)
  }

  function showCgsStatusToast(status: Record<string, unknown> | null) {
    if (!status) return
    const statusKey = getCgsStatusKey(status)
    if (statusKey === 'submitted' || statusKey === cgsStatusToastKeyRef.current) return
    cgsStatusToastKeyRef.current = statusKey
    const percent = getCgsStatusPercent(status)
    if (statusKey === 'completed') {
      show('ok', 'CGS 已入库')
      return
    }
    if (statusKey === 'failed') {
      show('error', 'CGS 入库失败')
      return
    }
    if (statusKey === 'running') {
      show('ok', percent !== null ? `CGS 进行中 ${percent}%` : 'CGS 进行中')
      return
    }
    if (statusKey === 'pending') show('warn', 'CGS 等待中')
  }

  async function openExternalLink(url: string, label: string) {
    try {
      if (typeof window === 'undefined' || typeof window.open !== 'function') {
        throw new Error(`${label} 打开失败`)
      }
      const opened = window.open(url, '_blank', 'noopener,noreferrer')
      if (!opened) throw new Error(`${label} 打开失败`)
    } catch (error) {
      show('error', error instanceof Error ? error.message : `${label} 打开失败`)
    }
  }

  return {
    cgsStatusToastKeyRef,
    openExternalLink,
    show,
    showCgsStatusToast,
    toast,
  }
}

export function useMobileAppModel(appState: AppState, options?: { onRootSecretSaved?: () => void; locksModalOpen?: boolean; closeLocksModal?: () => void }) {
  const [offlineDelAfterHourDraft, setOfflineDelAfterHourDraft] = useState(() => String(loadOfflineReadCleanupConfig().delAfterHours))
  const offlineReadCleanupRunningRef = useRef(false)
  const readerImageSavingRef = useRef(false)
  const {
    activeItem, activeToolPanel, appVersion, authorAvatarSrc,
    backendDraft, backendInputRef, backendUrl, backendUrlHistory, busy, cached, cacheSummaryHint, cacheSummaryText,
    cgsConnection, cgsGatePhase, cgsHeadGateFlight,
    cgsModeSwap, cgsSearchBookInfo, cgsStatusDotRef, cgsStatusHeadRef, cgsSubmitStatusInfoOpen,
    cgsWorkspaceMode, chapterPanelBookKey, comicConfig, comicPathDraft, connection, customSettingsModalOpen, deleteHardMode,
    doujinTagPanel, drawerOpen,
    filesystemBusy, filesystemExpandedKeys, filesystemTree,
    multiCheckMode, openOpsId, pageIndex, pathBusy, pathSegments,
    readerAutoScrolling, readerChromeVisible, readerFit, readerFloatingControlPosition,
    readerImgTypes: readerImgTypeProbes,
    readerMaxScrollTop, readerMode, readerOrientationNotice, readerPageFlip,
    readerPageJumpOpen, readerPages, readerReturnView,
    readerScrollRenderNonce, readerScrollTop, readerShelfSource, readerSettings, readerSettingsOpen,
    rootSecretAuthorized, rootSecretConfigured, rootSecretDraft, rootSecretHelpOpen, rvAgentExpandedToolId, rvAgentHistoryOpen, rvAgentModelHelpOpen, rvAgentPreferenceOpen, rvAgentRepair, scrollReaderRef, selectedBook,
    subscribeSheetOpen, toolMenuOpen,
    setAuthorAvatarSrc,
    setBackendDraft, setBackendUrl, setBackendUrlHistory,
    setCgsMcpLlmConfig, setCgsMcpLlmDraft, setCgsSearchBookInfo, setCgsSubmitStatusInfoOpen,
    setChapterPanelBookKey, setCustomSettingsModalOpen, setDeleteHardMode, setDrawerOpen,
    setDoujinTagPanel, setMultiCheckMode, setMultiCheckedIds, setOpenOpsId,
    setRvAgentExpandedToolId, setRvAgentHistoryOpen, setRvAgentModelHelpOpen, setRvAgentPreferenceOpen, setRvAgentPreferenceState, setRvAgentPromptHistory, setRvAgentRepair,
    setReaderFit,
    setReaderPageJumpOpen,
    setReaderSettingsOpen, setRootSecretConfigured, setRootSecretDraft,
    setRootSecretHelpOpen, setSelectedBook, setSelectedShelfSource, setSubscribeSheetOpen,
    setSubscriptionError, setToolMenuOpen, setActiveToolPanel,
    setView, shelf, sort, statusInfo, storageBusy, view,
  } = appState
  const {
    cgsStatusToastKeyRef,
    openExternalLink,
    show,
    showCgsStatusToast,
    toast,
  } = useToastController()

  // 防重入：feed 未返回前再点一次「检查更新」直接忽略，避免连点弹出两个下载页。
  const appUpdateCheckingRef = useRef(false)

  /**
   * 应用内检查更新：读 updater feed 比对版本 → 应用内下载 APK（带进度）→ 拉起系统安装器。
   *
   * 浏览器预览（无 Tauri IPC）没有下载器和安装器，只能退回 window.open 打开下载页。
   */
  async function checkAppUpdate() {
    if (appUpdateCheckingRef.current) return
    appUpdateCheckingRef.current = true
    // 每一步都落 rv.log：这条链路跨网络、文件下载和 JNI 安装调度，只靠 UI 现象无法定位卡在哪。
    appLog.info(`[update] check start current=${appVersion} feed=${UPDATE_FEED_URL}`)
    let unlistenProgress: UnlistenFn | undefined
    try {
      // Tauri 内走 Rust reqwest 拉 feed：GitHub Release 的 302 跳转不带 CORS 头，
      // WebView fetch 会 TypeError: Failed to fetch（真机已实测）。
      const inTauriRuntime = typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window
      const result = await checkForUpdate({
        currentVersion: appVersion,
        loadFeedText: inTauriRuntime
          ? () => invoke<string>('fetch_update_feed', { url: UPDATE_FEED_URL })
          : undefined,
      })
      if (result.status === 'upToDate') {
        appLog.info(`[update] up-to-date current=${result.current} latest=${result.latest}`)
        show('ok', `已是最新版本 ver ${result.current}`)
        return
      }

      appLog.info(`[update] available latest=${result.latest} url=${result.downloadUrl} inTauri=${inTauriRuntime}`)
      if (!inTauriRuntime) {
        show('ok', `发现新版本 v${result.latest}，正在打开下载`)
        let opened = false
        try {
          opened = Boolean(window.open(result.downloadUrl, '_blank', 'noopener,noreferrer'))
        } catch {
          opened = false
        }
        if (!opened) {
          appLog.error('[update] window.open failed in browser preview')
          show('error', `下载页打开失败，请手动访问 ${result.downloadUrl}`)
        }
        return
      }

      show('ok', `发现新版本 v${result.latest}，开始下载`)
      unlistenProgress = await listen<{ downloaded: number; total: number }>(
        'update-download-progress',
        (event) => {
          const { downloaded, total } = event.payload
          if (!total || total <= 0) {
            // 服务端没给 Content-Length：拿 0 当分母会永远停在 0%，改报已下字节数。
            show('ok', `正在下载 ${(downloaded / 1048576).toFixed(1)} MB`)
            return
          }
          const percent = Math.min(100, Math.floor((downloaded / total) * 100))
          show('ok', `下载 ${percent}%`)
        },
      )

      const outcome = await invoke<string>('download_and_install_update', {
        url: result.downloadUrl,
        version: result.latest,
        expectedSha256: result.expectedSha256 ?? null,
      })
      appLog.info(`[update] install outcome=${outcome}`)
      if (outcome === 'needs_permission') {
        show('warn', '请允许本应用安装未知应用后重试')
      } else if (outcome === 'installing') {
        show('ok', '已下载，请在弹出的安装器里确认')
      } else {
        // 未知返回值不吞掉：留着原文，下一次排查能直接看出后端改了什么。
        show('ok', `更新流程返回 ${outcome}`)
      }
    } catch (error) {
      appLog.error('[update] in-app update failed', error)
      show('error', error instanceof Error ? error.message : '检查更新失败')
    } finally {
      unlistenProgress?.()
      appUpdateCheckingRef.current = false
    }
  }

  // PRD R4：数组长度 = 图数，未探测/探测失败的位一律 'normal'（稀疏数组按索引补齐）。
  // 探测结果由 runtime.probeReaderImage 在 img onLoad 时写入 readerImgTypes；位置锚点始终是 imagePageIndex。
  const readerImgTypes = useMemo<ImgType[]>(
    () => Array.from({ length: readerPages.length }, (_, index) => readerImgTypeProbes[index] ?? 'normal'),
    [readerImgTypeProbes, readerPages.length],
  )
  const readerSpread = useReaderSpread({
    imgTypes: readerImgTypes,
    pageLayout: readerSettings.pageLayout,
    pageOffset: readerSettings.pageOffset,
    readingDirection: readerSettings.readingDirection,
    imagePageIndex: pageIndex,
  })
  const readerRuntime = useMobileReaderRuntimeModel(appState, readerSpread)
  const appShellController = useMobileAppShellControllerModel(appState, show, { onRootSecretSaved: options?.onRootSecretSaved })
  const {
    authorizeStoredRootSecret,
    changeFilesystemExpandedKeys,
    clearCache,
    clearCacheQueue,
    cleanupInvalidCache,
    clearBackendDraft,
    discoverBackend,
    handleBooksPathChange,
    loadFilesystemNode,
    moveBackendCaretToEnd,
    refreshAfterCacheDrain,
    refreshCache,
    refreshFilesystem,
    refreshLibrary,
    saveBackend,
    saveComicPath,
    saveRootSecret,
  } = appShellController

  // One listener for the whole app lifetime: a drained cache batch refreshes the offline
  // shelf/summary once and reports one summary toast, instead of one refresh + toast per
  // chapter. Registered here rather than in the queue so the queue stays UI-free.
  useEffect(() => onDrain((result) => {
    void refreshAfterCacheDrain()
    if (!result.done && !result.failed) return
    if (result.failed) {
      // Count plus the first reason: "失败 1 章" alone cannot distinguish a broken book from a
      // full disk, and per-chapter toasts would spam a long batch.
      const first = result.errors[0]
      show('warn', first
        ? `缓存完成 ${result.done} 章，失败 ${result.failed} 章 · ${first}`
        : `缓存完成 ${result.done} 章，失败 ${result.failed} 章`)
      return
    }
    show('ok', `缓存完成 ${result.done} 章`)
  }), [])

  async function runOfflineReadCleanup() {
    if (offlineReadCleanupRunningRef.current) return
    offlineReadCleanupRunningRef.current = true
    try {
      const result = await cleanupExpiredOfflineReadCache()
      if (result.removed > 0) await refreshCache()
    } catch {
      // Silent by design: read cleanup should not interrupt the drawer/reader flow.
    } finally {
      offlineReadCleanupRunningRef.current = false
    }
  }

  async function saveOfflineConfig() {
    const saved = saveOfflineReadCleanupConfig({ delAfterHours: Number(offlineDelAfterHourDraft) })
    setOfflineDelAfterHourDraft(String(saved.delAfterHours))
    await runOfflineReadCleanup()
  }

  useEffect(() => {
    void runOfflineReadCleanup()
    const timer = window.setInterval(() => void runOfflineReadCleanup(), OFFLINE_READ_CLEANUP_SWEEP_MS)
    const handleVisibilityChange = () => {
      if (document.visibilityState === 'visible') void runOfflineReadCleanup()
    }
    document.addEventListener('visibilitychange', handleVisibilityChange)
    return () => {
      window.clearInterval(timer)
      document.removeEventListener('visibilitychange', handleVisibilityChange)
    }
  }, [])

  async function authorizeAcquire(): Promise<boolean> {
    if (rootSecretAuthorized) return true
    return authorizeStoredRootSecret()
  }

  const shelfModel = useMobileShelfModel(appState, {
    authorizeAcquire,
    refreshCache,
    refreshLibrary,
    restoreReaderScrollTop: readerRuntime.restoreReaderScrollTop,
    show,
    stopReaderAutoScroll: readerRuntime.stopReaderAutoScroll,
  })

  // WebDAV state lives here rather than inside the workspace so the drawer settings card and
  // the browse view share one instance: connecting from the drawer fills the grid directly.
  const webdavController = useWebdavController({
    onReceived: async () => {
      await refreshCache()
    },
    show,
    // WebDAV download cards and the cached-state banner both lead here. The shelf tab
    // helper also resets selection and switches the shelf source to `downloads`, which a
    // raw `setView('downloads')` would skip and leave the user looking at the online shelf.
    onOpenOfflineShelf: () => {
      setDrawerOpen(false)
      shelfModel.openDrawerTab('downloads')
    },
  })

  const {
    cachedComplete,
    cachedPages,
    closeDoujinTagPanel,
    filteredLibraryShelf,
    filteredOfflineShelf,
    openCgsTagPanel,
    openDrawerTab,
    openReaderNeighbor,
    openSourceItem,
    readerBookHandle,
    selectCgsSearchCandidate,
    selectDoujinTag,
    shelfWorkspace,
  } = shelfModel

  /**
   * R17：章节邻居可用性——与 `useLibraryReaderActions.findReaderNeighbor` 同源同序：
   * series 看当前 ep 在 `episodes` 里的前后，single 看当前书在「单本列表」里的前后；
   * 列表来源跟随 `readerShelfSource`（在线/离线）。判定放在这里而不是 runtime：
   * runtime 在 shelfModel 之前创建（本文件 :272 vs :349），拿不到书架数据。
   */
  const readerNeighborAvailability = useMemo(() => {
    if (!activeItem) return { hasPrevChapter: false, hasNextChapter: false }
    const source = readerShelfSource === 'downloads' ? filteredOfflineShelf : filteredLibraryShelf
    const currentBook = source.find((book) => (
      book.kind === 'single'
        ? book.book === activeItem.book && book.ep === activeItem.ep
        : book.book === activeItem.book && book.episodes.some((episode) => episode.ep === activeItem.ep)
    ))
    if (currentBook?.kind === 'series') {
      return resolveNeighborAvailability(
        currentBook.episodes.map((episode) => episode.ep),
        activeItem.ep,
      )
    }
    // 单本：findReaderNeighbor 用 `book === activeItem.book && ep === activeItem.ep` 定位，
    // 这里用同一复合键构造列表，避免同名不同书串位。
    return resolveNeighborAvailability(
      source.filter((book) => book.kind === 'single').map((book) => `${book.book}\u0000${book.ep}`),
      `${activeItem.book}\u0000${activeItem.ep}`,
    )
  }, [activeItem, filteredLibraryShelf, filteredOfflineShelf, readerShelfSource])
  async function openAcquireSuccessTarget(target: RvAgentSuccessTarget) {
    const latestShelf = target.kind === 'detail' ? await refreshLibrary(backendUrl, sort, false, false, true) : shelf
    const targetBook = latestShelf.find((book) => book.id === target.shelfBookId)
    if (!targetBook) {
      show('warn', '结果已同步，但当前书架里未定位到目标')
      return
    }
    setDrawerOpen(false)
    if (target.kind === 'detail') {
      setSelectedShelfSource('library')
      setSelectedBook(targetBook)
      setView('library')
      return
    }
    const readerItem = targetBook.kind === 'single'
      ? targetBook
      : target.itemId ? targetBook.episodes.find((item) => item.id === target.itemId) : undefined
    if (!readerItem) {
      show('warn', '结果已同步，但当前阅读目标未定位到章节')
      return
    }
    await openSourceItem(readerItem, 'library')
  }
  function openRvAgentLlmConfig() {
    setDrawerOpen(true)
    openDrawerTab('acquire')
  }
  const {
    acquireWorkspace,
    cgsGateBusy,
    switchCgsWorkspaceMode,
  } = useMobileAcquireModel(appState, {
    cgsStatusToastKeyRef,
    closeDoujinTagPanel,
    openCgsTagPanel,
    openRvAgentLlmConfig,
    openSuccessTarget: openAcquireSuccessTarget,
    refreshLibrary,
    selectCgsSearchCandidate,
    selectDoujinTag,
    show,
    showCgsStatusToast,
  })
  const backendAvailable = connection === 'online'
  const backendScanning = busy === 'backend-discovery'
  const backendStatusKnown = connection !== 'unknown'
  const backendStatusText = backendAvailable ? '服务可用' : '服务不可用'
  useMobileWorkspaceLifecycleModel(appState, {
    appShellController,
    readerRuntime,
    shelfModel,
  })

  const libraryTotal = shelf.length
  const pathConfigured = statusInfo.path_configured !== false
  const pathStatusText = pathConfigured ? '书库路径可用' : '书库路径不可用'
  const booksPathValue = comicConfig?.path || comicPathDraft
  const booksPathLabel = compactPathTail(booksPathValue)
  const booksPathActive = comicPathDraft || comicConfig?.path || ''
  const booksPathCurrent = pathSegments[pathSegments.length - 1]?.path || ''
  const comicMode = statusInfo.ero ? 'doujin' : 'manga'
  const comicModeLabel = statusInfo.ero ? '同人志' : '漫画'
  const activeReaderShelfItem = activeItem
    ? shelf.find((book) => {
      if (book.book !== activeItem.book) return false
      if (book.kind === 'single') return book.ep === activeItem.ep
      return book.episodes.some((episode) => episode.ep === activeItem.ep)
    })
    : undefined
  const activeReaderShelfEpisode = activeReaderShelfItem?.episodes.find((episode) => episode.ep === activeItem?.ep)
  const activeReaderFallbackMeta = activeReaderShelfEpisode?.meta || activeReaderShelfItem?.meta
  const activeReaderItem = activeItem ? {
    ...activeItem,
    meta: {
      ...activeItem.meta,
      source: activeItem.meta?.source || activeReaderFallbackMeta?.source || null,
      btype: activeItem.meta?.btype || activeReaderFallbackMeta?.btype || null,
    },
  } : null

  async function saveReaderImageToGallery(imageUrl: string, imagePageIndex: number) {
    if (readerImageSavingRef.current) return
    if (!activeReaderItem) {
      show('error', '保存失败：未定位到当前页面')
      return
    }

    readerImageSavingRef.current = true
    const timestamp = new Date().getTime()
    const title = activeReaderItem.book || activeReaderItem.title
    const filename = `${title}_page${imagePageIndex + 1}_${timestamp}.jpg`
      .replace(/[/\\:*?"<>|]/g, '_')

    try {
      const success = await invoke<boolean>('save_image_to_gallery', {
        url: imageUrl,
        filename,
      })
      show(success ? 'ok' : 'error', success ? '图片已保存到相册' : '保存失败')
    } catch (error) {
      console.error('保存图片失败:', error)
      const message = error instanceof Error ? error.message : String(error)
      show('error', `保存失败: ${message}`)
    } finally {
      readerImageSavingRef.current = false
    }
  }

  const readerWorkspaceProps: ReaderWorkspaceProps | null = activeReaderItem ? {
    activeItem: activeReaderItem,
    // PRD R2/R5：翻页模式的页码是**页索引**口径（页脚总页数 = pageList.length，不得用图数推算）；
    // 滚动模式仍是百分比，逐字不变。
    activeProgress: readerMode === 'scroll'
      ? `${Math.round(readerMaxScrollTop > 0 ? clamp((readerScrollTop / readerMaxScrollTop) * 100, 0, 100) : 0)}%`
      : `${readerSpread.currentPage + 1} / ${Math.max(readerSpread.pageTotal, 1)}`,
    pageIndex,
    readerAutoScrolling,
    readerChromeVisible,
    readerFit,
    readerMaxScrollTop,
    readerMode,
    readerPageJumpOpen,
    readerPageFlip,
    readerPages,
    readerScrollRenderNonce,
    readerScrollTop,
    readerSettings,
    readerSettingsOpen,
    // R5/R6：页表 + 布局 + 方向模型的单一来源（rv-conflict 的渲染层只读它，不重复调用 hook）
    readerSpread,
    // R15：中缝间距由档位换算成 px（-12/0/12/24），渲染层只读数值，不做档位语义判断。
    readerGutterOffsetPx: readerGutterOffsetPx(readerSettings.gutterSpacingSteps),
    readerIntervalTimeBounds: readerIntervalTimeBoundsForMode(readerMode),
    readerPageFlipDurationBounds: READER_PAGE_FLIP_DURATION_BOUNDS,
    readerFloatingControlPosition,
    readerToolbarVisible: readerChromeVisible,
    // R16 兜底：常隐模式下进入阅读器/换章时收起顶栏（rv-conflict 的 effect 调用它；
    // 传 false 只清定时器 + 置不可见，不会触发 3s 自动收起逻辑）。
    setReaderToolbarVisible: readerRuntime.setReaderToolbarVisible,
    // R16 交互重置：顶栏容器 capture 阶段上报 → runtime 重设 3s 自动收起窗口
    onReaderChromeInteraction: readerRuntime.noteReaderChromeInteraction,
    // 设置面板的图标互斥组/纯图标播放键去掉了常驻文字，档位说明走全局 toast（RVUX004）。
    showReaderSettingsToast: (text) => show('ok', text),
    readerOrientationNotice,
    scrollReaderRef,
    applyReaderOrientationPolicy: readerRuntime.applyReaderOrientationPolicy,
    // R4 懒探测：渲染层 img onLoad 上报 naturalWidth/Height → runtime 按索引稀疏记录（同索引同类型不重设）
    onReaderImageDimensions: readerRuntime.probeReaderImage,
    // R15/R16：面板滑杆与开关的写入口（缺这两行时面板 onChange 走可选链 = 点了不落值）
    changeReaderGutterSpacingSteps: readerRuntime.changeReaderGutterSpacingSteps,
    changeReaderChromeHideAfterPages: readerRuntime.changeReaderChromeHideAfterPages,
    changeReaderMode: readerRuntime.changeReaderMode,
    // R13：面板两个开关的写入口（值本身由 ReaderWorkspace 从 readerSettings 直接读，不需要平铺字段）
    changeReaderTrimMargins: readerRuntime.changeReaderTrimMargins,
    changeReaderMergeSpread: readerRuntime.changeReaderMergeSpread,
    changeReaderOrientationPolicy: readerRuntime.changeReaderOrientationPolicy,
    changeReaderPageFlipDuration: readerRuntime.changeReaderPageFlipDuration,
    changeReaderPageLayout: readerRuntime.changeReaderPageLayout,
    changeReaderPageOffset: readerRuntime.changeReaderPageOffset,
    changeReaderReadingDirection: readerRuntime.changeReaderReadingDirection,
    changeReaderScrollDragStepPercent: readerRuntime.changeReaderScrollDragStepPercent,
    changeReaderScrollIntervalPixel: readerRuntime.changeReaderScrollIntervalPixel,
    changeReaderScrollIntervalTime: readerRuntime.changeReaderScrollIntervalTime,
    changeReaderToolbarPosition: readerRuntime.changeReaderToolbarPosition,
    handleReaderPageClick: readerRuntime.handleReaderPageClick,
    handleReaderPageTouchEnd: readerRuntime.handleReaderPageTouchEnd,
    handleReaderPageTouchStart: readerRuntime.handleReaderPageTouchStart,
    handleReaderScroll: readerRuntime.handleReaderScroll,
    handleScrollImageLoad: readerRuntime.handleScrollImageLoad,
    jumpReaderFirstPage: readerRuntime.jumpReaderFirstPage,
    jumpReaderLastPage: readerRuntime.jumpReaderLastPage,
    jumpReaderPage: (page) => void readerRuntime.jumpReaderPage(page),
    jumpReaderScrollByDrag: readerRuntime.jumpReaderScrollByDrag,
    markReaderUserScroll: readerRuntime.markReaderUserScroll,
    moveReaderFloatingControl: readerRuntime.moveReaderFloatingControl,
    onBack: () => setView(readerReturnView === 'reader' ? 'library' : readerReturnView),
    openReaderNeighbor: (direction) => void openReaderNeighbor(direction as -1 | 1),
    // R17：章节邻居可用性（渲染层据此置 disabled；判定与 openReaderNeighbor 同源同序）
    hasPrevChapter: readerNeighborAvailability.hasPrevChapter,
    hasNextChapter: readerNeighborAvailability.hasNextChapter,
    readerBookHandle: (handle) => void readerBookHandle(handle),
    saveReaderImageToGallery: (imageUrl, imagePageIndex) => void saveReaderImageToGallery(imageUrl, imagePageIndex),
    scrollReaderToTop: readerRuntime.scrollReaderToTop,
    showReaderChromeControls: readerRuntime.showReaderChromeControls,
    finishReaderFloatingControlDrag: readerRuntime.finishReaderFloatingControlDrag,
    deleteHardMode,
    setReaderFit,
    setReaderPageJumpOpen,
    setReaderSettingsOpen,
    stopReaderAutoScroll: readerRuntime.stopReaderAutoScroll,
    toggleReaderAutoScroll: readerRuntime.toggleReaderAutoScroll,
  } : null

  const microHeaderStatus = useMicroHeaderStatus({
    booksPathLabel,
    booksPathValue,
    busy,
    cachedComplete,
    cachedLength: cached.length,
    cachedPages,
    cgsConnection,
    cgsGateBusy,
    cgsGatePhase,
    cgsHeadGateFlight,
    cgsInactiveMode: acquireWorkspace.cgsInactiveMode,
    cgsModeSwap,
    cgsModeSwapBusy: acquireWorkspace.cgsModeSwapBusy,
    cgsWorkspaceMode,
    comicMode,
    comicModeLabel,
    connection,
    libraryTotal,
    pathConfigured,
    view,
    cgsStatusDotRef,
    cgsStatusHeadRef,
    switchCgsWorkspaceMode,
    webdavConfigured: Boolean(webdavController.prefs.endpoint.trim()),
    webdavLabel: webdavHeaderLabel(webdavController.prefs.endpoint),
    webdavUsageLabel: webdavController.usedBytes ? formatCacheBytes(webdavController.usedBytes) : '—',
  })

  const settingsClickCountRef = useRef(0)
  const settingsClickTimerRef = useRef<number | null>(null)

  function openCustomSettingsFromBackground() {
    if (settingsClickTimerRef.current) {
      window.clearTimeout(settingsClickTimerRef.current)
    }
    
    const nextCount = settingsClickCountRef.current + 1
    
    if (nextCount >= 3) {
      settingsClickCountRef.current = 0
      settingsClickTimerRef.current = null
      setDrawerOpen(false)
      appState.setCustomSettingsModalOpen(true)
    } else {
      settingsClickCountRef.current = nextCount
      const timer = window.setTimeout(() => {
        settingsClickCountRef.current = 0
        settingsClickTimerRef.current = null
      }, 2000)
      settingsClickTimerRef.current = timer
    }
  }

  function handleSkinChange(skinId: string) {
    appState.setSelectedSkin(skinId)
    setSelectedSkinId(skinId)
    show('ok', '皮肤已切换')
  }

  async function handleRestoreSettings() {
    if (!confirm('除已下载的离线缓存书籍以外，其他习惯、输入历史、皮肤资源将进行初始化，是否继续？')) {
      return
    }
    
    restoreCustomSettingsStorage()
    // Skin bytes live in IndexedDB, so the delete must finish before the reload below
    // tears the page down; otherwise the reset silently keeps the cached images.
    const skinCleared = await clearSkinAssetsCache()
    if (!skinCleared) {
      // The offline skin copy could not be deleted. Reloading anyway would report success
      // while the images survive, so stop and let the user retry.
      show('error', '皮肤资源缓存清理失败，请重试')
      return
    }
    
    setBackendUrl(DEFAULT_BACKEND)
    setBackendDraft(DEFAULT_BACKEND)
    setBackendUrlHistory([DEFAULT_BACKEND])
    setRootSecretConfigured(false)
    setRootSecretDraft('')
    appState.setSelectedSkin('default')
    setAuthorAvatarSrc('')
    setDeleteHardMode(false)
    const resetLlmConfig = loadCgsMcpLlmConfig()
    setCgsMcpLlmConfig(resetLlmConfig)
    setCgsMcpLlmDraft(resetLlmConfig)
    setRvAgentPromptHistory([])
    setRvAgentHistoryOpen(false)
    setRvAgentModelHelpOpen(false)
    setRvAgentPreferenceState(loadCgsMcpPreferenceState())
    setRvAgentPreferenceOpen(false)
    saveOfflineReadCleanupConfig(DEFAULT_OFFLINE_READ_CLEANUP_CONFIG)
    setOfflineDelAfterHourDraft(String(DEFAULT_OFFLINE_READ_CLEANUP_CONFIG.delAfterHours))
    
    show('ok', '设置已还原，正在刷新')
    appState.setCustomSettingsModalOpen(false)
    window.location.reload()
  }

  const leftDrawerProps: LeftDrawerProps = {
    open: drawerOpen,
    activeView: view,
    onClose: () => { setDrawerOpen(false) },
    onOpenTab: openDrawerTab,
    libraryView: {
      appAuthor: APP_AUTHOR,
      appVersion,
      authorAvatarSrc,
      settingsBottomGifSrc: appState.skinAssets.settingsBottomGifSrc,
      backendAvailable,
      backendDraft,
      backendInputRef,
      backendScanning,
      backendStatusKnown,
      backendStatusText,
      backendUrlHistory,
      booksPathActive,
      booksPathCurrent,
      comicPathDraft,
      currentLanguageLabel: CURRENT_LANGUAGE_LABEL,
      filesystemBusy,
      filesystemExpandedKeys,
      filesystemTree,
      pathBusy,
      pathConfigured,
      pathStatusText,
      rootSecretConfigured,
      rootSecretDraft,
      rootSecretHelpOpen,
    },
    downloadsView: {
      cacheSummaryHint,
      cacheSummaryText,

      offlineDelAfterHourDraft,
      storageBusy,
    },
    links: {
      changelog: CHANGELOG_URL,
      docs: DOCS_URL,
      faq: FAQ_URL,
      issues: ISSUES_URL,
    },
    actions: {
      changeFilesystemExpandedKeys,
      checkAppUpdate,
      clearCache,
      clearCacheQueue,
      cleanupInvalidCache,
      clearBackendDraft,
      discoverBackend,
      handleBooksPathChange,
      loadFilesystemNode,
      moveBackendCaretToEnd,
      openCustomSettingsFromBackground,
      openExternalLink,
      refreshFilesystem,
      saveOfflineConfig,
      saveBackend,
      saveComicPath,
      saveRootSecret,
      setBackendDraft,
      setOfflineDelAfterHourDraft,
      setRootSecretDraft,
      toggleRootSecretHelp: () => setRootSecretHelpOpen((open) => !open),
    },
    acquireSettings: view === 'acquire' ? createElement(AcquireDrawerSettings, acquireWorkspace.drawerSettingsProps) : null,
    webdavSettings: view === 'webdav' ? createElement(WebdavDrawerSettings, { controller: webdavController }) : null,
    webdavEntryEnabled: WEBDAV_ENTRY_ENABLED,
  }
  const backState: BackOverlayState = {
    customSettingsOpen: customSettingsModalOpen,
    locksOpen: options?.locksModalOpen === true,
    drawerOpen,
    toolMenuOpen,
    toolPanelOpen: Boolean(activeToolPanel),
    opsOpen: Boolean(openOpsId),
    multiCheckOpen: multiCheckMode,
    doujinTagOpen: Boolean(doujinTagPanel),
    subscribeSheetOpen,
    cgsSubmitStatusOpen: cgsSubmitStatusInfoOpen,
    chapterPanelOpen: Boolean(chapterPanelBookKey),
    cgsSearchInfoOpen: Boolean(cgsSearchBookInfo),
    rvAgentHistoryOpen,
    rvAgentPreferenceOpen,
    rvAgentModelHelpOpen,
    rvAgentRepairOpen: Boolean(rvAgentRepair),
    rvAgentExpandedToolOpen: Boolean(rvAgentExpandedToolId),
    readerPageJumpOpen,
    readerSettingsOpen,
    rootSecretHelpOpen,
    nonDefaultView: view !== 'library' && view !== 'reader',
  }
  const backActions: BackOverlayActions = {
    closeCustomSettings: () => setCustomSettingsModalOpen(false),
    closeLocks: () => options?.closeLocksModal?.(),
    closeDrawer: () => setDrawerOpen(false),
    closeToolMenu: () => setToolMenuOpen(false),
    closeToolPanel: () => setActiveToolPanel(null),
    closeOps: () => setOpenOpsId(''),
    exitMultiCheck: () => { setMultiCheckMode(false); setMultiCheckedIds([]) },
    closeDoujinTag: () => setDoujinTagPanel(null),
    closeSubscribeSheet: () => { setSubscribeSheetOpen(false); setSubscriptionError('') },
    closeCgsSubmitStatus: () => setCgsSubmitStatusInfoOpen(false),
    closeChapterPanel: () => setChapterPanelBookKey(''),
    closeCgsSearchInfo: () => setCgsSearchBookInfo(null),
    closeRvAgentHistory: () => setRvAgentHistoryOpen(false),
    closeRvAgentPreference: () => setRvAgentPreferenceOpen(false),
    closeRvAgentModelHelp: () => setRvAgentModelHelpOpen(false),
    closeRvAgentRepair: () => setRvAgentRepair(null),
    closeRvAgentExpandedTool: () => setRvAgentExpandedToolId(null),
    closeReaderPageJump: () => setReaderPageJumpOpen(false),
    closeReaderSettings: () => setReaderSettingsOpen(false),
    closeRootSecretHelp: () => setRootSecretHelpOpen(false),
    goLibrary: () => setView('library'),
    backReaderToReturnView: () => setView(readerReturnView === 'reader' ? 'library' : readerReturnView),
    backDetailToShelf: () => setSelectedBook(null),
  }

  useBackNavigation({
    active: Object.values(backState).some(Boolean) || view === 'reader' || Boolean(selectedBook),
    handleBack: () => handleAppBack(backState, backActions, view, selectedBook),
  })

  return {
    acquireWorkspace,
    customSettingsModalProps: {
      open: customSettingsModalOpen,
      selectedSkin: appState.selectedSkin,
      availableSkins: ['default'],
      onClose: () => setCustomSettingsModalOpen(false),
      onSkinChange: handleSkinChange,
      onRestoreSettings: handleRestoreSettings,
    },
    drawerOpen,
    leftDrawerProps,
    menuImgSrc: appState.skinAssets.menuImgSrc || MENU_LOGO_SRC,
    menuVisiblePercent: appState.skinAssets.menuVisiblePercent,
    menuEffectSrc: appState.skinAssets.menuEffectSrc,
    menuEffectDuration: appState.skinAssets.menuEffectDuration,
    microHeaderStatus,
    readerWorkspaceProps,
    selectedBook,
    setDrawerOpen,
    setLocksState: (_locks: Record<string, boolean>) => {
      // Update settings store or state if needed
    },
    shelfWorkspace,
    toast,
    view,
    webdavWorkspaceProps: {
      onReceived: async () => {
        await refreshCache()
      },
      show,
      onOpenOfflineShelf: () => {
        setDrawerOpen(false)
        shelfModel.openDrawerTab('downloads')
      },
    },
    // One controller instance feeds both the drawer settings card and the browse view, so
    // connecting from the drawer populates the grid without a second round trip.
    webdavController,
  }
}
