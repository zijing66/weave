import type { IncomingMessage, ServerResponse } from 'node:http';
import { isHarness } from '@weavecode/core';
import type { ConfigFileId, ConfigGatewayModel } from '@weavecode/harness';
import { configSurfaceFor } from '../../surfaces.js';
import {
  listProfiles,
  pushBackup,
  syncBaseline,
} from '../../config/profiles.js';
import { listGateways, upsertGateway, removeGateway, renameGateway, setActiveGateway } from '../../config/gateways.js';
import { listSharedGateways, upsertSharedGateway, removeSharedGateway } from '../../config/shared-gateways.js';
import { sendJson } from '../http.js';
import type { WeaveServerDeps } from '../server.js';
import {
  asFileId,
  readBodyJson,
  resolveTarget,
  scopeOf,
  textOf,
} from './shared.js';

/**
 * 网关配置路由（读档 → gateway 子面 apply/reset → 主档 + sideEffects 落盘，走备份链）。
 * 返回 true = 本路由认领。
 */
export async function handleConfigGatewayRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  deps: WeaveServerDeps,
  pathname: string,
  root: string,
): Promise<boolean> {
  if (pathname !== '/harness-config/gateway' || req.method !== 'POST') return false;

  // --- 网关配置（读档 → gateway 子面 apply/reset → 主档 + sideEffects 落盘，走备份链）。
  // action：缺省 apply = 表单直配；save = 只存档案不激活；preview = 写前预览
  //（apply dry-run 出 before/after 文本段，不落盘）；activate = 按档案一键激活
  //（模型清单整组投影——2026-12-08 裁决；带 projectId 落项目档 = 项目级独立激活，
  // 不改全局 activeId）；selectModel = 档案清单改默认位（active 档案重放激活）；
  // reset = 切回官方默认（清网关键）。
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
      const modelsUrl = typeof body['modelsUrl'] === 'string' ? body['modelsUrl'].trim() : undefined;
      const meta = await upsertSharedGateway(root, { name, baseUrl, authToken, wireFormat, ...(modelsUrl !== undefined ? { modelsUrl } : {}) });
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
      const modelsUrl = typeof body['modelsUrl'] === 'string' ? body['modelsUrl'].trim() : '';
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
        ...(body['modelsUrl'] !== undefined ? { modelsUrl: modelsUrl || null } : {}),
        model: model || null,
        ...(models !== undefined ? { models } : {}),
      });
      // 配置即采集（2026-12-08 裁决）：存档案的同时把网关收进通用表（跨 harness
      // 代入候选）；按名字 upsert，重复保存同一名只更新不重复。
      await upsertSharedGateway(root, { name, baseUrl, authToken, wireFormat, modelsUrl });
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
