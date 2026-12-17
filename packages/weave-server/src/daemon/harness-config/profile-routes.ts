import type { IncomingMessage, ServerResponse } from 'node:http';
import { isHarness } from '@weavecode/core';
import { configSurfaceFor } from '../../surfaces.js';
import {
  baselineSnapshot,
  createProfile,
  listProfiles,
  pushBackup,
  readBackup,
  readSnapshot,
  removeProfile,
  renameProfile,
  saveProfile,
  setActive,
  syncBaseline,
} from '../../config/profiles.js';
import { sendJson } from '../http.js';
import type { WeaveServerDeps } from '../server.js';
import {
  asFileId,
  readBodyJson,
  resolveTarget,
  scopeOf,
  snapshotView,
  textOf,
} from './shared.js';

/**
 * profile 生命周期路由（创建/保存/复制/改名/删/切换/接受漂移/恢复备份）。
 * 返回 true = 本路由认领。
 */
export async function handleConfigProfileRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  deps: WeaveServerDeps,
  pathname: string,
  root: string,
): Promise<boolean> {
  // --- profile 生命周期（创建/保存/复制/改名/删/切换/接受漂移/恢复备份） ---
  if (pathname !== '/harness-config/profile' || req.method !== 'POST') return false;
  const body = await readBodyJson(req);
  if (!body) {
    sendJson(res, 400, { error: 'Invalid JSON body' });
    return true;
  }
  const harness = body['harness'];
  const file = asFileId(body['file']);
  const action = body['action'];
  if (!isHarness(harness) || !file || typeof action !== 'string') {
    sendJson(res, 400, { error: 'Unknown harness, file or action' });
    return true;
  }
  const surface = configSurfaceFor(harness);
  if (!surface) {
    sendJson(res, 400, { error: '配置面未实现' });
    return true;
  }
  const ctx = resolveTarget(deps, file, body['projectId']);
  if (typeof ctx === 'string') {
    sendJson(res, 400, { error: ctx });
    return true;
  }
  const id = typeof body['id'] === 'string' ? body['id'] : '';
  const name = typeof body['name'] === 'string' ? body['name'].trim() : '';
  // 表单值（create/save 用）：不传 = 沿用旧行为读磁盘
  const formValues = typeof body['values'] === 'object' && body['values'] !== null && !Array.isArray(body['values'])
    ? (body['values'] as Record<string, unknown>)
    : null;

  switch (action) {
    case 'list': {
      const state = await listProfiles(root, harness, scopeOf(file, ctx));
      sendJson(res, 200, state);
      return true;
    }
    case 'create': {
      const state = await listProfiles(root, harness, scopeOf(file, ctx));
      const meta = await createProfile(
        root,
        harness,
        scopeOf(file, ctx),
        name || `配置 ${state.profiles.length + 1}`,
        formValues ?? (await surface.read(file, ctx)),
      );
      sendJson(res, 200, { profile: meta, state: await listProfiles(root, harness, scopeOf(file, ctx)) });
      return true;
    }
    case 'save': {
      const state = await listProfiles(root, harness, scopeOf(file, ctx));
      if (!state.profiles.some((p) => p.id === id)) {
        sendJson(res, 404, { error: '配置不存在' });
        return true;
      }
      await saveProfile(root, harness, scopeOf(file, ctx), id, formValues ?? (await surface.read(file, ctx)));
      sendJson(res, 200, await listProfiles(root, harness, scopeOf(file, ctx)));
      return true;
    }
    case 'compare': {
      // 对比页取目标原文：profile=快照 / backup=备份 / live=磁盘
      const target = body['target'];
      if (target === 'live') {
        sendJson(res, 200, { text: textOf(surface, await surface.read(file, ctx)) });
        return true;
      }
      if (target === 'backup') {
        const backupId = typeof body['backupId'] === 'string' ? body['backupId'] : '';
        const values = await readBackup(root, harness, scopeOf(file, ctx), backupId);
        if (!values) {
          sendJson(res, 404, { error: '备份不存在' });
          return true;
        }
        sendJson(res, 200, { text: textOf(surface, values) });
        return true;
      }
      const values = await readSnapshot(root, harness, scopeOf(file, ctx), id);
      if (!values) {
        sendJson(res, 404, { error: '配置不存在' });
        return true;
      }
      sendJson(res, 200, { text: textOf(surface, values) });
      return true;
    }
    case 'duplicate': {
      const values = await readSnapshot(root, harness, scopeOf(file, ctx), id);
      if (!values) {
        sendJson(res, 404, { error: '配置不存在' });
        return true;
      }
      const state = await listProfiles(root, harness, scopeOf(file, ctx));
      const meta = await createProfile(root, harness, scopeOf(file, ctx), name || `配置 ${state.profiles.length + 1}`, values);
      sendJson(res, 200, { profile: meta, state: await listProfiles(root, harness, scopeOf(file, ctx)) });
      return true;
    }
    case 'rename': {
      if (!name) {
        sendJson(res, 400, { error: '缺少名称' });
        return true;
      }
      await renameProfile(root, harness, scopeOf(file, ctx), id, name);
      sendJson(res, 200, await listProfiles(root, harness, scopeOf(file, ctx)));
      return true;
    }
    case 'remove': {
      await removeProfile(root, harness, scopeOf(file, ctx), id);
      sendJson(res, 200, await listProfiles(root, harness, scopeOf(file, ctx)));
      return true;
    }
    case 'activate': {
      const values = await readSnapshot(root, harness, scopeOf(file, ctx), id);
      if (!values) {
        sendJson(res, 404, { error: '配置不存在' });
        return true;
      }
      const live = await surface.read(file, ctx);
      if (body['confirm'] !== true) {
        // 先给两侧文本，由 web 弹 diff modal 交用户确认
        sendJson(res, 200, {
          requiresConfirm: true,
          liveText: textOf(surface, live),
          profileText: textOf(surface, values),
        });
        return true;
      }
      try {
        await pushBackup(root, harness, scopeOf(file, ctx), live);
        await surface.write(file, ctx, values);
        await setActive(root, harness, scopeOf(file, ctx), id);
      } catch (err) {
        sendJson(res, 400, { error: (err as Error).message });
        return true;
      }
      sendJson(res, 200, await snapshotView(root, harness, surface, file, ctx));
      return true;
    }
    case 'acceptDrift': {
      // 覆盖存档前把原基线留一份进备份——误点后还能从备份找回
      const state = await listProfiles(root, harness, scopeOf(file, ctx));
      const prev = await baselineSnapshot(root, harness, scopeOf(file, ctx), state);
      if (prev) await pushBackup(root, harness, scopeOf(file, ctx), prev);
      await syncBaseline(root, harness, scopeOf(file, ctx), state, await surface.read(file, ctx));
      sendJson(res, 200, await snapshotView(root, harness, surface, file, ctx));
      return true;
    }
    case 'restoreBaseline': {
      // 漂移的反向出口：把基线（活跃快照或自动基线）写回文件，恢复到差异之前
      const state = await listProfiles(root, harness, scopeOf(file, ctx));
      const baseline = await baselineSnapshot(root, harness, scopeOf(file, ctx), state);
      if (!baseline) {
        sendJson(res, 404, { error: '没有可恢复的基线' });
        return true;
      }
      const live = await surface.read(file, ctx);
      if (body['confirm'] !== true) {
        sendJson(res, 200, {
          requiresConfirm: true,
          liveText: textOf(surface, live),
          baselineText: textOf(surface, baseline),
        });
        return true;
      }
      try {
        await pushBackup(root, harness, scopeOf(file, ctx), live);
        await surface.write(file, ctx, baseline);
        await syncBaseline(root, harness, scopeOf(file, ctx), state, baseline);
      } catch (err) {
        sendJson(res, 400, { error: (err as Error).message });
        return true;
      }
      sendJson(res, 200, await snapshotView(root, harness, surface, file, ctx));
      return true;
    }
    case 'restoreBackup': {
      const backupId = typeof body['backupId'] === 'string' ? body['backupId'] : '';
      const values = await readBackup(root, harness, scopeOf(file, ctx), backupId);
      if (!values) {
        sendJson(res, 404, { error: '备份不存在' });
        return true;
      }
      const live = await surface.read(file, ctx);
      if (body['confirm'] !== true) {
        // 先给两侧文本，由 web 弹 diff modal 交用户确认（此拍不落盘）
        sendJson(res, 200, {
          requiresConfirm: true,
          liveText: textOf(surface, live),
          backupText: textOf(surface, values),
        });
        return true;
      }
      try {
        await pushBackup(root, harness, scopeOf(file, ctx), live);
        await surface.write(file, ctx, values);
        const state = await listProfiles(root, harness, scopeOf(file, ctx));
        await syncBaseline(root, harness, scopeOf(file, ctx), state, values);
      } catch (err) {
        sendJson(res, 400, { error: (err as Error).message });
        return true;
      }
      sendJson(res, 200, await snapshotView(root, harness, surface, file, ctx));
      return true;
    }
    default:
      sendJson(res, 400, { error: `未知动作：${action}` });
      return true;
  }
}
