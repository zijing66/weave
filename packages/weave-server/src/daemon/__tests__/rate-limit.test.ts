import { describe, it, expect } from 'vitest';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { RateLimiter, applyRateLimit } from '../rate-limit.js';

/** 通用接口限流：固定窗口 + 连续打满熔断 + key 隔离 + 切面闸。 */

describe('RateLimiter', () => {
  it('窗口内允许 limit 条，超出拒绝并给出等待毫秒', () => {
    const rl = new RateLimiter({ windowMs: 10_000, limit: 3 });
    expect(rl.check('a', 0).allowed).toBe(true);
    expect(rl.check('a', 1).allowed).toBe(true);
    expect(rl.check('a', 2).allowed).toBe(true);
    const denied = rl.check('a', 3);
    expect(denied.allowed).toBe(false);
    expect(denied.retryAfterMs).toBe(9_997);
  });

  it('窗口重置后放行', () => {
    const rl = new RateLimiter({ windowMs: 10_000, limit: 1 });
    expect(rl.check('a', 0).allowed).toBe(true);
    expect(rl.check('a', 5_000).allowed).toBe(false);
    expect(rl.check('a', 10_000).allowed).toBe(true);
  });

  it('连续打满 tripAfter 窗后熔断 cooldownWindows 窗', () => {
    const rl = new RateLimiter({ windowMs: 1_000, limit: 1, tripAfter: 2, cooldownWindows: 3 });
    expect(rl.check('a', 0).allowed).toBe(true);
    expect(rl.check('a', 500).allowed).toBe(false);
    // 第 2 窗打满 → 记一击
    expect(rl.check('a', 1_000).allowed).toBe(true);
    expect(rl.check('a', 1_500).allowed).toBe(false);
    // 第 3 窗开始熔断：本拍放行试探，随后整段熔断
    expect(rl.check('a', 2_000).allowed).toBe(true);
    const blocked = rl.check('a', 2_100);
    expect(blocked.allowed).toBe(false);
    expect(blocked.retryAfterMs).toBe(2_900);
    expect(rl.check('a', 4_900).allowed).toBe(false);
    expect(rl.check('a', 5_000).allowed).toBe(true);
  });

  it('key 互不牵连', () => {
    const rl = new RateLimiter({ windowMs: 10_000, limit: 1 });
    expect(rl.check('a', 0).allowed).toBe(true);
    expect(rl.check('a', 1).allowed).toBe(false);
    expect(rl.check('b', 1).allowed).toBe(true);
  });
});

describe('applyRateLimit', () => {
  const fakeReq = (ip: string, method = 'POST'): IncomingMessage =>
    ({ method, socket: { remoteAddress: ip } }) as unknown as IncomingMessage;
  const fakeRes = (): ServerResponse & { headers: Record<string, string>; body: string } => {
    const headers: Record<string, string> = {};
    const res = {
      headers,
      body: '',
      statusCode: 0,
      setHeader(k: string, v: string) {
        headers[k] = v;
      },
      end(chunk?: string) {
        res.body = chunk ?? '';
      },
    };
    return res as unknown as ServerResponse & { headers: Record<string, string>; body: string };
  };

  it('未登记的路由零开销放行', () => {
    const res = fakeRes();
    expect(applyRateLimit(fakeReq('10.0.0.1'), res, '/health', 'GET')).toBe(false);
    expect(res.statusCode).toBe(0);
  });

  it('登记路由超限回 429 + Retry-After', () => {
    const ip = '10.9.9.9';
    for (let i = 0; i < 8; i++) {
      expect(applyRateLimit(fakeReq(ip), fakeRes(), '/shares/danmaku', 'POST')).toBe(false);
    }
    const res = fakeRes();
    expect(applyRateLimit(fakeReq(ip), res, '/shares/danmaku', 'POST')).toBe(true);
    expect(res.statusCode).toBe(429);
    expect(Number(res.headers['retry-after'])).toBeGreaterThanOrEqual(1);
    expect(JSON.parse(res.body)).toMatchObject({ error: 'Too many danmaku' });
  });
});
