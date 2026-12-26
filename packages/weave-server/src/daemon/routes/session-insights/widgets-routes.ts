import type { IncomingMessage, ServerResponse } from 'node:http';
import type { WeaveServerDeps } from '../../server.js';
import { readBody, sendJson } from '../../http.js';
import { widgetSurfaceFor } from '../../../surfaces.js';
import type { Harness } from '@weavecode/core';
import { appendOutbox, hooksRoot, removeOutboxKey } from '../../../hooks/mirror.js';
import {
  appCallableToolOf,
  appToolsOf,
  resolveBindings,
  widgetServerConfigOf,
  callMcpTool,
  type WidgetBinding,
} from '../../widgets/binding.js';
import { readMcpResourceBytes } from '../../mcp/client.js';
import { latestHarnessOf, projectOfSession } from './context.js';

/** widget → host 工具调用代理的入参闸（widget 是第三方面，不该塞进无限体量）。 */
const WIDGET_ARGS_MAX_BYTES = 64 * 1024;
const WIDGET_ARGS_MAX_DEPTH = 8;
/** widget state 的落库体量闸（透明 JSON blob，防历史值无限膨胀）。 */
const WIDGET_STATE_MAX_BYTES = 256 * 1024;
const WIDGET_CONTEXT_MAX_BYTES = 64 * 1024;
const DOWNLOAD_MAX_FILES = 8;
const DOWNLOAD_MAX_BYTES = 16 * 1024 * 1024;
const BLOCKED_DOWNLOAD_EXT = new Set([
  'exe', 'bat', 'cmd', 'com', 'msi', 'ps1', 'js', 'mjs', 'cjs', 'jse', 'vbs', 'vbe', 'wsf', 'wsh',
  'jar', 'dmg', 'lnk', 'scr', 'pif', 'reg', 'hta', 'cpl', 'dll', 'app', 'deb', 'rpm', 'pkg',
]);

/** JSON 值的嵌套深度。 */
function depthOf(value: unknown, seen = 0): number {
  if (seen > 32 || !value || typeof value !== 'object') return seen;
  let max = seen + 1;
  const children: unknown[] = Array.isArray(value) ? value : Object.values(value);
  for (const child of children) max = Math.max(max, depthOf(child, seen + 1));
  return max;
}

async function sessionBindingsOf(
  deps: WeaveServerDeps,
  sessionId: string,
  src: Harness,
  projectPath: string,
): Promise<WidgetBinding[]> {
  const transcriptPath = deps.sessionProbe?.transcriptPathOf(sessionId) ?? null;
  const stored = deps.transcriptStore
    ? await deps.transcriptStore.widgets(sessionId, src, transcriptPath)
    : null;
  const surface = widgetSurfaceFor(src);
  const calls = stored ?? (surface ? await surface.sessionWidgets({ sessionId, transcriptPath }) : null);
  return calls ? resolveBindings(calls, src, projectPath) : [];
}

function withInstanceStates(
  deps: WeaveServerDeps,
  sessionId: string,
  bindings: WidgetBinding[],
): WidgetBinding[] {
  const instances = deps.widgetStates?.instances(sessionId);
  if (!instances || instances.size === 0) return bindings;
  return bindings.map((b) => {
    const row = instances.get(b.callId);
    return row
      ? { ...b, consumed: true, consumedAt: row.consumedAt, consumedSummary: row.summary }
      : b;
  });
}

/** 响应里的绑定不重复带 input/status/output（调用清单 calls 已有）。 */
function compactBindingOf(binding: WidgetBinding): Omit<WidgetBinding, 'input' | 'status' | 'output'> {
  const { input: _input, status: _status, output: _output, ...rest } = binding;
  return rest;
}

export function downloadNameOf(uri: string, fallback = 'download'): string {
  let raw = '';
  if (!uri.startsWith('data:')) {
    try {
      const u = new URL(uri);
      raw = decodeURIComponent(u.pathname.split('/').filter(Boolean).pop() ?? '');
    } catch {
      const last = uri.split(/[\\/]/).pop() ?? '';
      try {
        raw = decodeURIComponent(last);
      } catch {
        raw = last;
      }
    }
  }
  let name = raw.replace(/[\\/:*?"<>|\x00-\x1f]/g, '_').replace(/^\.+/, '').trim();
  if (!name) name = fallback.replace(/[\\/:*?"<>|\x00-\x1f]/g, '_').replace(/^\.+/, '').trim() || 'download';
  return name.slice(0, 120);
}

export function isBlockedDownloadName(name: string): boolean {
  const ext = name.includes('.') ? name.split('.').pop()!.toLowerCase() : '';
  return BLOCKED_DOWNLOAD_EXT.has(ext);
}

type ContextRender =
  | { ok: true; text: string | null }
  | { ok: false; error: string };

/** `ui/update-model-context` 文本化：text/内嵌文本资源 + structuredContent JSON；空 = 清空。 */
export function renderModelContext(content: unknown, structuredContent: unknown): ContextRender {
  const rawBlocks = content === undefined ? [] : Array.isArray(content) ? content : [content];
  const parts: string[] = [];
  for (const raw of rawBlocks) {
    if (!raw || typeof raw !== 'object') return { ok: false, error: 'Invalid content block' };
    const block = raw as Record<string, unknown>;
    if (block.type === 'text') {
      if (typeof block.text !== 'string') return { ok: false, error: 'Invalid text content block' };
      if (block.text) parts.push(block.text);
      continue;
    }
    if (block.type === 'resource') {
      const resource = block.resource as Record<string, unknown> | undefined;
      if (resource && typeof resource.text === 'string') {
        if (resource.text) parts.push(resource.text);
        continue;
      }
      return { ok: false, error: 'Binary or link resources are not supported in model context' };
    }
    return { ok: false, error: `Unsupported content block type: ${String(block.type ?? '')}` };
  }
  if (structuredContent !== undefined) parts.push(JSON.stringify(structuredContent));
  const text = parts.join('\n\n');
  if (Buffer.byteLength(text, 'utf8') > WIDGET_CONTEXT_MAX_BYTES) {
    return { ok: false, error: 'Model context exceeds size limit' };
  }
  return { ok: true, text: text || null };
}

/**
 * MCP App widget 路由：载体调用清单、工具调用代理、数据读写（SEP-1865 state）。
 * 返回 true = 本路由认领。
 */
export async function handleSessionWidgetRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  deps: WeaveServerDeps,
  pathname: string,
  url: URL,
): Promise<boolean> {
  // ---- MCP App widget：载体调用清单（tools/list 工具声明为主，结果证据兜底）----
  const widgetsMatch = pathname.match(/^\/sessions\/([^/]+)\/widgets$/);
  if (widgetsMatch && req.method === 'GET') {
    const sessionId = decodeURIComponent(widgetsMatch[1]!);
    const project = projectOfSession(res, deps, sessionId);
    if (!project) return true;
    const src = await latestHarnessOf(deps, sessionId);
    const transcriptPath = deps.sessionProbe?.transcriptPathOf(sessionId) ?? null;
    const stored = src && deps.transcriptStore
      ? await deps.transcriptStore.widgets(sessionId, src, transcriptPath)
      : null;
    const surface = src ? widgetSurfaceFor(src) : null;
    if (!stored && !surface) {
      sendJson(res, 200, { supported: false, calls: null });
      return true;
    }
    const calls = stored ?? (surface ? await surface.sessionWidgets({ sessionId, transcriptPath }) : null);
    if (!calls) {
      sendJson(res, 200, { supported: true, calls: null });
      return true;
    }
    const bindings = withInstanceStates(deps, sessionId, await resolveBindings(calls, src!, project.path));
    sendJson(res, 200, { supported: true, calls, bindings: bindings.map(compactBindingOf) });
    return true;
  }

  // ---- widget → host 工具调用代理：同 server 且工具 _meta.ui.visibility 含 app ----
  const widgetToolCallMatch = pathname.match(/^\/sessions\/([^/]+)\/widgets\/tool-call$/);
  if (widgetToolCallMatch && req.method === 'POST') {
    const sessionId = decodeURIComponent(widgetToolCallMatch[1]!);
    const project = projectOfSession(res, deps, sessionId);
    if (!project) return true;
    const src = await latestHarnessOf(deps, sessionId);
    if (!src) {
      sendJson(res, 409, { error: 'Session harness unknown' });
      return true;
    }
    let body: { server?: unknown; tool?: unknown; args?: unknown; resourceUri?: unknown; callId?: unknown };
    try {
      body = JSON.parse(await readBody(req)) as typeof body;
    } catch {
      sendJson(res, 400, { error: 'Invalid JSON body' });
      return true;
    }
    const server = typeof body.server === 'string' ? body.server : '';
    const tool = typeof body.tool === 'string' ? body.tool : '';
    const requestedResourceUri = typeof body.resourceUri === 'string' ? body.resourceUri : '';
    const callId = typeof body.callId === 'string' ? body.callId : '';
    if (!server || !tool || !requestedResourceUri || !callId) {
      sendJson(res, 400, { error: 'Missing "server", "tool", "resourceUri" or "callId"' });
      return true;
    }
    const argsStr = JSON.stringify(body.args ?? {});
    if (argsStr.length > WIDGET_ARGS_MAX_BYTES || depthOf(body.args ?? {}) > WIDGET_ARGS_MAX_DEPTH) {
      sendJson(res, 413, { error: 'Widget tool-call args exceed limits' });
      return true;
    }
    const cfg = await widgetServerConfigOf(src, server, project.path);
    if (!cfg) {
      sendJson(res, 404, { error: `MCP server "${server}" is not configured` });
      return true;
    }
    const bindings = src ? await sessionBindingsOf(deps, sessionId, src, project.path) : [];
    const originBound = bindings.some(
      (b) =>
        b.callId === callId &&
        b.server === server &&
        b.widget?.resourceUri === requestedResourceUri,
    );
    if (!originBound) {
      sendJson(res, 403, { error: `Widget "${requestedResourceUri}" is not bound to server "${server}"` });
      return true;
    }
    if (deps.widgetStates?.instance(sessionId, callId)) {
      sendJson(res, 409, { error: 'Widget instance is read-only (already completed)' });
      return true;
    }
    const callable = await appCallableToolOf(src, server, tool, project.path);
    if (!callable || !callable.allowed) {
      sendJson(res, 403, { error: `Tool "${server}/${tool}" is not visible to apps` });
      return true;
    }
    const canonicalTool = callable.canonicalTool;
    try {
      const result = await callMcpTool(server, cfg, canonicalTool, body.args ?? {});
      sendJson(res, 200, { result });
    } catch (err) {
      sendJson(res, 502, { error: err instanceof Error ? err.message : 'MCP tool call failed' });
    }
    return true;
  }

  // ---- View tools/list 代理（serverTools）：只出 visibility 含 app 的工具 ----
  const widgetToolsMatch = pathname.match(/^\/sessions\/([^/]+)\/widgets\/tools$/);
  if (widgetToolsMatch && req.method === 'POST') {
    const sessionId = decodeURIComponent(widgetToolsMatch[1]!);
    const project = projectOfSession(res, deps, sessionId);
    if (!project) return true;
    const src = await latestHarnessOf(deps, sessionId);
    if (!src) {
      sendJson(res, 409, { error: 'Session harness unknown' });
      return true;
    }
    let body: { server?: unknown; resourceUri?: unknown };
    try {
      body = JSON.parse(await readBody(req)) as typeof body;
    } catch {
      sendJson(res, 400, { error: 'Invalid JSON body' });
      return true;
    }
    const server = typeof body.server === 'string' ? body.server : '';
    const resourceUri = typeof body.resourceUri === 'string' ? body.resourceUri : '';
    if (!server || !resourceUri) {
      sendJson(res, 400, { error: 'Missing "server" or "resourceUri"' });
      return true;
    }
    const bindings = await sessionBindingsOf(deps, sessionId, src, project.path);
    if (!bindings.some((b) => b.server === server && b.widget?.resourceUri === resourceUri)) {
      sendJson(res, 403, { error: `Widget "${resourceUri}" is not bound to server "${server}"` });
      return true;
    }
    const tools = await appToolsOf(src, server, project.path);
    if (!tools) {
      sendJson(res, 404, { error: `MCP server "${server}" is not configured` });
      return true;
    }
    sendJson(res, 200, { tools });
    return true;
  }

  // ---- View ui/download-file：服务端解析 EmbeddedResource / ResourceLink 并限体积 ----
  const widgetDownloadMatch = pathname.match(/^\/sessions\/([^/]+)\/widgets\/download$/);
  if (widgetDownloadMatch && req.method === 'POST') {
    const sessionId = decodeURIComponent(widgetDownloadMatch[1]!);
    const project = projectOfSession(res, deps, sessionId);
    if (!project) return true;
    const src = await latestHarnessOf(deps, sessionId);
    if (!src) {
      sendJson(res, 409, { error: 'Session harness unknown' });
      return true;
    }
    let body: { server?: unknown; resourceUri?: unknown; contents?: unknown };
    try {
      body = JSON.parse(await readBody(req)) as typeof body;
    } catch {
      sendJson(res, 400, { error: 'Invalid JSON body' });
      return true;
    }
    const server = typeof body.server === 'string' ? body.server : '';
    const resourceUri = typeof body.resourceUri === 'string' ? body.resourceUri : '';
    if (!server || !resourceUri) {
      sendJson(res, 400, { error: 'Missing "server" or "resourceUri"' });
      return true;
    }
    if (!Array.isArray(body.contents) || body.contents.length === 0) {
      sendJson(res, 400, { error: 'Missing "contents" array' });
      return true;
    }
    if (body.contents.length > DOWNLOAD_MAX_FILES) {
      sendJson(res, 413, { error: `Too many files (max ${DOWNLOAD_MAX_FILES})` });
      return true;
    }
    const bindings = await sessionBindingsOf(deps, sessionId, src, project.path);
    if (!bindings.some((b) => b.server === server && b.widget?.resourceUri === resourceUri)) {
      sendJson(res, 403, { error: `Widget "${resourceUri}" is not bound to server "${server}"` });
      return true;
    }
    const cfg = await widgetServerConfigOf(src, server, project.path);
    if (!cfg) {
      sendJson(res, 404, { error: `MCP server "${server}" is not configured` });
      return true;
    }
    const files: Array<{ name: string; mimeType: string; data: string }> = [];
    let totalBytes = 0;
    for (const raw of body.contents) {
      if (!raw || typeof raw !== 'object') {
        sendJson(res, 400, { error: 'Invalid download content item' });
        return true;
      }
      const item = raw as Record<string, unknown>;
      let name = 'download';
      let mimeType = 'application/octet-stream';
      let data: Buffer;
      if (item.type === 'resource') {
        const resource = item.resource as Record<string, unknown> | undefined;
        if (!resource || typeof resource !== 'object') {
          sendJson(res, 400, { error: 'Invalid embedded resource' });
          return true;
        }
        const uri = typeof resource.uri === 'string' ? resource.uri : '';
        if (!uri) {
          sendJson(res, 400, { error: 'Embedded resource missing uri' });
          return true;
        }
        name = downloadNameOf(uri);
        if (typeof resource.mimeType === 'string' && resource.mimeType) mimeType = resource.mimeType;
        if (typeof resource.blob === 'string') {
          const blob = resource.blob.replace(/\s+/g, '');
          if (!blob || blob.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(blob)) {
            sendJson(res, 400, { error: 'Invalid resource blob base64' });
            return true;
          }
          data = Buffer.from(blob, 'base64');
        } else if (typeof resource.text === 'string') {
          data = Buffer.from(resource.text, 'utf8');
        } else {
          sendJson(res, 400, { error: 'Embedded resource needs text or blob' });
          return true;
        }
      } else if (item.type === 'resource_link') {
        const uri = typeof item.uri === 'string' ? item.uri : '';
        if (!uri) {
          sendJson(res, 400, { error: 'resource_link missing uri' });
          return true;
        }
        name = downloadNameOf(
          uri,
          typeof item.name === 'string' && item.name ? item.name : 'download',
        );
        try {
          const resolved = await readMcpResourceBytes(server, cfg, uri);
          data = resolved.data;
          if (resolved.mimeType) mimeType = resolved.mimeType;
          else if (typeof item.mimeType === 'string' && item.mimeType) mimeType = item.mimeType;
        } catch (err) {
          sendJson(res, 502, { error: err instanceof Error ? err.message : 'MCP resource read failed' });
          return true;
        }
      } else {
        sendJson(res, 400, { error: `Unsupported download content type: ${String(item.type ?? '')}` });
        return true;
      }
      if (isBlockedDownloadName(name)) {
        sendJson(res, 400, { error: `Blocked file type: ${name}` });
        return true;
      }
      totalBytes += data.length;
      if (totalBytes > DOWNLOAD_MAX_BYTES) {
        sendJson(res, 413, { error: 'Download contents exceed size limit' });
        return true;
      }
      files.push({ name, mimeType, data: data.toString('base64') });
    }
    sendJson(res, 200, { files });
    return true;
  }

  // ---- widget → host 模型上下文（ui/update-model-context）：顺延到下一次可注入事件 ----
  const widgetContextMatch = pathname.match(/^\/sessions\/([^/]+)\/widgets\/model-context$/);
  if (widgetContextMatch && req.method === 'POST') {
    const sessionId = decodeURIComponent(widgetContextMatch[1]!);
    const project = projectOfSession(res, deps, sessionId);
    if (!project) return true;
    const src = await latestHarnessOf(deps, sessionId);
    if (!src) {
      sendJson(res, 409, { error: 'Session harness unknown' });
      return true;
    }
    let body: {
      server?: unknown;
      resourceUri?: unknown;
      content?: unknown;
      structuredContent?: unknown;
      callId?: unknown;
    };
    try {
      body = JSON.parse(await readBody(req)) as typeof body;
    } catch {
      sendJson(res, 400, { error: 'Invalid JSON body' });
      return true;
    }
    const server = typeof body.server === 'string' ? body.server : '';
    const resourceUri = typeof body.resourceUri === 'string' ? body.resourceUri : '';
    const callId = typeof body.callId === 'string' ? body.callId : '';
    if (!server || !resourceUri) {
      sendJson(res, 400, { error: 'Missing "server" or "resourceUri"' });
      return true;
    }
    const bindings = await sessionBindingsOf(deps, sessionId, src, project.path);
    const bound = bindings.find(
      (b) =>
        b.server === server &&
        b.widget?.resourceUri === resourceUri &&
        (callId === '' || b.callId === callId),
    );
    if (!bound) {
      sendJson(res, 403, { error: `Widget "${resourceUri}" is not bound to server "${server}"` });
      return true;
    }
    if (callId && deps.widgetStates?.instance(sessionId, callId)) {
      sendJson(res, 409, { error: 'Widget instance is read-only (already completed)' });
      return true;
    }
    const rendered = renderModelContext(body.content, body.structuredContent);
    if (!rendered.ok) {
      sendJson(res, 400, { error: rendered.error });
      return true;
    }
    const hooksDir = deps.hooksDir ?? hooksRoot();
    const key = `mcp-app-context:${server}:${resourceUri}`;
    if (rendered.text == null) {
      removeOutboxKey(hooksDir, project.token, sessionId, key);
    } else {
      appendOutbox(hooksDir, project.token, [
        { sessionId, key, text: `[MCP App context: ${server}]\n${rendered.text}` },
      ]);
    }
    sendJson(res, 200, { ok: true });
    return true;
  }

  // ---- MCP App 实例一次性封口：用户提交成功后标记该 callId 已完成（旧卡片只读）----
  const widgetConsumeMatch = pathname.match(/^\/sessions\/([^/]+)\/widgets\/consume$/);
  if (widgetConsumeMatch && req.method === 'POST') {
    const sessionId = decodeURIComponent(widgetConsumeMatch[1]!);
    const project = projectOfSession(res, deps, sessionId);
    if (!project) return true;
    const src = await latestHarnessOf(deps, sessionId);
    if (!src) {
      sendJson(res, 409, { error: 'Session harness unknown' });
      return true;
    }
    if (!deps.widgetStates) {
      sendJson(res, 503, { error: 'Widget state subsystem unavailable' });
      return true;
    }
    let body: { callId?: unknown; summary?: unknown };
    try {
      body = JSON.parse(await readBody(req)) as typeof body;
    } catch {
      sendJson(res, 400, { error: 'Invalid JSON body' });
      return true;
    }
    const callId = typeof body.callId === 'string' ? body.callId : '';
    if (!callId) {
      sendJson(res, 400, { error: 'Missing "callId"' });
      return true;
    }
    const bindings = await sessionBindingsOf(deps, sessionId, src, project.path);
    if (!bindings.some((b) => b.callId === callId && b.widget != null)) {
      sendJson(res, 404, { error: `Widget call "${callId}" not found` });
      return true;
    }
    const summary = typeof body.summary === 'string' ? body.summary.slice(0, 4000) : null;
    const row = deps.widgetStates.consumeInstance(sessionId, callId, summary);
    sendJson(res, 200, { ok: true, consumedAt: row.consumedAt });
    return true;
  }

  // ---- widget 数据读写（SEP-1865 state）：透明 JSON blob，跟会话走 ----
  const widgetStateMatch = pathname.match(/^\/sessions\/([^/]+)\/widgets\/state$/);
  if (widgetStateMatch) {
    const sessionId = decodeURIComponent(widgetStateMatch[1]!);
    if (!projectOfSession(res, deps, sessionId)) return true;
    const uri = url.searchParams.get('uri') ?? '';
    if (!uri.startsWith('ui://')) {
      sendJson(res, 400, { error: 'Missing "uri" (ui:// scheme) query parameter' });
      return true;
    }
    if (!deps.widgetStates) {
      sendJson(res, 503, { error: 'Widget state subsystem unavailable' });
      return true;
    }
    if (req.method === 'GET') {
      const row = deps.widgetStates.get(sessionId, uri);
      sendJson(res, 200, { state: row ? JSON.parse(row.state) : null, updatedAt: row?.updatedAt ?? null });
      return true;
    }
    if (req.method === 'PUT') {
      let body: unknown;
      try {
        body = JSON.parse(await readBody(req));
      } catch {
        sendJson(res, 400, { error: 'Invalid JSON body' });
        return true;
      }
      const stateStr = JSON.stringify(body ?? null);
      if (stateStr.length > WIDGET_STATE_MAX_BYTES) {
        sendJson(res, 413, { error: 'Widget state exceeds size limit' });
        return true;
      }
      const row = deps.widgetStates.upsert(sessionId, uri, stateStr);
      sendJson(res, 200, { state: JSON.parse(row.state), updatedAt: row.updatedAt });
      return true;
    }
  }

  return false;
}
