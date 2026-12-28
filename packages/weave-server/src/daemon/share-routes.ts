import type { IncomingMessage, ServerResponse } from 'node:http';
import { userInfo } from 'node:os';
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
import { LoginThrottle } from './login-throttle.js';
import { readJson, sendJson } from './http.js';
import { narrationSurfaceFor } from '../surfaces.js';
import { LIVE_EVENT_TYPES } from '../hooks/ingest-handler.js';
import { importPromptImagesOnce, needsImageImport } from './prompt-images.js';
import { withToolPreviews } from './tool-previews.js';
import {
  HARNESS_COMPACTION,
  HARNESS_LIFECYCLE,
  isHarness,
  type Harness,
} from '@weavecode/core';
import { allRecentDanmaku, broadcastDanmaku, danmakuEpoch, recentDanmaku } from './danmaku-bus.js';
import type { WeaveServerDeps } from './server.js';

function sessionTitleOf(deps: WeaveServerDeps, sessionId: string): string {
  return deps.hookSessions?.getBySessionId(sessionId)?.title ?? sessionId.slice(0, 8);
}

function sessionHarnessOf(deps: WeaveServerDeps, sessionId: string): Harness | null {
  const source = deps.hookEvents?.listBySession(sessionId, 1)[0]?.source;
  return source != null && isHarness(source) ? source : null;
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

/** 访客登录失败节流：按 shareId+IP 复合计账（同一 IP 打多个分享互不牵连），与 dashboard 登录共用同一实现。 */
const shareLoginThrottle = new LoginThrottle();

/** 主人侧缺省发送者：系统用户名（userdomain\user 截到 user 段；取不到回落「主人」）。 */
const OWNER_NAME = (() => {
  try {
    const name = userInfo().username;
    return typeof name === 'string' && name.trim() ? name.trim() : '主人';
  } catch {
    return '主人';
  }
})();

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
    let body: { note?: unknown; fromAt?: unknown };
    try {
      body = (await readJson(req)) as { note?: unknown; fromAt?: unknown };
    } catch {
      body = {};
    }
    const note = typeof body.note === 'string' ? body.note.trim().slice(0, 40) || null : null;
    // 起始消息时间（可见历史下限）：合法 ISO 串才收；空 = 不限
    const fromAt =
      typeof body.fromAt === 'string' && !Number.isNaN(Date.parse(body.fromAt)) ? body.fromAt : null;
    const password = generatePassword();
    const { salt, hash } = hashSharePassword(password);
    const row = shares.create(sessionId, salt, hash, note ?? undefined, fromAt ?? undefined);
    deps.invalidate?.('share.stats');
    sendJson(res, 200, { shareId: row.id, password, createdAt: row.createdAt, note: row.note });
    return true;
  }

  if (pathname === '/shares' && req.method === 'GET') {
    const viewers = activeViewers(VIEWER_WINDOW_MS);
    sendJson(res, 200, {
      shares: shares.listAll().map((s) => ({
        id: s.id,
        sessionId: s.sessionId,
        title: deps.hookSessions?.getBySessionId(s.sessionId)?.title ?? s.sessionId.slice(0, 8),
        harness: sessionHarnessOf(deps, s.sessionId),
        revoked: s.revoked,
        createdAt: s.createdAt,
        note: s.note,
        fromAt: s.fromAt,
        viewers: viewers.get(s.id) ?? 0,
      })),
    });
    return true;
  }

  // PATCH /shares/:id —— 重命名（备注：分享给谁的）
  const renameMatch = pathname.match(/^\/shares\/([^/]+)$/);
  if (renameMatch && req.method === 'PATCH') {
    let body: { note?: unknown };
    try {
      body = (await readJson(req)) as { note?: unknown };
    } catch {
      sendJson(res, 400, { error: 'Invalid JSON body' });
      return true;
    }
    const note = typeof body.note === 'string' ? body.note.trim().slice(0, 40) : '';
    if (!note) {
      sendJson(res, 400, { error: 'Empty note' });
      return true;
    }
    const ok = shares.rename(decodeURIComponent(renameMatch[1]!), note);
    if (ok) deps.invalidate?.('share.stats');
    sendJson(res, ok ? 200 : 404, ok ? { ok: true } : { error: 'Share not found' });
    return true;
  }

  // GET /shares/danmaku?after=<seq>&epoch=<epoch> —— 全局弹幕流（dashboard 主框；
  // 内存广播账，新→旧）。带游标且纪元匹配 = 只回增量；否则回近 24h 窗口全量。
  if (pathname === '/shares/danmaku' && req.method === 'GET') {
    const sp = new URL(req.url ?? '/', 'http://localhost').searchParams;
    const afterRaw = sp.get('after');
    const after = afterRaw != null && Number.isFinite(Number(afterRaw)) ? Number(afterRaw) : undefined;
    const clientEpoch = sp.get('epoch');
    sendJson(res, 200, { epoch: danmakuEpoch(), danmaku: allRecentDanmaku(after, clientEpoch) });
    return true;
  }

  // POST /shares/danmaku —— 主框发弹幕：**一条全局消息**（shareId=''），所有
  // 分享会话都看见同一条；不按会话各造一条（那会让同一句话在墙上 N 份）。
  // sender 缺省「主人」；sessionTitle 只是来源标注（无目标会话 = 空）。
  if (pathname === '/shares/danmaku' && req.method === 'POST') {
    let body: { text?: unknown; sender?: unknown };
    try {
      body = (await readJson(req)) as { text?: unknown; sender?: unknown };
    } catch {
      sendJson(res, 400, { error: 'Invalid JSON body' });
      return true;
    }
    const text = (typeof body.text === 'string' ? body.text : '').trim().slice(0, 200);
    if (!text) {
      sendJson(res, 400, { error: 'Empty text' });
      return true;
    }
    const sender = (typeof body.sender === 'string' ? body.sender : '').trim().slice(0, 24) || OWNER_NAME;
    const row = broadcastDanmaku('', '', sender, text);
    deps.invalidate?.('share.danmaku');
    sendJson(res, 200, { danmaku: [row] });
    return true;
  }

  // DELETE /sessions/:id/shares —— 该会话全部分享整清（会话卡片「取消全部」）
  const clearMatch = pathname.match(/^\/sessions\/([^/]+)\/shares$/);
  if (clearMatch && req.method === 'DELETE') {
    const sessionId = decodeURIComponent(clearMatch[1]!);
    const n = shares.removeBySession(sessionId);
    if (n > 0) deps.invalidate?.('share.stats');
    sendJson(res, 200, { removed: n });
    return true;
  }

  const revokeMatch = pathname.match(/^\/shares\/([^/]+)$/);
  if (revokeMatch && req.method === 'DELETE') {
    // 用户裁决：吊销 = 直接移除，不留 revoked 行
    const ok = shares.remove(decodeURIComponent(revokeMatch[1]!));
    if (ok) deps.invalidate?.('share.stats');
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
  // 只认 /share/<id>/<action>（events 除外——那条是 server.ts 的 SSE 分支）；
  // 裸 /share/<id>（访客深链）放回主链——SPA 外壳兜底，前端路由接管后向 meta 探状态。
  if (!/^\/share\/[0-9a-f-]{36}\/(?!events$)[a-z]+$/.test(pathname)) return false;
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
    const throttleKey = `${shareId}:${req.socket.remoteAddress ?? 'unknown'}`;
    if (!password || !verifySharePassword(password, share.passwordSalt, share.passwordHash)) {
      await delay(Math.max(shareLoginThrottle.penaltyMs(throttleKey), FAILED_LOGIN_DELAY_MS));
      shareLoginThrottle.record(throttleKey, false);
      sendJson(res, 401, { error: 'Invalid password' });
      return true;
    }
    shareLoginThrottle.record(throttleKey, true);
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
    // 滑动续期：拉数据即换发新 cookie（前端没接独立 heartbeat，60s 慢刷就是
    // 心跳——只 touchViewer 不换发的话 cookie 是死的 10 分钟 TTL，看着看着
    // 就 401 回密码门）
    res.setHeader('set-cookie', shareCookie(issueShareSession(deps.auth.sessionSecret(), shareId)));
    touchViewer(shareId, viewerIdOf(req.headers) ?? 'anon');
    const session = deps.hookSessions?.getBySessionId(share.sessionId) ?? null;
    const afterRaw = new URL(req.url ?? '/', 'http://localhost').searchParams.get('after');
    const after = afterRaw != null && Number.isFinite(Number(afterRaw)) ? Number(afterRaw) : undefined;
    // before = 向上翻页游标（拿更早的历史，每页 50）；缺省 = 首拍/增量拍
    const beforeRaw = new URL(req.url ?? '/', 'http://localhost').searchParams.get('before');
    const before = beforeRaw != null && Number.isFinite(Number(beforeRaw)) ? Number(beforeRaw) : undefined;
    // 首拍只给近 10 条（用户滚动向上翻页到分享下限为止）；增量拍给 500 上限。
    // 取数恒按**对话事件类型**过滤（与主对话 convTypes 同判据）：不过滤时最近
    // 的活动全是工具调用（PostToolUse/PreToolUse），首拍 10 条里一条对话事件
    // 都没有 → 访客页用户气泡全空、「生成中」判据（末条 prompt 后无 Stop）也不亮
    // （2026-12-04 用户实测）。会话 harness 认不出时无对话类型可判，不回退别的表。
    const harness = sessionHarnessOf(deps, share.sessionId);
    const lifecycle = harness ? HARNESS_LIFECYCLE[harness] : null;
    const convTypes = lifecycle ? [lifecycle.open, ...lifecycle.close] : [];
    const limit = before != null ? 50 : after != null ? 500 : 10;
    // 增量拍带 after 游标：只取游标之后（客户端缺哪段补哪段——整窗重发会把
    // 「中间缺失的消息」永远留在缺口里）
    const events =
      lifecycle && deps.hookEvents
        ? deps.hookEvents.listBySession(share.sessionId, limit, before, convTypes, after)
        : [];
    // 可见历史下限（创建分享时选的起始消息时间）：以分享时刻 + 快选/自定义日期
    // 为准——裁掉下限之前的历史；增量拍事件时刻必然 ≥ 已见过的下限，不再裁
    const fromAt = share.fromAt;
    const filtered = (
      after != null || before != null
        ? events
        : fromAt
          ? events.filter((e) => e.createdAt >= fromAt)
          : events
    );
    // hasMore：首拍 = 窗内还有更早的可翻历史（同 convTypes 过滤——事件全表比对
    // 会把「更早但全是工具调用」的窗口误判成还有对话历史可翻）；翻页批 = 最老
    // 一条仍在下限之上（或无下限）→ 还能继续向上翻
    const hasMore = !lifecycle
      ? false
      : before != null
        ? filtered.length > 0 && (fromAt == null || (filtered[0]?.createdAt ?? '') >= fromAt)
        : after == null
          ? (deps.hookEvents
              ?.listBySession(share.sessionId, 1, filtered[0]?.id, convTypes)
              .some((e) => fromAt == null || e.createdAt >= fromAt) ?? false)
          : false;
    // 过程输出（旁白）：转录里认的模型中间输出，与对话同源（narration 面）。
    // 裁到 **tail 全窗口**（与 after 无关——按增量拍的 filtered 算 minAt 会把
    // 旁白窄成最新一两段，前端整体替换后旁白列表每拍横跳、气泡闪动）。
    // narration 面是全转录，首条旁白可能远早于 tail 窗口——不裁会整屏堆头部。
    let narration: Array<{ at: string | null; text: string }> | null = null;
    if (harness) {
      const transcriptPath = deps.sessionProbe?.transcriptPathOf(share.sessionId) ?? null;
      const stored = deps.transcriptStore
        ? await deps.transcriptStore.narration(share.sessionId, harness, transcriptPath)
        : null;
      const surface = narrationSurfaceFor(harness);
      const segs = stored ?? (surface ? await surface.sessionNarration({ sessionId: share.sessionId, transcriptPath }) : null);
      if (segs) {
        const minAt = [fromAt, deps.hookEvents?.listBySession(share.sessionId, 300)[0]?.createdAt]
          .filter((v): v is string => v != null)
          .sort()
          .pop();
        narration = minAt ? segs.filter((s) => s.at != null && s.at >= minAt) : segs;
      }
    }
    // 消息随附图（气泡缩略图/内联）：与主对话同源（uploads + event_images）。
    // 缺图先被动补采一次（终端粘的图只在转录里）——访客点开分享就该看见图，
    // 不等下一拍。图的内容仍走认证门内的 /images/:id（下方访客分支）。
    let images = deps.uploads?.imagesBySession(share.sessionId);
    if (deps.uploads && needsImageImport(filtered, images)) {
      const projectId = session?.projectId;
      const meta = projectId != null ? (deps.projects.getMeta(projectId) as { storage?: { images?: string | null } } | null) : null;
      const imported = await importPromptImagesOnce(
        {
          hookEvents: deps.hookEvents,
          uploads: deps.uploads,
          sessionProbe: deps.sessionProbe,
          uploadDir: meta?.storage?.images ?? null,
        },
        share.sessionId,
        harness,
      );
      if (imported) images = deps.uploads.imagesBySession(share.sessionId);
    }
    const withImages = filtered.map((e) => {
      const rows = images?.get(e.id);
      return rows?.length
        ? { ...e, images: rows.map((r) => ({ id: r.id, name: r.name, mediaType: r.mediaType, size: r.size })) }
        : e;
    });
    sendJson(res, 200, {
      session: session
        ? {
            sessionId: session.sessionId,
            title: session.title,
            harness,
            lifecycle: harness ? HARNESS_LIFECYCLE[harness] : null,
            compaction: harness ? HARNESS_COMPACTION[harness] : null,
            projectId: session.projectId,
            projectName:
              session.projectId != null
                ? ((deps.projects.getMeta(session.projectId) as { name?: string } | null)?.name ?? null)
                : null,
            lastSeenAt: session.lastSeenAt,
            createdAt: session.createdAt,
            // 回合开合服务端基线（主对话同源）：前端「生成中」优先认它，不再纯靠事件推断
            turnOpen:
              (deps.dbReads
                ? (await deps.dbReads.sessionSignal(share.sessionId).catch(() => null))?.turnOpen
                : deps.hookSessions?.turnOpenOf(share.sessionId)) ?? null,
            // Web 终端锚点：该会话活着的 headless 实例（无 = 终端 tab 置灰）
            webInstanceId: liveInstanceIdOf(deps, share.sessionId),
          }
        : null,
      events: withToolPreviews(withImages),
      // 生成中滚动带素材 + 工具调用气泡：最近一窗 live 事件（工具调用/通知才有
      // 「在动」的证据）——访客「生成中」条的摘要与停滞计时判据，与主对话 liveText
      // 同源同判据；分享下限之前的事件裁掉
      live: withToolPreviews(
        (deps.hookEvents?.listBySession(share.sessionId, 200, undefined, LIVE_EVENT_TYPES) ?? []).filter(
          (e) => fromAt == null || e.createdAt >= fromAt,
        ),
      ),
      hasMore,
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
    // 游标纪元：客户端带着它上次记的纪元来；对不上（daemon 重启过）= 回全量，
    // 客户端发现纪元变化自会清掉本地历史重记
    const clientEpoch = new URL(req.url ?? '/', 'http://localhost').searchParams.get('epoch');
    sendJson(res, 200, {
      epoch: danmakuEpoch(),
      danmaku: recentDanmaku(shareId, after, clientEpoch),
    });
    return true;
  }

  // POST /share/:id/danmaku —— 访客发弹幕（进内存广播账；正文 200 字、名字 24 字）。
  // 限流由 server.ts 的通用限流切面统一过闸（rate-limit.ts 登记路由）。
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
