/** MCP App widget 域：对话内嵌 widget 的载体调用清单 + HTML 回显 + state 读写。 */

import { apiFetch } from './client';

export type WidgetDisplayMode = 'inline' | 'fullscreen' | 'pip';

export interface WidgetRef {
  resourceUri: string;
  visibility: readonly ('model' | 'app')[];
  displayMode: WidgetDisplayMode | null;
  availableDisplayModes?: readonly WidgetDisplayMode[];
}

/** server 派生的一枚绑定（callId ↔ widget 声明，claude 侧由 daemon tools/list 补齐）。 */
export interface WidgetBinding {
  callId: string;
  server: string;
  tool: string;
  widget: WidgetRef | null;
  input?: unknown;
  status?: 'ok' | 'error' | null;
  output?: unknown;
  consumed?: boolean;
  consumedAt?: string | null;
  consumedSummary?: string | null;
}

export interface WidgetCallRow {
  callId: string;
  at: string | null;
  toolKey: string;
  server: string;
  tool: string;
  input: unknown;
  status: 'ok' | 'error' | null;
  output: unknown;
  widget: WidgetRef | null;
}

export interface SessionWidgets {
  supported: boolean;
  calls: WidgetCallRow[] | null;
  bindings?: WidgetBinding[];
}

export interface WidgetFragment {
  html?: string;
  unchanged?: true;
  mtimeMs: number;
  connectDomains?: string[];
  availableDisplayModes?: WidgetDisplayMode[];
  preferredDisplayMode?: WidgetDisplayMode | null;
}

export interface WidgetDownloadFile {
  name: string;
  mimeType: string;
  /** base64 编码的文件内容（无 data: 前缀）。 */
  data: string;
}

export const widgetApi = {
  sessionWidgets: (sessionId: string, signal?: AbortSignal): Promise<SessionWidgets> =>
    apiFetch<SessionWidgets>(
      `/sessions/${encodeURIComponent(sessionId)}/widgets`,
      signal ? { signal } : undefined,
    ),
  /** 读 widget HTML（ui:// 缓存键）；带 `since` 时是 mtime 条件形。 */
  widgetFragment: (
    uri: string,
    harness: string,
    server: string,
    projectId: number,
    since?: number,
  ): Promise<WidgetFragment> =>
    apiFetch<WidgetFragment>(
      `/widgets/fragment?uri=${encodeURIComponent(uri)}&harness=${encodeURIComponent(harness)}&server=${encodeURIComponent(server)}&projectId=${projectId}${since == null ? '' : `&mtime=${since}`}`,
    ),
  callWidgetTool: (
    sessionId: string,
    body: { server: string; tool: string; args: unknown; resourceUri?: string; callId: string },
  ): Promise<{ result: unknown }> =>
    apiFetch<{ result: unknown }>(`/sessions/${encodeURIComponent(sessionId)}/widgets/tool-call`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }),
  updateWidgetModelContext: (
    sessionId: string,
    body: {
      server: string;
      resourceUri: string;
      callId?: string;
      content?: unknown;
      structuredContent?: unknown;
    },
  ): Promise<{ ok: boolean }> =>
    apiFetch<{ ok: boolean }>(`/sessions/${encodeURIComponent(sessionId)}/widgets/model-context`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }),
  listWidgetTools: (
    sessionId: string,
    body: { server: string; resourceUri: string },
  ): Promise<{ tools: Record<string, unknown>[] }> =>
    apiFetch<{ tools: Record<string, unknown>[] }>(`/sessions/${encodeURIComponent(sessionId)}/widgets/tools`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }),
  downloadWidgetFiles: (
    sessionId: string,
    body: { server: string; resourceUri: string; contents: unknown[] },
  ): Promise<{ files: WidgetDownloadFile[] }> =>
    apiFetch<{ files: WidgetDownloadFile[] }>(`/sessions/${encodeURIComponent(sessionId)}/widgets/download`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }),
  consumeWidgetInstance: (
    sessionId: string,
    body: { callId: string; summary?: string | null },
  ): Promise<{ ok: boolean; consumedAt: string }> =>
    apiFetch<{ ok: boolean; consumedAt: string }>(
      `/sessions/${encodeURIComponent(sessionId)}/widgets/consume`,
      { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) },
    ),
  getWidgetState: (sessionId: string, uri: string): Promise<{ state: unknown; updatedAt: string | null }> =>
    apiFetch<{ state: unknown; updatedAt: string | null }>(
      `/sessions/${encodeURIComponent(sessionId)}/widgets/state?uri=${encodeURIComponent(uri)}`,
    ),
  putWidgetState: (sessionId: string, uri: string, state: unknown): Promise<{ state: unknown; updatedAt: string | null }> =>
    apiFetch<{ state: unknown; updatedAt: string | null }>(
      `/sessions/${encodeURIComponent(sessionId)}/widgets/state?uri=${encodeURIComponent(uri)}`,
      { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(state ?? null) },
    ),
};
