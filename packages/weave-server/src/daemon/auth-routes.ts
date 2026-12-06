import type { IncomingMessage, ServerResponse } from 'node:http';
import { clearedSessionCookie, sessionCookie } from './dashboard-auth.js';
import { LoginThrottle, LOGIN_THROTTLE_BASE_MS } from './login-throttle.js';
import { readJson, sendJson } from './http.js';
import type { WeaveServerDeps } from './server.js';

/**
 * /auth/* 路由——认证子系统自身（门豁免），登录页与 CLI 的凭据入口。
 * 未装配 auth（存量测试口径）→ 503；非 /auth 路径 → false 交回主链。
 */

/** 密码最短长度（仅防呆，不做强度策略）。 */
const MIN_PASSWORD_LENGTH = 6;

const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** 登录失败节流：按来源 IP 记账，指数退避拖慢爆破（与 share 登录共用同一实现）。 */
const loginThrottle = new LoginThrottle();

const loginKeyOf = (req: IncomingMessage): string => req.socket.remoteAddress ?? 'unknown';

export async function handleAuthRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  deps: WeaveServerDeps,
  pathname: string,
): Promise<boolean> {
  if (pathname !== '/auth' && !pathname.startsWith('/auth/')) return false;
  const auth = deps.auth;
  if (!auth) {
    sendJson(res, 503, { error: 'Auth subsystem unavailable' });
    return true;
  }

  if (pathname === '/auth/status' && req.method === 'GET') {
    sendJson(res, 200, {
      passwordSet: auth.isPasswordSet(),
      authenticated: auth.isAuthenticated(req.headers),
    });
    return true;
  }

  if (pathname === '/auth/login' && req.method === 'POST') {
    let body: { password?: unknown };
    try {
      body = (await readJson(req)) as { password?: unknown };
    } catch {
      sendJson(res, 400, { error: 'Invalid JSON body' });
      return true;
    }
    const password = typeof body.password === 'string' ? body.password : '';
    const key = loginKeyOf(req);
    if (!password || !auth.verifyPassword(password)) {
      await delay(Math.max(loginThrottle.penaltyMs(key), LOGIN_THROTTLE_BASE_MS));
      loginThrottle.record(key, false);
      sendJson(res, 401, { error: 'Invalid password' });
      return true;
    }
    loginThrottle.record(key, true);
    res.setHeader('set-cookie', sessionCookie(auth.issueSession()));
    sendJson(res, 200, { ok: true });
    return true;
  }

  if (pathname === '/auth/logout' && req.method === 'POST') {
    res.setHeader('set-cookie', clearedSessionCookie());
    sendJson(res, 200, { ok: true });
    return true;
  }

  // 改密：**只认本机令牌**（`weave chpass`）——dashboard 不提供改密操作，会话
  // cookie 也不够（会话被盗也改不了密码）。改密会轮换会话密钥 → 已登录浏览器全部失效。
  if (pathname === '/auth/password' && req.method === 'PUT') {
    if (!auth.isLocallyTrusted(req.headers)) {
      sendJson(res, 401, { error: 'Unauthorized (local token required)' });
      return true;
    }
    let body: { next?: unknown };
    try {
      body = (await readJson(req)) as { next?: unknown };
    } catch {
      sendJson(res, 400, { error: 'Invalid JSON body' });
      return true;
    }
    const next = typeof body.next === 'string' ? body.next : '';
    if (next.length < MIN_PASSWORD_LENGTH) {
      sendJson(res, 400, { error: `Password must be at least ${MIN_PASSWORD_LENGTH} characters` });
      return true;
    }
    auth.setPassword(next);
    sendJson(res, 200, { ok: true });
    return true;
  }

  sendJson(res, 404, { error: 'Not found' });
  return true;
}
