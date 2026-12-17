import type { IncomingMessage, ServerResponse } from 'node:http';
import type { WeaveServerDeps } from '../server.js';
import { sendJson } from '../http.js';

/** Runtime Host 生命周期 + 仪表盘快照 + 本机停机/刷新（hooks-routes 拆出）。 */
export async function handleRuntimeHostRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  deps: WeaveServerDeps,
  pathname: string,
): Promise<boolean> {
  // ---- 本机停机：全局安装前的优雅停机（先并 WAL 再退），未接管的 daemon 回 503 ----
  if (pathname === '/daemon/shutdown' && req.method === 'POST') {
    if (!deps.requestShutdown) {
      sendJson(res, 503, { error: 'Shutdown is not available' });
      return true;
    }
    sendJson(res, 200, { ok: true });
    // 先把响应写出去，再跑停机链（它会 close 数据库并 exit）
    setTimeout(() => deps.requestShutdown?.(), 0);
    return true;
  }

  // POST /dashboard/refresh — 空载荷的「重推一次」触发：SSE 连接早于仪表盘挂载，
  // 首连推送的分块会被错过；挂载时打这一枪让服务端按需重发（数据仍走 SSE）。
  if (pathname === '/dashboard/refresh' && req.method === 'POST') {
    deps.dashboardRefresh?.();
    sendJson(res, 200, { ok: true });
    return true;
  }

  // ---- Runtime Host 生命周期（资源监控 Host 卡右上角启/停/重启）----
  // GET /runtime/host — 连接真值 + 转换态（刷新时前端拉这一枪；实时变化走
  // runtime.host 帧）。POST /runtime/host/{stop,start,restart} — 手停置闸抑制
  // 断线自愈；启动/重启经 ensureHost（WMI 断链拉起，几秒）；转换期互斥（409）。
  if (pathname === '/runtime/host' && req.method === 'GET') {
    if (!deps.runtimeSupervisor) {
      sendJson(res, 501, { error: 'Runtime host is not available (daemon too old or disabled)' });
      return true;
    }
    sendJson(res, 200, deps.runtimeSupervisor.status);
    return true;
  }
  const hostActionMatch = pathname.match(/^\/runtime\/host\/(stop|start|restart)$/);
  if (hostActionMatch && req.method === 'POST') {
    if (!deps.runtimeSupervisor) {
      sendJson(res, 501, { error: 'Runtime host is not available (daemon too old or disabled)' });
      return true;
    }
    const action = hostActionMatch[1] as 'stop' | 'start' | 'restart';
    try {
      if (action === 'stop') await deps.runtimeSupervisor.stopHost();
      else if (action === 'start') await deps.runtimeSupervisor.startHost();
      else await deps.runtimeSupervisor.restartHost();
      sendJson(res, 200, { ok: true, action, connected: deps.runtimeSupervisor.connected });
    } catch (e) {
      sendJson(res, 409, { error: e instanceof Error ? e.message : 'Runtime host action failed' });
    }
    return true;
  }

  // GET /dashboard — 总量 + 速率快照的一次性 REST 读（MCP weave-events 与调试用；
  // 前端不用它——仪表盘数据仍走 /events 的 dashboard.* 帧，绝不按请求扫库）。
  if (pathname === '/dashboard' && req.method === 'GET') {
    if (!deps.dashboardRate) {
      sendJson(res, 503, { error: 'Dashboard unavailable' });
      return true;
    }
    const rate = deps.dashboardRate;
    if (!rate.isSeeded && deps.hookEvents) {
      // 首读回填与推送器同口径：从库拉最近一小时的逐秒分布折进桶 + 补种总量。
      const start = new Date(Date.now() - 3_600_000).toISOString();
      const projectIds = deps.projects.list().map((p) => p.id);
      rate.seed(deps.hookEvents.seriesBySecond(projectIds, start));
      rate.seedTotals(
        deps.hookEvents.countAll(),
        deps.hookEvents.countSince(projectIds, new Date(new Date().setHours(0, 0, 0, 0)).toISOString()),
      );
    }
    const steps = 360; // 1 小时 × 10 秒（RATE_BUCKET_MS），与首页仪表盘同窗
    sendJson(res, 200, {
      totals: { ...{ projects: deps.projects.list().length, sessions: deps.hookSessions?.countAll() ?? 0 }, ...rate.totals },
      series: rate.recentBuckets(steps),
    });
    return true;
  }

  return false;
}
