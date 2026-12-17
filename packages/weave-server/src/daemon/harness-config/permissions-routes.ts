import type { IncomingMessage, ServerResponse } from 'node:http';
import { isHarness } from '@weavecode/core';
import { configSurfaceFor } from '../../surfaces.js';
import {
  listProfiles,
  pushBackup,
  syncBaseline,
} from '../../config/profiles.js';
import { sendJson } from '../http.js';
import type { WeaveServerDeps } from '../server.js';
import {
  readBodyJson,
  resolveTarget,
  scopeOf,
  textOf,
} from './shared.js';

/**
 * 默认权限路由（权限子面：档位 apply/reset 落用户级档，走备份链；两拍确认）。
 * 返回 true = 本路由认领。
 */
export async function handleConfigPermissionsRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  deps: WeaveServerDeps,
  pathname: string,
  root: string,
): Promise<boolean> {
  if (pathname !== '/harness-config/permissions' || req.method !== 'POST') return false;

  // --- 默认权限（权限子面：档位 apply/reset 落用户级档，走备份链；两拍确认）。
  // mode = modes 词表内的档位 id；reset = 清除回宿主默认语义。confirm !== true
  // 只回 before/after 文本，web 弹 diff 后带 confirm:true 重发才落盘。
  const body = await readBodyJson(req);
  if (!body) {
    sendJson(res, 400, { error: 'Invalid JSON body' });
    return true;
  }
  const harness = body['harness'];
  if (!isHarness(harness)) {
    sendJson(res, 400, { error: 'Unknown harness' });
    return true;
  }
  const surface = configSurfaceFor(harness);
  if (!surface) {
    sendJson(res, 400, { error: '配置面未实现' });
    return true;
  }
  const perms = surface.permissions;
  if (!perms) {
    sendJson(res, 400, { error: '该 harness 无权限配置面' });
    return true;
  }
  // 项目级覆盖：带 projectId 且面支持项目档 → 落项目档；否则恒全局档。
  const hasProject = body['projectId'] != null && body['projectId'] !== '';
  const permFile = hasProject ? (perms.projectFile ?? perms.file) : perms.file;
  const ctx = resolveTarget(deps, permFile, body['projectId']);
  if (typeof ctx === 'string') {
    sendJson(res, 400, { error: ctx });
    return true;
  }
  const action = typeof body['action'] === 'string' && body['action'] === 'reset' ? 'reset' : 'apply';
  const mode = typeof body['mode'] === 'string' ? body['mode'] : '';
  if (action === 'apply' && !perms.modes.some((m) => m.id === mode)) {
    sendJson(res, 400, { error: `未知权限档：${mode}` });
    return true;
  }
  try {
    const current = await surface.read(permFile, ctx);
    const next = action === 'reset' ? perms.reset(current) : perms.apply(current, mode);
    if (body['confirm'] !== true) {
      sendJson(res, 200, {
        requiresConfirm: true,
        file: permFile,
        before: textOf(surface, current),
        after: textOf(surface, next),
      });
      return true;
    }
    await pushBackup(root, harness, scopeOf(permFile, ctx), current);
    await surface.write(permFile, ctx, next);
    const state = await listProfiles(root, harness, scopeOf(permFile, ctx));
    await syncBaseline(root, harness, scopeOf(permFile, ctx), state, await surface.read(permFile, ctx));
    sendJson(res, 200, {
      ok: true,
      file: permFile,
      current: perms.current(await surface.read(permFile, ctx)),
      values: await surface.read(permFile, ctx),
    });
  } catch (err) {
    sendJson(res, 400, { error: (err as Error).message });
  }
  return true;
}
