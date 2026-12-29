import type { IncomingMessage, ServerResponse } from 'node:http';
import type { WeaveServerDeps } from '../server.js';
import { handleSessionPlanRoute } from './session-insights/plan-routes.js';
import { handleSessionFileRoutes } from './session-insights/session-files.js';
import { handleSessionBlockingRoutes } from './session-insights/blocking-routes.js';
import { handleSessionReadRoutes } from './session-insights/read-routes.js';
import { handleSessionActivityRoutes } from './session-insights/activity-routes.js';
import { handleSessionArtifactRoutes } from './session-insights/artifacts-routes.js';
import { handleSessionWidgetRoutes } from './session-insights/widgets-routes.js';
import { handleSessionConversationRoutes } from './session-insights/conversation-routes.js';

/**
 * 会话洞察域路由（只读）：计划模式正文、提问前说明、命令候选、命令返显、改动汇总。
 * 数据源 = 各 harness 能力面（blockingPrompt / CommandsSurface / EditsSurface）+
 * hook 事件，server 只做按轮过滤与限额。
 */
export async function handleSessionInsightRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  deps: WeaveServerDeps,
  pathname: string,
  url: URL,
): Promise<boolean> {
  if (await handleSessionPlanRoute(req, res, deps, pathname)) return true;
  if (await handleSessionFileRoutes(req, res, deps, pathname, url)) return true;
  if (await handleSessionBlockingRoutes(req, res, deps, pathname)) return true;
  if (await handleSessionConversationRoutes(req, res, deps, pathname, url)) return true;
  if (await handleSessionReadRoutes(req, res, deps, pathname, url)) return true;
  if (await handleSessionActivityRoutes(req, res, deps, pathname, url)) return true;
  if (await handleSessionArtifactRoutes(req, res, deps, pathname, url)) return true;
  if (await handleSessionWidgetRoutes(req, res, deps, pathname, url)) return true;
  return false;
}
