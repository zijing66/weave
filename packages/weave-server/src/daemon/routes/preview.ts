import type { IncomingMessage, ServerResponse } from 'node:http';
import type { WeaveServerDeps } from '../server.js';
import { readBody, sendJson } from '../http.js';
import { previewCapabilities } from '../../runtime/screen/capabilities.js';
import { discoverPreviewTargets } from '../../runtime/screen/discover.js';
import { screenTargetHealthOf } from '../../runtime/screen/lifecycle.js';
import { applyPreviewHealth } from '../preview-targets-refresher.js';

/**
 * 实时预览域：能力探测（dashboard 门内）。信令与 JPEG 通道走 WS，在
 * ws-endpoint 的 upgrade 路由里另接。
 */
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
    const since = sinceRaw ? Number(sinceRaw) : undefined;
    const scope =
      sessionId !== undefined
        ? {
            sessionId,
            ...(since !== undefined && Number.isFinite(since) && since > 0 ? { since } : {}),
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
