import type { IncomingMessage, ServerResponse } from 'node:http';
import { readJson, sendJson } from '../../daemon/http.js';
import { defaultProjectOpener } from '../../daemon/opener.js';
import { defaultWorktreeGitExec } from '../../daemon/worktree.js';
import { MergeLadderRepository } from '../merge-ladder.js';
import { RpgExpeditionRepository } from '../expedition-repo.js';
import { mergeExpeditionViaLadder, startExpeditionSession } from '../expedition-session.js';
import type { RpgRouteContext } from './shared.js';

/**
 * RPG 出征会话域路由（G3 段0 接钉）：合并梯只读面、出征起手/查询、并回。
 * 返回 true = 本路由认领。
 */
export async function handleRpgExpeditionRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  ctx: RpgRouteContext,
  pathname: string,
): Promise<boolean> {
  const { deps, roles, growth } = ctx;

  // GET /rpg/merge-ladder?projectId= — 合并梯账只读面（合并链路卡的数据源）。
  if (pathname === '/rpg/merge-ladder' && req.method === 'GET') {
    const ladder = new MergeLadderRepository(roles.db);
    const projectId = Number(new URL(req.url ?? '/rpg/merge-ladder', 'http://x').searchParams.get('projectId') ?? 0);
    if (!Number.isInteger(projectId) || projectId <= 0) {
      sendJson(res, 400, { error: '"projectId" query param is required' });
      return true;
    }
    sendJson(res, 200, { entries: ladder.listByProject(projectId) });
    return true;
  }

  // ---- 出征会话域（G3 段0 接钉）：新路由（旧 /expedition = 编排触发语义，不复用）----
  const expeditions = new RpgExpeditionRepository(roles.db);
  const ladder = new MergeLadderRepository(roles.db);

  // POST /rpg/roles/:id/expeditions — 出征起手（worktree 挂载 + 锚定 + kit + 起会话）。
  const expeditionPost = pathname.match(/^\/rpg\/roles\/(\d+)\/expeditions$/);
  if (expeditionPost && req.method === 'POST') {
    if (!deps.opener) {
      sendJson(res, 503, { error: 'Terminal opener unavailable' });
      return true;
    }
    let body: { projectId?: unknown; title?: unknown };
    try {
      body = (await readJson(req)) as typeof body;
    } catch {
      sendJson(res, 400, { error: 'Invalid JSON body' });
      return true;
    }
    if (typeof body.projectId !== 'number') {
      sendJson(res, 400, { error: 'numeric "projectId" is required' });
      return true;
    }
    const result = await startExpeditionSession(
      {
        projects: deps.projects,
        roles,
        expeditions,
        growth,
        ladder,
        opener: deps.opener,
        harnesses: deps.harnesses,
        exec: deps.worktreeGitExec ?? defaultWorktreeGitExec,
        hooksDir: deps.hooksDir,
      },
      Number(expeditionPost[1]),
      { projectId: body.projectId, title: typeof body.title === 'string' ? body.title : undefined },
    );
    if (!result.ok) {
      sendJson(res, result.status, { error: result.error });
      return true;
    }
    sendJson(res, 201, result);
    return true;
  }

  // GET /rpg/roles/:id/expeditions — 该角色的出征账；GET /rpg/expeditions?projectId= — 项目维度。
  if (expeditionPost && req.method === 'GET') {
    sendJson(res, 200, { expeditions: expeditions.listByRole(Number(expeditionPost[1])) });
    return true;
  }
  if (pathname === '/rpg/expeditions' && req.method === 'GET') {
    // projectId 可选：省略 = 全量（G6 角色可见桥的项目行徽章一次拉齐）。
    const raw = new URL(req.url ?? '/rpg/expeditions', 'http://x').searchParams.get('projectId');
    const projectId = raw != null && raw !== '' ? Number(raw) : undefined;
    if (projectId != null && (!Number.isInteger(projectId) || projectId <= 0)) {
      sendJson(res, 400, { error: '"projectId" must be a positive integer' });
      return true;
    }
    sendJson(res, 200, {
      expeditions: projectId != null ? expeditions.listByProject(projectId) : expeditions.listAll(),
    });
    return true;
  }

  // POST /rpg/expeditions/:id/merge — 并回（合并梯，每层一行账）。
  const expeditionMerge = pathname.match(/^\/rpg\/expeditions\/(\d+)\/merge$/);
  if (expeditionMerge && req.method === 'POST') {
    const result = await mergeExpeditionViaLadder(
      {
        projects: deps.projects,
        roles,
        expeditions,
        growth,
        ladder,
        opener: deps.opener ?? defaultProjectOpener,
        exec: deps.worktreeGitExec ?? defaultWorktreeGitExec,
        hooksDir: deps.hooksDir,
      },
      Number(expeditionMerge[1]),
    );
    if (!result.ok) {
      sendJson(res, result.status, { error: result.error, ...(result.layer ? { layer: result.layer } : {}) });
      return true;
    }
    sendJson(res, 200, result);
    return true;
  }

  return false;
}
