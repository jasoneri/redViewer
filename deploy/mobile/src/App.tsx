import type { CSSProperties, ReactNode } from 'react'
import { useEffect, useRef, useState } from 'react'
import { LeftDrawer } from './app-shell/LeftDrawer'
import { LocksModal } from './app-shell/LocksModal'
import { CustomSettingsModal } from './app-shell/CustomSettingsModal'
import { useAppState } from './app-shell/useAppState'
import { useMobileAppModel, type ToastTone } from './app-shell/useMobileAppModel'
import { useDraggableRail } from './app-shell/useDraggableRail'
import { MENU_LOGO_SRC } from './app-shell/appMeta'
import { toastStyleVars, getSkinToastIconSrc, getToastFallbackIconSrc } from './app-shell/skinToast'
import { AcquireWorkspace } from './acquire-workspace/AcquireWorkspace'
import { DetailWorkspace } from './detail-workspace/DetailWorkspace'
import { LibraryWorkspace } from './library-workspace/LibraryWorkspace'
import { appLog, viewportSnapshot } from './app-shell/appLog'
import {
  resolveReaderWindowPlatform,
  setReaderStatusBarHidden,
  shouldHideStatusBar,
} from './reader-workspace/readerWindow'
import { ReaderWorkspace } from './reader-workspace/ReaderWorkspace'
import { WebdavWorkspace } from './webdav-workspace/WebdavWorkspace'
import type { SkinAssets } from './app-shell/appMeta'

function MicroHeader({
  drawerOpen,
  onOpenDrawer,
  menuImgSrc,
  menuVisiblePercent,
  menuEffectSrc,
  menuEffectDuration = 1000,
  head,
  rail,
}: {
  drawerOpen: boolean
  onOpenDrawer: () => void
  menuImgSrc: string
  menuVisiblePercent: number
  menuEffectSrc?: string
  menuEffectDuration?: number
  head?: ReactNode
  rail?: ReactNode
}) {
  const [showEffect, setShowEffect] = useState(false)
  const pendingOpenTimerRef = useRef<number | null>(null)
  const menuStyle = { '--menu-visible-ratio': menuVisiblePercent / 100 } as CSSProperties
  // RVUX005：纵向拖动 + 位置记忆；拖动与点击由 hook 用 ref 区分，避免手势误触。
  const { topOffset, isDragging, onPointerDown: onStripPointerDown, consumeClickIfDragged } = useDraggableRail()
  const menuStripStyle = {
    ...menuStyle,
    '--menu-strip-top-offset': `${topOffset}px`,
  } as CSSProperties

  useEffect(() => {
    return () => {
      if (pendingOpenTimerRef.current !== null) window.clearTimeout(pendingOpenTimerRef.current)
    }
  }, [])

  useEffect(() => {
    if (!drawerOpen) return
    if (pendingOpenTimerRef.current !== null) {
      window.clearTimeout(pendingOpenTimerRef.current)
      pendingOpenTimerRef.current = null
    }
    setShowEffect(false)
  }, [drawerOpen])

  const triggerOpenDrawer = () => {
    if (drawerOpen) return
    if (pendingOpenTimerRef.current !== null) {
      window.clearTimeout(pendingOpenTimerRef.current)
      pendingOpenTimerRef.current = null
    }
    if (menuEffectSrc) {
      setShowEffect(true)
      pendingOpenTimerRef.current = window.setTimeout(() => {
        pendingOpenTimerRef.current = null
        setShowEffect(false)
        onOpenDrawer()
      }, menuEffectDuration)
    } else {
      onOpenDrawer()
    }
  }

  const handleMenuClick = () => {
    // 单击一律开抽屉；只有拖动手势产生的 click 会被 hook 吞掉。
    if (drawerOpen || consumeClickIfDragged()) return
    triggerOpenDrawer()
  }

  return (
    <>
      <button
        className={`micro-menu-strip ${showEffect ? 'effect-active' : ''}${isDragging ? ' is-dragging' : ''}`}
        style={menuStripStyle}
        onPointerDown={onStripPointerDown}
        onClick={handleMenuClick}
        aria-hidden={drawerOpen}
        aria-label="打开菜单"
        tabIndex={drawerOpen ? -1 : 0}
      >
        {/* 禁原生图片拖拽：否则 pointermove 会被浏览器 pointercancel 打断，纵拖失效。 */}
        <img className="menu-img" src={menuImgSrc} alt="" draggable={false} />
        {menuEffectSrc && showEffect && (
          <img className="menu-effect" src={menuEffectSrc} alt="" draggable={false} />
        )}
      </button>
      <header className="micro-header">
        <div className="micro-status-head">
          {head}
        </div>
        <div className="micro-status-rail">
          {rail}
        </div>
      </header>
    </>
  )
}

function ToastViewport({ 
  toast, 
  skinAssets 
}: { 
  toast: { tone: ToastTone; text: string } | null
  skinAssets: SkinAssets
}) {
  if (!toast) return null

  const iconSrc = getSkinToastIconSrc(toast.tone, skinAssets) || getToastFallbackIconSrc(toast.tone)
  const styleVars = toastStyleVars(toast.text)

  return (
    <div 
      className={`toast ${toast.tone}`} 
      role="status"
      style={styleVars}
    >
      {iconSrc && (
        <img 
          className="toast-icon" 
          src={iconSrc} 
          alt="" 
          aria-hidden="true"
        />
      )}
      <span className="toast-text">{toast.text}</span>
    </div>
  )
}

export function App() {
  const appState = useAppState()
  const [locksModalOpen, setLocksModalOpen] = useState(false)
  const {
    acquireWorkspace,
    customSettingsModalProps,
    drawerOpen,
    leftDrawerProps,
    menuImgSrc,
    menuVisiblePercent,
    menuEffectSrc,
    menuEffectDuration,
    microHeaderStatus,
    readerWorkspaceProps,
    selectedBook,
    setDrawerOpen,
    setLocksState,
    shelfWorkspace,
    toast,
    view,
    webdavWorkspaceProps,
    webdavController,
  } = useMobileAppModel(appState, {
    onRootSecretSaved: () => {
      setDrawerOpen(false)
      setLocksModalOpen(true)
    },
    locksModalOpen,
    closeLocksModal: () => setLocksModalOpen(false),
  })

  // 视图切换是闪退时间轴的骨架：detail → reader 这一步必须能从日志里对上。
  // 依赖只取标量，选中书的 null↔对象切换不会因此每次重渲染都写一条。
  useEffect(() => {
    appLog.breadcrumb('view-change', {
      view,
      book: selectedBook?.book ?? null,
      ep: selectedBook?.ep ?? null,
    })
  }, [view, selectedBook?.book, selectedBook?.ep])

  // RVLAY006（应用级）：Android 上隐藏系统状态栏 —— library / detail / reader 一视同仁。
  // 之前只有阅读器横屏隐藏，结果书架与详情仍被状态栏压掉一条，且没法靠滚动绕过。
  // 只有原生确认成功才会写 html[data-immersive="1"]，CSS 才敢收掉顶部安全区。
  useEffect(() => {
    const platform = resolveReaderWindowPlatform(
      navigator.userAgent,
      '__TAURI_INTERNALS__' in window,
    )
    if (!shouldHideStatusBar(platform)) return
    let disposed = false
    const sync = (reason: string, force = false) => {
      void setReaderStatusBarHidden(true, force).then((ok) => {
        if (disposed) return
        // 系统栏显隐是异步生效的，隔两帧再取视口快照。
        window.setTimeout(() => {
          if (!disposed) appLog.info(`[system-bars] ${reason}`, viewportSnapshot())
        }, 180)
        if (!ok) appLog.warn('[system-bars] 状态栏隐藏未生效，保留安全区')
      })
    }
    sync('app-mount')
    // 切后台回来系统会把状态栏放出来；旋转由原生 onConfigurationChanged 重放（见 ReaderWindow）。
    const handleVisibility = () => {
      if (!document.hidden) sync('visibility-return', true)
    }
    document.addEventListener('visibilitychange', handleVisibility)
    return () => {
      disposed = true
      document.removeEventListener('visibilitychange', handleVisibility)
    }
  }, [])

  return (
    <div className={`shell view-${view} ${selectedBook ? 'detail-open' : ''} ${drawerOpen ? 'drawer-open' : ''}`}>
      {view !== 'reader' && (
        <>
          <MicroHeader
            drawerOpen={drawerOpen}
            onOpenDrawer={() => setDrawerOpen(true)}
            menuImgSrc={menuImgSrc || MENU_LOGO_SRC}
            menuVisiblePercent={menuVisiblePercent}
            menuEffectSrc={menuEffectSrc}
            menuEffectDuration={menuEffectDuration}
            head={microHeaderStatus.head}
            rail={microHeaderStatus.rail}
          />

          <LeftDrawer {...leftDrawerProps} />
          
          <LocksModal
            open={locksModalOpen}
            onClose={() => setLocksModalOpen(false)}
            onLocksUpdate={setLocksState}
            backendUrl={appState.backendUrl}
          />

          <CustomSettingsModal {...customSettingsModalProps} />
        </>
      )}

      <main className="app-main">
        {(view === 'library' || view === 'downloads') && !selectedBook && (
          <LibraryWorkspace {...shelfWorkspace.libraryWorkspaceProps} />
        )}

        {(view === 'library' || view === 'downloads') && shelfWorkspace.detailWorkspaceProps && <DetailWorkspace {...shelfWorkspace.detailWorkspaceProps} />}

        {view === 'reader' && readerWorkspaceProps && <ReaderWorkspace {...readerWorkspaceProps} />}

        {view === 'acquire' && <AcquireWorkspace {...acquireWorkspace.workspaceProps} />}

        {view === 'webdav' && <WebdavWorkspace controller={webdavController} />}
      </main>

      <ToastViewport toast={toast} skinAssets={appState.skinAssets} />
    </div>
  )
}
