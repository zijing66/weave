import type { IncomingMessage, ServerResponse } from 'node:http';
import type { WeaveServerDeps } from './server.js';
import { readJson, sendJson } from './http.js';
import { handleHookAdminRoutes } from './routes/hooks-admin.js';
import { handleUploadRoutes } from './routes/uploads.js';
import { handleSessionControlRoutes } from './routes/session-control.js';
import { handlePathRefRoutes } from './routes/path-refs.js';
import { handleSessionContextRoutes } from './routes/session-context.js';
import { handleVisualizationRoutes } from './routes/visualizations.js';
import { handleWidgetRoutes } from './routes/widgets.js';
import { handlePetRoutes } from './routes/pets.js';
import { handleClipboardTransferRoutes } from './routes/clipboard-transfer.js';
import { handleSessionInsightRoutes } from './routes/session-insights.js';
import { handleWatchRoutes } from './routes/watches.js';
import { handleOrchestrationRoutes } from './routes/orchestration.js';
import { handleExtensionRoutes } from './routes/extension.js';
import { handleRuntimeHostRoutes } from './routes/runtime-host.js';
import { handleSystemLogRoutes } from './routes/system-logs.js';
import { handleSessionRoutes } from './routes/sessions.js';
import { handleMessageRoutes, handleMessageOpsRoutes, handleMessagingMetaRoutes } from './routes/messages.js';
import { handleWorktreeMergeRoutes } from './routes/worktree-merge.js';

/**
 * D3 hooks 系统的全部 HTTP 路由（规则 CRUD/toggle、派发查询、会话列表/改名）。
 * 从 server.ts 主路由链中调用；返回 false 表示未命中，主链继续分发。
 */

export async function handleHooksRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  deps: WeaveServerDeps,
  pathname: string,
  url: URL,
): Promise<boolean> {
  // 本路由器认领的路径前缀：漏一个就整条路由死在门外（2026-10-17 /uploads 与
  // /images 就是这么死的——分支写好了却没进这张表，一律 404 Not found）。
  const isOwnedPath =
    pathname.startsWith('/hooks/') ||
    pathname === '/dashboard' ||
    pathname === '/dashboard/refresh' ||
    pathname === '/system-logs' ||
    pathname === '/sessions' ||
    pathname.startsWith('/sessions/') ||
    pathname.startsWith('/session-context/') ||
    pathname.startsWith('/session-git/') ||
    pathname.startsWith('/messaging') ||
    pathname === '/decision/status' ||
    pathname === '/decision/judge' ||
    pathname.startsWith('/webhooks/orchestrate/') ||
    pathname.startsWith('/webhooks/extensions/') ||
    pathname === '/uploads' ||
    pathname.startsWith('/uploads/') ||
    pathname.startsWith('/images/') ||
    pathname.startsWith('/visualizations/') ||
    pathname.startsWith('/widgets/') ||
    pathname.startsWith('/extensions/') ||
    pathname === '/daemon/shutdown' ||
    pathname === '/runtime/host' ||
    pathname.startsWith('/runtime/host/') ||
    pathname === '/pets' ||
    pathname.startsWith('/pets/') ||
    pathname.startsWith('/clipboard-transfer');
  if (!isOwnedPath) return false;

  // ---- hooks 管理域 → routes/hooks-admin.ts（规则 CRUD/插件面/派发/指令池）----
  if (await handleHookAdminRoutes(req, res, deps, pathname, url)) return true;

  // ---- 外部 webhook 扇入（F1 复活，§1.6 接线清单）：token 即凭证 ----
  // POST /webhooks/extensions/<token> —— 载荷直触该绑定的管线（闸序/幂等/执行
  // 日志全复用）；认证豁免段在 server.ts 的 isPublicRequest。
  const extWebhookMatch = pathname.match(/^\/webhooks\/extensions\/([A-Za-z0-9_-]+)$/);
  if (extWebhookMatch && req.method === 'POST') {
    if (!deps.extensionBindings || !deps.extensionEngine) {
      sendJson(res, 503, { error: 'Extensions subsystem unavailable' });
      return true;
    }
    const binding = deps.extensionBindings.getByWebhookToken(extWebhookMatch[1]!);
    if (!binding) {
      sendJson(res, 404, { error: 'Unknown webhook token' });
      return true;
    }
    if (!binding.enabled) {
      sendJson(res, 409, { error: 'Binding is disabled' });
      return true;
    }
    const payload = (await readJson(req).catch(() => '') as string | unknown) ?? '';
    const payloadText = typeof payload === 'string' ? payload : JSON.stringify(payload);
    deps.extensionEngine.fireFromWebhook(binding, payloadText.slice(0, 20_000), new Date().toISOString());
    sendJson(res, 202, { ok: true, bindingId: binding.id });
    return true;
  }

  if (await handleRuntimeHostRoutes(req, res, deps, pathname)) return true;

  if (await handleSystemLogRoutes(req, res, deps, pathname, url)) return true;

  if (await handleSessionContextRoutes(req, res, deps, pathname, url)) return true;

  if (await handleSessionRoutes(req, res, deps, pathname, url)) return true;

  // ---- 上传域 → routes/uploads.ts（分块/一次性上传、附件清理、图片回显）----
  if (await handleUploadRoutes(req, res, deps, pathname, url)) return true;

  if (await handleMessageRoutes(req, res, deps, pathname)) return true;

  if (await handleWorktreeMergeRoutes(req, res, deps, pathname)) return true;

  // ---- 会话洞察域 → routes/session-insights.ts（计划/命令候选/返显/改动汇总）----
  if (await handleSessionInsightRoutes(req, res, deps, pathname, url)) return true;

  // ---- 路径引用域 → routes/path-refs.ts（文件索引/引用表达式/反向认引用/预览）----
  if (await handlePathRefRoutes(req, res, deps, pathname, url)) return true;

  // ---- 渲染块域 → routes/visualizations.ts（对话内嵌可视化 fragment 只读回显）----
  if (await handleVisualizationRoutes(req, res, deps, pathname, url)) return true;

  // ---- widget 域 → routes/widgets.ts（MCP App widget HTML 只读回显，ui:// 缓存键）----
  if (await handleWidgetRoutes(req, res, deps, pathname, url)) return true;

  // ---- 宠物域 → routes/pets.ts（桌面宠物资产列举与 spritesheet 回吐）----
  if (await handlePetRoutes(req, res, deps, pathname, url)) return true;

  // ---- 剪贴板传输域 → routes/clipboard-transfer.ts（浮球「传输」面板引擎）----
  if (await handleClipboardTransferRoutes(req, res, deps, pathname)) return true;

  if (await handleMessageOpsRoutes(req, res, deps, pathname)) return true;

  // ---- 会话控制域 → routes/session-control.ts（中断/关 pane/模式/模型/effort/问答/旁路）----
  if (await handleSessionControlRoutes(req, res, deps, pathname, url)) return true;

  // ---- 提醒域 → routes/watches.ts（空闲订阅/Web Push）----
  if (await handleWatchRoutes(req, res, deps, pathname)) return true;

  // ---- 编排域 → routes/orchestration.ts（定义/触发/运行日志/公开 webhook）----
  if (await handleOrchestrationRoutes(req, res, deps, pathname, url)) return true;

  // ---- 会话扩展点域 → routes/extension.ts（绑定 CRUD / 执行日志）----
  if (await handleExtensionRoutes(req, res, deps, pathname, url)) return true;

  if (await handleMessagingMetaRoutes(req, res, deps, pathname, url)) return true;

  return false;
}
