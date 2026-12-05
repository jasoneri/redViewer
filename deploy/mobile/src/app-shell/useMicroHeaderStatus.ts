import { Activity, Bot, Check, CloudDownload, Download, FolderOpen, Grid2X2, HardDrive, LoaderCircle, PlugZap, WifiOff } from 'lucide-react'
import { createElement, Fragment, useEffect, useState, type CSSProperties, type RefObject } from 'react'
import { CustomIcon } from '../icons/CustomIcon'
import type { ConnectionState } from '../mobileStore'
import type { CgsConnectionState, CgsGateFlight, CgsGatePhase, CgsModeSwap, CgsWorkspaceMode } from '../acquire-workspace/acquireTypes'

type View = 'library' | 'downloads' | 'reader' | 'acquire' | 'webdav'
type StatusTone = 'ok' | 'warn' | 'error' | 'neutral'

type MicroHeaderStatusDeps = {
  booksPathLabel: string
  booksPathValue: string
  busy: string
  cachedComplete: number
  cachedLength: number
  cachedPages: number
  cgsConnection: CgsConnectionState
  cgsGateBusy: boolean
  cgsGatePhase: CgsGatePhase
  cgsHeadGateFlight: CgsGateFlight | null
  cgsInactiveMode: CgsWorkspaceMode | null
  cgsModeSwap: CgsModeSwap | null
  cgsModeSwapBusy: boolean
  cgsWorkspaceMode: CgsWorkspaceMode | null
  comicMode: 'doujin' | 'manga'
  comicModeLabel: string
  connection: ConnectionState
  libraryTotal: number
  pathConfigured: boolean
  view: View
  /** Whether a WebDAV server has been configured, for the 接收 status rail. */
  webdavConfigured: boolean
  /** Short label of the configured WebDAV server (host or name). */
  webdavLabel: string
  /** Bytes currently held by the WebDAV cache, already formatted. */
  webdavUsageLabel: string
  cgsStatusDotRef: RefObject<HTMLSpanElement | null>
  cgsStatusHeadRef: RefObject<HTMLButtonElement | null>
  switchCgsWorkspaceMode: (mode: CgsWorkspaceMode) => void
}

function connectionTone(connection: ConnectionState): StatusTone {
  if (connection === 'online') return 'ok'
  if (connection === 'backend_unreachable') return 'error'
  if (connection === 'offline_cache_only') return 'warn'
  return 'neutral'
}

export function useMicroHeaderStatus(deps: MicroHeaderStatusDeps) {
  // RVUX005: micro-header 右侧 HH:MM + 横向四格电池。
  // 时钟按分钟提交（30s 轮询不会造成无意义重渲染）；电量不可用时保留同一组结构并显示
  // 四格全暗，避免状态栏宽度跳动；颜色只表达电量档位，充电状态只写进 aria-label。
  const [clockLabel, setClockLabel] = useState<string>(() => formatClock(new Date()))
  const [battery, setBattery] = useState<{ level: number; charging: boolean } | null>(null)
  const [batterySupported, setBatterySupported] = useState<boolean>(
    typeof navigator !== 'undefined' && typeof navigator.getBattery === 'function',
  )

  useEffect(() => {
    const tick = () => {
      const next = formatClock(new Date())
      setClockLabel((prev) => (prev === next ? prev : next))
    }
    tick()
    const id = window.setInterval(tick, 30_000)
    return () => window.clearInterval(id)
  }, [])

  useEffect(() => {
    let cancelled = false
    let batteryObj: BatteryManager | null = null
    let sync: (() => void) | null = null
    if (typeof navigator === 'undefined' || typeof navigator.getBattery !== 'function') {
      setBatterySupported(false)
      return
    }
    setBatterySupported(true)
    navigator.getBattery().then((bt) => {
      if (cancelled) return
      batteryObj = bt
      sync = () => setBattery({ level: bt.level, charging: bt.charging })
      sync()
      bt.addEventListener('levelchange', sync)
      bt.addEventListener('chargingchange', sync)
    }).catch(() => {
      if (!cancelled) setBatterySupported(false)
    })
    return () => {
      cancelled = true
      // 用同一个函数引用解绑：新建空函数是无效清理，会留下跨会话监听。
      if (batteryObj && sync) {
        batteryObj.removeEventListener('levelchange', sync)
        batteryObj.removeEventListener('chargingchange', sync)
      }
    }
  }, [])

  function renderClockBatteryGroup() {
    const pct = battery ? Math.round(battery.level * 100) : null
    const charging = battery?.charging === true
    const bars = pct === null ? null : pct > 75 ? 4 : pct > 50 ? 3 : pct > 25 ? 2 : 1
    const tone = bars === null ? '' : bars >= 3 ? ' is-high' : bars === 2 ? ' is-mid' : ' is-low'
    const batteryLabel = !batterySupported
      ? '当前设备不提供电量'
      : pct !== null
        ? `电量 ${pct}%${charging ? '，充电中' : ''}`
        : '电量读取中'
    return createElement(
      'span',
      { className: 'micro-clock-battery', 'aria-label': '本地时间与电量' },
      createElement('time', { className: 'micro-clock', dateTime: clockLabel }, clockLabel),
      createElement(
        'span',
        {
          className: `micro-battery-group${tone}`,
          'aria-label': batteryLabel,
          role: 'img',
        },
        renderBatterySvg(bars),
      ),
    )
  }

  function renderConnectionStatusDot() {
    return createElement(
      'span',
      { className: `status-dot ${connectionTone(deps.connection)}`, 'aria-label': '连接状态' },
      deps.connection === 'online' ? createElement(Activity, { size: 13 }) : createElement(CustomIcon, { name: 'wireError', size: 13 }),
    )
  }

  function renderComicModeStatusDot() {
    return createElement(
      'span',
      { className: `status-dot comic-mode ${deps.comicMode}`, 'aria-label': deps.comicModeLabel },
      createElement(CustomIcon, { name: 'doujin', size: 13 }),
    )
  }

  function renderCgsConnectionStatusDot() {
    const failed = deps.cgsConnection === 'unreachable'
    const tone = failed ? 'error' : deps.cgsConnection === 'online' ? 'ok' : 'neutral'
    const loading = deps.cgsGatePhase === 'loading'
    const activeMode = deps.cgsWorkspaceMode || 'manual'
    const title = deps.cgsConnection === 'unknown'
      ? '请点击中央入口检测 CGS 服务'
      : failed ? 'CGS 服务不可用，请点击中央入口重新检测' : 'CGS 服务可用'
    // RVLAY002: rail is passive status chrome; switching lives in micro-status-head.
    return createElement(
      'span',
      {
        ref: deps.cgsStatusDotRef,
        className: `status-dot cgs-server ${tone} ${deps.cgsGatePhase === 'flying' ? 'is-flight-target' : ''} ${deps.cgsModeSwap ? 'is-swap-rail' : ''}`,
        style: deps.cgsModeSwap ? { '--swap-dx': `${deps.cgsModeSwap.railDx}px`, '--swap-dy': `${deps.cgsModeSwap.railDy}px` } as CSSProperties : undefined,
        'aria-label': loading ? '正在检测 CGS 服务' : title,
      },
      loading
        ? createElement(LoaderCircle, { className: 'spin', size: 16 })
        : failed ? createElement(WifiOff, { size: 16 }) : activeMode === 'mcp' ? createElement(Bot, { size: 16 }) : createElement(PlugZap, { size: 16 }),
    )
  }

  function renderCgsModeHeadStatusDot() {
    if (deps.view !== 'acquire') return null
    const inactiveMode = deps.cgsInactiveMode
    const hidden = !inactiveMode || deps.cgsConnection !== 'online'
    const label = inactiveMode === 'manual' ? '切换到 CGS 手动获取' : '切换到 RV Agent 对话获取'
    // RVLAY002: keep the primary mode switch icon-only; transferBtn mirrors this action.
    return createElement(
      'button',
      {
        ref: deps.cgsStatusHeadRef,
        type: 'button',
        className: `icon-only status-dot cgs-mode-head neutral ${hidden ? 'is-empty' : ''} ${deps.cgsHeadGateFlight ? 'is-flight-target' : ''} ${deps.cgsModeSwap ? 'is-swap-head' : ''}`,
        style: deps.cgsModeSwap ? { '--swap-dx': `${deps.cgsModeSwap.headDx}px`, '--swap-dy': `${deps.cgsModeSwap.headDy}px` } as CSSProperties : undefined,
        'aria-label': hidden ? undefined : label,
        'aria-hidden': hidden,
        tabIndex: hidden ? -1 : 0,
        disabled: hidden || deps.cgsModeSwapBusy || deps.cgsGateBusy,
        onClick: () => {
          if (inactiveMode) deps.switchCgsWorkspaceMode(inactiveMode)
        },
      },
      inactiveMode === 'manual' ? createElement(PlugZap, { size: 16 }) : createElement(Bot, { size: 16 }),
    )
  }

  function renderCgsModeTransferButton() {
    if (deps.view !== 'acquire') return null
    const inactiveMode = deps.cgsInactiveMode
    const hidden = !inactiveMode || deps.cgsConnection !== 'online'
    const label = inactiveMode === 'manual' ? '切换到 CGS 手动获取' : '切换到 RV Agent 对话获取'
    const blocked = deps.cgsModeSwapBusy || deps.cgsGateBusy || deps.busy === 'cgs-mcp'
    // RVUX004: mobile-only controls use aria/tap state, not native title tooltips.
    return createElement(
      'button',
      {
        type: 'button',
        className: `transferBtn cgs-mode-transfer ${hidden ? 'is-empty' : ''} ${blocked ? 'is-disabled' : ''}`,
        'aria-label': hidden ? undefined : label,
        'aria-hidden': hidden,
        'aria-disabled': hidden || blocked,
        tabIndex: hidden ? -1 : 0,
        disabled: hidden,
        onClick: () => {
          if (inactiveMode && !blocked) deps.switchCgsWorkspaceMode(inactiveMode)
        },
      },
      createElement(
        'svg',
        {
          className: 'cgs-mode-transfer-icon',
          width: 26,
          height: 16,
          viewBox: '0 0 32 24',
          fill: 'none',
          stroke: 'currentColor',
          strokeWidth: 2,
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
          'aria-hidden': true,
        },
        createElement('path', { className: 'wave-chevron', d: 'm4 18 6-6-6-6' }),
        createElement('path', { className: 'wave-chevron', d: 'm12 18 6-6-6-6' }),
        createElement('path', { className: 'wave-chevron', d: 'm20 18 6-6-6-6' }),
      ),
    )
  }

  function renderCgsModeHeadControls() {
    if (deps.view !== 'acquire') return null
    return createElement(
      Fragment,
      null,
      renderCgsModeHeadStatusDot(),
      renderCgsModeTransferButton(),
    )
  }

  function renderMicroStatusRail() {
    if (deps.view === 'downloads') {
      return createElement(
        Fragment,
        null,
        createElement('span', { className: 'status-dot', 'aria-label': '完整缓存' }, createElement(Check, { size: 13 }), createElement('strong', null, `${deps.cachedComplete}/${deps.cachedLength}`)),
        createElement('span', { className: 'status-dot', 'aria-label': '缓存条目' }, createElement(Download, { size: 13 }), createElement('strong', null, deps.cachedLength)),
        createElement('span', { className: 'status-dot', 'aria-label': '缓存页数' }, createElement(Grid2X2, { size: 13 }), createElement('strong', null, deps.cachedPages)),
      )
    }

    if (deps.view === 'library') {
      return createElement(
        Fragment,
        null,
        renderConnectionStatusDot(),
        renderComicModeStatusDot(),
        createElement(
          'span',
          { className: `status-dot path-value ${deps.pathConfigured ? 'ok' : 'warn'}`, 'aria-label': `书库路径：${deps.booksPathValue || '未配置'}` },
          createElement(FolderOpen, { size: 13 }),
          createElement('strong', null, deps.booksPathLabel),
        ),
        createElement('span', { className: 'status-dot', 'aria-label': '书架数量' }, createElement(Grid2X2, { size: 13 }), createElement('strong', null, deps.libraryTotal)),
      )
    }

    if (deps.view === 'acquire') return renderCgsConnectionStatusDot()
    // Every other view states its connection/scale in the rail; returning null here left the
    // header completely blank, so switching to 接收 looked like the app had lost its chrome.
    // WebDAV is not the backend, so it reports the remote server reachability the user just
    // configured rather than `deps.connection`.
    if (deps.view === 'webdav') {
      return createElement(
        Fragment,
        null,
        createElement(
          'span',
          {
            className: `status-dot ${deps.webdavConfigured ? 'ok' : 'warn'}`,
            'aria-label': deps.webdavConfigured ? `WebDAV 服务器：${deps.webdavLabel}` : 'WebDAV 服务器未配置',
          },
          deps.webdavConfigured ? createElement(CloudDownload, { size: 13 }) : createElement(WifiOff, { size: 13 }),
          deps.webdavConfigured ? createElement('strong', null, deps.webdavLabel) : null,
        ),
        createElement(
          'span',
          { className: 'status-dot', 'aria-label': 'WebDAV 本地占用' },
          createElement(HardDrive, { size: 13 }),
          createElement('strong', null, deps.webdavUsageLabel),
        ),
      )
    }
    return renderConnectionStatusDot()
  }

  return {
    head: renderCgsModeHeadControls(),
    // 时间与电量固定在 micro-header 最右：放在状态点之后 + margin-inline-start:auto，
    // 旧顺序把它排在最左，被后续状态点推离右边缘，和需求「右侧显示」相反。
    rail: createElement(
      Fragment,
      null,
      renderMicroStatusRail(),
      renderClockBatteryGroup(),
    ),
  }
}

function formatClock(date: Date): string {
  const h = date.getHours().toString().padStart(2, '0')
  const m = date.getMinutes().toString().padStart(2, '0')
  return `${h}:${m}`
}

const BATTERY_CELL_X = [2.5, 7.5, 12.5, 17.5]

/** 横向电池：四格按 25% 分档点亮，不显示百分比数字或充电标记。 */
function renderBatterySvg(bars: number | null) {
  return createElement(
    'svg',
    {
      className: 'micro-battery-svg',
      width: 26,
      height: 14,
      viewBox: '0 0 26 14',
      fill: 'none',
      'aria-hidden': true,
    },
    [
      createElement('rect', { key: 'shell', className: 'micro-battery-shell', x: 0.75, y: 1.75, width: 21.5, height: 10.5, rx: 2.5, strokeWidth: 1.5 }),
      createElement('rect', { key: 'cap', className: 'micro-battery-cap', x: 23, y: 5, width: 2, height: 4, rx: 1 }),
      ...BATTERY_CELL_X.map((x, index) =>
        createElement('rect', {
          key: `cell-${index}`,
          className: `micro-battery-cell ${bars !== null && index < bars ? 'is-on' : 'is-off'}`,
          x,
          y: 4,
          width: 4,
          height: 6,
          rx: 1,
        }),
      ),
    ],
  )
}
