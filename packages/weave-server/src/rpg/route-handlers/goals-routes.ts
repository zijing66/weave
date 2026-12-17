import type { IncomingMessage, ServerResponse } from 'node:http';
import { readJson, sendJson } from '../../daemon/http.js';
import { RpgHouseRepository } from '../houses.js';
import { RpgExpeditionRepository } from '../expedition-repo.js';
import { MergeLadderRepository } from '../merge-ladder.js';
import { RpgRoutingDecisionRepository, routeRpgAction } from '../routing.js';
import { assertGoalTerminal, GOAL_STATUSES, RpgGoalRepository, type GoalStatus, type RpgGoalRow } from '../goals.js';
import type { RpgRouteContext } from './shared.js';

/**
 * RPG goal 域路由（G6 批4a）：立项终态闸 + CRUD + 任务卡详情。返回 true = 本路由认领。
 */
export async function handleRpgGoalRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  ctx: RpgRouteContext,
  pathname: string,
): Promise<boolean> {
  const { deps, roles } = ctx;
  const houses = new RpgHouseRepository(roles.db);
  const goals = new RpgGoalRepository(roles.db);

  // POST /rpg/goals — 立项（终态闸：terminal 非空才立项；roleId 必填存在）。
  if (pathname === '/rpg/goals' && req.method === 'POST') {
    let body: Record<string, unknown>;
    try {
      body = (await readJson(req)) as Record<string, unknown>;
    } catch {
      sendJson(res, 400, { error: 'Invalid JSON body' });
      return true;
    }
    const roleId = body.roleId;
    if (typeof roleId !== 'number' || !Number.isInteger(roleId) || !roles.getById(roleId)) {
      sendJson(res, 400, { error: '"roleId" must reference an existing role' });
      return true;
    }
    const title = typeof body.title === 'string' ? body.title.trim() : '';
    if (title === '') {
      sendJson(res, 400, { error: '"title" is required' });
      return true;
    }
    const gate = assertGoalTerminal(body.terminal);
    if (!gate.ok) {
      sendJson(res, 400, { error: gate.error });
      return true;
    }
    const optNum = (v: unknown): number | null =>
      typeof v === 'number' && Number.isInteger(v) && v > 0 ? v : null;
    let goal: RpgGoalRow;
    try {
      goal = goals.insert({
        roleId,
        title,
        terminal: String(body.terminal),
        houseId: typeof body.houseId === 'number' && houses.getById(body.houseId) ? body.houseId : null,
        projectId: typeof body.projectId === 'number' && deps.projects.getById(body.projectId) ? body.projectId : null,
        budgetTurns: optNum(body.budgetTurns),
        budgetTokens: optNum(body.budgetTokens),
      });
    } catch (err) {
      sendJson(res, 400, { error: err instanceof Error ? err.message : String(err) });
      return true;
    }
    sendJson(res, 201, { goal });
    return true;
  }

  // GET /rpg/goals?roleId=&houseId=&projectId=&status=&limit= — 过滤列举。
  if (pathname === '/rpg/goals' && req.method === 'GET') {
    const url = new URL(req.url ?? '/rpg/goals', 'http://x');
    const num = (key: string): number | undefined => {
      const raw = url.searchParams.get(key);
      const v = raw == null || raw === '' ? NaN : Number(raw);
      return Number.isInteger(v) && v > 0 ? v : undefined;
    };
    const statusRaw = url.searchParams.get('status');
    const status =
      statusRaw != null && statusRaw !== '' && (GOAL_STATUSES as readonly string[]).includes(statusRaw)
        ? (statusRaw as GoalStatus)
        : undefined;
    const limit = num('limit') ?? 200;
    sendJson(res, 200, { goals: goals.list({ roleId: num('roleId'), houseId: num('houseId'), projectId: num('projectId'), status }, limit) });
    return true;
  }

  // GET /rpg/goals/:id/detail — 任务卡详情（G6 批7 三 tab）一次拉齐：goal 本行 +
  // 角色出征行（现场）+ 决策轨迹（input.goalId 命中的行）+ 合并梯事件（该角色
  // 出征）。生长 tab 的 crops/成长走既有端点（/listCrops、/progress），不复制。
  // 「run 历史」v1 = 决策轨迹 + 合并梯代呈现（goal 直投回合不逐拍记账，逐拍账
  // 留改进项——turnsUsed 汇总已在 goal 行上）。
  const goalDetail = pathname.match(/^\/rpg\/goals\/(\d+)\/detail$/);
  if (goalDetail && req.method === 'GET') {
    const goal = goals.getById(Number(goalDetail[1]));
    if (!goal) {
      sendJson(res, 404, { error: 'Goal not found' });
      return true;
    }
    const expeditionRepo = new RpgExpeditionRepository(roles.db);
    const expeditions = expeditionRepo.listByRole(goal.roleId);
    const routing = new RpgRoutingDecisionRepository(roles.db);
    const decisions = routing
      .list({ limit: 500 })
      .filter((row) => {
        if (row.input == null) return false;
        try {
          return JSON.parse(row.input)?.goalId === goal.id;
        } catch {
          return false;
        }
      });
    const ladderRepo = new MergeLadderRepository(roles.db);
    const expIds = new Set(expeditions.map((e) => e.id));
    const ladder = (goal.projectId != null ? ladderRepo.listByProject(goal.projectId, 200) : [])
      .filter((row) => row.expedition != null && expIds.has(row.expedition));
    sendJson(res, 200, { goal, expeditions, decisions, ladder });
    return true;
  }

  // PATCH /rpg/goals/:id — 目标变更 / 预算续期 / 状态落定。三者都是级2 动作：
  // 用户经 web 表单/确认对话框直改 = 上帝当场批（落账构型同 promote）；协调者
  // 预告路径（pending 信箱）待驱动循环批接上再审变动。
  const goalPatch = pathname.match(/^\/rpg\/goals\/(\d+)$/);
  if (goalPatch && req.method === 'PATCH') {
    let body: Record<string, unknown>;
    try {
      body = (await readJson(req)) as Record<string, unknown>;
    } catch {
      sendJson(res, 400, { error: 'Invalid JSON body' });
      return true;
    }
    const id = Number(goalPatch[1]);
    const goal = goals.getById(id);
    if (!goal) {
      sendJson(res, 404, { error: 'Goal not found' });
      return true;
    }
    if (body.terminal !== undefined) {
      const gate = assertGoalTerminal(body.terminal);
      if (!gate.ok) {
        sendJson(res, 400, { error: gate.error });
        return true;
      }
    }
    const statusRaw = body.status;
    if (statusRaw !== undefined && !(GOAL_STATUSES as readonly string[]).includes(String(statusRaw))) {
      sendJson(res, 400, { error: `"status" must be one of ${GOAL_STATUSES.join(' | ')}` });
      return true;
    }
    const optNum = (v: unknown): number | null | undefined =>
      v === null ? null : typeof v === 'number' && Number.isInteger(v) && v > 0 ? v : undefined;
    let updated: RpgGoalRow | undefined;
    try {
      updated = goals.patch(id, {
        title: typeof body.title === 'string' ? body.title : undefined,
        terminal: typeof body.terminal === 'string' ? body.terminal : undefined,
        budgetTurns: optNum(body.budgetTurns),
        budgetTokens: optNum(body.budgetTokens),
      });
    } catch (err) {
      sendJson(res, 400, { error: err instanceof Error ? err.message : String(err) });
      return true;
    }
    if (statusRaw !== undefined && String(statusRaw) !== goal.status) {
      updated = goals.updateStatus(id, statusRaw as GoalStatus, typeof body.statusNote === 'string' ? body.statusNote : undefined);
    }
    // 级2 落账：只调预算 = budget-renew（预算续期）；其余改动 = goal-change
    // （目标变更/撤销/续预算按词表口径）。level/basis 查词表不散写。
    const onlyBudget =
      body.title === undefined && body.terminal === undefined && statusRaw === undefined &&
      (body.budgetTurns !== undefined || body.budgetTokens !== undefined) &&
      updated != null;
    const action = onlyBudget ? 'budget-renew' : 'goal-change';
    const route = routeRpgAction(action);
    new RpgRoutingDecisionRepository(roles.db).insert({
      projectId: updated?.projectId ?? roles.getById(goal.roleId)?.projectId ?? null,
      sessionId: null,
      action,
      level: route.level,
      basis: route.basis,
      input: JSON.stringify({ goalId: id, ...body }),
      result: 'approved',
      source: 'god',
      detail: `goal ${id} "${updated?.title ?? goal.title}" → ${updated?.status ?? goal.status}`,
    });
    sendJson(res, 200, { goal: updated });
    return true;
  }

  return false;
}
