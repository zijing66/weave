import type { IncomingMessage, ServerResponse } from 'node:http';
import { getHarnessConfigDir } from '../db/paths.js';
import type { WeaveServerDeps } from './server.js';
import { sendJson } from './http.js';
import { handleConfigSurfaceRoutes } from './harness-config/config-surface-routes.js';
import { handleConfigProfileRoutes } from './harness-config/profile-routes.js';
import { handleConfigGatewayRoutes } from './harness-config/gateway-routes.js';
import { handleConfigPermissionsRoutes } from './harness-config/permissions-routes.js';
import { handleConfigAuthRoutes } from './harness-config/auth-routes.js';

/**
 * 资源管理 · harness 配置面（`/harness-config/*`）。
 *
 * 词表/落点/托管键/模型接口文法全归 harness 的 config 槽；这里只做「取档 → 读改写 →
 * 快照与漂移」的装配。profile 快照落 `local/harness-config/<harness>/`，
 * 写盘一律留备份。
 */
export async function handleConfigRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  deps: WeaveServerDeps,
  pathname: string,
  url: URL,
): Promise<boolean> {
  if (!pathname.startsWith('/harness-config')) return false;

  const root = getHarnessConfigDir();
  if (await handleConfigSurfaceRoutes(req, res, deps, pathname, url, root)) return true;
  if (await handleConfigProfileRoutes(req, res, deps, pathname, root)) return true;
  if (await handleConfigGatewayRoutes(req, res, deps, pathname, root)) return true;
  if (await handleConfigPermissionsRoutes(req, res, deps, pathname, root)) return true;
  if (await handleConfigAuthRoutes(req, res, pathname)) return true;

  // 认领了前缀但没命中任何分支：给 404，别掉回主链当静态资源找
  sendJson(res, 404, { error: 'Not found' });
  return true;
}
