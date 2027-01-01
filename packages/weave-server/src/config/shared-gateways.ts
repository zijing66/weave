import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

/**
 * 通用网关表（跨 harness 共享的「代入」候选源，2026-12-08 裁决：代入不抽取——
 * 用户配置时主动采集网关进表，各 harness 网关表单小下拉框选用）。落
 * `<local>/harness-config/shared-gateways.json`——凭据明文本机专属，0600 同
 * gateways.json 纪律。条目只存语义参数（name/baseUrl/authToken/wireFormat），
 * 不绑 harness、不参与激活（激活仍走各 harness 自己的档案库）。
 */

export interface SharedGatewayEntry {
  id: string;
  name: string;
  baseUrl: string;
  authToken: string;
  /** 线格式（可空 = 不带；web 只在目标面认识该值时跟切）。 */
  wireFormat?: string;
  modelsUrl?: string;
  createdAt: string;
}

function filePath(root: string): string {
  return path.join(root, 'shared-gateways.json');
}

async function readAll(root: string): Promise<SharedGatewayEntry[]> {
  try {
    const parsed = JSON.parse(await fs.readFile(filePath(root), 'utf8')) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (e): e is SharedGatewayEntry =>
        typeof e === 'object' && e !== null && typeof (e as SharedGatewayEntry).id === 'string' &&
        typeof (e as SharedGatewayEntry).baseUrl === 'string',
    );
  } catch {
    return [];
  }
}

async function writeAll(root: string, gateways: SharedGatewayEntry[]): Promise<void> {
  const target = filePath(root);
  await fs.mkdir(path.dirname(target), { recursive: true });
  const tmp = `${target}.${process.pid}.${Date.now()}.tmp`;
  await fs.writeFile(tmp, `${JSON.stringify(gateways, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
  await fs.rename(tmp, target);
  await fs.chmod(target, 0o600).catch(() => {});
}

export async function listSharedGateways(root: string): Promise<SharedGatewayEntry[]> {
  return readAll(root);
}

/** 按名字 upsert：同名替换（保留 id/createdAt），新名追加。 */
export async function upsertSharedGateway(
  root: string,
  entry: { name: string; baseUrl: string; authToken: string; wireFormat?: string; modelsUrl?: string },
): Promise<SharedGatewayEntry> {
  const gateways = await readAll(root);
  const existing = gateways.find((g) => g.name === entry.name);
  const meta: SharedGatewayEntry = existing
    ? {
        ...existing,
        baseUrl: entry.baseUrl,
        authToken: entry.authToken,
        wireFormat: entry.wireFormat,
        ...(entry.modelsUrl !== undefined ? { modelsUrl: entry.modelsUrl || undefined } : {}),
      }
    : { id: randomUUID().slice(0, 8), ...entry, createdAt: new Date().toISOString() };
  await writeAll(root, existing ? gateways.map((g) => (g.id === meta.id ? meta : g)) : [...gateways, meta]);
  return meta;
}

export async function removeSharedGateway(root: string, id: string): Promise<SharedGatewayEntry[]> {
  const gateways = await readAll(root);
  const next = gateways.filter((g) => g.id !== id);
  await writeAll(root, next);
  return next;
}
