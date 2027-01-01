import fs from 'node:fs';
import path from 'node:path';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { WeaveServerDeps } from '../../server.js';
import { readBody, sendJson } from '../../http.js';
import { generateToken } from '../../auth.js';
import { handleProjectInit } from '../project-init.js';
import { purgeProjectPipeline } from '../../hook-pipeline.js';
import { hooksRoot } from '../../../hooks/mirror.js';
import { withProjectHarnessesPeek } from '../../project-harnesses.js';
import { getUploadsDir } from '../../../db/paths.js';
import { removeProjectFileIndex } from '../../project-file-service.js';
import { resolveTaskProject } from '../../task-project.js';
import type { ProjectStorage } from './storage.js';

/**
 * 项目生命周期与配置路由：注册/列表、归档/恢复/删除、排序、存储配置、init。
 * 返回 true = 本路由认领；false = 未命中。
 */
export async function handleProjectLifecycleRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  deps: WeaveServerDeps,
  pathname: string,
): Promise<boolean> {
  if (pathname === '/projects' && req.method === 'GET') {
    const refresh = () => deps.dataBus?.emit({ key: 'projects' });
    sendJson(res, 200, {
      projects: await withProjectHarnessesPeek(deps.projects.list(), deps.harnesses, refresh),
    });
    return true;
  }

  // 任务归属解析：projects/<项目>/** 归 <项目>，超级代理仓其余路径归 superagent。
  if (pathname === '/projects/resolve-task-project' && req.method === 'GET') {
    const targetPath = new URL(req.url ?? '/', 'http://local').searchParams.get('path') ?? '';
    if (!targetPath || !path.isAbsolute(targetPath)) {
      sendJson(res, 400, { error: 'Invalid "path" (absolute path required)' });
      return true;
    }
    sendJson(res, 200, resolveTaskProject(deps.projects, targetPath, { superagentRoot: deps.superagentRoot }));
    return true;
  }

  // POST /projects — dashboard 注册项目（首启引导卡的「接项目」）：与 CLI init
  // 同一份仓储层（RPG provisioning 先例），幂等复用原 token；token 落
  // `<dir>/.weave/token` 供 hook 上报（registerProject 的同款语义）。
  if (pathname === '/projects' && req.method === 'POST') {
    let body: { path?: string };
    try {
      body = JSON.parse(await readBody(req)) as { path?: string };
    } catch {
      sendJson(res, 400, { error: 'Invalid JSON body' });
      return true;
    }
    if (typeof body.path !== 'string' || !path.isAbsolute(body.path)) {
      sendJson(res, 400, { error: 'Invalid "path" (absolute path required)' });
      return true;
    }
    try {
      const stat = await fs.promises.stat(body.path);
      if (!stat.isDirectory()) throw new Error(`Not a directory: ${body.path}`);
    } catch (e) {
      sendJson(res, 400, { error: e instanceof Error ? e.message : 'Path not accessible' });
      return true;
    }
    const existing = deps.projects.getByPath(body.path);
    const row = deps.projects.register({
      path: body.path,
      name: path.basename(body.path),
      token: existing?.token ?? generateToken(),
      source: 'dashboard',
    });
    try {
      fs.mkdirSync(path.join(row.path, '.weave'), { recursive: true });
      fs.writeFileSync(path.join(row.path, '.weave', 'token'), row.token + '\n', {
        encoding: 'utf-8',
        mode: 0o600,
      });
    } catch {
      // token 落盘失败不拦注册（hook 上报晚一拍再补）
    }
    sendJson(res, 200, {
      project: (
        await withProjectHarnessesPeek([row], deps.harnesses, () =>
          deps.dataBus?.emit({ key: 'projects' }),
        )
      )[0],
    });
    return true;
  }

  // POST /projects/:id/init — dashboard 触发重跑 `weave init`（子进程跑 CLI，
  // 隔离 CLI 的 process.exit；实现归 project-init.ts 一处）。
  const initMatch = pathname.match(/^\/projects\/(\d+)\/init$/);
  if (initMatch && req.method === 'POST') {
    return handleProjectInit(req, res, Number(initMatch[1]), deps);
  }

  // GET /projects/archived — 归档面数据（仅基础信息；历史会话已在归档时清空）。
  if (pathname === '/projects/archived' && req.method === 'GET') {
    const refresh = () => deps.dataBus?.emit({ key: 'projects' });
    sendJson(res, 200, {
      projects: await withProjectHarnessesPeek(deps.projects.listArchived(), deps.harnesses, refresh),
    });
    return true;
  }

  // POST /projects/:id/archive — 归档：清空历史会话（派发→事件→会话行，顺序
  // 保证派发子查询还能圈到行）+ 焚毁管道文件（inbox/mirror/outbox，hook 侧
  // 镜像即刻消失）。项目行只留基础信息（archived_at 标记）；各消费面
  // （watch/mirror/inbox/同步）按「活跃项目」口径自动跳过，无需逐处剔除。
  // watcher 由 watch.reconcile 立即收掉（不等 5s 周期）。
  const archiveMatch = pathname.match(/^\/projects\/(\d+)\/archive$/);
  if (archiveMatch && req.method === 'POST') {
    const project = deps.projects.getById(Number(archiveMatch[1]));
    if (!project) {
      sendJson(res, 404, { error: 'Project not found' });
      return true;
    }
    // 超级代理项目（上帝 = coordinator）不可归档（2026-11-11 用户裁决）：
    // 功能随 weave 版本更新，归档会焚毁会话与消费面。
    if (project.superagent) {
      sendJson(res, 409, { error: 'Superagent project cannot be archived' });
      return true;
    }
    if (project.archivedAt) {
      sendJson(res, 200, {
        project,
        purged: { events: 0, dispatches: 0, sessions: 0, messages: 0 },
      });
      return true; // 幂等：重复归档不动已清空的数据
    }
    const dispatches = deps.hookDispatches?.deleteByProject(project.id) ?? 0;
    const events = deps.hookEvents?.deleteByProject(project.id) ?? 0;
    // 事件清完（event_images 级联删）再回收孤儿上传件
    deps.uploads?.pruneUnreferenced();
    // 消息域先于会话行清（内存态按会话→项目归属圈；队列行按会话清）；订阅/编排同形
    // （编排按项目会话集圈「任一步目标」行，同样必须在会话行删除前执行）
    const messages = deps.messageDeliverer?.forgetProject(project.id) ?? 0;
    deps.sessionWatches?.deleteByProject(project.id);
    deps.orchestrations?.deleteByProject(project.id);
    deps.orchestrationRuns?.clear('all', project.id);
    // 会话扩展点级联：绑定先删（执行行按 binding_id 引用它），再清执行行
    deps.extensionBindings?.deleteByProject(project.id);
    deps.extensionExecutions?.deleteByProject(project.id);
    deps.sideQuestions?.repo.deleteByProject(project.id);
    for (const session of deps.hookSessions?.list(project.id) ?? []) {
      deps.transcriptStore?.deleteScope(session.sessionId);
      deps.sessionArtifacts?.deleteBySession(session.sessionId);
      deps.sessionContexts?.deleteSessionContext(session.sessionId);
    }
    const sessions = deps.hookSessions?.removeByProject(project.id) ?? 0;
    deps.transcriptStore?.pruneOrphans(new Set(deps.hookSessions?.allSessionIds() ?? []));
    deps.projects.setArchived(project.id, true);
    await deps.architecture?.onProjectArchived(project.id, project.path);
    removeProjectFileIndex(project.id, project.path);
    try {
      fs.rmSync(path.join(project.path, '.weave', 'cache'), { recursive: true, force: true, maxRetries: 2 });
    } catch {
      /* 项目缓存可重建；删失败不拦归档 */
    }
    purgeProjectPipeline(deps.hooksDir ?? hooksRoot(), project.token);
    deps.hookMirror?.syncAll();
    deps.watch?.reconcile();
    deps.dataBus?.emit({ key: 'projects' });
    sendJson(res, 200, {
      project: deps.projects.getById(project.id),
      purged: { events, dispatches, sessions, messages },
    });
    return true;
  }

  // POST /projects/:id/restore — 恢复：翻转归档位，重写注入镜像，watcher 由
  // reconcile 立即拉起（会话历史不回来——归档是删除不是暂停）。
  const restoreMatch = pathname.match(/^\/projects\/(\d+)\/restore$/);
  if (restoreMatch && req.method === 'POST') {
    const project = deps.projects.getById(Number(restoreMatch[1]));
    if (!project) {
      sendJson(res, 404, { error: 'Project not found' });
      return true;
    }
    if (!project.archivedAt) {
      sendJson(res, 200, { project });
      return true; // 幂等：活跃项目的恢复是 no-op
    }
    deps.projects.setArchived(project.id, false);
    deps.hookMirror?.syncAll();
    deps.watch?.reconcile();
    deps.dataBus?.emit({ key: 'projects' });
    sendJson(res, 200, { project: deps.projects.getById(project.id) });
    return true;
  }

  // DELETE /projects/:id — 永久删除：仅归档项目可删（活跃项目须先归档走既有
  // 清空链路）。数据在归档时已清空，这里只剩焚毁管道残留 + 删项目行。
  const deleteMatch = pathname.match(/^\/projects\/(\d+)$/);
  if (deleteMatch && req.method === 'DELETE') {
    const project = deps.projects.getById(Number(deleteMatch[1]));
    if (!project) {
      sendJson(res, 404, { error: 'Project not found' });
      return true;
    }
    if (!project.archivedAt) {
      sendJson(res, 409, { error: 'Project must be archived before deletion' });
      return true;
    }
    purgeProjectPipeline(deps.hooksDir ?? hooksRoot(), project.token);
    deps.sessionContexts?.purgeHostProject(project.id);
    await deps.architecture?.onProjectDeleted(project.id, project.path);
    deps.projects.remove(project.id);
    deps.hookMirror?.syncAll();
    deps.watch?.reconcile();
    deps.dataBus?.emit({ key: 'projects' });
    sendJson(res, 200, { ok: true });
    return true;
  }

  // POST /projects/delete-batch — 批量永久删除：逐条走与单删同一闸（不存在跳过、
  // 未归档 409）。全部通过才动手（一票未归档即整体拒绝，不删一半）。
  if (pathname === '/projects/delete-batch' && req.method === 'POST') {
    let body: { ids?: unknown };
    try {
      body = JSON.parse(await readBody(req)) as { ids?: unknown };
    } catch {
      sendJson(res, 400, { error: 'Invalid JSON body' });
      return true;
    }
    if (!Array.isArray(body.ids) || !body.ids.every((id) => Number.isInteger(id))) {
      sendJson(res, 400, { error: 'Invalid "ids" (integer array expected)' });
      return true;
    }
    const ids = body.ids as number[];
    const rows = ids.map((id) => deps.projects.getById(id));
    if (rows.some((r, i) => !r && ids[i] !== undefined)) {
      sendJson(res, 404, { error: 'Project not found' });
      return true;
    }
    if (rows.some((r) => r && !r.archivedAt)) {
      sendJson(res, 409, { error: 'Project must be archived before deletion' });
      return true;
    }
    let deleted = 0;
    for (const row of rows) {
      if (!row) continue;
      purgeProjectPipeline(deps.hooksDir ?? hooksRoot(), row.token);
      await deps.architecture?.onProjectDeleted(row.id, row.path);
      deps.projects.remove(row.id);
      deleted += 1;
    }
    deps.watch?.reconcile();
    deps.dataBus?.emit({ key: 'projects' });
    sendJson(res, 200, { ok: true, deleted });
    return true;
  }

  // PUT /projects/order — dashboard 拖动排序持久化：payload = 完整目标顺序
  // （id 全量列表），repo 事务内全清重排，幂等。
  if (pathname === '/projects/order' && req.method === 'PUT') {
    let body: { ids?: unknown };
    try {
      body = JSON.parse(await readBody(req)) as { ids?: unknown };
    } catch {
      sendJson(res, 400, { error: 'Invalid JSON body' });
      return true;
    }
    if (!Array.isArray(body.ids) || !body.ids.every((id) => Number.isInteger(id))) {
      sendJson(res, 400, { error: 'Invalid "ids" (integer array expected)' });
      return true;
    }
    deps.projects.setOrder(body.ids as number[]);
    deps.dataBus?.emit({ key: 'projects' });
    sendJson(res, 200, { projects: deps.projects.list() });
    return true;
  }

  // --- 项目配置（存储路径 + 终端窗口行为）---
  // GET：回配置 + 生效目录（自定义 ?? 全局默认）。PUT：校验绝对路径 + mkdirSync
  // 试写（写不进的目录当场拒，不留一个存了也落不了盘的配置）；空串 = 清回全局默认。
  // 存量文件留原处（uploads 行记 dir），新上传走新路径，零迁移。hideWindow =
  // 打开/唤出终端窗口后顺手系统级隐藏（缺省 false）。
  const storageMatch = pathname.match(/^\/projects\/(\d+)\/storage$/);
  if (storageMatch) {
    const project = deps.projects.getById(Number(storageMatch[1]));
    if (!project) {
      sendJson(res, 404, { error: 'Project not found' });
      return true;
    }
    const meta = deps.projects.getMeta(project.id) as { storage?: ProjectStorage } | null;
    const storage: ProjectStorage = meta?.storage ?? {};
    const fallback = deps.uploads?.defaultDir ?? getUploadsDir();
    if (req.method === 'GET') {
      sendJson(res, 200, {
        storage,
        effective: {
          images: storage.images || fallback,
          files: storage.files || fallback,
        },
      });
      return true;
    }
    if (req.method === 'PUT') {
      let body: { images?: unknown; files?: unknown; hideWindow?: unknown };
      try {
        body = JSON.parse(await readBody(req)) as { images?: unknown; files?: unknown; hideWindow?: unknown };
      } catch {
        sendJson(res, 400, { error: 'Invalid JSON body' });
        return true;
      }
      if (body.hideWindow !== undefined && typeof body.hideWindow !== 'boolean') {
        sendJson(res, 400, { error: '"hideWindow" must be a boolean' });
        return true;
      }
      const next: ProjectStorage = {
        ...(body.hideWindow !== undefined ? { hideWindow: body.hideWindow } : {}),
      };
      for (const key of ['images', 'files'] as const) {
        const raw = body[key];
        if (raw === undefined || raw === null || raw === '') {
          next[key] = null;
          continue;
        }
        if (typeof raw !== 'string') {
          sendJson(res, 400, { error: `"${key}" must be a string or null` });
          return true;
        }
        const dir = raw.trim();
        if (!path.isAbsolute(dir)) {
          sendJson(res, 400, { error: `"${key}" must be an absolute path` });
          return true;
        }
        try {
          fs.mkdirSync(dir, { recursive: true });
          fs.accessSync(dir, fs.constants.W_OK);
        } catch (e) {
          sendJson(res, 400, {
            error: `"${key}" is not writable: ${e instanceof Error ? e.message : String(e)}`,
          });
          return true;
        }
        next[key] = dir;
      }
      deps.projects.setMeta(project.id, { storage: next });
      deps.dataBus?.emit({ key: 'projects' });
      sendJson(res, 200, {
        storage: next,
        effective: {
          images: next.images || fallback,
          files: next.files || fallback,
        },
      });
      return true;
    }
    return false;
  }

  return false;
}
