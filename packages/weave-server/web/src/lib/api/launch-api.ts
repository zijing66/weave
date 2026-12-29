/** launch 面的方法（dashboard 门 /projects/:id/launch/*）。 */

import { apiFetch } from './client';

/** 单条启动条目（mirror of server launch/store.ts 的 LaunchEntry）。 */
export interface LaunchEntryRow {
  id: string;
  name: string;
  command: string;
  cwd: string;
  env: Record<string, string>;
  target: 'web' | 'external';
  autostart: boolean;
  sandbox: 'none' | 'light' | 'strict';
  /** strict 档硬限数值（缺省 = server 侧 1 GiB / 25% 全机）。 */
  sandboxLimits?: { memoryBytes?: number; cpuRate?: number };
  /** 实时预览地址（http/https）；缺省 = 不可预览。 */
  previewUrl?: string;
  createdAt: string;
  updatedAt: string;
}

/** 条目状态面（/launch/state 的行形）。 */
export interface LaunchStateEntry {
  entry: LaunchEntryRow;
  live: Array<{
    id: string;
    status: string;
    createdAt: string;
    startedAt: string | null;
    harnessSessionId: string | null;
    preview: {
      available: boolean;
      reason?: 'no-browser' | 'no-window-capture' | 'no-process';
      transport?: 'webrtc' | 'jpeg';
      source?: 'browser' | 'desktop';
    };
  }>;
  /** 全量实例（含 exited/failed）按 createdAt 升序——pane 序号 #rank 的账。 */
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

/** sandbox 能力面（/launch/sandbox-capabilities）。 */
export interface SandboxCapabilities {
  platform: string;
  light: boolean;
  strict: boolean;
  reasons: { light?: string; strict?: string };
  /** 机器规格（strict 数值评估基准；拿不到 = 0 视为未知）。 */
  totalMemoryBytes: number;
  logicalCores: number;
}

/** 按进程发现的预览目标（全机 CDP 浏览器、会话/实例进程树下的窗口与 web 服务）。 */
export interface PreviewCandidate {
  kind: 'cdp' | 'pid' | 'url' | 'desktop';
  /** 目标串（`cdp:<port>` / `pid:<pid>:<windowId>` / `url:<url>` / `desktop:<displayId>`；传输时整串再编码）。 */
  key: string;
  label: string;
  pid?: number;
  windowId?: number;
  port?: number;
  url?: string;
  displayId?: number;
  /** 轻量探测 / 采集器状态；缺省视为可用。 */
  status?: 'ok' | 'unavailable';
  reason?: string;
  /** 窗口当前最小化；点击预览时由采集器恢复。 */
  minimized?: boolean;
  /** weave = 会话/实例进程树内；external = 全机其他窗口/进程。 */
  origin?: 'weave' | 'external';
  /** 进程启动时刻（epoch ms；CDP 浏览器用于按预览工具窗口认领脱离进程树的子进程）。 */
  startedAt?: number;
}

export const launchApi = {
  previewTargets: (sessionId?: string, since?: number): Promise<{ targets: PreviewCandidate[] }> => {
    const query = new URLSearchParams();
    if (sessionId) query.set('sessionId', sessionId);
    if (since !== undefined && Number.isFinite(since) && since > 0) query.set('since', String(Math.floor(since)));
    const qs = query.toString();
    return apiFetch(`/preview-targets${qs ? `?${qs}` : ''}`);
  },
  watchPreviewTargets: (active: boolean): Promise<{ ok: boolean }> =>
    apiFetch('/preview-targets/watch', { method: 'POST', body: JSON.stringify({ active }) }),
  launchState: (projectId: number): Promise<{ entries: LaunchStateEntry[] }> =>
    apiFetch(`/projects/${projectId}/launch/state`),
  launchCreate: (projectId: number, body: Partial<LaunchEntryRow>): Promise<{ entry: LaunchEntryRow }> =>
    apiFetch(`/projects/${projectId}/launch/entries`, { method: 'POST', body: JSON.stringify(body) }),
  launchUpdate: (projectId: number, entryId: string, body: Partial<LaunchEntryRow>): Promise<{ entry: LaunchEntryRow }> =>
    apiFetch(`/projects/${projectId}/launch/entries/${entryId}`, { method: 'PUT', body: JSON.stringify(body) }),
  launchRemove: (projectId: number, entryId: string): Promise<{ ok: boolean }> =>
    apiFetch(`/projects/${projectId}/launch/entries/${entryId}`, { method: 'DELETE' }),
  launchRun: (
    projectId: number,
    entryId: string,
    body: { target?: 'web' | 'external'; sandbox?: 'none' | 'light' | 'strict' } = {},
  ): Promise<{ instanceId: string; target: 'web' | 'external' }> =>
    apiFetch(`/projects/${projectId}/launch/entries/${entryId}/run`, {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  launchStop: (projectId: number, instanceId: string): Promise<{ ok: boolean }> =>
    apiFetch(`/projects/${projectId}/launch/instances/${instanceId}/stop`, { method: 'POST' }),
  launchSandboxCapabilities: (projectId: number): Promise<SandboxCapabilities> =>
    apiFetch(`/projects/${projectId}/launch/sandbox-capabilities`),
};
