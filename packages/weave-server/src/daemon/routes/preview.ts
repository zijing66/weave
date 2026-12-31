import type { IncomingMessage, ServerResponse } from 'node:http';
import type { WeaveServerDeps } from '../server.js';
import { readBody, sendJson } from '../http.js';
import { previewCapabilities } from '../../runtime/screen/capabilities.js';
import { discoverPreviewTargets } from '../../runtime/screen/discover.js';
import { screenTargetHealthOf } from '../../runtime/screen/lifecycle.js';
import { applyPreviewHealth } from '../preview-targets-refresher.js';
import { toolPreviewFor } from '../tool-previews.js';
import type { NormalizedHookPayload } from '../../hooks/types.js';

/**
 * 实时预览域：能力探测（dashboard 门内）。信令与 JPEG 通道走 WS，在
 * ws-endpoint 的 upgrade 路由里另接。
 */

const PREVIEW_TOOL_LOOKBACK_MS = 10 * 60_000;

/** 页面刷新后前端内存里的 previewSince 丢了：从最近预览类工具事件推出同一段窗口的起点。 */
function derivedPreviewSince(deps: WeaveServerDeps, sessionId: string): number | undefined {
  const rows = deps.hookEvents?.listBySession(sessionId, 200, undefined, ['PreToolUse', 'PostToolUse']) ?? [];
  const previewTimes: number[] = [];
  for (const row of rows) {
    try {
      const payload = JSON.parse(row.payload) as NormalizedHookPayload;
      if (toolPreviewFor(row.source, payload)?.opensPreview !== true) continue;
      const at = Date.parse(row.createdAt);
      if (Number.isFinite(at)) previewTimes.push(at);
    } catch {
      // 坏载荷跳过
    }
  }
  if (previewTimes.length === 0) return undefined;
  let since = previewTimes[previewTimes.length - 1]!;
  for (let i = previewTimes.length - 2; i >= 0; i -= 1) {
    if (since - previewTimes[i]! > PREVIEW_TOOL_LOOKBACK_MS) break;
    since = previewTimes[i]!;
  }
  return since;
}

export async function handlePreviewRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  deps: WeaveServerDeps,
  pathname: string,
  url: URL,
): Promise<boolean> {
  if (pathname === '/preview/capabilities' && req.method === 'GET') {
    sendJson(res, 200, await previewCapabilities(url.searchParams.get('probe') === '1'));
    return true;
  }
  if (pathname === '/preview-targets' && req.method === 'GET') {
    const sessionId = url.searchParams.get('sessionId')?.trim() || undefined;
    if (sessionId) {
      if (!deps.hookSessions) {
        sendJson(res, 503, { error: 'Hooks subsystem unavailable' });
        return true;
      }
      const session = deps.hookSessions.getBySessionId(sessionId);
      const unbound = session ? null : (deps.unboundInstanceOf?.(sessionId) ?? null);
      if (!session && !unbound) {
        sendJson(res, 404, { error: 'Session not found' });
        return true;
      }
    }
    const sinceRaw = url.searchParams.get('since');
    const sinceParam = sinceRaw ? Number(sinceRaw) : undefined;
    const since =
      sessionId !== undefined
        ? derivedPreviewSince(deps, sessionId) ??
          (sinceParam !== undefined && Number.isFinite(sinceParam) && sinceParam > 0 ? sinceParam : undefined)
        : undefined;
    const scope =
      sessionId !== undefined
        ? {
            sessionId,
            ...(since !== undefined ? { since } : {}),
          }
        : undefined;
    const targets = await discoverPreviewTargets(deps, scope);
    sendJson(res, 200, {
      targets: applyPreviewHealth(targets, screenTargetHealthOf, Date.now()),
    });
    return true;
  }
  if (pathname === '/preview-targets/watch' && req.method === 'POST') {
    let active = false;
    try {
      const body = JSON.parse((await readBody(req)) || '{}') as { active?: boolean };
      active = body.active === true;
    } catch {
      active = false;
    }
    if (!deps.previewRefresher) {
      sendJson(res, 200, { ok: false });
      return true;
    }
    deps.previewRefresher.setWatching(active);
    sendJson(res, 200, { ok: true });
    return true;
  }
  return false;
}
