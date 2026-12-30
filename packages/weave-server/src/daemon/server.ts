import http from 'node:http';
import { createHash } from 'node:crypto';
import { createReadStream, statSync } from 'node:fs';
import fs from 'node:fs';
import path from 'node:path';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import { WEAVE_VERSION } from '../version.js';
import type { Harness } from '@weavecode/core';
import { isHarness } from '@weavecode/core';
import type { PromptOriginSet } from '@weavecode/harness';
import { SseHub } from './sse-hub.js';
import { importPromptImagesOnce, needsImageImport } from './prompt-images.js';
import { promptOriginsSurfaceFor } from '../surfaces.js';
import { withToolPreviews } from './tool-previews.js';
import { attachDaemonWebSockets } from './ws-router.js';
import { sendJson } from './http.js';
import { projectInScope, runWithCallerAuth, runWithCallerScope } from './caller-scope.js';
import { FingerprintCache } from '../install/fingerprint.js';
import { ApiLogger, type ApiLogOrigin } from './api-log.js';
import { handleHooksRoutes } from './hooks-routes.js';
import { handleMcpServerRequest, mcpServerForPath } from './mcp/index.js';
import { handleToolkitRoutes } from './toolkit-routes.js';
import { handleCaptureRoutes } from './capture-routes.js';
import { handleConfigRoutes } from './config-routes.js';
import { handleCapabilitiesRoutes } from './routes/capabilities.js';
import { handleMarketRoutes } from './routes/market.js';
import { handleInstallationRoutes, handleMcpSharedRoutes, handleMcpTestRoute } from './routes/installations.js';
import { handleProjectRoutes } from './routes/projects.js';
import { handleLaunchRoutes } from './routes/launch.js';
import { handlePreviewRoutes } from './routes/preview.js';
import { handleSettingsRoutes } from './routes/settings-statusline.js';
import { handleBackupRoutes } from './routes/backup.js';
import { handleNotifyChannelRoutes } from './routes/notify-channels.js';
import { handleSearchRoutes } from './routes/search.js';
import { handleProjectFileRoutes } from './routes/project-files.js';
import { handleArchitectureRoutes } from './routes/architecture/index.js';
import { handleRpgRoutes } from '../rpg/routes.js';
import { handleFederationRoutes } from './federation-routes.js';
import { DAEMON_HOST } from './port.js';
import { handleAuthRoutes } from './auth-routes.js';
import { handleShareAdminRoutes, handleShareGuestRoutes } from './share-routes.js';
import {
  apiLogAspect,
  composeAspects,
  drainingAspect,
  rateLimitAspect,
  type RequestContext,
} from './aspects.js';
import { issueShareSession, shareAccessOf, shareCookie, touchViewer, viewerIdOf } from './share-auth.js';
import type { ShareAccessVerifier } from '../runtime/terminal/ws-endpoint.js';
import { handleAiRoutes } from './ai-routes.js';
import type { WeaveServerDeps } from './server-deps.js';
import { handleSse } from './server-sse.js';
import { isNavigationRequest, serveStatic } from './server-static.js';

export type { WeaveServerDeps } from './server-deps.js';

export const DAEMON_VERSION = WEAVE_VERSION;

type PromptOriginIndex = Map<string, PromptOriginSet[]>;

function originIndexOf(rows: PromptOriginSet[] | null): PromptOriginIndex | null {
  if (!rows?.length) return null;
  const idx: PromptOriginIndex = new Map();
  for (const row of rows) {
    const list = idx.get(row.promptId);
    if (list) list.push(row);
    else idx.set(row.promptId, [row]);
  }
  return idx;
}

function promptDigestOf(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

/**
 * prompt 来源（turnOrigin）的进程内缓存，键 = 转录路径 + mtimeMs：对话页每个
 * 请求都要它，而 claude 的实现是**全量流读转录**（大会话 59MB 实测 0.6s+）——
 * AI 会话跑得越起劲帧越多、重拉越密，每请求重扫就是自己人打自己人的固定大头。
 * 转录 mtime 没变 = 内容没变（append-only），直接复用上一份；读失败（被清/占用）
 * 不缓存，下一拍重扫。字号随会话数有界（每会话一条小账）。
 */
const promptOriginsCache = new Map<string, { path: string; mtimeMs: number; rows: PromptOriginIndex }>();

async function cachedPromptOrigins(
  sessionId: string,
  transcriptPath: string | null,
  scan: () => Promise<PromptOriginSet[] | null>,
): Promise<PromptOriginIndex | null> {
  const hit = transcriptPath ? promptOriginsCache.get(sessionId) : undefined;
  if (hit && hit.path === transcriptPath) {
    try {
      const mtimeMs = statSync(transcriptPath).mtimeMs;
      if (mtimeMs === hit.mtimeMs) return hit.rows;
    } catch {
      // 转录暂不可 stat（被清/占用）：不缓存失败，走重扫
    }
  }
  const rows = await scan();
  const indexed = originIndexOf(rows);
  if (rows && transcriptPath) {
    try {
      if (indexed) {
        promptOriginsCache.set(sessionId, { path: transcriptPath, mtimeMs: statSync(transcriptPath).mtimeMs, rows: indexed });
      }
    } catch {
      // stat 失败就不记缓存，结果照常返回
    }
  } else if (rows === null && transcriptPath === null) {
    promptOriginsCache.delete(sessionId);
  }
  return indexed;
}

/**
 * 请求 handler 工厂（http 与 https 两个监听共享同一份，含 fingerprint 缓存）。
 * 传给 createServer 前先在这里做一次 deps 缺省补齐，别在两处各建一份缓存。
 */
export function weaveRequestHandler(
  deps: WeaveServerDeps,
): ((req: IncomingMessage, res: ServerResponse) => void) & { beginDrain: () => void } {
  // Ensure a long-lived fingerprint cache so update detection reuses hashes.
  const fingerprintCache = deps.fingerprintCache ?? new FingerprintCache();
  const apiLog = deps.apiLog ?? new ApiLogger();
  // 中枢与 fingerprint 缓存同口径：一处建、两个监听共用——每个连接各自订阅会让
  // 序号与缓冲随连接数翻倍（同一帧被记 N 次）。
  const sseHub = deps.sseHub ?? new SseHub(deps);
  const serverDeps: WeaveServerDeps = {
    ...deps,
    fingerprintCache,
    apiLog,
    sseHub,
    invalidate: (key) => sseHub.push({ type: 'invalidate', key }),
  };
  // 排空标记（MCP 客户端韧性）：shutdown 先置位再 server.close()——排空窗与停机
  // 后到达的请求拿到 503 + Retry-After 而不是挂到进程退出被硬杀（socket 层半开 /
  // RST 客户端不可辨识）；客户端收到 Retry-After 会退避重试，daemon 回来即自愈。
  let draining = false;
  // 切面链（过滤器/拦截器式拓展点）：新横切逻辑往这里加一项，路由处理器零改动。
  const runAspects = composeAspects(
    [drainingAspect(() => draining), apiLogAspect(apiLog), rateLimitAspect()],
    (ctx) => handleRequest(ctx.req, ctx.res, serverDeps, ctx.url, ctx.pathname, ctx.viaApi),
  );
  const handler = (req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url ?? '/', `http://${DAEMON_HOST}`);
    // The SPA calls /api/<route>; strip the prefix so existing routes work for
    // both the CLI (which calls /<route> directly) and the frontend.
    let pathname = url.pathname;
    const viaApi = pathname.startsWith('/api/') || pathname === '/api';
    if (pathname.startsWith('/api/')) pathname = pathname.slice(4);
    else if (pathname === '/api') pathname = '/';
    const ctx: RequestContext = { req, res, url, pathname, viaApi, method: req.method ?? 'GET' };
    const run = () => runAspects(ctx);
    const dashboardAuth = !deps.auth || deps.auth.isAuthenticated(req.headers);
    const bearer = bearerOf(req);
    const tokenProject = !dashboardAuth && bearer ? deps.projects.getByToken(bearer) : undefined;
    const scoped =
      tokenProject
        ? runWithCallerAuth('project-token', () =>
            runWithCallerScope(
              { scopeProjects: tokenProject.superagent ? null : [tokenProject.id] },
              run,
            ),
          )
        : runWithCallerAuth(dashboardAuth ? 'local-token' : undefined, run);
    // 兜底闸：切面或路由层任何抛错（readJson 的坏 JSON、zod parse 失败等）都落
    // 500——不接住就是 unhandledRejection，Node 直接崩进程（2026-11-10 实测）。
    void scoped.catch((err: unknown) => {
      if (!res.headersSent) {
        sendJson(res, 500, {
          error: err instanceof Error ? err.message : 'Internal server error',
        });
      } else {
        res.end();
      }
    });
  };
  /** shutdown 链的排空闸入口（dev-entry/start 的 shutdown 第一拍调用）。 */
  handler.beginDrain = () => {
    draining = true;
  };
  return handler;
}

/** Create the daemon HTTP server (no TLS; 绑定地址由调用方 listen 决定，认证经 deps.auth)。 */
export function createWeaveServer(deps: WeaveServerDeps): Server {
  const server = http.createServer(weaveRequestHandler(deps));
  // WS upgrade 统一路由（终端流 + 画面流；upgrade 事件不进 handler）。
  attachDaemonWebSockets(
    server,
    deps,
    deps.terminalGateway && deps.runtimeSupervisor
      ? { ...deps, shareAuth: shareAccessVerifierOf(deps), gateway: deps.terminalGateway }
      : undefined,
  );
  return server;
}

/** share cookie → 分享会话归属（WS 只读观察通道的凭据缝；无效 = null）。 */
export function shareAccessVerifierOf(deps: Pick<WeaveServerDeps, 'auth' | 'sessionShares'>): ShareAccessVerifier | undefined {
  if (!deps.auth || !deps.sessionShares) return undefined;
  const shares = deps.sessionShares;
  return (headers) => {
    const access = shareAccessOf(deps.auth!.sessionSecret(), headers);
    if (!access) return null;
    const share = shares.get(access.shareId);
    if (!share || share.revoked) return null;
    return { shareId: share.id, sessionId: share.sessionId };
  };
}

/**
 * 优雅停机的连接层排空：close() 只停接受新连接，keep-alive 空闲连接与在飞
 * 请求要显式收尾（client 尝试复用死连接 = ECONNREFUSED / socket hang up）。
 * 在飞请求给 1s 宽限后 destroy（SSE 等长连接不会自然结束）；空闲 keep-alive
 * 直接摘。shutdown 链里放在 server.close() 之后调用。
 */
export function drainServerConnections(server: Server): void {
  for (const key of ['connections', 'idleConnections'] as const) {
    const set = (server as unknown as Record<string, unknown>)[key];
    if (!(set instanceof Set)) continue;
    for (const conn of set) {
      const socket = conn as import('node:net').Socket;
      const req = (socket as { _httpMessage?: IncomingMessage | null })._httpMessage;
      if (req) {
        // 在飞：宽限 1s 后断（流式响应收不了尾，客户端按失败重试）
        const t = setTimeout(() => socket.destroy(), 1_000);
        t.unref();
      } else {
        socket.end(); // 空闲 keep-alive：发 FIN 走正常关闭，客户端连接池干净出清
      }
    }
  }
}

async function handleRequest(
  req: IncomingMessage,
  res: ServerResponse,
  deps: WeaveServerDeps,
  url: URL,
  pathname: string,
  viaApi: boolean,
): Promise<void> {
  // /health — unauthenticated; used for port probing and single-instance checks.
  if (pathname === '/health' && req.method === 'GET') {
    sendJson(res, 200, {
      service: 'weave-daemon',
      version: DAEMON_VERSION,
      pid: process.pid,
      port: deps.port,
      uptimeMs: Math.round(process.uptime() * 1000),
      boot: deps.bootReadiness?.(),
    });
    return;
  }

  // /cert —— 本机 CA 证书下载（门豁免：手机/其他主机首次访问前要能拿到这份锚，
  // 此时还没有凭据）。只出公钥件：`ca.crt` 是信任锚（服务器叶子由它签发），
  // 私钥 ca.key / host.key 绝不在这条路上。
  if (pathname === '/cert' && req.method === 'GET') {
    const caPem = deps.ownCaPem ?? deps.ownCertPem;
    if (!caPem) {
      sendJson(res, 404, { error: 'Certificate not ready' });
      return;
    }
    res.writeHead(200, {
      'content-type': 'application/x-x509-ca-cert',
      'content-disposition': 'attachment; filename="weave-daemon.crt"',
      'content-length': String(Buffer.byteLength(caPem)),
      'cache-control': 'no-store',
    });
    res.end(caPem);
    return;
  }

  // /auth/* —— 认证子系统自身（登录/登出/改密/状态），门豁免：登录页要用它。
  if (await handleAuthRoutes(req, res, deps, pathname)) return;

  // /share/:id/* —— 会话只读分享的访客面：meta/login 免认证（isPublicRequest
  // 豁免），数据面靠 share cookie（门处的 shareAccessOf 分支放行）。未命中返回
  // false 交回主链（/share 前缀之外零开销）。
  if (await handleShareGuestRoutes(req, res, deps, pathname)) return;

  // /ai/* —— AI 助手（OpenAI 兼容的服务端代理，见 daemon/ai-routes.ts）。
  // 不豁免：门内的路由，只有已登录用户能花机主的 key。
  if (await handleAiRoutes(req, res, deps, pathname)) return;

  // 系统分享目标兜底：Service Worker 未接管时 POST 会直接落到 daemon，回落地页
  // 并带错误码（不读正文，避免裸 404 JSON）。
  if (pathname === '/share-target' && req.method === 'POST' && !viaApi) {
    req.resume();
    res.writeHead(303, { location: '/share-target?error=sw' });
    res.end();
    return;
  }

  // 认证门（装 auth 才生效）：公开端点与真实静态文件豁免（isPublicRequest）；
  // 未认证的浏览器导航回 SPA 外壳（外壳不含数据，应用加载后 API 401 进登录页），
  // 其余一律要凭据——浏览器 fetch/SSE、CLI 全部走同一条判定。分享访客的
  // /share/* 数据面走自己的门（share cookie，绑定 shareId）。项目 Bearer token
  // 也是合法凭据（路由在 ALS 项目范围里跑，见 weaveRequestHandler）。
  const dashboardAuth = !deps.auth || deps.auth.isAuthenticated(req.headers);
  const projectBearer = dashboardAuth ? null : bearerOf(req);
  const tokenProject = projectBearer ? deps.projects.getByToken(projectBearer) : undefined;
  if (deps.auth && !isPublicRequest(req, pathname, deps)) {
    if (!dashboardAuth && !tokenProject && !isShareRequest(req, pathname, deps)) {
      if (deps.staticDir && isNavigationRequest(req, pathname)) {
        serveStatic(res, pathname, deps.staticDir);
        return;
      }
      sendJson(res, 401, { error: 'Unauthorized' });
      return;
    }
  }
  if (tokenProject?.archivedAt) {
    sendJson(res, 409, { error: 'Project is archived' });
    return;
  }
  if (tokenProject && !tokenProject.superagent) {
    const projectMatch = pathname.match(/^\/projects\/(\d+)(?:\/|$)/);
    if (projectMatch && Number(projectMatch[1]) !== tokenProject.id) {
      sendJson(res, 403, { error: 'project outside the scope of this token' });
      return;
    }
    const sessionMatch = pathname.match(/^\/sessions\/([^/]+)(?:\/|$)/);
    if (sessionMatch && sessionMatch[1] !== 'unread-counts') {
      const session = deps.hookSessions?.getBySessionId(decodeURIComponent(sessionMatch[1]!));
      if (!session || session.projectId !== tokenProject.id) {
        sendJson(res, 404, { error: 'Session not found' });
        return;
      }
    }
  }

  // POST/GET /mcp[/<server>] —— 内置 MCP（Streamable HTTP，无状态）：注册表分发。
  // 生命周期即 daemon 生命周期；认证沿用上面的门：dashboard 凭据走本机令牌，
  // 项目 Bearer token 只透传项目凭据并由路由做项目作用域。
  if (pathname === '/mcp' || pathname.startsWith('/mcp/')) {
    const def = mcpServerForPath(pathname);
    if (!def) {
      sendJson(res, 404, { error: `Unknown MCP server: ${pathname}` });
      return;
    }
    await handleMcpServerRequest(def, req, res, {
      port: deps.port,
      token: dashboardAuth ? deps.auth?.getLocalToken() ?? null : null,
      ca: deps.ownCaPem ?? deps.ownCertPem,
      authorization: typeof req.headers.authorization === 'string' ? req.headers.authorization : null,
    });
    return;
  }

  // GET /api-logs —— 接口日志查询（只读面；写入侧见 daemon/api-log.ts）。
  if (pathname === '/api-logs' && req.method === 'GET') {
    if (!deps.apiLog) {
      sendJson(res, 503, { error: 'API log unavailable' });
      return;
    }
    const statusRaw = url.searchParams.get('status');
    const limitRaw = url.searchParams.get('limit');
    const result = await deps.apiLog.query({
      from: url.searchParams.get('from') ?? undefined,
      to: url.searchParams.get('to') ?? undefined,
      path: url.searchParams.get('path') ?? undefined,
      method: url.searchParams.get('method') ?? undefined,
      status: statusRaw == null ? undefined : Number(statusRaw),
      origin: (url.searchParams.get('origin') ?? undefined) as ApiLogOrigin | undefined,
      limit: limitRaw == null ? undefined : Number(limitRaw),
    });
    sendJson(res, 200, result);
    return;
  }

  // D3 hooks 子路由（规则/派发/会话）——未命中返回 false，主链继续。
  if (await handleHooksRoutes(req, res, deps, pathname, url)) return;

  // 会话分享管理面（认证门内：创建/列出/吊销）——未命中返回 false，主链继续。
  if (await handleShareAdminRoutes(req, res, deps, pathname)) return;

  // 批 10 工具包子路由（包清单/开关）——未命中返回 false，主链继续。
  if (await handleToolkitRoutes(req, res, deps, pathname, url)) return;

  // §6-2d user 档采集面（能力槽 capture）——未命中返回 false，主链继续。
  if (await handleCaptureRoutes(req, res, deps, pathname)) return;

  // 资源管理 · harness 配置文件（能力槽 config）——未命中返回 false，主链继续。
  if (await handleConfigRoutes(req, res, deps, pathname, url)) return;

  // GET /projects/:id/hooks — hook events for the task view (by session).
  const hooksMatch = pathname.match(/^\/projects\/(\d+)\/hooks$/);
  if (hooksMatch && req.method === 'GET') {
    if (!deps.hookEvents) {
      sendJson(res, 503, { error: 'Hook ingestion unavailable' });
      return;
    }
    const projectId = Number(hooksMatch[1]);
    if (!projectInScope(projectId)) {
      sendJson(res, 403, { error: 'project outside the sharing scope of this peer' });
      return;
    }
    const limit = clampLimit(url.searchParams.get('limit'));
    const sessionId = url.searchParams.get('sessionId');
    const parseCursor = (raw: string | null): number | undefined | null => {
      if (raw === null || raw === '') return undefined;
      const n = Number(raw);
      return Number.isInteger(n) && n > 0 ? n : null;
    };
    const beforeId = parseCursor(url.searchParams.get('beforeId'));
    const afterId = parseCursor(url.searchParams.get('afterId'));
    if (beforeId === null || afterId === null) {
      sendJson(res, 400, { error: 'beforeId/afterId must be positive integers' });
      return;
    }
    const types = (url.searchParams.get('types') ?? '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    // 对话水位线：打开对话框那一刻该会话最新的对话事件 id（无 = null）。轻量读，
    // 不走随后的补图/来源解析副作用；必须带 types（水位线按对话事件类型算）。
    if (url.searchParams.get('watermark') === '1') {
      if (!sessionId) {
        sendJson(res, 400, { error: 'sessionId required' });
        return;
      }
      if (types.length === 0) {
        sendJson(res, 400, { error: 'types required' });
        return;
      }
      const meta = deps.dbReads
        ? await deps.dbReads.latestBySession(sessionId, types)
        : deps.hookEvents.latestMetaBySession(sessionId, types);
      sendJson(res, 200, { watermark: meta?.id ?? null });
      return;
    }
    // sessionId 过滤语义（任务视图按会话画事件链）：projectId 仅作鉴权锚点——
    // 会话可能采集到跨项目事件，双条件过滤会丢事件。
    if (sessionId) {
      const rawEvents = deps.dbReads
        ? await deps.dbReads.listBySession(sessionId, limit ?? 300, beforeId, types, afterId)
        : deps.hookEvents.listBySession(sessionId, limit ?? 300, beforeId, types, afterId);
      const events = withToolPreviews(rawEvents);
      const hasImageMarker = events.some(
        (e) => e.eventType === 'UserPromptSubmit' && e.payload.includes('[Image #'),
      );
      // 消息随附图（对话气泡缩略图）：挂在开轮事件上，逐行带回。
      let images = hasImageMarker ? deps.uploads?.imagesBySession(sessionId) : undefined;
      // 终端里粘的图只在转录里（hook 只有 `[Image #N]` 占位）：缺图就补采一次。
      // 等它一拍——历史会话不会再来事件帧，后台补完前端没有刷新时机。
      if (hasImageMarker && needsImageImport(events, images)) {
        // 补采图落项目自定义存储目录（没配 = 全局默认）
        const meta = deps.projects.getMeta(projectId) as { storage?: { images?: string | null } } | null;
        const imported = await importPromptImagesOnce(
          {
            hookEvents: deps.hookEvents,
            uploads: deps.uploads,
            sessionProbe: deps.sessionProbe,
            uploadDir: meta?.storage?.images ?? null,
          },
          sessionId,
          harnessOf(events),
        );
        if (imported) images = deps.uploads?.imagesBySession(sessionId);
      }
      // 开轮 prompt 的来源（定时任务/跨会话注入）：hook 载荷没带，转录 user 行顶层
      // 才有（turnOrigin）——按 promptId 对齐（hook `raw.prompt_id` = 转录行
      // `promptId`，同形同值实测）。只在当前页确有带 prompt_id 的开轮事件时才取。
      let origins: PromptOriginIndex | null = null;
      const src = harnessOf(events);
      const needsOrigins = events.some(
        (e) => e.eventType === 'UserPromptSubmit' && e.payload.includes('"prompt_id"'),
      );
      if (needsOrigins && src) {
        const transcriptPath = deps.sessionProbe?.transcriptPathOf(sessionId) ?? null;
        const storedOrigins = deps.transcriptStore
          ? await deps.transcriptStore.promptOrigins(sessionId, src, transcriptPath, { wait: false })
          : null;
        const originsSurface = promptOriginsSurfaceFor(src);
        if (storedOrigins !== null) {
          origins = originIndexOf(storedOrigins);
        } else if ((!deps.transcriptStore || !deps.transcriptStore.supports(src)) && originsSurface) {
          origins = await cachedPromptOrigins(
            sessionId,
            transcriptPath,
            () => originsSurface.sessionPromptOrigins({ sessionId, transcriptPath }),
          );
        }
      }
      sendJson(res, 200, {
        events: events.map((e) => {
          const rows = images?.get(e.id);
          // 开轮事件按 prompt_id + 正文指纹对齐带来源（scheduled/peer…；human 不带 = 缺省形态）
          let turnOrigin: string | undefined;
          if (origins && e.eventType === 'UserPromptSubmit') {
            try {
              const raw = (JSON.parse(e.payload) as { raw?: { prompt_id?: unknown; prompt?: unknown } }).raw;
              const pid = raw?.prompt_id;
              if (typeof pid === 'string') {
                const candidates = origins.get(pid);
                if (candidates) {
                  const digest = promptDigestOf(typeof raw?.prompt === 'string' ? raw.prompt : '');
                  turnOrigin = candidates.find((c) => c.promptDigest === digest)?.origin;
                }
              }
            } catch {
              // 坏载荷无来源，照常
            }
          }
          const based = { ...e, ...(turnOrigin ? { turnOrigin } : {}) };
          return rows?.length
            ? {
                ...based,
                // path：气泡内联要用（pipePathSegments 靠它在投递行原文里找路径
                // 位置把图内联回原位；缺席时手打路径的消息没有 [Image #N] 记号
                // 可认，图全挤预览行、气泡只剩裸路径——2026-12-04 用户实测）。
                images: rows.map((r) => ({
                  id: r.id,
                  name: r.name,
                  mediaType: r.mediaType,
                  size: r.size,
                  path: deps.uploads!.pathOf(r),
                })),
              }
            : based;
        }),
      });
      return;
    }
    sendJson(res, 200, { events: withToolPreviews(deps.hookEvents.listByProject(projectId, limit)) });
    return;
  }

  // --- 安装属性矩阵 → routes/capabilities.ts（harness 适配 × 安装范围）---
  if (await handleCapabilitiesRoutes(req, res, pathname)) return;

  // --- 资源/安装域 → routes/market.ts（libraries/市场/装卸/MCP/更新同步/文件读取）---
  if (await handleMarketRoutes(req, res, deps, pathname, url)) return;

  // --- 安装位置聚合 → routes/installations.ts（跨项目「已装 N 处」快照，只读）---
  if (await handleInstallationRoutes(req, res, deps, pathname)) return;

  // --- MCP 跨项目共享聚合（市场弹层「已托管项目实配」行，只读）---
  if (await handleMcpSharedRoutes(req, res, deps, pathname)) return;
  if (await handleMcpTestRoute(req, res, pathname)) return;

  // --- 设置/状态栏域 → routes/settings-statusline.ts（settings/目录浏览/config/statusline/assets）---
  if (await handleSettingsRoutes(req, res, deps, pathname, url)) return;

  // --- 每日自动备份 → routes/backup.ts（状态/手动触发/包列表）---
  if (await handleBackupRoutes(req, res, deps, pathname)) return;

  // --- 外发提醒通道 → routes/notify-channels.ts（CRUD + 测试发送）---
  if (await handleNotifyChannelRoutes(req, res, deps, pathname, url)) return;

  // --- 联邦数据面（E3）→ federation-routes.ts（peer 注册表 + pairing + 心跳）---
  if (await handleFederationRoutes(req, res, deps, pathname)) return;

  // --- 全局搜索 → routes/search.ts（Ctrl+K：会话名/聊天记录/项目文件三路聚合）---
  if (await handleSearchRoutes(req, res, deps, pathname, url)) return;

  // --- 项目文件数据面 → routes/project-files.ts（索引浏览/搜索 + 根内只读预览）---
  if (await handleProjectFileRoutes(req, res, deps, pathname, url)) return;

  if (await handleArchitectureRoutes(req, res, deps, pathname, url)) return;

  // /share/:id/images/:imageId — 访客取气泡图：凭据 = share cookie 绑定该
  // shareId，且**该图必须挂在本分享会话的事件上**（event_images ⋈ hook_events
  // 归属校验——内容寻址无会话信息，不校验就是任意图读取口）。回显复用
  // /images/:id 的流式管道（内容寻址不可变，长缓存同款）。
  const shareImageMatch = pathname.match(/^\/share\/([0-9a-f-]{36})\/images\/([a-f0-9]{64})$/);
  if (shareImageMatch && req.method === 'GET') {
    const access = deps.auth ? shareAccessOf(deps.auth.sessionSecret(), req.headers) : null;
    const share = access && deps.sessionShares?.get(access.shareId);
    if (!share || share.revoked || access?.shareId !== shareImageMatch[1]) {
      sendJson(res, 401, { error: 'Share session expired' });
      return;
    }
    const imageId = shareImageMatch[2]!;
    if (!deps.uploads) {
      sendJson(res, 503, { error: 'Upload subsystem unavailable' });
      return;
    }
    // 归属：该图 id 必须出现在本会话任一事件的挂图清单里（imagesBySession 按
    // eventId 分桶，摊平查 id）。不归属 = 404（不泄露「图存在」）。
    const rows = [...deps.uploads.imagesBySession(share.sessionId).values()].flat();
    if (!rows.some((r) => r.id === imageId)) {
      sendJson(res, 404, { error: 'Image not found' });
      return;
    }
    const file = deps.uploads.fileStatOf(imageId);
    if (!file) {
      sendJson(res, 404, { error: 'Image not found' });
      return;
    }
    res.writeHead(200, {
      'content-type': file.row.mediaType,
      'content-length': String(file.size),
      'cache-control': 'private, max-age=31536000, immutable',
    });
    const stream = createReadStream(file.file);
    stream.on('error', () => {
      if (typeof (res as { destroy?: unknown }).destroy === 'function') res.destroy();
    });
    stream.pipe(res);
    return;
  }

  const shareEventsMatch = pathname.match(/^\/share\/([0-9a-f-]{36})\/events$/);
  if (shareEventsMatch && req.method === 'GET') {
    const access = deps.auth ? shareAccessOf(deps.auth.sessionSecret(), req.headers) : null;
    const share = access && deps.sessionShares?.get(access.shareId);
    if (!share || share.revoked || access?.shareId !== shareEventsMatch[1]) {
      sendJson(res, 401, { error: 'Share session expired' });
      return;
    }
    // 观众账：连接即在看，之后每 30s 摸一次（SSE 本身没有「还在」的拍子，
    // 观看数是 90s 时间窗口径）；连接断 = 停摸，窗过了自然出账。
    touchViewer(share.id, viewerIdOf(req.headers) ?? 'anon');
    // 凭据滑动续期：只在 attach 这一拍换发（此刻头还没发、setHeader 合法）；
    // 常驻续期归数据面拉取与 heartbeat 端点——SSE 流一旦 writeHead 就再也
    // setHeader 不了，定时器里换发只会抛 ERR_HTTP_HEADERS_SENT 打死 daemon。
    if (deps.auth) {
      res.setHeader('set-cookie', shareCookie(issueShareSession(deps.auth.sessionSecret(), share.id)));
    }
    const viewerBeat = setInterval(() => {
      touchViewer(share.id, viewerIdOf(req.headers) ?? 'anon');
    }, 30_000);
    viewerBeat.unref?.();
    req.on('close', () => clearInterval(viewerBeat));
    handleSse(req, res, deps, url, {
      skipOnAttach: true,
      sessionIds: [share.sessionId],
    });
    return;
  }

  // /events — Server-Sent Events stream of asset change events.
  // `?sessionId=`（可重复）：逐会话订阅——该连接只发这些会话的 hook 帧（对话
  // 窗各自订自己的内容流；不带参数 = 全量，主窗照旧）。
  if (pathname === '/events' && req.method === 'GET') {
    handleSse(req, res, deps, url, {
      skipOnAttach: url.searchParams.has('sessionId'),
      sessionIds: url.searchParams.getAll('sessionId'),
    });
    return;
  }

  // --- 项目域 → routes/projects.ts（开目录/终端、新会话、归档/恢复、排序、pane 枚举）---
  if (await handleProjectRoutes(req, res, deps, pathname)) return;

  // --- launch 条目域（2026-12-10 计划）：/launch/*（项目 token 即凭证）与
  // /projects/:id/launch/*（dashboard 门内）双门共用执行核 → routes/launch.ts ---
  if (await handleLaunchRoutes(req, res, deps, pathname)) return;

  // --- 实时预览域 → routes/preview.ts（能力探测；信令/帧通道走 WS）---
  if (await handlePreviewRoutes(req, res, deps, pathname, url)) return;

  // --- RPG 域 → rpg/routes.ts（建角色/协调者脚手架/剧本渲染；缺省不装 = 恒 503）---
  if (await handleRpgRoutes(req, res, deps, pathname)) return;

  // Static SPA hosting (GET only, unauthenticated). Non-file paths fall back
  // to index.html so client-side routing works on deep links.
  if (req.method === 'GET' && deps.staticDir && !viaApi) {
    serveStatic(res, pathname, deps.staticDir);
    return;
  }

  sendJson(res, 404, { error: 'Not found' });
}

/**
 * 分享访客请求：/share/<id>/* 且该请求带了绑定此 shareId 的有效访客 cookie。
 * 未认证但路径是 /share 深链时也放行到访客路由——由它自己回 401/404（导航回
 * SPA 外壳让前端访客页处理，比裸 401 JSON 体验好）。
 */
function isShareRequest(req: IncomingMessage, pathname: string, deps: WeaveServerDeps): boolean {
  if (!pathname.startsWith('/share/')) return false;
  if (!deps.auth) return false;
  // 无凭据的访客请求放行进访客路由（meta/login 免认证；数据面自会回 401）。
  if (shareAccessOf(deps.auth.sessionSecret(), req.headers) !== null) return true;
  return isNavigationRequest(req, pathname);
}

/**
 * 门豁免判定（§12）：公开端点 + staticDir 下真实存在的静态文件。浏览器导航的
 * SPA 深链（无对应文件）不在这里豁免——那会让 API GET 带上 `Accept: text/html`
 * 就绕过认证；未认证导航由认证门直接回 SPA 外壳（isNavigationRequest），
 * 外壳不含数据，应用加载后 API 401 自然进登录页。API 数据一律不豁免。
 */
function isPublicRequest(
  req: IncomingMessage,
  pathname: string,
  deps: WeaveServerDeps,
): boolean {
  if (pathname === '/health') return true;
  // 会话分享的访客入口：meta（登录页要显示会话名）与 login（凭据提交本身）。
  // 数据面 /session 不豁免——它走 isShareRequest 的 share cookie 判定。
  if (/^\/share\/[0-9a-f-]{36}\/(meta|login)$/.test(pathname)) return true;
  // 编排的公开触发端点：token 即凭证（外部 webhook 无法带 dashboard 凭据）。
  // 必须在 GET-only 早退之前——它是 POST。
  if (pathname.startsWith('/webhooks/orchestrate/')) return true;
  // launch 条目域（2026-12-10 计划）：项目 token 即凭证（Bearer 头），门内
  // routes/launch.ts 自建闸（恒时比对 + projectId 从 token 派生 + 归属校验）。
  if (pathname === '/launch' || pathname.startsWith('/launch/')) return true;
  // 通知域 token 面（2026-12-13 裁决）：项目 token 即凭证——发送类操作开放给
  // 全部项目会话，通道增删改与内联 SMTP config 门内收口 superagent（路由自把闸）。
  if (
    pathname === '/notify/email' ||
    pathname === '/notify/send' ||
    pathname === '/notify/available' ||
    pathname === '/notify/capabilities' ||
    pathname.startsWith('/notify/channels')
  ) {
    return true;
  }
  // 进程注入规则域：项目 token 即凭证（路由自把闸：dashboard 凭据或项目 Bearer 均放行）。
  if (pathname === '/process-inject' || pathname.startsWith('/process-inject/')) return true;
  // 扩展点的外部 webhook 扇入（F1 复活）：同样 token 即凭证（§1.6 接线清单）。
  if (pathname.startsWith('/webhooks/extensions/')) return true;
  // 联邦的对端通道（pairing 交换 / 心跳 / caps 互报 / call 服务门）：per-peer
  // token 是自己的门（认证豁免段模式同上）；其余 /federation/*（管理面）仍在
  // 既有认证门内。
  if (
    pathname === '/federation/pair' ||
    pathname === '/federation/heartbeat' ||
    pathname === '/federation/caps' ||
    pathname === '/federation/call'
  ) {
    return true;
  }
  if (req.method !== 'GET') return false;
  if (!deps.staticDir) return false;
  const safe = path.normalize(pathname).replace(/^([/\\]\.\.[/\\])+/, '');
  const filePath = path.join(deps.staticDir, safe);
  return (
    filePath.startsWith(deps.staticDir) && fs.existsSync(filePath) && fs.statSync(filePath).isFile()
  );
}

/** 一页事件所属 harness（取最新那条认得出来的 source；认不出 = null，不猜）。 */
function harnessOf(events: readonly { source: string }[]): Harness | null {
  for (let i = events.length - 1; i >= 0; i--) {
    const source = events[i]!.source;
    if (isHarness(source)) return source;
  }
  return null;
}

function clampLimit(raw: string | null): number {
  const n = Number(raw ?? '100');
  if (!Number.isFinite(n) || n <= 0) return 100;
  return Math.min(Math.floor(n), 500);
}

function bearerOf(req: IncomingMessage): string | null {
  const header = req.headers['authorization'];
  if (typeof header !== 'string') return null;
  const m = header.match(/^Bearer\s+(.+)$/i);
  return m ? m[1]!.trim() : null;
}

