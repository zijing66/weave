import type { IncomingMessage, ServerResponse } from 'node:http';
import type { WeaveServerDeps } from '../../server.js';
import { readBody, sendJson } from '../../http.js';

/**
 * 公开 webhook 触发路由：token 即凭证（认证门在 server.ts 的 isPublicRequest 放行）。
 * 返回 true = 本路由认领。
 */
export async function handleOrchestrationWebhookRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  deps: WeaveServerDeps,
  pathname: string,
): Promise<boolean> {
  // ---- 公开 webhook 触发：token 即凭证（认证门在 server.ts 的 isPublicRequest 放行）----
  const webhookMatch = pathname.match(/^\/webhooks\/orchestrate\/([A-Za-z0-9_-]+)$/);
  if (webhookMatch && req.method === 'POST') {
    if (!deps.orchestrations || !deps.orchestrationEngine) {
      sendJson(res, 503, { error: 'Messaging subsystem unavailable' });
      return true;
    }
    const hit = deps.orchestrations.getByNodeToken(webhookMatch[1]!);
    if (!hit) {
      sendJson(res, 404, { error: 'Unknown webhook token' });
      return true;
    }
    // 载荷随该入口的出边正文下发（空则只发边正文）。
    const payload = (await readBody(req)).trim().slice(0, 20_000);
    const result = await deps.orchestrationEngine.start(hit.row.id, 'webhook', payload || undefined, [
      hit.nodeId,
    ]);
    if (!result.ok) {
      sendJson(res, result.status, { error: result.error });
      return true;
    }
    sendJson(res, 202, { ok: true, runId: result.runId });
    return true;
  }

  return false;
}
