import type { IncomingMessage, ServerResponse } from 'node:http';
import type { WeaveServerDeps } from '../server.js';
import { handleProjectTerminalRoutes } from './projects/terminal-routes.js';
import { handleProjectNewSessionRoute } from './projects/session-start.js';
import { handleHarnessSetupRoutes } from './projects/harness-setup.js';
import { handleAgentInstanceRoutes } from './projects/agent-instances.js';
import { handleProjectMoveRoutes } from './projects/move-routes.js';
import { handleProjectLifecycleRoutes } from './projects/lifecycle-routes.js';

export { hideWindowOf, scheduleHideWindow, type ProjectStorage } from './projects/storage.js';
export { startSessionInProject } from './projects/session-start.js';

/**
 * 项目域路由：目录/终端打开、关终端、唤出终端、新会话、归档/恢复、排序、
 * pane/终端枚举、终端角标。返回 true = 本路由认领；false = 未命中，主链继续。
 */
export async function handleProjectRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  deps: WeaveServerDeps,
  pathname: string,
): Promise<boolean> {
  if (await handleProjectTerminalRoutes(req, res, deps, pathname)) return true;
  if (await handleProjectNewSessionRoute(req, res, deps, pathname)) return true;
  if (await handleHarnessSetupRoutes(req, res, deps, pathname)) return true;
  if (await handleAgentInstanceRoutes(req, res, deps, pathname)) return true;
  if (await handleProjectMoveRoutes(req, res, deps, pathname)) return true;
  if (await handleProjectLifecycleRoutes(req, res, deps, pathname)) return true;
  return false;
}
