import type { IncomingMessage, ServerResponse } from 'node:http';
import { homedir } from 'node:os';
import { access } from 'node:fs/promises';
import { isHarness, type Harness } from '@weavecode/core';
import type { ConfigFileId, ConfigGatewayModel, ConfigSurface } from '@weavecode/harness';
import { HARNESS_DRIVERS } from '@weavecode/harness';
import { configSurfaceFor } from '../surfaces.js';
import {
  baselineSnapshot,
  createProfile,
  LASTSEEN_ID,
  listBackups,
  listProfiles,
  profileKeyOf,
  readBackup,
  readSnapshot,
  removeProfile,
  renameProfile,
  pushBackup,
  saveProfile,
  setActive,
  syncBaseline,
  writeSnapshot,
} from '../config/profiles.js';
import { listGateways, upsertGateway, removeGateway, renameGateway, setActiveGateway } from '../config/gateways.js';
import { listSharedGateways, upsertSharedGateway, removeSharedGateway } from '../config/shared-gateways.js';
import { readBody, sendJson } from './http.js';
import { getHarnessConfigDir } from '../db/paths.js';
import type { WeaveServerDeps } from './server.js';

const FILE_IDS: readonly ConfigFileId[] = ['user', 'project', 'projectLocal', 'global'];

interface SurfaceCtx {
  projectPath: string | null;
  /** project/projectLocal 档的快照/备份/基线按它隔离（profileKeyOf）。 */
  projectId: number | null;
  homedir: string;
}

/** 快照存储键：project/projectLocal 档带项目后缀，user/global 原样。 */
function scopeOf(file: ConfigFileId, ctx: SurfaceCtx): string {
  return profileKeyOf(file, ctx.projectId);
}

function asFileId(raw: unknown): ConfigFileId | null {
  return typeof raw === 'string' && (FILE_IDS as readonly string[]).includes(raw) ? (raw as ConfigFileId) : null;
}

/** 值对象 → 活文件原文（格式归 harness：claude=JSON，codex=TOML）。 */
function textOf(surface: ConfigSurface, values: Record<string, unknown>): string {
  return surface.serializeRaw(values);
}

/** 档位 → 实际路径；project 档要项目路径（由 projectId 查库得出，绝不收前端路径）。 */
function pathFor(
  surface: ConfigSurface,
  file: ConfigFileId,
  ctx: SurfaceCtx,
): string {
  const spec = surface.files(ctx).find((f) => f.id === file);
  return spec ? spec.path(ctx) : '';
}

async function readBodyJson(req: IncomingMessage): Promise<Record<string, unknown> | null> {
  try {
    const parsed = JSON.parse(await readBody(req)) as unknown;
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

async function exists(target: string): Promise<boolean> {
  if (!target) return false;
  try {
    await access(target);
    return true;
  } catch {
    return false;
  }
}

/** 一次完整的读：活配置 + 托管键 + 快照/漂移/备份，GET 与各写动作的响应共用。 */
async function snapshotView(
  root: string,
  harness: Harness,
  surface: ConfigSurface,
  file: ConfigFileId,
  ctx: SurfaceCtx,
): Promise<Record<string, unknown>> {
  const key = scopeOf(file, ctx);
  const target = pathFor(surface, file, ctx);
  const values = await surface.read(file, ctx);
  const liveText = textOf(surface, values);
  const state = await listProfiles(root, harness, key);
  // 漂移基线：活跃快照优先；没有活跃快照（project 档 / 还没建快照）落自动基线，
  // 首次查看立基线——否则这些档位的外部改动永远判不出漂移
  const baseline = await baselineSnapshot(root, harness, key, state);
  if (!baseline) await writeSnapshot(root, harness, key, LASTSEEN_ID, values);
  const baselineText = baseline ? textOf(surface, baseline) : textOf(surface, values);
  return {
    harness,
    file,
    path: target,
    exists: await exists(target),
    values,
    managedKeys: surface.managedKeys(values),
    managedEntries: surface.managedEntries(values),
    profiles: state.profiles,
    activeId: state.activeId,
    liveText,
    activeText: baselineText,
    drifted: baselineText !== liveText,
    backups: await listBackups(root, harness, key),
  };
}

function resolveTarget(
  deps: WeaveServerDeps,
  file: ConfigFileId,
  projectIdRaw: unknown,
): SurfaceCtx | string {
  let projectPath: string | null = null;
  let projectId: number | null = null;
  if (file === 'project' || file === 'projectLocal') {
    const id = Number(projectIdRaw);
    if (!Number.isInteger(id) || id <= 0) return '需要 projectId';
    const project = deps.projects.getById(id);
    if (!project) return '项目不存在';
    projectPath = project.path;
    projectId = id;
  }
  return { projectPath, projectId, homedir: homedir() };
}

/**
 * 资源管理 · harness 配置面（`/harness-config/*`）。
 *
 * 词表/落点/托管键/模型接口文法全归 harness 的 config 槽；这里只做「取档 → 读改写 →
 * 快照与漂移」的装配。profile 快照落 `local/harness-config/<harness>/`，
 * 写盘一律留备份。
 */
export async function handleConfigRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  deps: WeaveServerDeps,
  pathname: string,
  url: URL,
): Promise<boolean> {
  if (!pathname.startsWith('/harness-config')) return false;

  const root = getHarnessConfigDir();

  // --- 词表（按 harness 缓存；无 config 槽 → supported:false，web 渲染占位） ---
  if (pathname === '/harness-config/catalog' && req.method === 'GET') {
    const harness = url.searchParams.get('harness');
    if (!isHarness(harness)) {
      sendJson(res, 400, { error: 'Unknown harness' });
      return true;
    }
    const surface = configSurfaceFor(harness);
    if (!surface) {
      sendJson(res, 200, { supported: false });
      return true;
    }
    const file = asFileId(url.searchParams.get('file')) ?? 'user';
    const ctx: SurfaceCtx = { projectPath: null, projectId: null, homedir: homedir() };
    const catalog = surface.catalog(file);
    sendJson(res, 200, {
      supported: true,
      harness,
      file,
      rawFormat: surface.rawFormat,
      files: surface.files(ctx).map((f) => ({ id: f.id, profiles: f.profiles })),
      groups: catalog.groups,
      keys: catalog.keys,
      envVars: catalog.envVars,
    });
    return true;
  }

  // --- 读一份配置（活文件最新内容 + 快照/漂移） ---
  if (pathname === '/harness-config' && req.method === 'GET') {
    const harness = url.searchParams.get('harness');
    const file = asFileId(url.searchParams.get('file'));
    if (!isHarness(harness) || !file) {
      sendJson(res, 400, { error: 'Unknown harness or file' });
      return true;
    }
    const surface = configSurfaceFor(harness);
    if (!surface) {
      sendJson(res, 400, { error: '配置面未实现' });
      return true;
    }
    const ctx = resolveTarget(deps, file, url.searchParams.get('projectId'));
    if (typeof ctx === 'string') {
      sendJson(res, 400, { error: ctx });
      return true;
    }
    sendJson(res, 200, await snapshotView(root, harness, surface, file, ctx));
    return true;
  }

  // --- 表单保存（整份草稿写盘：备份 → 写 → 同步基线） ---
  if (pathname === '/harness-config/values' && req.method === 'PUT') {
    const body = await readBodyJson(req);
    if (!body) {
      sendJson(res, 400, { error: 'Invalid JSON body' });
      return true;
    }
    const harness = body['harness'];
    const file = asFileId(body['file']);
    if (!isHarness(harness) || !file) {
      sendJson(res, 400, { error: 'Unknown harness or file' });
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
    const values = body['values'];
    if (typeof values !== 'object' || values === null || Array.isArray(values)) {
      sendJson(res, 400, { error: 'Missing "values"' });
      return true;
    }
    try {
      const current = await surface.read(file, ctx);
      await pushBackup(root, harness, scopeOf(file, ctx), current);
      await surface.write(file, ctx, values as Record<string, unknown>);
      const state = await listProfiles(root, harness, scopeOf(file, ctx));
      await syncBaseline(root, harness, scopeOf(file, ctx), state, await surface.read(file, ctx));
    } catch (err) {
      sendJson(res, 400, { error: (err as Error).message });
      return true;
    }
    sendJson(res, 200, await snapshotView(root, harness, surface, file, ctx));
    return true;
  }

  // --- 原始 JSON 整份写（文本即词表内的键；未知键由 surface 原样保留） ---
  if (pathname === '/harness-config/raw' && req.method === 'PUT') {
    const body = await readBodyJson(req);
    if (!body) {
      sendJson(res, 400, { error: 'Invalid JSON body' });
      return true;
    }
    const harness = body['harness'];
    const file = asFileId(body['file']);
    if (!isHarness(harness) || !file) {
      sendJson(res, 400, { error: 'Unknown harness or file' });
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
    let parsed: Record<string, unknown>;
    try {
      parsed = surface.parseRaw(String(body['text'] ?? ''));
    } catch (err) {
      sendJson(res, 400, { error: `不是合法${surface.rawFormat === 'toml' ? ' TOML' : ' JSON'}：${(err as Error).message}` });
      return true;
    }
    try {
      const current = await surface.read(file, ctx);
      await pushBackup(root, harness, scopeOf(file, ctx), current);
      await surface.write(file, ctx, parsed);
      const state = await listProfiles(root, harness, scopeOf(file, ctx));
      await syncBaseline(root, harness, scopeOf(file, ctx), state, await surface.read(file, ctx));
    } catch (err) {
      sendJson(res, 400, { error: (err as Error).message });
      return true;
    }
    sendJson(res, 200, await snapshotView(root, harness, surface, file, ctx));
    return true;
  }

  // --- profile 生命周期（创建/保存/复制/改名/删/切换/接受漂移/恢复备份） ---
  if (pathname === '/harness-config/profile' && req.method === 'POST') {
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

  // --- 网关配置（读档 → gateway 子面 apply/reset → 主档 + sideEffects 落盘，走备份链）。
  // action：缺省 apply = 表单直配；save = 只存档案不激活；preview = 写前预览
  //（apply dry-run 出 before/after 文本段，不落盘）；activate = 按档案一键激活
  //（模型清单整组投影——2026-12-08 裁决；带 projectId 落项目档 = 项目级独立激活，
  // 不改全局 activeId）；selectModel = 档案清单改默认位（active 档案重放激活）；
  // reset = 切回官方默认（清网关键）。
  if (pathname === '/harness-config/gateway' && req.method === 'POST') {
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
    const gw = surface.gateway;
    if (!gw) {
      sendJson(res, 400, { error: '该 harness 无网关配置面' });
      return true;
    }
    // 目标档：缺省用户级；带 projectId 且面有 projectFile = 项目级覆盖（仅 claude）。
    const wantFile = asFileId(body['file']);
    const hasProject = body['projectId'] != null && body['projectId'] !== '';
    const file = wantFile ?? (hasProject ? (gw.projectFile ?? gw.file) : gw.file);
    if (file !== gw.file && file !== gw.projectFile) {
      sendJson(res, 400, { error: `网关配置落 ${gw.file} 档${gw.projectFile ? ` 或项目 ${gw.projectFile} 档` : ''}` });
      return true;
    }
    if (file === 'project' && !gw.projectFile) {
      sendJson(res, 400, { error: '该 harness 不支持项目级网关配置' });
      return true;
    }
    const ctx = resolveTarget(deps, file, body['projectId']);
    if (typeof ctx === 'string') {
      sendJson(res, 400, { error: ctx });
      return true;
    }
    const action = typeof body['action'] === 'string' ? body['action'] : 'apply';
    try {
      if (action === 'list') {
        sendJson(res, 200, await listGateways(root, harness));
        return true;
      }
      // 通用网关表（跨 harness 共享的代入候选源）：list / collect（采集或更新一条）/ removeShared。
      if (action === 'listShared') {
        sendJson(res, 200, { shared: await listSharedGateways(root) });
        return true;
      }
      if (action === 'collectShared') {
        const name = typeof body['name'] === 'string' && body['name'].trim() ? body['name'].trim() : '';
        const baseUrl = typeof body['baseUrl'] === 'string' ? body['baseUrl'].trim() : '';
        const authToken = typeof body['authToken'] === 'string' ? body['authToken'].trim() : '';
        if (!name || !baseUrl || !authToken) {
          sendJson(res, 400, { error: 'Missing name/baseUrl/authToken' });
          return true;
        }
        const wireFormat = typeof body['wireFormat'] === 'string' ? body['wireFormat'] : undefined;
        const meta = await upsertSharedGateway(root, { name, baseUrl, authToken, wireFormat });
        sendJson(res, 200, { ok: true, shared: meta, gateways: await listSharedGateways(root) });
        return true;
      }
      if (action === 'removeShared') {
        const id = typeof body['id'] === 'string' ? body['id'] : '';
        if (!id) {
          sendJson(res, 400, { error: 'Missing id' });
          return true;
        }
        sendJson(res, 200, { shared: await removeSharedGateway(root, id) });
        return true;
      }
      if (action === 'remove') {
        const id = typeof body['id'] === 'string' ? body['id'] : '';
        if (!id) {
          sendJson(res, 400, { error: 'Missing id' });
          return true;
        }
        sendJson(res, 200, await removeGateway(root, harness, id));
        return true;
      }
      if (action === 'rename') {
        // 档案改名（id/激活态/清单全保留；重名 409）。
        const id = typeof body['id'] === 'string' ? body['id'] : '';
        const name = typeof body['name'] === 'string' ? body['name'].trim() : '';
        if (!id || !name) {
          sendJson(res, 400, { error: 'Missing id/name' });
          return true;
        }
        try {
          await renameGateway(root, harness, id, name);
        } catch (err) {
          sendJson(res, 409, { error: (err as Error).message });
          return true;
        }
        sendJson(res, 200, { ok: true, ...(await listGateways(root, harness)) });
        return true;
      }
      /** 表单/档案条目 → apply 纯计算半（不落盘）：读主档 + sideFiles 档现值 → gw.apply。 */
      const computeApply = async (entry: {
        baseUrl: string;
        authToken: string;
        wireFormat: string;
        model?: string;
        models?: ConfigGatewayModel[];
      }): Promise<{
        values: Record<string, unknown>;
        sideEffects: NonNullable<ReturnType<typeof gw.apply>['sideEffects']>;
      }> => {
        const view = await surface.read(file, ctx);
        const sideViews: Partial<Record<ConfigFileId, Record<string, unknown>>> = {};
        for (const f of gw.sideFiles ?? []) {
          if (f === file) continue;
          sideViews[f] = await surface.read(f, ctx);
        }
        const applied = gw.apply({ view, sideViews, ...entry, wireFormat: entry.wireFormat || gw.defaultWireFormat });
        return { values: applied.values, sideEffects: applied.sideEffects ?? [] };
      };

      /** 落盘半：computeApply 结果写主档 + sideEffects（走备份与基线链）。 */
      const writeApply = async (computed: {
        values: Record<string, unknown>;
        sideEffects: NonNullable<ReturnType<typeof gw.apply>['sideEffects']>;
      }): Promise<void> => {
        const current = await surface.read(file, ctx);
        await pushBackup(root, harness, scopeOf(file, ctx), current);
        await surface.write(file, ctx, computed.values);
        const state = await listProfiles(root, harness, scopeOf(file, ctx));
        await syncBaseline(root, harness, scopeOf(file, ctx), state, await surface.read(file, ctx));
        for (const side of computed.sideEffects) {
          // sideEffects 的 values 是要并进该档现值顶层的键（浅合并后整档写）
          const sideView = await surface.read(side.file, ctx);
          const merged = { ...sideView, ...side.values };
          await pushBackup(root, harness, scopeOf(side.file, ctx), sideView);
          await surface.write(side.file, ctx, merged);
          const sideState = await listProfiles(root, harness, scopeOf(side.file, ctx));
          await syncBaseline(root, harness, scopeOf(side.file, ctx), sideState, await surface.read(side.file, ctx));
        }
      };

      /** body 的 models 字段 → 校验过的清单（非数组给 undefined；过滤空 id；≤32 条防滥）。 */
      const parseModels = (): ConfigGatewayModel[] | undefined => {
        const raw = body['models'];
        if (!Array.isArray(raw)) return undefined;
        const models = raw
          .filter((m): m is { id: string; name?: string; tier?: string } => {
            if (typeof m !== 'object' || m === null) return false;
            const rec = m as Record<string, unknown>;
            return typeof rec['id'] === 'string' && rec['id'].trim() !== '';
          })
          .slice(0, 32)
          .map((m) => {
            const rec = m as Record<string, unknown>;
            return {
              id: rec['id'] as string,
              ...(typeof rec['name'] === 'string' && rec['name'] ? { name: rec['name'] } : {}),
              ...(typeof rec['tier'] === 'string' && rec['tier'] ? { tier: rec['tier'] } : {}),
            };
          });
        return models;
      };
      if (action === 'save') {
        // 只存档案不激活（配置文件不动；名字/地址/Key/线格式/模型清单）。
        const baseUrl = typeof body['baseUrl'] === 'string' ? body['baseUrl'].trim() : '';
        const authToken = typeof body['authToken'] === 'string' ? body['authToken'].trim() : '';
        const name = typeof body['name'] === 'string' && body['name'].trim() ? body['name'].trim() : '';
        const wireFormat = typeof body['wireFormat'] === 'string' ? body['wireFormat'] : gw.defaultWireFormat;
        const model = typeof body['model'] === 'string' ? body['model'].trim() : '';
        if (!baseUrl || !authToken || !name) {
          sendJson(res, 400, { error: 'Missing baseUrl/authToken/name' });
          return true;
        }
        const models = parseModels();
        const meta = await upsertGateway(root, harness, {
          name,
          baseUrl,
          authToken,
          wireFormat,
          model: model || null,
          ...(models !== undefined ? { models } : {}),
        });
        // 配置即采集（2026-12-08 裁决）：存档案的同时把网关收进通用表（跨 harness
        // 代入候选）；按名字 upsert，重复保存同一名只更新不重复。
        await upsertSharedGateway(root, { name, baseUrl, authToken, wireFormat });
        sendJson(res, 200, { ok: true, gateway: meta, ...(await listGateways(root, harness)) });
        return true;
      }
      if (action === 'preview') {
        // 写前预览（不落盘不走备份链）：档案 id 或表单草稿 → apply dry-run →
        // 主档 + sideEffects 档逐段 before/after 文本（before===after 的段剔除）。
        const id = typeof body['id'] === 'string' ? body['id'] : '';
        let entry: {
          baseUrl: string;
          authToken: string;
          wireFormat: string;
          model?: string;
          models?: ConfigGatewayModel[];
        } | null = null;
        if (id) {
          const store = await listGateways(root, harness);
          const found = store.gateways.find((g) => g.id === id);
          if (found) {
            entry = {
              baseUrl: found.baseUrl,
              authToken: found.authToken,
              wireFormat: found.wireFormat,
              ...(found.model ? { model: found.model } : {}),
              ...(found.models ? { models: found.models } : {}),
            };
          }
        } else {
          const baseUrl = typeof body['baseUrl'] === 'string' ? body['baseUrl'].trim() : '';
          const authToken = typeof body['authToken'] === 'string' ? body['authToken'].trim() : '';
          if (baseUrl || authToken) {
            const models = parseModels();
            entry = {
              baseUrl,
              authToken,
              wireFormat: typeof body['wireFormat'] === 'string' ? body['wireFormat'] : gw.defaultWireFormat,
              ...(typeof body['model'] === 'string' && body['model'].trim() ? { model: body['model'].trim() } : {}),
              ...(models !== undefined ? { models } : {}),
            };
          }
        }
        if (!entry) {
          sendJson(res, body['id'] != null ? 404 : 400, { error: body['id'] != null ? '网关档案不存在' : 'Missing baseUrl/authToken' });
          return true;
        }
        const computed = await computeApply(entry);
        const sections: Array<{ file: ConfigFileId; before: string; after: string }> = [];
        const before = textOf(surface, await surface.read(file, ctx));
        const after = textOf(surface, computed.values);
        if (before !== after) sections.push({ file, before, after });
        for (const side of computed.sideEffects) {
          const sideView = await surface.read(side.file, ctx);
          const sideAfter = textOf(surface, { ...sideView, ...side.values });
          const sideBefore = textOf(surface, sideView);
          if (sideBefore !== sideAfter) sections.push({ file: side.file, before: sideBefore, after: sideAfter });
        }
        sendJson(res, 200, { sections });
        return true;
      }
      if (action === 'selectModel') {
        // 步③档案清单选模型：档案 models 重排 tier='default'；该档案正是 active
        //（非项目上下文）→ 重放激活（网关与模型绑定语义：默认位变了就落盘）。
        const id = typeof body['id'] === 'string' ? body['id'] : '';
        const modelId = typeof body['model'] === 'string' ? body['model'].trim() : '';
        if (!id || !modelId) {
          sendJson(res, 400, { error: 'Missing id/model' });
          return true;
        }
        const store = await listGateways(root, harness);
        const found = store.gateways.find((g) => g.id === id);
        if (!found) {
          sendJson(res, 404, { error: '网关档案不存在' });
          return true;
        }
        const models = (found.models ?? []).map((m) =>
          m.id === modelId
            ? { ...m, tier: 'default' }
            : m.tier === 'default'
              ? { ...m, tier: undefined }
              : m,
        );
        const updated = await upsertGateway(root, harness, {
          name: found.name,
          baseUrl: found.baseUrl,
          authToken: found.authToken,
          wireFormat: found.wireFormat,
          models,
        });
        if (store.activeId === id && !hasProject) {
          await writeApply(
            await computeApply({
              baseUrl: updated.baseUrl,
              authToken: updated.authToken,
              wireFormat: updated.wireFormat,
              model: updated.model ?? undefined,
              ...(updated.models ? { models: updated.models } : {}),
            }),
          );
        }
        sendJson(res, 200, {
          ok: true,
          gateway: updated,
          ...(await listGateways(root, harness)),
          file,
          values: await surface.read(file, ctx),
          configured: gw.configured(await surface.read(file, ctx)),
        });
        return true;
      }
      if (action === 'activate') {
        // 按档案一键激活：网关 + 档案绑定的模型清单整组切；项目上下文落项目档
        //（项目级独立激活，不改全局 activeId）。
        const id = typeof body['id'] === 'string' ? body['id'] : '';
        const store = await listGateways(root, harness);
        const entry = store.gateways.find((g) => g.id === id);
        if (!entry) {
          sendJson(res, 404, { error: '网关档案不存在' });
          return true;
        }
        await writeApply(
          await computeApply({
            baseUrl: entry.baseUrl,
            authToken: entry.authToken,
            wireFormat: entry.wireFormat,
            ...(entry.model ? { model: entry.model } : {}),
            ...(entry.models ? { models: entry.models } : {}),
          }),
        );
        if (!hasProject) await setActiveGateway(root, harness, entry.id);
        sendJson(res, 200, {
          ok: true,
          gateway: entry,
          ...(await listGateways(root, harness)),
          file,
          values: await surface.read(file, ctx),
          configured: gw.configured(await surface.read(file, ctx)),
        });
        return true;
      }
      if (action === 'reset') {
        // 切回官方默认：清网关键（OAuth/官方登录态不动）；项目上下文 = 清项目覆盖。
        const view = await surface.read(file, ctx);
        const reset = gw.reset(view);
        await pushBackup(root, harness, scopeOf(file, ctx), view);
        await surface.write(file, ctx, reset.values);
        const state = await listProfiles(root, harness, scopeOf(file, ctx));
        await syncBaseline(root, harness, scopeOf(file, ctx), state, await surface.read(file, ctx));
        for (const side of reset.sideEffects ?? []) {
          const sideView = await surface.read(side.file, ctx);
          const merged = { ...sideView, ...side.values };
          await pushBackup(root, harness, scopeOf(side.file, ctx), sideView);
          await surface.write(side.file, ctx, merged);
          const sideState = await listProfiles(root, harness, scopeOf(side.file, ctx));
          await syncBaseline(root, harness, scopeOf(side.file, ctx), sideState, await surface.read(side.file, ctx));
        }
        if (!hasProject) await setActiveGateway(root, harness, null);
        sendJson(res, 200, {
          ok: true,
          file,
          values: await surface.read(file, ctx),
          configured: gw.configured(await surface.read(file, ctx)),
        });
        return true;
      }
      // action = apply（首配/重放：三参直接落盘，可带 model / models 清单）
      const baseUrl = typeof body['baseUrl'] === 'string' ? body['baseUrl'].trim() : '';
      const authToken = typeof body['authToken'] === 'string' ? body['authToken'].trim() : '';
      const model = typeof body['model'] === 'string' ? body['model'].trim() : '';
      const wireFormat = typeof body['wireFormat'] === 'string' ? body['wireFormat'] : gw.defaultWireFormat;
      const models = parseModels();
      if (!baseUrl && !authToken && !model) {
        sendJson(res, 400, { error: 'Missing baseUrl/authToken/model' });
        return true;
      }
      await writeApply(
        await computeApply({
          baseUrl,
          authToken,
          ...(model ? { model } : {}),
          ...(models && models.length > 0 ? { models } : {}),
          wireFormat,
        }),
      );
      sendJson(res, 200, {
        ok: true,
        file,
        values: await surface.read(file, ctx),
        configured: gw.configured(await surface.read(file, ctx)),
      });
    } catch (err) {
      sendJson(res, 400, { error: (err as Error).message });
    }
    return true;
  }

  // --- 默认权限（权限子面：档位 apply/reset 落用户级档，走备份链；两拍确认）。
  // mode = modes 词表内的档位 id；reset = 清除回宿主默认语义。confirm !== true
  // 只回 before/after 文本，web 弹 diff 后带 confirm:true 重发才落盘。
  if (pathname === '/harness-config/permissions' && req.method === 'POST') {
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

  // --- 认证/连通活检测（配置页步二折叠条展开时消费）：target = official / gateway。
  // 真探针归 harness authProbe 的 checkOfficial/checkGateway（真发一枪 + 落盘判据），
  // server 只转发；面缺席或能力位关 = 404（web 按声明位不渲染检测行）。
  if (pathname === '/harness-config/auth-check' && req.method === 'POST') {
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
    const probe = HARNESS_DRIVERS[harness].authProbe;
    const target = body['target'] === 'gateway' ? 'gateway' : 'official';
    const check = target === 'gateway' ? probe?.checkGateway : probe?.checkOfficial;
    if (!check) {
      sendJson(res, 404, { error: '该 harness 无此检测面' });
      return true;
    }
    try {
      sendJson(res, 200, await check({ homedir: homedir() }));
    } catch (err) {
      sendJson(res, 502, { error: (err as Error).message });
    }
    return true;
  }

  // --- 模型列表（凭配置里的 baseUrl + key 调宿主接口） ---
  if (pathname === '/harness-config/models' && req.method === 'POST') {
    const body = await readBodyJson(req);
    if (!body) {
      sendJson(res, 400, { error: 'Invalid JSON body' });
      return true;
    }
    const harness = body['harness'];
    const file = asFileId(body['file']) ?? 'user';
    if (!isHarness(harness)) {
      sendJson(res, 400, { error: 'Unknown harness' });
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
    try {
      const values = await surface.read(file, ctx);
      const result = await surface.models({
        values,
        file,
        homedir: ctx.homedir,
        baseUrl: typeof body['baseUrl'] === 'string' ? body['baseUrl'] : null,
        apiKey: typeof body['apiKey'] === 'string' ? body['apiKey'] : null,
        authToken: typeof body['authToken'] === 'string' ? body['authToken'] : null,
        mode: body['mode'] === 'test' ? 'test' : 'list',
        ...(typeof body['model'] === 'string' ? { probeModel: body['model'] } : {}),
      });
      sendJson(res, 200, result);
    } catch (err) {
      sendJson(res, 502, { error: (err as Error).message });
    }
    return true;
  }

  // --- 对比预览（不落盘：草稿 vs 目标原文，两侧文本给 web 弹 diff） ---
  if (pathname === '/harness-config/preview' && req.method === 'POST') {
    const body = await readBodyJson(req);
    if (!body) {
      sendJson(res, 400, { error: 'Invalid JSON body' });
      return true;
    }
    const harness = body['harness'];
    const file = asFileId(body['file']);
    if (!isHarness(harness) || !file) {
      sendJson(res, 400, { error: 'Unknown harness or file' });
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
    const values = body['values'];
    if (typeof values !== 'object' || values === null || Array.isArray(values)) {
      sendJson(res, 400, { error: 'Missing "values"' });
      return true;
    }
    try {
      const current = await surface.read(file, ctx);
      sendJson(res, 200, {
        before: textOf(surface, current),
        after: textOf(surface, values as Record<string, unknown>),
      });
    } catch (err) {
      sendJson(res, 400, { error: (err as Error).message });
    }
    return true;
  }

  // 认领了前缀但没命中任何分支：给 404，别掉回主链当静态资源找
  sendJson(res, 404, { error: 'Not found' });
  return true;
}
