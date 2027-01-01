import type { IncomingMessage, ServerResponse } from 'node:http';
import type { WeaveServerDeps } from '../server.js';
import { sendJson } from '../http.js';
import { isSystemLogWindow } from '../system-log.js';

/** GET /system-logs?window=1h|6h|24h：系统关键日志（仅内存/小时缓存，不扫库）。 */
export async function handleSystemLogRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  deps: WeaveServerDeps,
  pathname: string,
  url: URL,
): Promise<boolean> {
  if (pathname !== '/system-logs' || req.method !== 'GET') return false;
  if (!deps.systemLogs) {
    sendJson(res, 503, { error: 'System logs unavailable' });
    return true;
  }
  const raw = url.searchParams.get('window') ?? '1h';
  if (!isSystemLogWindow(raw)) {
    sendJson(res, 400, { error: 'Invalid window (expected 1h | 6h | 24h)' });
    return true;
  }
  sendJson(res, 200, deps.systemLogs.query(raw));
  return true;
}
