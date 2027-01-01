import { homedir } from 'node:os';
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
  asFileId,
  readBodyJson,
  resolveTarget,
  scopeOf,
  snapshotView,
  textOf,
  type SurfaceCtx,
} from './shared.js';

/**
 * 配置面读写路由：词表、读配置、表单/原文保存、对比预览、模型列表。
 * 返回 true = 本路由认领。
 */
export async function handleConfigSurfaceRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  deps: WeaveServerDeps,
  pathname: string,
  url: URL,
  root: string,
): Promise<boolean> {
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
      if (body['target'] === 'official') {
        const fetchOfficial = surface.officialModels;
        if (!fetchOfficial) {
          sendJson(res, 400, { error: '该 harness 无官方模型拉取' });
          return true;
        }
        const models = await fetchOfficial.list({ homedir: ctx.homedir });
        sendJson(res, 200, { models, baseUrl: '', credential: 'ok' });
        return true;
      }
      const values = await surface.read(file, ctx);
      const result = await surface.models({
        values,
        file,
        homedir: ctx.homedir,
        baseUrl: typeof body['baseUrl'] === 'string' ? body['baseUrl'] : null,
        apiKey: typeof body['apiKey'] === 'string' ? body['apiKey'] : null,
        authToken: typeof body['authToken'] === 'string' ? body['authToken'] : null,
        modelsUrl: typeof body['modelsUrl'] === 'string' ? body['modelsUrl'] : null,
        wireFormat: typeof body['wireFormat'] === 'string' ? body['wireFormat'] : null,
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

  return false;
}
