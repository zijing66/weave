import { listEntries } from './entries.js';
import type { LaunchEntry } from './store.js';
import type { LaunchCoreDeps } from './types.js';

/** 条目 + 各自实例清单（含最近退出实例行——「pane 保留退出现场」的数据源）。 */
export interface LaunchStateEntry {
  entry: LaunchEntry;
  live: Array<{
    id: string;
    status: string;
    createdAt: string;
    startedAt: string | null;
    /** 绑定的宿主会话（对话头部预览入口按它认实例）。 */
    harnessSessionId: string | null;
    /** 预览入口态：不可用时 reason 供前端置灰说明。 */
    preview: {
      available: boolean;
      reason?: 'no-browser' | 'no-window-capture' | 'no-process';
      transport?: 'webrtc' | 'jpeg';
      source?: 'browser' | 'desktop';
    };
  }>;
  /** 该条目仍活着的实例按 createdAt 升序——pane 序号 #rank 的账。已结束的
   *  （exited/failed）不回（用户裁决 2026-12-12：关了就算结束，不占列表）。 */
  history: Array<{
    id: string;
    status: string;
    exitCode: number | null;
    errorMessage: string | null;
    createdAt: string;
    preview: {
      available: boolean;
      reason?: 'no-browser' | 'no-window-capture' | 'no-process';
      transport?: 'webrtc' | 'jpeg';
      source?: 'browser' | 'desktop';
    };
  }>;
}

export async function launchState(
  deps: LaunchCoreDeps,
  projectId: number,
): Promise<LaunchStateEntry[]> {
  const entries = await listEntries(deps, projectId);
  const project = deps.projects.getById(projectId);
  const rows = deps.agentInstances?.listByProject(projectId) ?? [];
  const { findBrowser, cachedDisplayMedia } = await import('../runtime/screen/capabilities.js');
  const browser = (await findBrowser()) !== null;
  const { sidecarBinaryPath } = await import('../runtime/screen/binary.js');
  const desktopReady =
    (process.platform === 'win32' || process.platform === 'darwin' || Boolean(process.env.DISPLAY)) &&
    sidecarBinaryPath() !== null;
  const { previewSettingsFor } = await import('../runtime/screen/settings.js');
  const transport = project ? (await previewSettingsFor(project.path)).browser.transport : 'webrtc';
  const effectiveTransport = transport === 'webrtc' && cachedDisplayMedia() === 'unavailable' ? 'jpeg' : transport;
  const previewOf = (entry: LaunchEntry, osPid: number | null | undefined): LaunchStateEntry['live'][number]['preview'] => {
    if (entry.previewUrl) {
      return browser
        ? { available: true, transport: effectiveTransport, source: 'browser' as const }
        : { available: false, reason: 'no-browser' as const };
    }
    if (!desktopReady) return { available: false, reason: 'no-window-capture' as const };
    if (!osPid) return { available: false, reason: 'no-process' as const };
    return { available: true, transport: 'jpeg' as const, source: 'desktop' as const };
  };
  return entries.map((entry) => {
    const mine = rows
      .filter((r) => r.launchEntryId === entry.id)
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
    return {
      entry,
      live: mine
        .filter((r) => r.status === 'created' || r.status === 'running' || r.status === 'starting')
        .map((r) => ({
          id: r.id,
          status: r.status,
          createdAt: r.createdAt,
          startedAt: r.startedAt ?? null,
          harnessSessionId: r.harnessSessionId ?? null,
          preview: previewOf(entry, r.osPid),
        })),
      history: mine
        .filter((r) => !['exited', 'failed'].includes(r.status))
        .map((r) => ({
          id: r.id,
          status: r.status,
          exitCode: r.exitCode ?? null,
          errorMessage: r.errorMessage ?? null,
          createdAt: r.createdAt,
          preview: previewOf(entry, r.osPid),
        })),
    };
  });
}
