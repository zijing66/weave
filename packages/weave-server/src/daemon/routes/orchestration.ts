import type { IncomingMessage, ServerResponse } from 'node:http';
import type { WeaveServerDeps } from '../server.js';
import { handleDecisionRoutes } from './orchestration/decision-routes.js';
import { handleOrchestrationDefinitionRoutes } from './orchestration/definition-routes.js';
import { handleOrchestrationWebhookRoutes } from './orchestration/webhook-routes.js';
import { handleOrchestrationRunRoutes } from './orchestration/run-routes.js';

export { triggerOrchestration } from './orchestration/definition-routes.js';
export { decisionStatusOf } from './orchestration/decision-routes.js';

/**
 * 编排域路由（从 hooks-routes 拆出）：定义 CRUD/触发/rotate、运行日志、公开 webhook。
 * 返回 true = 本路由认领；false = 未命中，主链继续。
 */
export async function handleOrchestrationRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  deps: WeaveServerDeps,
  pathname: string,
  url: URL,
): Promise<boolean> {
  // ---- 决策模型观察/试判（/decision/*）：条件边判断链的 MCP 依赖面 ----
  if (pathname === '/decision/status' || pathname === '/decision/judge') {
    return handleDecisionRoutes(req, res, deps, pathname);
  }
  if (await handleOrchestrationDefinitionRoutes(req, res, deps, pathname, url)) return true;
  if (await handleOrchestrationWebhookRoutes(req, res, deps, pathname)) return true;
  if (await handleOrchestrationRunRoutes(req, res, deps, pathname, url)) return true;
  return false;
}
