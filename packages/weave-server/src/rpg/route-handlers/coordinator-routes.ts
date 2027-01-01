import type { IncomingMessage, ServerResponse } from 'node:http';
import { readJson, sendJson } from '../../daemon/http.js';
import { factoryStatusOf, scaffoldCoordinator } from '../provisioning.js';
import { WEAVE_VERSION } from '../../version.js';
import { readPlaybookFile, renderPlaybook, type PlaybookBindings } from '../playbook.js';
import type { RpgRouteContext } from './shared.js';

/**
 * RPG 协调者与剧本路由：脚手架/出厂状态、剧本解析预览。返回 true = 本路由认领。
 */
export async function handleRpgCoordinatorRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  ctx: RpgRouteContext,
  pathname: string,
): Promise<boolean> {
  const { deps, roles } = ctx;

  // POST /rpg/coordinator — 协调者项目脚手架（幂等）
  if (pathname === '/rpg/coordinator' && req.method === 'POST') {
    const result = await scaffoldCoordinator({ projects: deps.projects, roles, rolesRoot: deps.rpgRolesRoot }, deps.superagentRoot);
    deps.dataBus?.emit({ key: 'projects' });
    sendJson(res, 200, result);
    return true;
  }

  // POST /rpg/coordinator/refresh-factory — 手动重试更新出厂内容（项目卡按钮，
  // 自动更新没成功时才出现）：force 无条件重写出厂文件 + 补一笔 git 提交。
  if (pathname === '/rpg/coordinator/refresh-factory' && req.method === 'POST') {
    const result = await scaffoldCoordinator(
      { projects: deps.projects, roles, rolesRoot: deps.rpgRolesRoot },
      deps.superagentRoot,
      { force: true },
    );
    deps.dataBus?.emit({ key: 'projects' });
    sendJson(res, 200, result);
    return true;
  }

  // GET /rpg/coordinator/factory-status — 出厂内容待更新？（web「更新出厂内容」
  // 按钮的显隐数据源；判据与 daemon 启动的脚手架同一份）。
  if (pathname === '/rpg/coordinator/factory-status' && req.method === 'GET') {
    const status = await factoryStatusOf({ projects: deps.projects }, deps.superagentRoot);
    sendJson(res, 200, {
      factoryOutdated: status.outdated,
      stamp: status.applied?.version ?? null,
      weaveVersion: WEAVE_VERSION,
      state: status.state,
      error: status.error,
      userContentPreserved: status.userContentPreserved,
      mirrorError: status.mirrorError,
      capture: status.capture,
      trackedLocalFiles: status.trackedLocalFiles,
    });
    return true;
  }

  // POST /rpg/playbooks/parse — 剧本文件解析 + 渲染预览（绑定表由调用方给；
  // 真正建编排仍走既有 POST /messaging/orchestrations——渲染产物即其请求体）。
  const parseMatch = pathname.match(/^\/rpg\/playbooks\/([^/]+)\/parse$/);
  if (parseMatch && req.method === 'POST') {
    let body: { path?: unknown; bindings?: unknown };
    try {
      body = (await readJson(req)) as typeof body;
    } catch {
      sendJson(res, 400, { error: 'Invalid JSON body' });
      return true;
    }
    if (typeof body.path !== 'string') {
      sendJson(res, 400, { error: '"path" is required' });
      return true;
    }
    const parsed = await readPlaybookFile(body.path);
    if (!parsed.ok) {
      sendJson(res, 400, { error: parsed.error });
      return true;
    }
    const bindings = (body.bindings ?? {}) as PlaybookBindings;
    const rendered = renderPlaybook(parsed.playbook, bindings);
    if (!rendered.ok) {
      sendJson(res, 400, { error: rendered.error });
      return true;
    }
    sendJson(res, 200, { playbook: parsed.playbook, orchestrations: rendered.orchestrations });
    return true;
  }

  return false;
}
