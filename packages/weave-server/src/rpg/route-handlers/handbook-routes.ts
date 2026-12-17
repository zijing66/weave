import type { IncomingMessage, ServerResponse } from 'node:http';
import { readJson, sendJson } from '../../daemon/http.js';
import { getRpgHandbookRoot, dataRoots } from '../../db/paths.js';
import { backupHandbook, exportHandbook, handbookBackupRoot, importHandbook } from '../handbook-survival.js';
import { RpgHandbookRepository } from '../handbook.js';
import type { RpgRouteContext } from './shared.js';

/**
 * RPG 手法库路由（G6 批6）：清点/落条/导出导入/剪枝。返回 true = 本路由认领。
 */
export async function handleRpgHandbookRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  ctx: RpgRouteContext,
  pathname: string,
): Promise<boolean> {
  const { deps } = ctx;
  const handbook = new RpgHandbookRepository(deps.rpgHandbookRoot ?? getRpgHandbookRoot());
  /** learn/prune/import 后把手法库最新态刷进 local 快照（重装存活机制）。 */
  const snapshotHandbookBackup = (): Promise<unknown> =>
    backupHandbook(deps.rpgHandbookRoot ?? getRpgHandbookRoot(), handbookBackupRoot(dataRoots().local));

  // GET /rpg/handbook — 清点（分身直读目录也行；这是 web 观察面 + 端点外壳）。
  if (pathname === '/rpg/handbook' && req.method === 'GET') {
    sendJson(res, 200, await handbook.list());
    return true;
  }

  // POST /rpg/handbook — 落/巩固一条手法（分身或上帝；同名重写 = 巩固）。
  if (pathname === '/rpg/handbook' && req.method === 'POST') {
    let body: Record<string, unknown>;
    try {
      body = (await readJson(req)) as Record<string, unknown>;
    } catch {
      sendJson(res, 400, { error: 'Invalid JSON body' });
      return true;
    }
    const learned = await handbook.learn(body);
    if (!learned.ok) {
      sendJson(res, 400, { error: learned.error });
      return true;
    }
    await snapshotHandbookBackup().catch(() => {});
    sendJson(res, 200, { entry: learned.entry });
    return true;
  }

  // GET /rpg/handbook/export — 导出全部条目（人工兜底：重装前带走/重装后回灌）。
  if (pathname === '/rpg/handbook/export' && req.method === 'GET') {
    sendJson(res, 200, { entries: await exportHandbook(deps.rpgHandbookRoot ?? getRpgHandbookRoot()) });
    return true;
  }

  // POST /rpg/handbook/import — 导入恢复（补缺 + 同名新者胜，不删现存）。
  if (pathname === '/rpg/handbook/import' && req.method === 'POST') {
    let body: { entries?: unknown };
    try {
      body = (await readJson(req)) as typeof body;
    } catch {
      sendJson(res, 400, { error: 'Invalid JSON body' });
      return true;
    }
    if (!Array.isArray(body.entries)) {
      sendJson(res, 400, { error: '"entries" must be an array of { name, raw }' });
      return true;
    }
    const report = await importHandbook(
      deps.rpgHandbookRoot ?? getRpgHandbookRoot(),
      body.entries as { name: string; raw: string }[],
    );
    const listed = await handbook.list();
    await handbook['regenIndex'](listed.entries).catch(() => {});
    await snapshotHandbookBackup().catch(() => {});
    sendJson(res, 200, report);
    return true;
  }

  // POST /rpg/handbook/prune — 剪枝（上帝手删；复盘闭环的翻案率淘汰走提案通道，另行）。
  if (pathname === '/rpg/handbook/prune' && req.method === 'POST') {
    let body: { name?: unknown };
    try {
      body = (await readJson(req)) as typeof body;
    } catch {
      sendJson(res, 400, { error: 'Invalid JSON body' });
      return true;
    }
    if (typeof body.name !== 'string') {
      sendJson(res, 400, { error: '"name" is required' });
      return true;
    }
    const ok = await handbook.prune(body.name);
    if (!ok) {
      sendJson(res, 404, { error: 'Entry not found' });
      return true;
    }
    await snapshotHandbookBackup().catch(() => {});
    sendJson(res, 200, { ok: true });
    return true;
  }

  return false;
}
