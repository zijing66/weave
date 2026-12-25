import { promises as fsp } from 'node:fs';
import path from 'node:path';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { McpServerConfig } from '@weavecode/harness';
import { isHarness, VISUALIZATION_PROTOCOL, type Harness } from '@weavecode/core';
import type { WeaveServerDeps } from '../server.js';
import { sendJson } from '../http.js';
import { widgetCacheFileOf, widgetHtmlOf } from '../widgets/binding.js';
import { getWidgetsCacheDir } from '../../db/paths.js';
import { projectInScope } from '../caller-scope.js';

/**
 * widget 只读端点：按 ui:// 资源 URI 回 HTML（JSON 包裹）。URI 只作缓存键
 * （sha256 文件名寻址），HTML 本体来自 daemon MCP client 对 server 的
 * resources/read——本路由不读任意文件，无白名单判界面。
 */

const UI_SCHEME = 'ui://';

async function cachedMtimeOf(uri: string, scope: string): Promise<number | null> {
  const file = path.join(getWidgetsCacheDir(), widgetCacheFileOf(uri, scope));
  try {
    const stat = await fsp.stat(file);
    return Math.floor(stat.mtimeMs);
  } catch {
    return null;
  }
}

export async function handleWidgetRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  deps: WeaveServerDeps,
  pathname: string,
  url: URL,
): Promise<boolean> {
  if (pathname !== '/widgets/fragment' || req.method !== 'GET') return false;
  const uri = url.searchParams.get('uri') ?? '';
  const harnessRaw = url.searchParams.get('harness') ?? '';
  const server = url.searchParams.get('server') ?? '';
  if (!uri.startsWith(UI_SCHEME) || !server) {
    sendJson(res, 400, {
      error: 'Missing "uri" (ui:// scheme) or "server" query parameter',
    });
    return true;
  }
  if (!harnessRaw) {
    sendJson(res, 400, { error: 'Missing "harness" query parameter' });
    return true;
  }
  if (!isHarness(harnessRaw)) {
    sendJson(res, 400, { error: 'Invalid "harness"' });
    return true;
  }
  const harness: Harness = harnessRaw;

  const projectIdRaw = url.searchParams.get('projectId');
  let projectPath: string;
  if (projectIdRaw) {
    const id = Number(projectIdRaw);
    const project = Number.isInteger(id) && id > 0 ? deps.projects.getById(id) : undefined;
    if (!project) {
      sendJson(res, 404, { error: 'Project not found' });
      return true;
    }
    if (!projectInScope(project.id)) {
      sendJson(res, 403, { error: 'project outside the scope of this token' });
      return true;
    }
    projectPath = project.path;
  } else {
    sendJson(res, 400, { error: 'Missing "projectId" query parameter' });
    return true;
  }

  // server 连接配置从该项目档读（与绑定解析同一来源）；读不到 = server 未配置
  let cfg: McpServerConfig | null = null;
  try {
    const { readMcpRows } = await import('../../install/mcp-rows.js');
    cfg =
      (await readMcpRows(projectPath))
        .filter((row) => row.harness === harness)
        .find((row) => row.key === server)?.detail ?? null;
  } catch {
    cfg = null;
  }
  if (!cfg) {
    sendJson(res, 404, { error: `MCP server "${server}" is not configured for harness "${harness}"` });
    return true;
  }

  // mtime 条件轮询：缓存文件 mtime 与 since 相等 → 只回空壳（不触发重 read）
  const scope = `${harness}\u0000${projectIdRaw}\u0000${server}`;
  const sinceRaw = url.searchParams.get('mtime');
  const since = sinceRaw == null ? NaN : Number(sinceRaw);
  const cachedMtime = Number.isFinite(since) ? await cachedMtimeOf(uri, scope) : null;
  if (cachedMtime !== null && cachedMtime === since) {
    sendJson(res, 200, { unchanged: true, mtimeMs: cachedMtime });
    return true;
  }

  const html = await widgetHtmlOf(uri, cfg, server, scope);
  if (!html) {
    sendJson(res, 404, { error: `Widget resource "${uri}" is unavailable (server offline?)` });
    return true;
  }
  if (Buffer.byteLength(html.html, 'utf8') > VISUALIZATION_PROTOCOL.maxFragmentBytes) {
    sendJson(res, 413, {
      error: `Widget exceeds the ${VISUALIZATION_PROTOCOL.maxFragmentBytes / (1024 * 1024)} MB size limit`,
    });
    return true;
  }
  sendJson(res, 200, {
    html: html.html,
    mtimeMs: html.mtimeMs,
    connectDomains: html.connectDomains,
    availableDisplayModes: html.availableDisplayModes,
    preferredDisplayMode: html.preferredDisplayMode,
  });
  return true;
}
