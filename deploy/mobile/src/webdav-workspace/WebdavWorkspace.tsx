import {
  ArrowLeft,
  BookOpen,
  Check,
  CloudDownload,
  HardDriveDownload,
  LoaderCircle,
  PlugZap,
  RefreshCw,
  TriangleAlert,
  X,
} from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'

import { Cover, EmptyState } from '../shared/Cover'
import { InputHistoryMenu } from '../shared/NativeDropdownMenu'
import { readProxyHistory, saveProxyHistory } from '../shared/proxyHistory'
import { ConfDrawerSaveButton, useConfDrawerSaveFeedback } from '../shared/confDrawerSaveFeedback'
import {
  forgetWebdavChapter,
  loadWebDavConfig,
  registerWebdavChapter,
  saveWebDavConfig,
  takeLegacyWebDavPassword,
  type WebDavConfigStorage,
} from '../mobileStore'
import {
  cacheSummary,
  chapterToLibraryItem,
  classifyListing,
  describeFailure,
  downloadChapter,
  listChildren,
  loadPassword,
  parseWebDavFailure,
  removeChapter,
  savePassword,
  verifyConnection,
  type DavNode,
  type RemoteChapter,
  type WebDavConfig,
} from './webdavClient'

/** Persistent inline notice: a condition that must stay visible rather than time out. */
type Notice = { tone: 'warn' | 'error'; text: string }

/**
 * Download state for one chapter.
 *
 * Queued and downloading must stay distinguishable: tapping several chapters needs to show
 * which one is actually moving, otherwise the grid looks stalled.
 */
export type TransferState =
  | { phase: 'idle' }
  | { phase: 'queued' }
  | { phase: 'downloading'; done: number; total: number }
  | { phase: 'cached' }
  | { phase: 'failed'; message: string }

/**
 * Connection settings, mounted in the drawer.
 *
 * Split out of the browse view because configuration is not browsing: keeping a four-field
 * form in the content area pushed the grid down on every visit, and the app already has a
 * drawer settings slot for exactly this (see `LeftDrawer`).
 */
export function WebdavDrawerSettings({
  controller,
}: {
  controller: WebdavController
}) {
  const {
    busy,
    connect,
    connectionOk,
    password,
    passwordLoaded,
    endpointDraft,
    history,
    prefs,
    proxy,
    proxyOpen,
    setPassword,
    setProxy,
    setProxyOpen,
    updateDraft,
    updateEndpoint,
    dropRoot,
  } = controller
  const saveFeedback = useConfDrawerSaveFeedback()
  const [proxyHistory, setProxyHistory] = useState(readProxyHistory)
  const endpointInputRef = useRef<HTMLInputElement | null>(null)

  function moveEndpointCaretToEnd() {
    const input = endpointInputRef.current
    if (!input) return
    const end = input.value.length
    window.requestAnimationFrame(() => input.setSelectionRange(end, end))
  }

  return (
    <section className="drawer-card">
      <div className="drawer-card-header">
        <div className="drawer-card-title">
          <CloudDownload size={17} />
          <strong>WebDAV</strong>
          {/* Icon-only, matching the library drawer: a host reachable only through a proxy
              is common for a mirror or a tunnel, and the field is noise otherwise. */}
          <button
            type="button"
            className={`icon-only cgs-conf-header-toggle ${proxy ? 'is-on' : ''}`}
            onClick={() => setProxyOpen(!proxyOpen)}
            aria-label={proxyOpen ? '收起代理设置' : '设置代理'}
            aria-expanded={proxyOpen}
          >
            <PlugZap size={17} />
          </button>
          {/* The form commits as one unit: save the fields, then test the connection with
              what was just saved. That is why this is a single control in the header rather
              than one per row — splitting it would leave the user deciding which of four
              identical buttons is the one that means "done". RVUI005: the shared sequence
              owns the busy/checked/failed icon swap. */}
          <ConfDrawerSaveButton
            className="icon-only cgs-conf-header-save"
            onClick={() => void connect()}
            disabled={!prefs.endpoint.trim() || busy}
            aria-label="保存并检测连接"
            busy={busy || saveFeedback.busy}
            feedback={saveFeedback.feedback}
          />
        </div>
      </div>
      <div className="drawer-card-body">
        {/* One URL field, not a URL plus a separate path: `root` only ever contributed the
            tail of the same URL, and two fields that must be concatenated correctly is two
            ways to get it wrong. The whole address is typed or pasted as one value. */}
        <label className="drawer-config-field cgs-conf-field">
          <div className="cgs-conf-btn-group cgs-conf-prefixed-group cgs-conf-clear-group">
            <button type="button" className="cgs-conf-text-btn" disabled>地址</button>
            <InputHistoryMenu
              ref={endpointInputRef}
              value={endpointDraft}
              aria-label="WebDAV 地址"
              inputMode="url"
              autoComplete="off"
              placeholder="https://host/dav"
              suggestions={history}
              disabled={busy}
              onFocus={moveEndpointCaretToEnd}
              onValueChange={updateEndpoint}
              menuClassName="cgs-conf-input-history-dropdown"
            />
            <button
              type="button"
              className="icon-only cgs-conf-icon-btn accept-clear"
              onClick={dropRoot}
              disabled={!endpointDraft}
              aria-label="清空 WebDAV 地址"
            >
              <X size={16} />
            </button>
          </div>
        </label>

        <label className="drawer-config-field cgs-conf-field">
          <div className="cgs-conf-btn-group cgs-conf-prefixed-group cgs-conf-clear-group">
            <button type="button" className="cgs-conf-text-btn" disabled>账号</button>
            <input
              value={prefs.user}
              aria-label="WebDAV 账号"
              autoComplete="username"
              placeholder="optional"
              disabled={busy}
              onChange={(event) => updateDraft('user', event.target.value)}
            />
            <button
              type="button"
              className="icon-only cgs-conf-icon-btn accept-clear"
              onClick={() => updateDraft('user', '')}
              disabled={!prefs.user}
              aria-label="清空 WebDAV 账号"
            >
              <X size={16} />
            </button>
          </div>
        </label>

        <label className="drawer-config-field cgs-conf-field">
          <div className="cgs-conf-btn-group cgs-conf-prefixed-group cgs-conf-clear-group">
            <button type="button" className="cgs-conf-text-btn" disabled>密码</button>
            <input
              value={password}
              type="password"
              aria-label="WebDAV 密码"
              autoComplete="current-password"
              placeholder={passwordLoaded ? (password ? '' : 'optional') : '读取中…'}
              disabled={busy || !passwordLoaded}
              onChange={(event) => setPassword(event.target.value)}
            />
            <button
              type="button"
              className="icon-only cgs-conf-icon-btn accept-clear"
              onClick={() => setPassword('')}
              disabled={!password}
              aria-label="清空 WebDAV 密码"
            >
              <X size={16} />
            </button>
          </div>
        </label>

        {/* Revealed by the header's plug toggle. A host reachable only through a proxy is
            common for a mirror or a tunnel, and the row is noise for everyone else. */}
        {proxyOpen && (
          <label className="drawer-config-field cgs-conf-field">
            <div className="cgs-conf-btn-group cgs-conf-prefixed-group cgs-conf-clear-group">
              <button type="button" className="cgs-conf-text-btn" disabled>代理</button>
              <InputHistoryMenu
                value={proxy}
                aria-label="WebDAV 代理"
                autoComplete="off"
                placeholder="127.0.0.1:7890"
                suggestions={proxyHistory}
                disabled={busy}
                onValueChange={(value) => {
                  setProxy(value)
                  setProxyHistory((current) => saveProxyHistory(value, current))
                }}
                menuClassName="cgs-conf-input-history-dropdown"
              />
              <button
                type="button"
                className="icon-only cgs-conf-icon-btn accept-clear"
                onClick={() => setProxy('')}
                disabled={!proxy}
                aria-label="清空 WebDAV 代理"
              >
                <X size={16} />
              </button>
            </div>
          </label>
        )}
      </div>

    </section>
  )
}

export type WebdavWorkspaceProps = {
  /** Refresh the offline shelf so newly downloaded chapters appear there. */
  onReceived: () => Promise<void> | void
  /**
   * Report transient outcomes through the app-level toast.
   *
   * Every other workspace surfaces success and failure this way; a second inline status
   * channel would compete with it for the same information (RVUX002).
   */
  show: (tone: 'ok' | 'warn' | 'error', text: string) => void
  /**
   * Leave the WebDAV pane for the offline shelf.
   *
   * A download is only half the job — the reader lives on the shelf — so the pane needs a
   * direct route there instead of making the user reopen the drawer and find the tab.
   */
  onOpenOfflineShelf: () => void
}

/** Controller shared between the drawer settings card and the browse view. */
export function useWebdavController({ onReceived, show, onOpenOfflineShelf }: WebdavWorkspaceProps) {
  const [connectionOk, setConnectionOk] = useState(false)
  const [urlHistory, setUrlHistory] = useState(readWebDavUrlHistory)
  const [prefs, setPrefs] = useState<WebDavConfigStorage>(loadWebDavConfig)
  const [endpointDraft, setEndpointDraft] = useState(() => loadWebDavEndpointDraft())
  const [password, setPassword] = useState('')
  const [passwordLoaded, setPasswordLoaded] = useState(false)
  const [proxy, setProxy] = useState(() => loadWebDavProxy())
  const [proxyOpen, setProxyOpen] = useState(() => Boolean(loadWebDavProxy()))
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState<Notice | null>(null)
  const [transfers, setTransfers] = useState<Record<string, TransferState>>({})
  const [usedBytes, setUsedBytes] = useState<number | null>(null)
  const [pathStack, setPathStack] = useState<string[]>([''])
  const [nodes, setNodes] = useState<DavNode[]>([])
  const currentPath = pathStack[pathStack.length - 1]

  const config: WebDavConfig = useMemo(
    () => ({ endpoint: prefs.endpoint, user: prefs.user, password, proxy }),
    [prefs, password, proxy],
  )

  // One-time migration: a password written by an older build lived in localStorage. Move it
  // into the platform secret store, then rewrite the preferences so the plaintext copy is
  // gone. `loadWebDavConfig` already refuses to return it.
  useEffect(() => {
    let cancelled = false
    void (async () => {
      try {
        const stored = await loadPassword()
        if (stored) {
          if (!cancelled) {
            setPassword(stored)
            setPasswordLoaded(true)
          }
          return
        }
        const legacy = takeLegacyWebDavPassword()
        if (legacy) {
          await savePassword(legacy)
          if (!cancelled) setPassword(legacy)
        }
        saveWebDavConfig(loadWebDavConfig())
        if (!cancelled) setPasswordLoaded(true)
      } catch {
        if (!cancelled) setPasswordLoaded(true)
      }
    })()
    return () => {
      cancelled = true
    }
  }, [])

  const refreshUsage = useCallback(async () => {
    try {
      setUsedBytes(await cacheSummary())
    } catch {
      setUsedBytes(null)
    }
  }, [])

  useEffect(() => {
    void refreshUsage()
  }, [refreshUsage])

  function updateDraft(key: keyof WebDavConfigStorage, value: string) {
    setPrefs((current) => ({ ...current, [key]: value }))
  }

  /** The URL field is the only address input; the parts derive from what is typed. */
  function updateEndpoint(value: string) {
    setEndpointDraft(value)
    setPrefs((current) => ({ ...current, endpoint: splitEndpoint(value).endpoint }))
  }

  function dropRoot() {
    // Nothing to clear on its own any more; clearing the field means clearing the address.
    updateEndpoint('')
  }

  async function persist(): Promise<WebDavConfig> {
    const nextPrefs = saveWebDavConfig(prefs)
    setPrefs(nextPrefs)
    await savePassword(password)
    saveWebDavProxy(proxy)
    return { ...nextPrefs, password, proxy }
  }

  const loadPath = useCallback(async (path: string, activeConfig: WebDavConfig) => {
    setBusy(true)
    try {
      const children = await listChildren(activeConfig, path)
      setNodes(children)
      setNotice(null)
    } catch (error) {
      setNodes([])
      // Inline rather than a toast: an unreachable directory is a persistent state of this
      // pane, not a one-off outcome that should fade after a couple of seconds.
      setNotice({ tone: 'error', text: describeFailure(parseWebDavFailure(error)) })
    } finally {
      setBusy(false)
    }
  }, [])

  async function connect() {
    if (busy) return
    setBusy(true)
    try {
      const next = await persist()
      const root = await verifyConnection(next)
      setConnectionOk(true)
      setUrlHistory((current) => pushWebDavUrlHistory(endpointDraft, current))
      setPathStack([''])
      await loadPath('', next)
      show('ok', `已连接 ${root.name || '根目录'}`)
    } catch (error) {
      // The badge beside the field is what carries this state; the toast only spells it out.
      setConnectionOk(false)
      show('error', describeFailure(parseWebDavFailure(error)))
    } finally {
      setBusy(false)
    }
  }

  async function openBook(bookPath: string) {
    if (busy) return
    setPathStack((current) => [...current, bookPath])
    await loadPath(bookPath, config)
  }

  async function back() {
    if (pathStack.length <= 1 || busy) return
    const next = pathStack.slice(0, -1)
    setPathStack(next)
    await loadPath(next[next.length - 1], config)
  }

  async function download(chapter: RemoteChapter) {
    const key = chapter.path
    setTransfers((current) => ({ ...current, [key]: { phase: 'queued' } }))
    try {
      const next = await persist()
      const book = bookTitleFromPath(chapter.parentPath)
      const { summary, paths } = await downloadChapter(next, book, chapter, (event) => {
        setTransfers((current) => {
          if (event.type === 'started') {
            return { ...current, [key]: { phase: 'downloading', done: 0, total: event.total } }
          }
          if (event.type === 'page') {
            return { ...current, [key]: { phase: 'downloading', done: event.done, total: event.total } }
          }
          return current
        })
      })

      if (summary.failed.length > 0) {
        setTransfers((current) => ({
          ...current,
          [key]: { phase: 'failed', message: `${summary.failed.length} 页没下完` },
        }))
        show('warn', `${chapter.title}：${summary.failed.length} 页失败，可再次点击重拉`)
        return
      }

      const item = chapterToLibraryItem(next, book, chapter)
      await registerWebdavChapter({
        id: item.id,
        book: item.book,
        ep: item.ep,
        title: item.title,
        meta: item.meta,
        pageCount: summary.downloaded + summary.skipped,
        fromCbz: !chapter.isDir,
        signature: `${paths.rootId}|${summary.downloaded + summary.skipped}`,
      })

      setTransfers((current) => ({ ...current, [key]: { phase: 'cached' } }))
      await onReceived()
      await refreshUsage()
    } catch (error) {
      const message = describeFailure(parseWebDavFailure(error))
      setTransfers((current) => ({ ...current, [key]: { phase: 'failed', message } }))
      show('error', message)
    }
  }

  async function remove(chapter: RemoteChapter) {
    try {
      const book = bookTitleFromPath(chapter.parentPath)
      await removeChapter(config, book, chapter.title)
      await forgetWebdavChapter(chapterToLibraryItem(config, book, chapter).id)
      setTransfers((current) => ({ ...current, [chapter.path]: { phase: 'idle' } }))
      await onReceived()
      await refreshUsage()
    } catch (error) {
      show('error', describeFailure(parseWebDavFailure(error)))
    }
  }

  return {
    back,
    busy,
    config,
    connect,
    connectionOk,
    currentPath,
    download,
    dropRoot,
    endpointDraft,
    history: urlHistory,
    nodes,
    notice,
    onOpenOfflineShelf,
    openBook,
    password,
    passwordLoaded,
    pathStack,
    prefs,
    proxy,
    proxyOpen,
    remove,
    setPassword,
    setProxy,
    setProxyOpen,
    transfers,
    updateEndpoint,
    updateDraft,
    usedBytes,
  }
}

export type WebdavController = ReturnType<typeof useWebdavController>

/**
 * Browse view: the remote tree as a card grid.
 *
 * Cards rather than one row per chapter. A chapter has no cover of its own, so the same
 * `.cover` shell carries its state glyph, and the title gets a `.tile-copy` block it can
 * wrap inside. The previous single-line row truncated long names with no way to read them,
 * which the ui-ux-pro-max "Truncation" rule calls out ("truncate with ellipsis and expand
 * option").
 */
export function WebdavWorkspace({ controller }: { controller: WebdavController }) {
  const { back, busy, currentPath, download, nodes, notice, onOpenOfflineShelf, openBook, pathStack, prefs, remove, transfers } =
    controller
  const configured = Boolean(prefs.endpoint.trim())

  // The remote tree has no fixed depth. Its contents, not pathStack.length, decide whether
  // this level drills down, downloads a loose-page chapter, or downloads `.cbz` archives.
  const listing = useMemo(() => classifyListing(nodes, currentPath), [nodes, currentPath])
  // A browse level can hold BOTH navigable directories and sibling `.cbz` files
  // (e.g. `_CGS测试…/第1话/` + `第2话.cbz`). Render them in ONE grid: dirs drill via
  // openBook(), archives download via download(). No depth-based branch may pick one.
  const booksToRender = listing.kind === 'browse' ? listing.books : []
  const downloadableChapters =
    listing.kind === 'browse' || listing.kind === 'chapters'
      ? listing.chapters
      : listing.kind === 'pageDir'
        ? [listing.chapter]
        : []
  const bookTitle = bookTitleFromPath(currentPath)
  const hasListing = nodes.length > 0
  const atRoot = pathStack.length <= 1
  const cachedCount = downloadableChapters.filter(
    (chapter) => transfers[chapter.path]?.phase === 'cached',
  ).length

  // A cached or failed card is still tappable, but tapping it must do the obvious next
  // thing: go read the downloaded chapter, or retry the failed one. Only queued and
  // actively downloading cards are inert.
  function activateChapter(chapter: RemoteChapter, state: TransferState) {
    if (state.phase === 'downloading' || state.phase === 'queued') return
    if (state.phase === 'cached') {
      onOpenOfflineShelf()
      return
    }
    void download(chapter)
  }

  return (
    <div className="acquire-content">
      {!atRoot && (
        // Same back affordance the detail workspace uses, instead of a new control shape
        // slipped into `.section-bar`, which only ever holds a heading in this app.
        <div className="detail-toolbar-row btn-group" aria-label="返回上一级">
          <button
            className="detail-toolbar-button tone-info"
            type="button"
            onClick={() => void back()}
            aria-label="返回上一级"
          >
            <ArrowLeft size={17} />
          </button>
        </div>
      )}

      <div className="section-bar">
        <div>
          <h2>{atRoot ? 'WebDAV' : bookTitle || '章节'}</h2>
        </div>
        {/* A download is only useful once the reader can reach it. Keep the offline shelf one
            tap away at every level of the remote tree, including a bare page directory. The
            drawer tab is easy to miss after a download finishes. */}
        <button
          type="button"
          className="webdav-shelf-entry"
          onClick={onOpenOfflineShelf}
          aria-label="打开离线书架"
        >
          <BookOpen size={15} />
          <span>离线书架</span>
        </button>
      </div>

      {notice && (
        <p className={`webdav-notice ${notice.tone}`} role="status">
          <TriangleAlert size={14} />
          <span>{notice.text}</span>
        </p>
      )}

      {busy && (
        <>
          {/* Skeleton cards shaped like the real grid: a bare "正在读取目录…" line over a
              blank pane reads as broken rather than busy, and PROPFIND on a large remote
              directory can take long enough to see it. */}
          <span className="drawer-link-note" role="status">正在读取目录…</span>
          <div className="shelf-grid webdav-skeleton-grid" aria-hidden="true">
            {Array.from({ length: 6 }, (_, index) => (
              <article className="book-tile webdav-skeleton-tile" key={index}>
                <div className="cover webdav-skeleton-cover" />
                <div className="tile-copy">
                  <span className="webdav-skeleton-line" style={{ width: '72%' }} />
                  <span className="webdav-skeleton-line" style={{ width: '46%' }} />
                </div>
              </article>
            ))}
          </div>
        </>
      )}

      {!busy && listing.kind === 'pageDir' && (
        <div className="webdav-notice webdav-page-dir-hint" role="status">
          <CloudDownload size={14} />
          <span>当前目录是这一话的页面，点下方卡片下载后到离线书架阅读。</span>
          <button type="button" className="webdav-shelf-entry-inline" onClick={onOpenOfflineShelf}>
            离线书架
          </button>
        </div>
      )}

      {!busy && !hasListing && !notice && (
        <EmptyState
          icon={<CloudDownload size={26} />}
          // The way in is the app menu strip, which is easy to miss; name the gesture rather
          // than the abstract "menu", and do not say "open the left menu" to someone who just
          // came from it.
          title={configured ? '点左上角菜单条可重新连接' : '先配置 WebDAV 服务器'}
          action={
            <span className="drawer-link-note">
              {configured ? prefs.endpoint : '左上角菜单条 → 接收 → 填写地址与账号'}
            </span>
          }
        />
      )}

      {!busy && cachedCount > 0 && (
        <button
          type="button"
          className="webdav-cached-banner"
          onClick={onOpenOfflineShelf}
        >
          <Check size={15} />
          <span>{cachedCount} 话已下载 · 去离线书架阅读</span>
          <BookOpen size={15} />
        </button>
      )}

      {!busy && (booksToRender.length > 0 || downloadableChapters.length > 0) && (
        <div className="shelf-grid">
          {booksToRender.map((book) => (
            <article key={book.path} className="book-tile">
              <div className="poster-card">
                <button
                  type="button"
                  className="cover-button"
                  onClick={() => void openBook(book.path)}
                  aria-label={`打开 ${book.title}`}
                >
                  <Cover src="" title={book.title} badge={null} />
                </button>
              </div>
              <div className="tile-copy">
                <button className="link-title" onClick={() => void openBook(book.path)}>
                  <span>{book.title}</span>
                </button>
              </div>
            </article>
          ))}
          {downloadableChapters.map((chapter) => {
            const state = transfers[chapter.path] ?? { phase: 'idle' as const }
            const inFlight = state.phase === 'downloading' || state.phase === 'queued'
            const progress =
              state.phase === 'downloading' && state.total > 0
                ? Math.round((state.done / state.total) * 100)
                : null
            const coverAction =
              state.phase === 'failed'
                ? `重试下载 ${chapter.title}`
                : state.phase === 'cached'
                  ? `在离线书架阅读 ${chapter.title}`
                  : `下载 ${chapter.title}`
            return (
              <article
                key={chapter.path}
                className={`book-tile${state.phase === 'cached' ? ' is-cached' : ''}${state.phase === 'failed' ? ' is-failed' : ''}${inFlight ? ' is-busy' : ''}`}
                aria-busy={inFlight || undefined}
              >
                <div className="poster-card">
                  <button
                    type="button"
                    className="cover-button"
                    onClick={() => activateChapter(chapter, state)}
                    disabled={inFlight}
                    aria-label={coverAction}
                  >
                    <div className="cover">
                      <ChapterStateIcon state={state} />
                      {/* The count also lives in the state tag under the title; the bar is the
                          at-a-glance version on the card itself, where the eye rests while
                          tapping. Only for a moving download — a queued chapter has no
                          denominator yet and would show an empty bar. */}
                      {progress !== null && (
                        <div
                          className="webdav-cover-progress"
                          role="progressbar"
                          aria-label={`${chapter.title} 下载进度 ${progress}%`}
                          aria-valuenow={progress}
                          aria-valuemin={0}
                          aria-valuemax={100}
                        >
                          <div style={{ width: `${progress}%` }} />
                        </div>
                      )}
                    </div>
                  </button>
                  {state.phase === 'cached' && (
                    <button
                      type="button"
                      className="webdav-remove"
                      onClick={() => void remove(chapter)}
                      aria-label={`删除 ${chapter.title} 的本地副本`}
                    >
                      <HardDriveDownload size={15} />
                    </button>
                  )}
                </div>
                <div className="tile-copy">
                  <button
                    className="link-title"
                    onClick={() => activateChapter(chapter, state)}
                    disabled={inFlight}
                    title={chapter.title}
                  >
                    <span>{chapter.title}</span>
                  </button>
                  {/* `state.message` is exactly `describeFailure(parseWebDavFailure(error))`
                      from the controller. There is deliberately no second mapping here: the
                      CBZ magic failure, 403 and network errors all arrive as the one string
                      `webdavClient.ts` owns, so the UI cannot drift from the backend kind. */}
                  <span
                    className={`webdav-state-tag${state.phase === 'failed' ? ' is-error' : ''}`}
                    role={state.phase === 'failed' ? 'alert' : undefined}
                    title={state.phase === 'failed' ? state.message : undefined}
                  >
                    {chapterStateLabel(state, chapter)}
                  </span>
                  {state.phase === 'failed' && (
                    <button
                      type="button"
                      className="webdav-card-action webdav-retry"
                      onClick={() => void download(chapter)}
                      aria-label={`重试下载 ${chapter.title}`}
                    >
                      <RefreshCw size={14} />
                      <span>重试</span>
                    </button>
                  )}
                  {state.phase === 'cached' && (
                    <button
                      type="button"
                      className="webdav-card-action webdav-read"
                      onClick={onOpenOfflineShelf}
                      aria-label={`在离线书架阅读 ${chapter.title}`}
                    >
                      <BookOpen size={14} />
                      <span>去阅读</span>
                    </button>
                  )}
                </div>
              </article>
            )
          })}
        </div>
      )}

      {!busy && listing.kind === 'empty' && hasListing && !notice && (
        <EmptyState
          icon={<CloudDownload size={26} />}
          title="这个目录里没有章节"
          action={<span className="drawer-link-note">返回上一级，换一本书或一个目录看看</span>}
        />
      )}
    </div>
  )
}

function ChapterStateIcon({ state }: { state: TransferState }) {
  switch (state.phase) {
    // Mihon separates waiting from moving: a queued chapter reads as a paused outline
    // glyph at reduced opacity, only an active download spins. With one spinner for
    // both, tapping several chapters made the whole grid look like it was stalled.
    case 'queued':
      return <CloudDownload className="webdav-state-queued" size={30} />
    case 'downloading':
      return <LoaderCircle className="spin" size={30} />
    case 'cached':
      return <Check size={30} />
    case 'failed':
      return <TriangleAlert size={30} />
    default:
      return <CloudDownload size={30} />
  }
}

function chapterStateLabel(state: TransferState, chapter: RemoteChapter): string {
  switch (state.phase) {
    case 'queued':
      return '排队中'
    case 'downloading':
      return state.total > 0 ? `${state.done}/${state.total} 页` : '正在下载'
    case 'cached':
      return '已下载'
    case 'failed':
      return state.message
    default:
      return chapter.isDir ? '未下载' : `压缩包 ${chapter.size ? formatBytes(chapter.size) : ''}`.trim()
  }
}

function formatBytes(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${bytes} B`
}

/**
 * Proxy preference, kept out of `WebDavConfigStorage`.
 *
 * `saveWebDavConfig` trims and normalizes the connection fields; the proxy has its own
 * widest-shape rule (`normalizeProxyUrl`) and its own storage key, so folding it in would
 * make one function responsible for two different normalizations.
 */
const WEBDAV_PROXY_KEY = 'rv_mobile_webdav_proxy'

export function loadWebDavProxy(): string {
  if (typeof localStorage === 'undefined') return ''
  return localStorage.getItem(WEBDAV_PROXY_KEY) ?? ''
}

export function saveWebDavProxy(proxy: string): void {
  if (typeof localStorage === 'undefined') return
  const trimmed = proxy.trim()
  if (trimmed) localStorage.setItem(WEBDAV_PROXY_KEY, trimmed)
  else localStorage.removeItem(WEBDAV_PROXY_KEY)
}

/** Recently used server addresses, offered back through the URL field's history menu. */
const WEBDAV_URL_HISTORY_KEY = 'rv_mobile_webdav_url_history'

export function readWebDavUrlHistory(): string[] {
  if (typeof localStorage === 'undefined') return []
  try {
    const raw = localStorage.getItem(WEBDAV_URL_HISTORY_KEY)
    if (!raw) return []
    const parsed = JSON.parse(raw)
    return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === 'string').slice(0, 8) : []
  } catch {
    return []
  }
}

export function pushWebDavUrlHistory(value: string, current: string[]): string[] {
  const trimmed = value.trim()
  if (!trimmed) return current
  const next = [trimmed, ...current.filter((v) => v !== trimmed)].slice(0, 8)
  if (typeof localStorage !== 'undefined') {
    try {
      localStorage.setItem(WEBDAV_URL_HISTORY_KEY, JSON.stringify(next))
    } catch {
      // Storage may be unavailable in private mode; the field still works.
    }
  }
  return next
}

/**
 * The address field holds the whole URL; nothing is derived from a second field.
 *
 * `root` used to be its own input even though it only ever supplied the tail of the same
 * URL. One value the user types or pastes cannot disagree with itself, which two fields
 * concatenated by convention always can.
 */
export function splitEndpoint(url: string): { endpoint: string } {
  const trimmed = url.trim()
  if (!trimmed) return { endpoint: '' }
  // The full address is the endpoint; requests append to it, so there is no prefix to
  // guess and no second field to keep in sync.
  return { endpoint: trimmed.replace(/\/+$/, '') }
}

function loadWebDavEndpointDraft(): string {
  return loadWebDavConfig().endpoint
}

/** Book name from a chapter's parent path; the last segment is the book. */
function bookTitleFromPath(parentPath: string): string {
  const segments = parentPath.split('/').filter(Boolean)
  return segments[segments.length - 1] ?? ''
}