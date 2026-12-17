import type { IncomingMessage, ServerResponse } from 'node:http';
import { readJson, sendJson } from '../../daemon/http.js';
import { RpgRoutingDecisionRepository, routeRpgAction } from '../routing.js';
import { RpgGoalRepository } from '../goals.js';
import { RpgProfileRepository, type RoutingProfileParams } from '../profile.js';
import { reviewSignalsOf, proposalGatedOf } from '../review.js';
import type { RpgRouteContext } from './shared.js';

/**
 * RPG 决策分级路由与进化闭环（G6）：决策轨迹/裁决、复盘/提案、档案读写回滚。
 * 返回 true = 本路由认领。
 */
export async function handleRpgRoutingRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  ctx: RpgRouteContext,
  pathname: string,
): Promise<boolean> {
  const { roles } = ctx;

  // ---- 决策分级路由（G6，G线设计 §六）：信箱面（级2 待批清单）+ 上帝裁决 ----

  // GET /rpg/routing/decisions?projectId=&limit= — 决策轨迹 + 复盘统计。projectId
  // 省略 = 全局（信箱视角）；web 警报带「级2 待批」读 pending 计数。
  if (pathname === '/rpg/routing/decisions' && req.method === 'GET') {
    const url = new URL(req.url ?? '/rpg/routing/decisions', 'http://x');
    const projectRaw = url.searchParams.get('projectId');
    const projectId = projectRaw != null && projectRaw !== '' ? Number(projectRaw) : undefined;
    if (projectId != null && (!Number.isInteger(projectId) || projectId <= 0)) {
      sendJson(res, 400, { error: '"projectId" must be a positive integer' });
      return true;
    }
    const limit = Number(url.searchParams.get('limit') ?? 50);
    const routing = new RpgRoutingDecisionRepository(roles.db);
    sendJson(res, 200, {
      decisions: routing.list({ projectId, limit: Number.isInteger(limit) && limit > 0 ? limit : 50 }),
      pending: routing.listPending(projectId).length,
      stats: routing.stats(projectId),
    });
    return true;
  }

  // POST /rpg/routing/decisions/:id/decide — 上帝裁决（approve=true 批准）。
  // pending → approved/rejected；非 pending 409（裁决是一次性事实）。批准只落
  // 账——执行权恒在用户，动作执行归各自端点（协调者预告的批读 input 续跑）。
  const routingDecide = pathname.match(/^\/rpg\/routing\/decisions\/(\d+)\/decide$/);
  if (routingDecide && req.method === 'POST') {
    let body: { approve?: unknown };
    try {
      body = (await readJson(req)) as typeof body;
    } catch {
      sendJson(res, 400, { error: 'Invalid JSON body' });
      return true;
    }
    if (typeof body.approve !== 'boolean') {
      sendJson(res, 400, { error: '"approve" must be a boolean' });
      return true;
    }
    const routing = new RpgRoutingDecisionRepository(roles.db);
    const row = routing.decide(Number(routingDecide[1]), body.approve);
    if (!row) {
      sendJson(res, 409, { error: 'Decision not found or already decided' });
      return true;
    }
    // 批读 input 续跑（批1 既定构型）：批准携带 routingProfile 的策略提案 →
    // 当场落档（拒绝不落——草稿作废，等下一轮复盘）。input 坏/无参数 = 裁决
    // 照旧、不落档（审批事实不受执行错误拖累，如实返回 applied:false）。
    let applied = false;
    if (body.approve && row.action === 'cross-house-write' && row.input?.includes('routingProfile') === true) {
      try {
        const params = (JSON.parse(row.input) as { routingProfile?: Partial<import('../profile.js').RoutingProfileParams> }).routingProfile;
        if (params) {
          new RpgProfileRepository(roles.db).commit({
            ...params,
            note: row.detail ?? '信箱批准落档',
            appliedBy: 'proposal',
            fromDecision: row.id,
          });
          applied = true;
        }
      } catch {
        /* input 坏：裁决已落，落档跳过（applied:false 如实报） */
      }
    }
    sendJson(res, 200, { decision: row, applied });
    return true;
  }

  // ---- 进化闭环（G6，G线设计 §六「决策进化闭环」）：复盘 → 提案 → 级2 落档 ----

  const goals = new RpgGoalRepository(roles.db);
  const profiles = new RpgProfileRepository(roles.db);

  // GET /rpg/routing/review — 复盘面：决策轨迹统计 + goal 收益统计 + 信号与草稿
  // （纯读侧，不落账不拦不劝——信箱批准是另一回事）。
  if (pathname === '/rpg/routing/review' && req.method === 'GET') {
    const routing = new RpgRoutingDecisionRepository(roles.db);
    const decisions = routing.list({ limit: 500 });
    const goalRows = goals.list({}, 500);
    const current = profiles.resolved();
    const review = reviewSignalsOf({ decisions, goals: goalRows, current });
    sendJson(res, 200, {
      stats: routing.stats(),
      goalStats: {
        total: goalRows.length,
        active: goalRows.filter((g) => g.status === 'active').length,
        achieved: goalRows.filter((g) => g.status === 'achieved').length,
        abandoned: goalRows.filter((g) => g.status === 'abandoned').length,
        paused: goalRows.filter((g) => g.status === 'paused').length,
        budgetOut: goalRows.filter((g) => g.status === 'budget_out').length,
      },
      profile: current,
      signals: review.signals,
      proposal: review.proposal,
      gated: proposalGatedOf({ decisions: routing.list({ limit: 500 }) }),
    });
    return true;
  }

  // POST /rpg/routing/review — 生成提案（进化闭环第二拍）：信号命中且过频率闸 →
  // pending cross-house-write（input 内嵌 routingProfile 草稿）呈信箱；否则如实
  // 回 null（无信号不硬凑提案）。
  if (pathname === '/rpg/routing/review' && req.method === 'POST') {
    const routing = new RpgRoutingDecisionRepository(roles.db);
    const decisions = routing.list({ limit: 500 });
    if (proposalGatedOf({ decisions })) {
      sendJson(res, 200, { proposal: null, reason: 'gated: 已有在堂/24h 内已决的策略提案（进化频率闸）' });
      return true;
    }
    const current = profiles.resolved();
    const review = reviewSignalsOf({ decisions, goals: goals.list({}, 500), current });
    if (!review.proposal) {
      sendJson(res, 200, { proposal: null, reason: review.signals.length > 0 ? 'signals-only（无可调参信号，如实报告）' : 'no-signals' });
      return true;
    }
    const route = routeRpgAction('cross-house-write');
    const row = routing.insert({
      projectId: null,
      sessionId: null,
      action: 'cross-house-write',
      level: route.level,
      basis: route.basis,
      input: JSON.stringify({ routingProfile: review.proposal.params }),
      result: 'pending',
      source: null, // 机制启发式草稿（零智能级0 生成、级2 呈批）——不是 AI 裁决
      detail: review.proposal.reason,
    });
    sendJson(res, 200, { proposal: row, signals: review.signals });
    return true;
  }

  // GET /rpg/routing/profile — 当前档 + 版本链（读面）。
  if (pathname === '/rpg/routing/profile' && req.method === 'GET') {
    sendJson(res, 200, { current: profiles.current(), resolved: profiles.resolved(), versions: profiles.listVersions() });
    return true;
  }

  // POST /rpg/routing/profile — 落档（级2 呈批后的应用步）：两条入口——
  // ① {decisionId}：信箱批准那条提案裁决（批读 input 续跑：input 内嵌的
  //    routingProfile 落档）；② {params,note}：上帝直改（构型同 goal PATCH——
  //    批准只落账、执行走本端点）。都 append-only 一版，红线三进 note。
  if (pathname === '/rpg/routing/profile' && req.method === 'POST') {
    let body: { decisionId?: unknown; params?: unknown; note?: unknown };
    try {
      body = (await readJson(req)) as typeof body;
    } catch {
      sendJson(res, 400, { error: 'Invalid JSON body' });
      return true;
    }
    const routing = new RpgRoutingDecisionRepository(roles.db);
    if (typeof body.decisionId === 'number') {
      const row = routing.get(body.decisionId);
      if (!row || row.action !== 'cross-house-write' || row.result !== 'pending') {
        sendJson(res, 409, { error: 'Decision not found, already decided, or not a profile proposal' });
        return true;
      }
      let params: RoutingProfileParams | null = null;
      try {
        params = (JSON.parse(row.input ?? '{}') as { routingProfile?: RoutingProfileParams }).routingProfile ?? null;
      } catch {
        params = null;
      }
      if (!params) {
        sendJson(res, 400, { error: 'Proposal input has no routingProfile' });
        return true;
      }
      const decided = routing.decide(row.id, true);
      if (!decided) {
        sendJson(res, 409, { error: 'Decision not pending' });
        return true;
      }
      const version = profiles.commit({ ...params, note: row.detail ?? '提案落地', appliedBy: 'proposal', fromDecision: row.id });
      sendJson(res, 200, { decision: decided, version, current: profiles.resolved() });
      return true;
    }
    if (typeof body.params !== 'object' || body.params === null) {
      sendJson(res, 400, { error: '"params" (or "decisionId") required' });
      return true;
    }
    const route = routeRpgAction('cross-house-write');
    const decided = routing.insert({
      projectId: null,
      sessionId: null,
      action: 'cross-house-write',
      level: route.level,
      basis: route.basis,
      input: JSON.stringify({ routingProfile: body.params }),
      result: 'approved',
      source: 'god',
      detail: typeof body.note === 'string' ? body.note : null,
    });
    const version = profiles.commit({
      ...(body.params as Partial<RoutingProfileParams>),
      note: typeof body.note === 'string' ? body.note : undefined,
      appliedBy: 'god',
    });
    sendJson(res, 200, { decision: decided, version, current: profiles.resolved() });
    return true;
  }

  // POST /rpg/routing/profile/rollback — 一键回滚（级2：用户在 web 确认 = 上帝
  // 当场批；append-only 换标记，历史版本留档）。
  const profileRollback = pathname.match(/^\/rpg\/routing\/profile\/rollback$/);
  if (profileRollback && req.method === 'POST') {
    let body: { id?: unknown };
    try {
      body = (await readJson(req)) as typeof body;
    } catch {
      sendJson(res, 400, { error: 'Invalid JSON body' });
      return true;
    }
    if (typeof body.id !== 'number') {
      sendJson(res, 400, { error: '"id" must be a version id' });
      return true;
    }
    const version = profiles.rollbackTo(body.id);
    if (!version) {
      sendJson(res, 404, { error: 'Version not found' });
      return true;
    }
    const route = routeRpgAction('cross-house-write');
    new RpgRoutingDecisionRepository(roles.db).insert({
      projectId: null,
      sessionId: null,
      action: 'cross-house-write',
      level: route.level,
      basis: route.basis,
      input: JSON.stringify({ routingProfile: version.params, rollbackTo: version.id }),
      result: 'approved',
      source: 'god',
      detail: `回滚到版本 #${version.id}`,
    });
    sendJson(res, 200, { version, current: profiles.resolved() });
    return true;
  }

  return false;
}
