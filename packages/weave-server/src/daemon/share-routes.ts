import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  activeViewers,
  clearedShareCookie,
  hashSharePassword,
  issueShareSession,
  newViewerId,
  shareAccessOf,
  shareCookie,
  touchViewer,
  verifySharePassword,
  viewerCookie,
  viewerIdOf,
} from './share-auth.js';
import { generatePassword } from './dashboard-auth.js';
import { readJson, sendJson } from './http.js';
import { narrationSurfaceFor } from '../surfaces.js';
import { isHarness } from '@weavecode/core';
import { allRecentDanmaku, broadcastDanmaku, recentDanmaku } from './danmaku-bus.js';
import type { WeaveServerDeps } from './server.js';

function sessionTitleOf(deps: WeaveServerDeps, sessionId: string): string {
  return deps.hookSessions?.getBySessionId(sessionId)?.title ?? sessionId.slice(0, 8);
}

/**
 * 会话只读分享路由。两面：
 *  - 管理面（/shares*，既有认证门内）：创建 / 列出 / 吊销。
 *  - 访客面（/share/<id>/*）：meta 与 login 免认证（isPublicRequest 豁免），
 *    数据面靠 share cookie（shareAccessOf 在门处放行）。
 * 访客只能看到该分享会话的会话行摘要 + hook 事件——不新开存储，直接查既有表。
 */

const FAILED_LOGIN_DELAY_MS = 300;
/** 数据面每拍携带的观看心跳：拉取即续期（不依赖独立 heartbeat 也不断流）。 */
const VIEWER_WINDOW_MS = 90_000;

const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** 管理面路由（认证门内）：未命中返回 false 交回主链。 */
export async function handleShareAdminRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  deps: WeaveServerDeps,
  pathname: string,
): Promise<boolean> {
  const shares = deps.sessionShares;
  if (!shares) {
    if (pathname === '/shares' || pathname.startsWith('/shares/')) {
      sendJson(res, 503, { error: 'Share subsystem unavailable' });
      return true;
    }
    return false;
  }

  // POST /sessions/:id/share —— 创建分享（密码明文只此一次返回）
  const createMatch = pathname.match(/^\/sessions\/([^/]+)\/share$/);
  if (createMatch && req.method === 'POST') {
    const sessionId = decodeURIComponent(createMatch[1]!);
    const session = deps.hookSessions?.getBySessionId(sessionId);
    if (!session) {
      sendJson(res, 404, { error: 'Session not found' });
      return true;
    }
    const password = generatePassword();
    const { salt, hash } = hashSharePassword(password);
    const row = shares.create(sessionId, salt, hash);
    sendJson(res, 200, { shareId: row.id, password, createdAt: row.createdAt });
    return true;
  }

  if (pathname === '/shares' && req.method === 'GET') {
    const viewers = activeViewers(VIEWER_WINDOW_MS);
    sendJson(res, 200, {
      shares: shares.listAll().map((s) => ({
        id: s.id,
        sessionId: s.sessionId,
        title: deps.hookSessions?.getBySessionId(s.sessionId)?.title ?? s.sessionId.slice(0, 8),
        revoked: s.revoked,
        createdAt: s.createdAt,
        viewers: viewers.get(s.id) ?? 0,
      })),
    });
    return true;
  }

  // GET /shares/danmaku —— 全局弹幕流（dashboard 主框；内存广播账，新→旧）
  if (pathname === '/shares/danmaku' && req.method === 'GET') {
    sendJson(res, 200, { danmaku: allRecentDanmaku() });
    return true;
  }

  // POST /shares/danmaku —— 主框发弹幕：广播到全部有效分享（targetShareId
  // 指定 = 只推该会话），sender 缺省「主人」
  if (pathname === '/shares/danmaku' && req.method === 'POST') {
    let body: { text?: unknown; sender?: unknown; targetShareId?: unknown };
    try {
      body = (await readJson(req)) as { text?: unknown; sender?: unknown; targetShareId?: unknown };
    } catch {
      sendJson(res, 400, { error: 'Invalid JSON body' });
      return true;
    }
    const text = (typeof body.text === 'string' ? body.text : '').trim().slice(0, 200);
    if (!text) {
      sendJson(res, 400, { error: 'Empty text' });
      return true;
    }
    const sender = (typeof body.sender === 'string' ? body.sender : '').trim().slice(0, 24) || '主人';
    const targets =
      typeof body.targetShareId === 'string' && /^[0-9a-f-]{36}$/.test(body.targetShareId)
        ? [body.targetShareId]
        : deps.sessionShares?.listAll().filter((s) => !s.revoked).map((s) => s.id) ?? [];
    const out = targets.map((id) => {
      const share = deps.sessionShares!.get(id)!;
      return broadcastDanmaku(id, sessionTitleOf(deps, share.sessionId), sender, text);
    });
    deps.invalidate?.('share.danmaku');
    sendJson(res, 200, { danmaku: out });
    return true;
  }

  const revokeMatch = pathname.match(/^\/shares\/([^/]+)$/);
  if (revokeMatch && req.method === 'DELETE') {
    // 用户裁决：吊销 = 直接移除，不留 revoked 行
    const ok = shares.remove(decodeURIComponent(revokeMatch[1]!));
    sendJson(res, ok ? 200 : 404, ok ? { ok: true } : { error: 'Share not found' });
    return true;
  }

  return false;
}

/**
 * 访客面路由（/share/<id>/*）：meta/login 免认证；数据面已由认证门的
 * shareAccessOf 分支放行，这里只做 shareId ↔ 路径一致性复查。
 */
export async function handleShareGuestRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  deps: WeaveServerDeps,
  pathname: string,
): Promise<boolean> {
  // 只认 /share/<id>/<action>；裸 /share/<id>（访客深链）放回主链——SPA 外壳兜底，
  // 前端路由接管后向 meta 探状态。
  if (!/^\/share\/[0-9a-f-]{36}\/[a-z]+$/.test(pathname)) return false;
  const shareId = pathname.split('/')[2] ?? '';
  const shares = deps.sessionShares;
  if (!shares || !deps.auth) {
    sendJson(res, 503, { error: 'Share subsystem unavailable' });
    return true;
  }
  const share = /^[0-9a-f-]{36}$/.test(shareId) ? shares.get(shareId) : undefined;
  if (!share) {
    sendJson(res, 404, { error: 'Share not found' });
    return true;
  }
  if (share.revoked) {
    sendJson(res, 404, { error: 'Share revoked' });
    return true;
  }

  // GET /share/:id/meta —— 登录页显示「正在访问哪个会话」；不含任何消息内容
  if (pathname === `/share/${shareId}/meta` && req.method === 'GET') {
    const session = deps.hookSessions?.getBySessionId(share.sessionId);
    const project = session?.projectId != null ? deps.projects.getMeta(session.projectId) : null;
    sendJson(res, 200, {
      shareId,
      title: session?.title ?? share.sessionId.slice(0, 8),
      projectName: (project as { name?: string } | null)?.name ?? null,
      authenticated: shareAccessOf(deps.auth.sessionSecret(), req.headers) !== null,
    });
    return true;
  }

  // POST /share/:id/login —— 校验分享密码，签发绑定 shareId 的访客 cookie
  if (pathname === `/share/${shareId}/login` && req.method === 'POST') {
    let body: { password?: unknown };
    try {
      body = (await readJson(req)) as { password?: unknown };
    } catch {
      sendJson(res, 400, { error: 'Invalid JSON body' });
      return true;
    }
    const password = typeof body.password === 'string' ? body.password : '';
    if (!password || !verifySharePassword(password, share.passwordSalt, share.passwordHash)) {
      await delay(FAILED_LOGIN_DELAY_MS);
      sendJson(res, 401, { error: 'Invalid password' });
      return true;
    }
    res.setHeader('set-cookie', shareCookie(issueShareSession(deps.auth.sessionSecret(), shareId)));
    // 观看者标识：已有就沿用（换密码重进不换人），没有就签发
    const vid = viewerIdOf(req.headers) ?? newViewerId();
    res.setHeader('set-cookie', [shareCookie(issueShareSession(deps.auth.sessionSecret(), shareId)), viewerCookie(vid)]);
    touchViewer(shareId, vid);
    sendJson(res, 200, { ok: true });
    return true;
  }

  // POST /share/:id/heartbeat —— 滑动续期（换发新 cookie）；断拍 = TTL 到期失效
  if (pathname === `/share/${shareId}/heartbeat` && req.method === 'POST') {
    if (shareAccessOf(deps.auth.sessionSecret(), req.headers)?.shareId !== shareId) {
      res.setHeader('set-cookie', clearedShareCookie());
      sendJson(res, 401, { error: 'Share session expired' });
      return true;
    }
    const vid = viewerIdOf(req.headers) ?? newViewerId();
    res.setHeader('set-cookie', [shareCookie(issueShareSession(deps.auth.sessionSecret(), shareId)), viewerCookie(vid)]);
    touchViewer(shareId, vid);
    sendJson(res, 200, { ok: true });
    return true;
  }

  // GET /share/:id/session —— 会话行摘要 + hook 事件（?after=<eventId> 增量）
  if (pathname === `/share/${shareId}/session` && req.method === 'GET') {
    if (shareAccessOf(deps.auth.sessionSecret(), req.headers)?.shareId !== shareId) {
      sendJson(res, 401, { error: 'Share session expired' });
      return true;
    }
    touchViewer(shareId, viewerIdOf(req.headers) ?? 'anon');
    const session = deps.hookSessions?.getBySessionId(share.sessionId) ?? null;
    const afterRaw = new URL(req.url ?? '/', 'http://localhost').searchParams.get('after');
    const after = afterRaw != null && Number.isFinite(Number(afterRaw)) ? Number(afterRaw) : undefined;
    const events = deps.hookEvents?.listBySession(share.sessionId, after != null ? 500 : 300, undefined, undefined) ?? [];
    const filtered = after != null ? events.filter((e) => e.id > after) : events;
    // 过程输出（旁白）：转录里认的模型中间输出，与对话同源（narration 面）。
    // 裁到 **tail 全窗口**（与 after 无关——按增量拍的 filtered 算 minAt 会把
    // 旁白窄成最新一两段，前端整体替换后旁白列表每拍横跳、气泡闪动）。
    // narration 面是全转录，首条旁白可能远早于 tail 窗口——不裁会整屏堆头部。
    let narration: Array<{ at: string | null; text: string }> | null = null;
    const latest = deps.hookEvents?.listBySession(share.sessionId, 1);
    const src = latest?.[latest.length - 1]?.source;
    if (src && isHarness(src)) {
      const surface = narrationSurfaceFor(src);
      if (surface) {
        const segs = await surface.sessionNarration({
          sessionId: share.sessionId,
          transcriptPath: deps.sessionProbe?.transcriptPathOf(share.sessionId) ?? null,
        });
        const minAt = deps.hookEvents?.listBySession(share.sessionId, 300)[0]?.createdAt;
        narration = segs && minAt ? segs.filter((s) => s.at != null && s.at >= minAt) : (segs ?? null);
      }
    }
    sendJson(res, 200, {
      session: session
        ? {
            sessionId: session.sessionId,
            title: session.title,
            projectId: session.projectId,
            projectName:
              session.projectId != null
                ? ((deps.projects.getMeta(session.projectId) as { name?: string } | null)?.name ?? null)
                : null,
            lastSeenAt: session.lastSeenAt,
            createdAt: session.createdAt,
            // Web 终端锚点：该会话活着的 headless 实例（无 = 终端 tab 置灰）
            webInstanceId: liveInstanceIdOf(deps, share.sessionId),
          }
        : null,
      events: filtered,
      narration,
      total: deps.hookEvents?.listBySession(share.sessionId, 1).length ?? 0,
    });
    return true;
  }

  // GET /share/:id/danmaku?after=<seq> —— 该分享的弹幕（增量；纯内存广播账，
  // 不落库——客户端 sessionStorage 自存历史，窗口关了就散）
  if (pathname === `/share/${shareId}/danmaku` && req.method === 'GET') {
    if (shareAccessOf(deps.auth.sessionSecret(), req.headers)?.shareId !== shareId) {
      sendJson(res, 401, { error: 'Share session expired' });
      return true;
    }
    const afterRaw = new URL(req.url ?? '/', 'http://localhost').searchParams.get('after');
    const after = afterRaw != null && Number.isFinite(Number(afterRaw)) ? Number(afterRaw) : 0;
    sendJson(res, 200, { danmaku: recentDanmaku(shareId, after) });
    return true;
  }

  // POST /share/:id/danmaku —— 访客发弹幕（进内存广播账；正文 200 字、名字 24 字）
  if (pathname === `/share/${shareId}/danmaku` && req.method === 'POST') {
    if (shareAccessOf(deps.auth.sessionSecret(), req.headers)?.shareId !== shareId) {
      sendJson(res, 401, { error: 'Share session expired' });
      return true;
    }
    let body: { text?: unknown; sender?: unknown };
    try {
      body = (await readJson(req)) as { text?: unknown; sender?: unknown };
    } catch {
      sendJson(res, 400, { error: 'Invalid JSON body' });
      return true;
    }
    const text = (typeof body.text === 'string' ? body.text : '').trim().slice(0, 200);
    const sender = (typeof body.sender === 'string' ? body.sender : '').trim().slice(0, 24) || '访客';
    if (!text) {
      sendJson(res, 400, { error: 'Empty text' });
      return true;
    }
    const row = broadcastDanmaku(shareId, sessionTitleOf(deps, share.sessionId), sender, text);
    deps.invalidate?.('share.danmaku');
    sendJson(res, 200, { danmaku: row });
    return true;
  }

  sendJson(res, 404, { error: 'Not found' });
  return true;
}

/** 该会话当前活 headless 实例 id（与 /sessions 行的 webInstanceId 同判据）。 */
function liveInstanceIdOf(deps: WeaveServerDeps, sessionId: string): string | null {
  for (const inst of deps.agentInstances?.listHeadless() ?? []) {
    if (inst.harnessSessionId === sessionId && (inst.status === 'running' || inst.status === 'starting')) {
      return inst.id;
    }
  }
  return null;
}
