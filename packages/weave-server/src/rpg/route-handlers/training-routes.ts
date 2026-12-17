import type { IncomingMessage, ServerResponse } from 'node:http';
import { readJson, sendJson } from '../../daemon/http.js';
import { RpgCropRepository, type CropKind } from '../grade.js';
import { plantCrop, assessCropFromField, harvestCropToSkill } from '../training.js';
import { promoteCrop, type PromotionTier } from '../promotion.js';
import { RpgRoutingDecisionRepository, routeRpgAction } from '../routing.js';
import type { RpgRouteContext } from './shared.js';

/**
 * RPG 修炼域路由（G3）：种田/钓鱼产物账 + 品阶 + 晋升三档。返回 true = 本路由认领。
 */
export async function handleRpgTrainingRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  ctx: RpgRouteContext,
  pathname: string,
): Promise<boolean> {
  const { deps, roles, growth } = ctx;
  const crops = new RpgCropRepository(roles.db);
  const trainingDeps = { projects: deps.projects, roles, crops, growth };

  // POST /rpg/roles/:id/crops — 下种（kind: farming | fishing）。
  const cropPost = pathname.match(/^\/rpg\/roles\/(\d+)\/crops$/);
  if (cropPost && req.method === 'POST') {
    let body: { kind?: unknown; name?: unknown };
    try {
      body = (await readJson(req)) as typeof body;
    } catch {
      sendJson(res, 400, { error: 'Invalid JSON body' });
      return true;
    }
    if (body.kind !== 'farming' && body.kind !== 'fishing') {
      sendJson(res, 400, { error: '"kind" must be "farming" or "fishing"' });
      return true;
    }
    if (typeof body.name !== 'string' || body.name.trim() === '') {
      sendJson(res, 400, { error: '"name" is required' });
      return true;
    }
    const result = await plantCrop(trainingDeps, Number(cropPost[1]), {
      kind: body.kind as CropKind,
      name: body.name,
    });
    if (!result.ok) {
      sendJson(res, result.status, { error: result.error });
      return true;
    }
    sendJson(res, 201, result);
    return true;
  }

  // GET /rpg/roles/:id/crops — 该角色的产物账。
  if (cropPost && req.method === 'GET') {
    sendJson(res, 200, { crops: crops.listByRole(Number(cropPost[1])) });
    return true;
  }

  // POST /rpg/crops/:id/assess — 收菜验收（度量落列 + 品阶即评定；钓鱼的「咬钩」
  // 交互同此收口）。度量布尔由上游真实验收给（保守：缺席 = 未达标）。
  const cropAssess = pathname.match(/^\/rpg\/crops\/(\d+)\/assess$/);
  if (cropAssess && req.method === 'POST') {
    let body: { hasArtifact?: unknown; hasTests?: unknown; lintOk?: unknown; docsOk?: unknown; note?: unknown };
    try {
      body = (await readJson(req)) as typeof body;
    } catch {
      sendJson(res, 400, { error: 'Invalid JSON body' });
      return true;
    }
    const result = await assessCropFromField(trainingDeps, Number(cropAssess[1]), {
      hasArtifact: body.hasArtifact === true,
      hasTests: body.hasTests === true,
      lintOk: body.lintOk === true,
      docsOk: body.docsOk === true,
      ...(typeof body.note === 'string' ? { note: body.note } : {}),
    });
    if (!result.ok) {
      sendJson(res, result.status, { error: result.error });
      return true;
    }
    sendJson(res, 200, { crop: result.crop });
    return true;
  }

  // POST /rpg/crops/:id/harvest — 收菜装进角色仓 `.claude/skills/`（灵品+ 闸）。
  const cropHarvest = pathname.match(/^\/rpg\/crops\/(\d+)\/harvest$/);
  if (cropHarvest && req.method === 'POST') {
    const result = await harvestCropToSkill(trainingDeps, Number(cropHarvest[1]));
    if (!result.ok) {
      sendJson(res, result.status, { error: result.error });
      return true;
    }
    sendJson(res, 200, result);
    return true;
  }

  // POST /rpg/crops/:id/promote — 晋升三档（tier 1..3）。级2 人工裁决：确认闸在
  // web（ConfirmDialog 呈确认后调用）；本端点不做二次确认、只做机械件与闸校验。
  const cropPromote = pathname.match(/^\/rpg\/crops\/(\d+)\/promote$/);
  if (cropPromote && req.method === 'POST') {
    let body: { tier?: unknown; targetProjectId?: unknown };
    try {
      body = (await readJson(req)) as typeof body;
    } catch {
      sendJson(res, 400, { error: 'Invalid JSON body' });
      return true;
    }
    if (body.tier !== 1 && body.tier !== 2 && body.tier !== 3) {
      sendJson(res, 400, { error: '"tier" must be 1, 2 or 3' });
      return true;
    }
    const result = await promoteCrop(
      { projects: deps.projects, roles, crops, growth, builtinRoot: deps.rpgBuiltinRoot },
      Number(cropPromote[1]),
      body.tier as PromotionTier,
      { targetProjectId: typeof body.targetProjectId === 'number' ? body.targetProjectId : undefined },
    );
    if (!result.ok) {
      sendJson(res, result.status, { error: result.error });
      return true;
    }
    // 级2 裁决落账（G6 决策路由的第一份真实数据源）：晋升 = 上帝当场批
    // （ConfirmDialog 在 web 已呈过），机械失败不落（那不是裁决失败——执行的
    // 事实在 api 日志与 crop 状态里）。level/basis 查词表，不散写。
    const promotedCrop = crops.getById(Number(cropPromote[1]));
    const route = routeRpgAction('crop-promote');
    new RpgRoutingDecisionRepository(roles.db).insert({
      projectId:
        promotedCrop?.projectId ?? (promotedCrop ? roles.getById(promotedCrop.roleId)?.projectId ?? null : null),
      sessionId: null,
      action: 'crop-promote',
      level: route.level,
      basis: route.basis,
      input: JSON.stringify({ cropId: Number(cropPromote[1]), tier: body.tier }),
      result: 'approved',
      source: 'god',
      detail: `tier ${body.tier} → ${result.installedAt}`,
    });
    sendJson(res, 200, result);
    return true;
  }

  return false;
}
