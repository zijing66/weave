import type { IncomingMessage, ServerResponse } from 'node:http';
import type { WeaveServerDeps } from '../daemon/server.js';
import { sendJson } from '../daemon/http.js';
import { rpgRouteContextOf } from './route-handlers/shared.js';
import { handleRpgRoleRoutes } from './route-handlers/roles-routes.js';
import { handleRpgCoordinatorRoutes } from './route-handlers/coordinator-routes.js';
import { handleRpgHouseRoutes } from './route-handlers/houses-routes.js';
import { handleRpgExpeditionRoutes } from './route-handlers/expeditions-routes.js';
import { handleRpgTrainingRoutes } from './route-handlers/training-routes.js';
import { handleRpgRoutingRoutes } from './route-handlers/routing-routes.js';
import { handleRpgGoalRoutes } from './route-handlers/goals-routes.js';
import { handleRpgHandbookRoutes } from './route-handlers/handbook-routes.js';

export { rpgDepsOf } from './route-handlers/shared.js';

/**
 * RPG 域路由（RPG-1 适配层写侧首批）：建角色 / 角色清单 / 协调者脚手架 / 剧本
 * 解析与渲染预览。建会话仍走既有 `POST /projects/:id/new-session`（REST 动词门面，
 * 不依赖 MCP——总纲裁决）；本路由只做「游戏动词 → 既有域」的映射 + 游戏事实记录，
 * 永不自带业务裁决。
 *
 * deps 缺省即 503（RPG 整体可启停：装配不挂 = 零开销，缺省不装）。
 */
export async function handleRpgRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  deps: WeaveServerDeps,
  pathname: string,
): Promise<boolean> {
  if (!pathname.startsWith('/rpg/') && pathname !== '/rpg') return false;
  if (!deps.rpgRoles) {
    sendJson(res, 503, { error: 'RPG subsystem unavailable' });
    return true;
  }
  const ctx = rpgRouteContextOf(deps);
  if (await handleRpgRoleRoutes(req, res, ctx, pathname)) return true;
  if (await handleRpgCoordinatorRoutes(req, res, ctx, pathname)) return true;
  if (await handleRpgHouseRoutes(req, res, ctx, pathname)) return true;
  if (await handleRpgExpeditionRoutes(req, res, ctx, pathname)) return true;
  if (await handleRpgTrainingRoutes(req, res, ctx, pathname)) return true;
  if (await handleRpgRoutingRoutes(req, res, ctx, pathname)) return true;
  if (await handleRpgGoalRoutes(req, res, ctx, pathname)) return true;
  if (await handleRpgHandbookRoutes(req, res, ctx, pathname)) return true;

  // 非 API 的 /rpg/<scene> 深链（前端 SPA 路由）放行给静态托管 fallback——
  // API 404 只对未知 /rpg/* 接口生效。
  if (!pathname.startsWith('/rpg/api-') && !pathname.startsWith('/rpg/roles') && !pathname.startsWith('/rpg/houses') && !pathname.startsWith('/rpg/merge-ladder') && !pathname.startsWith('/rpg/coordinator') && !pathname.startsWith('/rpg/board') && !pathname.startsWith('/rpg/playbook') && !pathname.startsWith('/rpg/expedition') && !pathname.startsWith('/rpg/expeditions') && !pathname.startsWith('/rpg/crops') && !pathname.startsWith('/rpg/kit') && !pathname.startsWith('/rpg/progress') && !pathname.startsWith('/rpg/routing') && !pathname.startsWith('/rpg/goals') && !pathname.startsWith('/rpg/handbook')) {
    return false;
  }
  sendJson(res, 404, { error: 'Not found' });
  return true;
}
