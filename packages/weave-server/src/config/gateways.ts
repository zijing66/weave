import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

/**
 * 具名网关档案（cc-switch 同款「多份自定义网关来回切换」）：每 harness 一份清单，
 * 落 `local/harness-config/<harness>/gateways.json`——凭据明文本机专属，0600 同
 * profiles 纪律。条目只存语义参数（baseUrl/authToken/wireFormat + 名字 + 绑定
 * 模型）；写盘键形归 harness 的 gateway 子面（activate = apply 条目、带绑定的
 * 模型一起切——2026-12-07 裁决「网关与模型绑定」取代旧「切换时模型保持原状」）。
 */

export interface GatewayEntry {
  id: string;
  name: string;
  baseUrl: string;
  authToken: string;
  wireFormat: string;
  /** 绑定的默认模型（可空 = 不绑定；激活时一起切）。 */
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
      gateways: Array.isArray(store.gateways) ? store.gateways : [],
    };
  } catch {
    return { activeId: null, gateways: [] };
  }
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
 * ——activeId 由激活动作显式设（save 解耦激活，2026-12-07 裁决）。 */
export async function upsertGateway(
  root: string,
  harness: string,
  entry: { name: string; baseUrl: string; authToken: string; wireFormat: string; model?: string | null },
): Promise<GatewayEntry> {
  const store = await readStore(root, harness);
  const existing = store.gateways.find((g) => g.name === entry.name);
  const model = entry.model ?? null;
  const meta: GatewayEntry = existing
    ? { ...existing, baseUrl: entry.baseUrl, authToken: entry.authToken, wireFormat: entry.wireFormat, model }
    : { id: randomUUID().slice(0, 8), ...entry, model, createdAt: new Date().toISOString() };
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

export async function removeGateway(root: string, harness: string, id: string): Promise<GatewayStore> {
  const store = await readStore(root, harness);
  store.gateways = store.gateways.filter((g) => g.id !== id);
  if (store.activeId === id) store.activeId = null;
  await writeStore(root, harness, store);
  return store;
}
