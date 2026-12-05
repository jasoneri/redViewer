/**
 * Desktop "check for updates" flow.
 *
 * Extracted from App.tsx so the orchestration (runtime guard, update check,
 * download progress mapping, install/relaunch) can be exercised by
 * `node --test` with mocked Tauri plugins.
 *
 * Keep this module free of React / UI imports: types and pure logic only.
 */

export type DesktopUpdatePhase =
  | 'checking'
  | 'upToDate'
  | 'available'
  | 'downloading'
  | 'installing'
  | 'restarting'
  | 'error';

/** Subset of `DownloadEvent` from '@tauri-apps/plugin-updater'. */
export type DesktopUpdateEvent =
  | { event: 'Started'; data: { contentLength?: number } }
  | { event: 'Progress'; data: { chunkLength: number } }
  | { event: 'Finished'; data?: Record<string, never> }
  // Fallback branch mirrors the plugin's loosely typed event stream.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  | { event: string; data?: any };

export type DesktopUpdate = {
  version: string;
  downloadAndInstall: (onEvent: (event: DesktopUpdateEvent) => void) => Promise<void>;
};

export type DesktopUpdaterPlugin = {
  check: () => Promise<DesktopUpdate | null>;
};

export type DesktopProcessPlugin = {
  relaunch: () => Promise<void>;
};

export type DesktopUpdateSink = {
  isTauriRuntime: () => boolean;
  loadUpdater: () => Promise<DesktopUpdaterPlugin>;
  loadProcess: () => Promise<DesktopProcessPlugin>;
  onPhase: (phase: DesktopUpdatePhase) => void;
  onVersion: (version: string | null) => void;
  onProgress: (progress: number | null) => void;
  onError: (message: string) => void;
};

/**
 * Runs the desktop update flow through the injected sink.
 *
 * Plugin failures are reported through `sink.onPhase('error')` +
 * `sink.onError(message)` instead of being thrown. Only a throwing sink
 * callback itself can reject the promise (unreachable from the current
 * `setState`-only sink, but callers should `void` the call as App.tsx does).
 */
export async function runDesktopUpdateFlow(
  sink: DesktopUpdateSink,
  inFlight: { current: boolean },
): Promise<void> {
  if (inFlight.current) return;

  inFlight.current = true;

  try {
    // Dynamic imports keep browser-only `desktop:dev` (localhost:5140) from
    // crashing on module load when Tauri plugins are unavailable.
    if (!sink.isTauriRuntime()) {
      throw new Error('更新仅在桌面端可用（请用 desktop:tauri 启动）');
    }

    const [updater, processPlugin] = await Promise.all([sink.loadUpdater(), sink.loadProcess()]);

    const update = await updater.check();
    if (!update) {
      sink.onPhase('upToDate');
      return;
    }

    sink.onVersion(update.version);
    sink.onPhase('available');
    sink.onPhase('downloading');

    let downloadedBytes = 0;
    let contentLength: number | undefined;
    await update.downloadAndInstall((event) => {
      switch (event.event) {
        case 'Started':
          contentLength = event.data.contentLength;
          sink.onProgress(0);
          break;
        case 'Progress':
          downloadedBytes += event.data.chunkLength;
          if (contentLength && contentLength > 0) {
            sink.onProgress(Math.min(100, Math.round((downloadedBytes / contentLength) * 100)));
          }
          break;
        case 'Finished':
          sink.onProgress(100);
          sink.onPhase('installing');
          break;
        default:
          break;
      }
    });

    sink.onPhase('restarting');
    await processPlugin.relaunch();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    sink.onPhase('error');
    sink.onError(message || '检查更新失败');
  } finally {
    inFlight.current = false;
  }
}