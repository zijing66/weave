import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import type { ConfigGatewayModel } from '@weavecode/harness';

/**
 * 具名网关档案（cc-switch 同款「多份自定义网关来回切换」）：每 harness 一份清单，
 * 落 `local/harness-config/<harness>/gateways.json`——凭据明文本机专属，0600 同
 * profiles 纪律。条目只存语义参数（baseUrl/authToken/wireFormat + 名字 + 绑定
 * 模型清单）；写盘键形归 harness 的 gateway 子面（activate = apply 条目、清单
 * 整组投影——2026-12-07 裁决「网关与模型绑定」、2026-12-08 裁决「档案带多模型
 * 清单」，取代旧「切换时模型保持原状」）。
 */

export interface GatewayEntry {
  id: string;
  name: string;
  baseUrl: string;
  authToken: string;
  wireFormat: string;
  /** 模型列表 URL 精确覆写（可选；cc-switch modelsUrl 同义）。 */
  modelsUrl?: string;
  /** 模型清单（激活时整组投影；null = 未录清单，激活退回单 model 值路径）。 */
  models?: ConfigGatewayModel[] | null;
  /** 绑定的默认模型 = models 里 tier==='default' 那条的派生缓存（旧 reader 兼容）。 */
  model?: string | null;
  createdAt: string;
}

export interface GatewayStore {
  activeId: string | null;
  gateways: GatewayEntry[];
}

function filePath(root: string, harness: string): string {
  return path.join(root, harness, 'gateways.json');
}

async function readStore(root: string, harness: string): Promise<GatewayStore> {
  try {
    const parsed = JSON.parse(await fs.readFile(filePath(root, harness), 'utf8')) as unknown;
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return { activeId: null, gateways: [] };
    const store = parsed as Partial<GatewayStore>;
    return {
      activeId: typeof store.activeId === 'string' ? store.activeId : null,
      gateways: Array.isArray(store.gateways)
        ? store.gateways.map(normalizeEntry).filter((e): e is GatewayEntry => e !== null)
        : [],
    };
  } catch {
    return { activeId: null, gateways: [] };
  }
}

/** 存量归一化（唯一读口）：旧格式只有 model → 派生单条清单；新格式 model 恒从
 * models 派生（tier='default' 优先、否则首条），不信任存量值。缺 id/name 的残条剔除。 */
function normalizeEntry(raw: Partial<GatewayEntry>): GatewayEntry | null {
  if (typeof raw.id !== 'string' || !raw.id || typeof raw.name !== 'string' || !raw.name) return null;
  if (!Array.isArray(raw.models)) {
    const m = typeof raw.model === 'string' && raw.model ? raw.model : null;
    return { ...(raw as GatewayEntry), models: m ? [{ id: m, tier: 'default' }] : null };
  }
  const models = raw.models.filter((m): m is ConfigGatewayModel => !!m && typeof (m as ConfigGatewayModel).id === 'string');
  const dflt = models.find((x) => x.tier === 'default') ?? models[0];
  return { ...(raw as GatewayEntry), models, model: dflt?.id ?? null };
}

async function writeStore(root: string, harness: string, store: GatewayStore): Promise<void> {
  const target = filePath(root, harness);
  await fs.mkdir(path.dirname(target), { recursive: true });
  const tmp = `${target}.${process.pid}.${Date.now()}.tmp`;
  await fs.writeFile(tmp, `${JSON.stringify(store, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
  await fs.rename(tmp, target);
  await fs.chmod(target, 0o600).catch(() => {});
}

export async function listGateways(root: string, harness: string): Promise<GatewayStore> {
  return readStore(root, harness);
}

/** 按名字 upsert：同名替换（保留 id 与创建时刻），新名追加。**只存档案不激活**
 * ——activeId 由激活动作显式设（save 解耦激活，2026-12-07 裁决）。`models` 带
 * 了整体覆盖、缺席保留既有清单（部分更新不抹）；`model` 恒从 models 派生。 */
export async function upsertGateway(
  root: string,
  harness: string,
  entry: { name: string; baseUrl: string; authToken: string; wireFormat: string; modelsUrl?: string | null; model?: string | null; models?: ConfigGatewayModel[] | null },
): Promise<GatewayEntry> {
  const store = await readStore(root, harness);
  const existing = store.gateways.find((g) => g.name === entry.name);
  const models =
    entry.models !== undefined
      ? entry.models
      : existing
        ? (existing.models ?? null)
        : typeof entry.model === 'string' && entry.model
          ? [{ id: entry.model, tier: 'default' as const }]
          : null;
  const dflt = models?.find((m) => m.tier === 'default') ?? models?.[0];
  const model = dflt?.id ?? null;
  const meta: GatewayEntry = existing
    ? { ...existing, baseUrl: entry.baseUrl, authToken: entry.authToken, wireFormat: entry.wireFormat, models, model }
    : {
        id: randomUUID().slice(0, 8),
        name: entry.name,
        baseUrl: entry.baseUrl,
        authToken: entry.authToken,
        wireFormat: entry.wireFormat,
        models,
        model,
        createdAt: new Date().toISOString(),
      };
  if (entry.modelsUrl !== undefined) {
    if (entry.modelsUrl) meta.modelsUrl = entry.modelsUrl;
    else delete meta.modelsUrl;
  }
  store.gateways = existing
    ? store.gateways.map((g) => (g.id === meta.id ? meta : g))
    : [...store.gateways, meta];
  await writeStore(root, harness, store);
  return meta;
}

export async function setActiveGateway(root: string, harness: string, id: string | null): Promise<void> {
  const store = await readStore(root, harness);
  store.activeId = id;
  await writeStore(root, harness, store);
}

export async function renameGateway(root: string, harness: string, id: string, name: string): Promise<GatewayStore> {
  const store = await readStore(root, harness);
  if (store.gateways.some((g) => g.name === name && g.id !== id)) {
    throw new Error(`同名档案已存在：${name}`);
  }
  store.gateways = store.gateways.map((g) => (g.id === id ? { ...g, name } : g));
  await writeStore(root, harness, store);
  return store;
}

export async function removeGateway(root: string, harness: string, id: string): Promise<GatewayStore> {
  const store = await readStore(root, harness);
  store.gateways = store.gateways.filter((g) => g.id !== id);
  if (store.activeId === id) store.activeId = null;
  await writeStore(root, harness, store);
  return store;
}
