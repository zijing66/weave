import type { IncomingMessage, ServerResponse } from 'node:http';
import type { WeaveServerDeps } from '../../server.js';
import { readBody, sendJson } from '../../http.js';
import { widgetSurfaceFor } from '../../../surfaces.js';
import { normalizedToolName, resolveBindings, widgetServerConfigOf, callMcpTool } from '../../widgets/binding.js';
import { latestHarnessOf, projectOfSession } from './context.js';

/** widget → host 工具调用代理的入参闸（widget 是第三方面，不该塞进无限体量）。 */
const WIDGET_ARGS_MAX_BYTES = 64 * 1024;
const WIDGET_ARGS_MAX_DEPTH = 8;
/** widget state 的落库体量闸（透明 JSON blob，防历史值无限膨胀）。 */
const WIDGET_STATE_MAX_BYTES = 256 * 1024;

/** JSON 值的嵌套深度。 */
function depthOf(value: unknown, seen = 0): number {
  if (seen > 32 || !value || typeof value !== 'object') return seen;
  let max = seen + 1;
  const children: unknown[] = Array.isArray(value) ? value : Object.values(value);
  for (const child of children) max = Math.max(max, depthOf(child, seen + 1));
  return max;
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
  // ---- MCP App widget：载体调用清单（绑定解析归 daemon，claude 转录不落 _meta）----
  const widgetsMatch = pathname.match(/^\/sessions\/([^/]+)\/widgets$/);
  if (widgetsMatch && req.method === 'GET') {
    const sessionId = decodeURIComponent(widgetsMatch[1]!);
    const project = projectOfSession(res, deps, sessionId);
    if (!project) return true;
    const src = latestHarnessOf(deps, sessionId);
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
    const bindings = await resolveBindings(calls, src!, project.path);
    sendJson(res, 200, { supported: true, calls, bindings });
    return true;
  }

  // ---- widget → host 工具调用代理：widget 只能调自己绑定过的 (server, tool) ----
  const widgetToolCallMatch = pathname.match(/^\/sessions\/([^/]+)\/widgets\/tool-call$/);
  if (widgetToolCallMatch && req.method === 'POST') {
    const sessionId = decodeURIComponent(widgetToolCallMatch[1]!);
    const project = projectOfSession(res, deps, sessionId);
    if (!project) return true;
    const src = latestHarnessOf(deps, sessionId);
    if (!src) {
      sendJson(res, 409, { error: 'Session harness unknown' });
      return true;
    }
    let body: { server?: unknown; tool?: unknown; args?: unknown; resourceUri?: unknown };
    try {
      body = JSON.parse(await readBody(req)) as typeof body;
    } catch {
      sendJson(res, 400, { error: 'Invalid JSON body' });
      return true;
    }
    const server = typeof body.server === 'string' ? body.server : '';
    const tool = typeof body.tool === 'string' ? body.tool : '';
    const requestedResourceUri = typeof body.resourceUri === 'string' ? body.resourceUri : '';
    if (!server || !tool) {
      sendJson(res, 400, { error: 'Missing "server" or "tool"' });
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
    // 闸①：(server, tool) 必须在该会话绑定的 widget 工具面内——绑定工具或该
    // widget 声明的 cardTools；widget 不能借此面调任意工具。
    const transcriptPath = deps.sessionProbe?.transcriptPathOf(sessionId) ?? null;
    const stored = deps.transcriptStore
      ? await deps.transcriptStore.widgets(sessionId, src, transcriptPath)
      : null;
    const surface = widgetSurfaceFor(src);
    const calls = stored ?? (surface ? await surface.sessionWidgets({ sessionId, transcriptPath }) : null);
    const requestedNorm = normalizedToolName(tool);
    const boundCall = calls?.find((c) => c.server === server && normalizedToolName(c.tool) === requestedNorm);
    const bindings = calls ? await resolveBindings(calls, src, project.path) : [];
    const widgetBindings = bindings.filter(
      (b) => b.server === server && b.widget != null && (!requestedResourceUri || b.widget.resourceUri === requestedResourceUri),
    );
    const boundBinding = boundCall
      ? widgetBindings.find((b) => b.callId === boundCall.callId) ?? null
      : null;
    const cardTool = widgetBindings
      .flatMap((b) => b.widget?.cardTools ?? [])
      .find((name) => normalizedToolName(name) === requestedNorm);
    if (!boundBinding && !cardTool) {
      sendJson(res, 403, { error: `Tool "${server}/${tool}" is not allowed for this widget` });
      return true;
    }
    const canonicalTool = boundBinding?.tool ?? cardTool ?? tool;
    try {
      const result = await callMcpTool(server, cfg, canonicalTool, body.args ?? {});
      sendJson(res, 200, { result });
    } catch (err) {
      sendJson(res, 502, { error: err instanceof Error ? err.message : 'MCP tool call failed' });
    }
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
