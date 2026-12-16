/**
 * 通用接口限流与降级（进程内纯内存，daemon 单例，重启即清）。
 *
 * 切面化接入：所有请求都过 server.ts 的 handleRequest 一处，路由策略登记在
 * RATE_LIMIT_ROUTES（方法 + pathname 正则 → 策略），分发前统一过闸——接新接口
 * 只加一行登记，路由处理器零改动；未登记的接口零开销。
 *
 * 降级：超限直接 429 快速失败（不读 body、不查库、不校验凭据），带 Retry-After；
 * 连续打满若干窗口进入熔断窗（期间一律 429，窗口重置后放行一拍试探）。
 */

import type { IncomingMessage, ServerResponse } from 'node:http';
import { sendJson } from './http.js';

export interface RateLimitPolicy {
  /** 固定窗口毫秒。 */
  windowMs: number;
  /** 每窗口允许请求数（正常请求远低于此；压测脚本会瞬间顶满）。 */
  limit: number;
  /** 连续打满 N 个窗口 → 熔断（缺省不熔断）。 */
  tripAfter?: number;
  /** 熔断持续多少个窗口。 */
  cooldownWindows?: number;
}

export interface RateLimitDecision {
  allowed: boolean;
  /** 被拒时建议等待毫秒（Retry-After 头用）。 */
  retryAfterMs: number;
}

interface Bucket {
  count: number;
  windowStart: number;
  struck: number;
  blockedUntil: number;
}

const GC_THRESHOLD = 256;
const GC_IDLE_MS = 5 * 60_000;

export class RateLimiter {
  private readonly buckets = new Map<string, Bucket>();

  constructor(private readonly policy: RateLimitPolicy) {}

  check(key: string, now: number = Date.now()): RateLimitDecision {
    this.gc(now);
    const { windowMs, limit, tripAfter = 0, cooldownWindows = 1 } = this.policy;
    const b = this.buckets.get(key) ?? { count: 0, windowStart: now, struck: 0, blockedUntil: 0 };
    this.buckets.set(key, b);
    if (now < b.blockedUntil) return { allowed: false, retryAfterMs: b.blockedUntil - now };
    if (now - b.windowStart >= windowMs) {
      if (b.count >= limit) b.struck += 1;
      else b.struck = 0;
      if (tripAfter > 0 && b.struck >= tripAfter) {
        b.blockedUntil = now + cooldownWindows * windowMs;
        b.struck = 0;
      }
      b.count = 0;
      b.windowStart = now;
    }
    b.count += 1;
    if (b.count <= limit) return { allowed: true, retryAfterMs: 0 };
    return { allowed: false, retryAfterMs: Math.max(1, b.windowStart + windowMs - now) };
  }

  /** 限流账 gc（挂在检查路径上顺手清，无后台定时器）。 */
  private gc(now: number): void {
    if (this.buckets.size < GC_THRESHOLD) return;
    for (const [key, b] of this.buckets) {
      if (now - b.windowStart > GC_IDLE_MS && now >= b.blockedUntil) this.buckets.delete(key);
    }
  }
}

export interface RateLimitRoute {
  /** 策略名（limiter 实例键）。 */
  name: string;
  method: string;
  /** 已剥 /api 前缀的 pathname 正则。 */
  pattern: RegExp;
  policy: RateLimitPolicy;
  /** 限流键（缺省按远端 IP）。 */
  key?: (req: IncomingMessage) => string;
  /** 429 文案（缺省 Too many requests）。 */
  message?: string;
}

export function clientIpOf(req: IncomingMessage): string {
  return (req.socket.remoteAddress ?? 'unknown').replace(/^::ffff:/, '');
}

/** 弹幕发送限流策略（压测闸）：10s 内 8 条；连续 3 窗打满 → 熔断 6 窗（60s）。 */
const DANMAKU_SEND_POLICY: RateLimitPolicy = {
  windowMs: 10_000,
  limit: 8,
  tripAfter: 3,
  cooldownWindows: 6,
};

/** 限流路由表：接新接口在这里登记一行即可（handleRequest 统一过闸，处理器零改动）。 */
export const RATE_LIMIT_ROUTES: readonly RateLimitRoute[] = [
  {
    name: 'danmaku-admin',
    method: 'POST',
    pattern: /^\/shares\/danmaku$/,
    policy: DANMAKU_SEND_POLICY,
    message: 'Too many danmaku',
  },
  {
    name: 'danmaku-guest',
    method: 'POST',
    pattern: /^\/share\/[0-9a-f-]{36}\/danmaku$/,
    policy: DANMAKU_SEND_POLICY,
    message: 'Too many danmaku',
  },
];

const limiters = new Map<string, RateLimiter>();

function limiterFor(route: RateLimitRoute): RateLimiter {
  let limiter = limiters.get(route.name);
  if (!limiter) {
    limiter = new RateLimiter(route.policy);
    limiters.set(route.name, limiter);
  }
  return limiter;
}

/** 切面闸：命中登记路由则计账；超限直接回 429（带 Retry-After）并返回 true。 */
export function applyRateLimit(
  req: IncomingMessage,
  res: ServerResponse,
  pathname: string,
  method: string = req.method ?? 'GET',
): boolean {
  for (const route of RATE_LIMIT_ROUTES) {
    if (route.method !== method || !route.pattern.test(pathname)) continue;
    const key = route.key ? route.key(req) : clientIpOf(req);
    const decision = limiterFor(route).check(key);
    if (decision.allowed) return false;
    res.setHeader('retry-after', String(Math.max(1, Math.ceil(decision.retryAfterMs / 1000))));
    sendJson(res, 429, { error: route.message ?? 'Too many requests', retryAfterMs: decision.retryAfterMs });
    return true;
  }
  return false;
}
