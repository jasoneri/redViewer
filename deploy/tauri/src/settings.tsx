import { useMemo, useState } from 'react';
import type { SubmitEvent } from 'react';
import { BrushCleaning, Check, Loader2, Save, Undo2 } from 'lucide-react';
import * as Tabs from '@radix-ui/react-tabs';
import { Divider } from '@mui/material';

export type DesktopLocksState = {
  config_path: boolean;
  book_handle: boolean;
  switch_doujin: boolean;
  force_rescan: boolean;
};

export type DesktopLocksUpdate = Partial<DesktopLocksState>;

export type DesktopAdminState = {
  has_secret: boolean;
  locks: DesktopLocksState;
};

export type LockKey = keyof DesktopLocksState;
export type SecretSavePhase = 'idle' | 'loading' | 'success';
export type LogLevel = 'trace' | 'debug' | 'info' | 'warning' | 'error' | 'critical';
export type AppUpdatePhase =
  | 'idle'
  | 'checking'
  | 'available'
  | 'downloading'
  | 'installing'
  | 'restarting'
  | 'upToDate'
  | 'error';

const LOCK_ROWS: Array<{ key: LockKey; label: string }> = [
  { key: 'config_path', label: '锁定路径配置' },
  { key: 'book_handle', label: '锁定书籍操作' },
  { key: 'switch_doujin', label: '锁定切换同人志' },
  { key: 'force_rescan', label: '锁定强制重载' },
];

const EMPTY_LOCKS: DesktopLocksState = {
  config_path: false,
  book_handle: false,
  switch_doujin: false,
  force_rescan: false,
};

const LOG_LEVEL_OPTIONS: Array<{ value: LogLevel; label: string }> = [
  { value: 'trace', label: 'TRACE' },
  { value: 'debug', label: 'DEBUG' },
  { value: 'info', label: 'INFO' },
  { value: 'warning', label: 'WARNING' },
  { value: 'error', label: 'ERROR' },
  { value: 'critical', label: 'CRITICAL' },
];

type SettingsViewProps = {
  state: DesktopAdminState | null;
  logLevel: LogLevel;
  error: string | null;
  busy: string | null;
  logsCleanupBusy: boolean;
  secretSavePhase: SecretSavePhase;
  updatePhase: AppUpdatePhase;
  updateVersion: string | null;
  updateProgress: number | null;
  onBack: () => void;
  onSecretEdit: () => void;
  onSaveSecret: (secret: string) => Promise<boolean>;
  onChangeLogLevel: (level: LogLevel) => Promise<void>;
  onCleanupLogs: () => Promise<void>;
  onToggleLock: (key: LockKey, value: boolean) => Promise<void>;
  onToggleReadOnly: (value: boolean) => Promise<void>;
  onCheckUpdate: () => Promise<void>;
};

function RockerSwitch({
  id,
  checked,
  disabled,
  label,
  onChange,
}: {
  id: string;
  checked: boolean;
  disabled: boolean;
  label: string;
  onChange: (checked: boolean) => void;
}) {
  return (
    <label
      className="rocker rocker-small"
      htmlFor={id}
      aria-label={label}
    >
      <input
        id={id}
        type="checkbox"
        checked={checked}
        disabled={disabled}
        onChange={(event) => {
          onChange(event.currentTarget.checked);
        }}
      />
      <span className="switch-left">YES</span>
      <span className="switch-right">NO</span>
    </label>
  );
}

function UpdateGlyph({ spinning }: { spinning: boolean }) {
  return (
    <svg
      className={spinning ? 'update-glyph spinning' : 'update-glyph'}
      xmlns="http://www.w3.org/2000/svg"
      width="1em"
      height="1em"
      viewBox="0 0 24 24"
      aria-hidden="true"
    >
      <path d="M0 0h24v24H0z" fill="none" />
      <path
        fill="currentColor"
        d="M12 21q-1.875 0-3.512-.712t-2.85-1.925t-1.925-2.85T3 12t.713-3.512t1.924-2.85t2.85-1.925T12 3q2.05 0 3.888.875T19 6.35V5q0-.425.288-.712T20 4t.713.288T21 5v4q0 .425-.288.713T20 10h-4q-.425 0-.712-.288T15 9t.288-.712T16 8h1.75q-1.025-1.4-2.525-2.2T12 5Q9.075 5 7.038 7.038T5 12t2.038 4.963T12 19q2.375 0 4.25-1.425t2.475-3.675q.125-.4.45-.6t.725-.15q.425.05.675.362t.15.688q-.725 2.975-3.15 4.888T12 21m1-9.4l2.5 2.5q.275.275.275.7t-.275.7t-.7.275t-.7-.275l-2.8-2.8q-.15-.15-.225-.337T11 11.975V8q0-.425.288-.712T12 7t.713.288T13 8z"
      />
    </svg>
  );
}

function describeUpdatePhase(
  phase: AppUpdatePhase,
  updateVersion: string | null,
  updateProgress: number | null,
): string {
  switch (phase) {
    case 'checking':
      return '检查中…';
    case 'available':
      return updateVersion ? `发现 ${updateVersion}` : '发现新版本';
    case 'downloading':
      return updateProgress === null ? '下载中…' : `下载 ${updateProgress}%`;
    case 'installing':
      return '安装中…';
    case 'restarting':
      return '即将重启…';
    case 'upToDate':
      return '已是最新';
    case 'error':
      return '更新失败';
    default:
      return '检查更新';
  }
}

export default function SettingsView({
  state,
  logLevel,
  error,
  busy,
  logsCleanupBusy,
  secretSavePhase,
  updatePhase,
  updateVersion,
  updateProgress,
  onBack,
  onSecretEdit,
  onSaveSecret,
  onChangeLogLevel,
  onCleanupLogs,
  onToggleLock,
  onToggleReadOnly,
  onCheckUpdate,
}: SettingsViewProps) {
  const [secret, setSecret] = useState('');
  const locks = state?.locks ?? EMPTY_LOCKS;
  const readOnlyMode = useMemo(
    () => LOCK_ROWS.every((row) => locks[row.key]),
    [locks],
  );
  const controlsDisabled = busy !== null;
  const updateBusy =
    updatePhase === 'checking' ||
    updatePhase === 'downloading' ||
    updatePhase === 'installing' ||
    updatePhase === 'restarting';
  const updateLabel = describeUpdatePhase(updatePhase, updateVersion, updateProgress);

  const handleSecretSubmit = async (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    const saved = await onSaveSecret(secret);
    if (saved) setSecret('');
  };

  return (
    <section className="settings-view" aria-label="Secret、配置与锁控制">
      <Tabs.Root defaultValue="secret-lock" className="tabs-root">
        <header className="nav-headers">
          <Tabs.List className="tabs-list" aria-label="设置导航">
            <Tabs.Trigger className="tabs-trigger" value="secret-lock">
              Settings
            </Tabs.Trigger>
          </Tabs.List>
          <button
            type="button"
            className="transparentButton-icon-only"
            onClick={onBack}
            aria-label="返回主界面"
          >
            <Undo2 size={18} aria-hidden="true" />
          </button>
        </header>

        <Tabs.Content value="secret-lock" className="tabs-content">
          <div className="settings-content">
            <form className="secret-panel" onSubmit={handleSecretSubmit}>
              <h2>Secret</h2>
              <div className="secret-input-group">
                <input
                  value={secret}
                  onChange={(event) => {
                    setSecret(event.currentTarget.value);
                    onSecretEdit();
                  }}
                  placeholder="New Secret"
                  aria-label="New Secret"
                  disabled={busy === 'secret'}
                  type="password"
                  required
                />
                <button
                  type="submit"
                  className="save-icon-only"
                  data-phase={secretSavePhase}
                  disabled={busy === 'secret'}
                  aria-label={
                    secretSavePhase === 'loading'
                      ? '正在保存 secret'
                      : secretSavePhase === 'success'
                        ? 'secret 已保存'
                        : '保存新 secret'
                  }
                >
                  <Save className="save-feedback-icon save-origin-icon" size={17} aria-hidden="true" />
                  <Loader2 className="save-feedback-icon save-loader-icon" size={17} aria-hidden="true" />
                  <Check className="save-feedback-icon save-check-icon" size={18} aria-hidden="true" />
                </button>
              </div>
            </form>

            <section className="conf-panel" aria-label="配置">
              <h2>Conf</h2>
              <div className="log-level-group">
                <label className="log-level-label" htmlFor="desktop-log-level">
                  Log level
                </label>
                <div className="log-level-select-row">
                  <select
                    id="desktop-log-level"
                    value={logLevel}
                    onChange={(event) => {
                      void onChangeLogLevel(event.currentTarget.value as LogLevel);
                    }}
                  >
                    {LOG_LEVEL_OPTIONS.map((option) => (
                      <option key={option.value} value={option.value}>
                        {option.label}
                      </option>
                    ))}
                  </select>
                  <button
                    type="button"
                    className="log-cleanup-button"
                    disabled={logsCleanupBusy}
                    onClick={() => {
                      void onCleanupLogs();
                    }}
                    aria-label={logsCleanupBusy ? '正在清理日志' : '清理日志'}
                  >
                    {logsCleanupBusy ? (
                      <Loader2 className="log-cleanup-spinner" size={14} aria-hidden="true" />
                    ) : (
                      <BrushCleaning size={14} aria-hidden="true" />
                    )}
                  </button>
                </div>
              </div>
            </section>

            <div className="update-panel" aria-label="应用更新">
              <button
                type="button"
                className="update-check-button"
                data-phase={updatePhase}
                disabled={updateBusy}
                onClick={() => {
                  void onCheckUpdate();
                }}
                aria-label={updateLabel}
                title={error && updatePhase === 'error' ? error : updateLabel}
              >
                <UpdateGlyph spinning={updateBusy} />
                <span className="update-check-label">{updateLabel}</span>
                {updatePhase === 'downloading' && updateProgress !== null && (
                  <span
                    className="update-progress-bar"
                    style={{ width: `${Math.max(0, Math.min(100, updateProgress))}%` }}
                    aria-hidden="true"
                  />
                )}
              </button>
              {error && (
                <div className="settings-inline-error" role="alert">
                  {error}
                </div>
              )}
            </div>

            <div className="lock-panel" aria-label="锁控制">
              <div className="lock-row read-only-row">
                <span>纯阅读模式</span>
                <RockerSwitch
                  id="desktop-read-only-mode"
                  label="纯阅读模式"
                  checked={readOnlyMode}
                  disabled={controlsDisabled}
                  onChange={onToggleReadOnly}
                />
              </div>
              <Divider
                className="lock-divider"
                textAlign="left"
                sx={{
                  marginBlock: '10px 9px',
                  '&::before, &::after': {
                    borderColor: 'rgba(255, 255, 255, 0.8)',
                  },
                  '.MuiDivider-wrapper': {
                    paddingLeft: 0,
                    paddingRight: '12px',
                    fontFamily: '"ZCOOL KuaiLe", sans-serif',
                    fontSize: '14px',
                    color: 'white',
                    textShadow: '0 2px 7px rgba(0, 0, 0, 0.45)',
                  },
                }}
              >
                单独锁
              </Divider>
              <div className="lock-list">
                {LOCK_ROWS.map((row) => (
                  <div className="lock-row" key={row.key}>
                    <span>{row.label}</span>
                    <RockerSwitch
                      id={`desktop-lock-${row.key}`}
                      label={row.label}
                      checked={locks[row.key]}
                      disabled={controlsDisabled}
                      onChange={(checked) => onToggleLock(row.key, checked)}
                    />
                  </div>
                ))}
              </div>
            </div>
          </div>
        </Tabs.Content>
      </Tabs.Root>
    </section>
  );
}
