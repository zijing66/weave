/**
 * 请求切面链（过滤器/拦截器式拓展点）：所有 HTTP 请求在 weaveRequestHandler
 * 单点进入，按序过 aspect 链再到路由分发（terminal）。
 *
 * 切面签名 `(ctx, next) => ...`：next() 前 = 前置（可短路直接写响应不调 next），
 * next() 后 = 收尾观察；新增横切逻辑只往 server.ts 的切面数组加一项，路由处理器
 * 零改动。内置三项：排空闸、接口日志、限流。
 */

import type { IncomingMessage, ServerResponse } from 'node:http';
import { sendJson } from './http.js';
import { applyRateLimit } from './rate-limit.js';
import type { ApiLogger } from './api-log.js';

export interface RequestContext {
  req: IncomingMessage;
  res: ServerResponse;
  url: URL;
  /** 已剥 /api 前缀的 pathname。 */
  pathname: string;
  /** 原始请求是否走 /api 前缀（静态资源判定用）。 */
  viaApi: boolean;
  method: string;
}

export type RequestAspect = (ctx: RequestContext, next: () => Promise<void>) => Promise<void> | void;

/** 组装切面链：按序执行，terminal 为链尾（路由分发）。 */
export function composeAspects(
  aspects: readonly RequestAspect[],
  terminal: (ctx: RequestContext) => Promise<void> | void,
): (ctx: RequestContext) => Promise<void> {
  const dispatch = (i: number, ctx: RequestContext): Promise<void> => {
    const fn = i === aspects.length ? terminal : aspects[i]!;
    return Promise.resolve().then(() => fn(ctx, () => dispatch(i + 1, ctx)));
  };
  return (ctx) => dispatch(0, ctx);
}

/** 排空闸：停机排空窗内新请求直接 503 + Retry-After（不进接口日志）。 */
export function drainingAspect(isDraining: () => boolean): RequestAspect {
  return (ctx, next) => {
    if (!isDraining()) return next();
    ctx.res.setHeader('connection', 'close');
    ctx.res.setHeader('retry-after', '2');
    sendJson(ctx.res, 503, { error: 'weave daemon is restarting, retry shortly' });
  };
}

/** 接口日志：挂上计时与响应捕获，finish/close 落一行。 */
export function apiLogAspect(apiLog: ApiLogger): RequestAspect {
  return (ctx, next) => {
    apiLog.begin(ctx.req, ctx.res);
    return next();
  };
}

/** 限流：命中登记路由即计账，超限 429 快速失败（不读 body/不查库）。 */
export function rateLimitAspect(): RequestAspect {
  return (ctx, next) => {
    if (applyRateLimit(ctx.req, ctx.res, ctx.pathname, ctx.method)) return;
    return next();
  };
}
