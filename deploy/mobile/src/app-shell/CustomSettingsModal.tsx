import { useEffect, useState } from 'react'
import { FileText, RotateCw, Share2, Trash2, X } from 'lucide-react'
import { CustomIcon } from '../icons/CustomIcon'
import { NativeSelectMenu } from '../shared/NativeDropdownMenu'
import { flushAppLog } from './appLog'

type CustomSettingsModalProps = {
  open: boolean
  onClose: () => void
  selectedSkin: string
  availableSkins: string[]
  onSkinChange: (skinId: string) => void
  onRestoreSettings: () => void | Promise<void>
}

type AppLogStatus = {
  dir: string | null
  bytes: number
  files: number
  retention_days: number
  max_total_bytes: number
  max_file_bytes: number
  files_per_log: number
}

const LOG_TAIL_LINES = 200

function formatBytes(bytes: number): string {
  if (!bytes) return '0 B'
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / 1024 / 1024).toFixed(2)} MB`
}

/**
 * 运行日志面板的取数入口。
 *
 * 读之前先 `flushAppLog()`：前端是 400ms 批量落盘，闪退后用户第一时间进来看，
 * 不刷缓冲就会缺掉最后几秒 —— 而那几秒恰好是崩前最有用的。
 */
async function readAppLog(): Promise<{ status: AppLogStatus; tail: string }> {
  if (typeof window === 'undefined' || !('__TAURI_INTERNALS__' in window)) {
    throw new Error('当前环境没有 Tauri 运行时（浏览器预览里没有落盘日志）')
  }
  await flushAppLog()
  const { invoke } = await import('@tauri-apps/api/core')
  const [status, tail] = await Promise.all([
    invoke<AppLogStatus>('app_log_status'),
    invoke<string>('app_log_tail', { maxLines: LOG_TAIL_LINES }),
  ])
  return { status, tail }
}

async function invokeLogAction(command: 'app_log_export' | 'app_log_clear'): Promise<string> {
  if (typeof window === 'undefined' || !('__TAURI_INTERNALS__' in window)) {
    throw new Error('当前环境没有 Tauri 运行时（浏览器预览里没有落盘日志）')
  }
  const { invoke } = await import('@tauri-apps/api/core')
  return invoke<string>(command)
}

export function CustomSettingsModal({
  open,
  onClose,
  selectedSkin,
  availableSkins,
  onSkinChange,
  onRestoreSettings,
}: CustomSettingsModalProps) {
  // 注意：hook 必须在 `if (!open) return null` 之前 —— 否则开关弹窗会改变 hook 数量（白屏）。
  // `tauriReady` 是纯常量（非 hook），跟着提到前面只是为了让 effect 能早退，
  // 否则浏览器里一打开就发一次注定失败的 IPC，提示还会和状态行重复一遍。
  const tauriReady = typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window
  const [logTail, setLogTail] = useState('')
  const [logStatus, setLogStatus] = useState<AppLogStatus | null>(null)
  const [logBusy, setLogBusy] = useState('')
  const [logNotice, setLogNotice] = useState('')

  const failureText = (error: unknown) => (error instanceof Error ? error.message : String(error))

  /**
   * `keepNotice` 是给「清空」用的：清空成功后要重新读一遍，但读的一瞬间不能把
   * 「日志已清空」这句自己擦掉（之前就是这个顺序问题，提示永远看不见）。
   */
  const refreshLogs = async (options: { keepNotice?: boolean } = {}) => {
    setLogBusy('refresh')
    if (!options.keepNotice) setLogNotice('')
    try {
      const { status, tail } = await readAppLog()
      setLogStatus(status)
      setLogTail(tail || '（暂无日志）')
      return true
    } catch (error) {
      setLogStatus(null)
      setLogTail('')
      setLogNotice(`读取日志失败：${failureText(error)}`)
      return false
    } finally {
      setLogBusy('')
    }
  }

  useEffect(() => {
    if (!open || !tauriReady) return
    void refreshLogs()
    // 只在打开时取一次；之后由「刷新」按钮驱动，避免面板每次重渲染都打 IPC。
    // eslint 在本仓不存在，deps 只留 open/tauriReady 是刻意的。
  }, [open, tauriReady])

  const shareLogs = async () => {
    setLogBusy('share')
    setLogNotice('')
    try {
      setLogNotice(await invokeLogAction('app_log_export'))
    } catch (error) {
      setLogNotice(`分享失败：${failureText(error)}`)
    } finally {
      setLogBusy('')
    }
  }

  const clearLogs = async () => {
    setLogBusy('clear')
    setLogNotice('')
    try {
      const message = await invokeLogAction('app_log_clear')
      // 读成功才宣布「已清空」；读失败时保留 refreshLogs 写下的失败原因，不覆盖。
      if (await refreshLogs({ keepNotice: true })) setLogNotice(message)
    } catch (error) {
      setLogNotice(`清空失败：${failureText(error)}`)
    } finally {
      setLogBusy('')
    }
  }

  if (!open) return null
  // 占用与保留策略都来自 `app_log_status`：数字只在 Rust 侧定义一次（applog::policy）。
  const logMeta = !tauriReady
    ? '浏览器预览：无原生日志'
    : logStatus
      ? `${formatBytes(logStatus.bytes)} / ${logStatus.files} 个文件`
      : '尚未读取'
  const logPolicy = logStatus
    ? `保留 ${logStatus.retention_days} 天，目录上限 ${formatBytes(logStatus.max_total_bytes)}（单文件 ${formatBytes(logStatus.max_file_bytes)} × ${logStatus.files_per_log} 份，超出自动删最旧）`
    : ''

  return (
    <>
      <div className="modal-backdrop" onClick={onClose} />
      <div className="locks-modal" role="dialog" aria-modal="true" aria-labelledby="custom-settings-modal-title">
        <div className="modal-header">
          <h2 id="custom-settings-modal-title">自定义设置</h2>
          <button className="modal-close" onClick={onClose} aria-label="关闭">
            <X size={20} />
          </button>
        </div>
        <div className="modal-body">
          <label className="cgs-conf-field">
            <div className="cgs-conf-btn-group cgs-conf-prefixed-group">
              <button type="button" className="cgs-conf-text-btn" disabled>皮肤</button>
              <NativeSelectMenu
                id="skin-select"
                value={selectedSkin}
                onValueChange={onSkinChange}
                options={availableSkins.map((skinId) => ({ value: skinId, label: skinId }))}
                menuClassName="modal-dropdown-menu"
              />
            </div>
          </label>

          {/* 运行日志：闪退不需要连电脑也能取证据（读 tail / 系统分享 / 清空）。
              放在「还原设置」之前：诊断入口靠上，破坏性操作留最后。 */}
          <p className="app-log-meta">
            <FileText size={12} aria-hidden="true" /> 运行日志 · {logMeta}
          </p>
          <div className="drawer-action-grid" role="group" aria-label="运行日志操作">
            <button
              type="button"
              className="drawer-action-card"
              onClick={() => void refreshLogs()}
              disabled={!tauriReady || Boolean(logBusy)}
            >
              <RotateCw size={18} />
              <span>{logBusy === 'refresh' ? '读取中' : '刷新'}</span>
            </button>
            <button
              type="button"
              className="drawer-action-card"
              onClick={() => void shareLogs()}
              disabled={!tauriReady || Boolean(logBusy)}
            >
              <Share2 size={18} />
              <span>{logBusy === 'share' ? '生成中' : '分享'}</span>
            </button>
            <button
              type="button"
              className="drawer-action-card"
              onClick={() => void clearLogs()}
              disabled={!tauriReady || Boolean(logBusy)}
            >
              <Trash2 size={18} />
              <span>{logBusy === 'clear' ? '清空中' : '清空'}</span>
            </button>
          </div>
          {logNotice && <p className="app-log-meta" role="status" aria-live="polite">{logNotice}</p>}
          {logStatus?.dir && <p className="app-log-meta">目录：{logStatus.dir}</p>}
          {logPolicy && <p className="app-log-meta">{logPolicy}</p>}
          <pre className="app-log-tail" aria-label="最近日志">
            {!tauriReady ? '（浏览器预览不产生落盘日志；真机上点「刷新」读取最近 200 行）' : logTail || '（点「刷新」读取最近 200 行）'}
          </pre>

          <div className="drawer-action-grid">
            <button type="button" className="drawer-action-card" onClick={() => void onRestoreSettings()}>
              <CustomIcon name="reset" size={18} />
              <span>还原设置</span>
            </button>
          </div>
        </div>
      </div>
    </>
  )
}