import type { IncomingMessage, ServerResponse } from 'node:http';
import { Readable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { handleHooksRoutes } from '../hooks-routes.js';
import { handleSystemLogRoutes } from '../routes/system-logs.js';
import type { WeaveServerDeps } from '../server.js';
import { SystemLogStore } from '../system-log.js';

/** GET /system-logs：窗口枚举校验、缺存储 503、路径归 hooks 路由器所有。 */

const call = async (
  deps: WeaveServerDeps,
  search: string,
): Promise<{ status: number; body: unknown }> => {
  const req = Readable.from([Buffer.from('')]) as unknown as IncomingMessage;
  req.method = 'GET';
  const res = {
    statusCode: 0,
    setHeader: () => {},
    end: (chunk?: unknown) => {
      res.body = typeof chunk === 'string' ? JSON.parse(chunk) : null;
    },
    body: null as unknown,
  };
  const url = new URL(`/system-logs${search}`, 'http://x');
  await handleHooksRoutes(req, res as unknown as ServerResponse, deps, url.pathname, url);
  return { status: res.statusCode, body: res.body };
};

describe('GET /system-logs', () => {
  it('默认 1h；非法窗口 400；未装配存储 503', async () => {
    const store = new SystemLogStore({ dir: null });
    store.emit({ level: 'warn', category: 'memory', code: 'session.evicted', title: 'evicted', sessionId: 's1' });
    const ok = await call({ systemLogs: store } as WeaveServerDeps, '');
    expect(ok.status).toBe(200);
    expect(ok.body).toMatchObject({ window: '1h', totals: { warn: 1 } });
    expect(await call({ systemLogs: store } as WeaveServerDeps, '?window=2h')).toMatchObject({ status: 400 });
    expect(await call({} as WeaveServerDeps, '')).toMatchObject({ status: 503 });
  });

  it('非本路径不处理', async () => {
    const res = {
      statusCode: 0,
      setHeader: () => {},
      end: () => {},
    } as unknown as ServerResponse;
    const req = Readable.from([]) as unknown as IncomingMessage;
    req.method = 'GET';
    const url = new URL('/system-logs/other', 'http://x');
    expect(await handleSystemLogRoutes(req, res, {} as WeaveServerDeps, url.pathname, url)).toBe(false);
    expect(res.statusCode).toBe(0);
  });
});
