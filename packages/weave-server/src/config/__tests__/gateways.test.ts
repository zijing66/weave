import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it, expect } from 'vitest';
import { listGateways, removeGateway, setActiveGateway, upsertGateway } from '../gateways.js';

const roots: string[] = [];

function tmpRoot(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'weave-gateways-'));
  roots.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of roots.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe('gateways 档案库（models 清单）', () => {
  it('存量旧格式（只有 model）读入 → 派生单条清单', async () => {
    const root = tmpRoot();
    const dir = path.join(root, 'claude');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'gateways.json'),
      JSON.stringify({
        activeId: 'abc',
        gateways: [{ id: 'abc', name: '旧档', baseUrl: 'https://gw', authToken: 'k', wireFormat: 'anthropic', model: 'old-model', createdAt: '2026-01-01' }],
      }),
    );
    const store = await listGateways(root, 'claude');
    expect(store.gateways[0]!.models).toEqual([{ id: 'old-model', tier: 'default' }]);
    expect(store.gateways[0]!.model).toBe('old-model');
  });

  it('新格式读入 → model 恒从 models 派生（tier=default 优先，不信任存量值）', async () => {
    const root = tmpRoot();
    const dir = path.join(root, 'codex');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'gateways.json'),
      JSON.stringify({
        activeId: null,
        gateways: [
          {
            id: 'e1',
            name: '新档',
            baseUrl: 'https://gw',
            authToken: 'k',
            wireFormat: 'responses',
            model: 'stale-value',
            models: [{ id: 'first' }, { id: 'dflt', tier: 'default' }],
            createdAt: '2026-01-01',
          },
        ],
      }),
    );
    const store = await listGateways(root, 'codex');
    expect(store.gateways[0]!.model).toBe('dflt');
    expect(store.gateways[0]!.models).toEqual([{ id: 'first' }, { id: 'dflt', tier: 'default' }]);
  });

  it('upsert 带 models 整体覆盖；缺席保留既有清单', async () => {
    const root = tmpRoot();
    const first = await upsertGateway(root, 'antigravity', {
      name: 'gw',
      baseUrl: 'https://a',
      authToken: 'k1',
      wireFormat: 'genai',
      models: [{ id: 'm1', tier: 'default' }],
    });
    expect(first.models).toEqual([{ id: 'm1', tier: 'default' }]);
    expect(first.model).toBe('m1');
    // 缺席 models = 部分更新，清单保留
    const updated = await upsertGateway(root, 'antigravity', {
      name: 'gw',
      baseUrl: 'https://b',
      authToken: 'k2',
      wireFormat: 'genai',
    });
    expect(updated.id).toBe(first.id);
    expect(updated.baseUrl).toBe('https://b');
    expect(updated.models).toEqual([{ id: 'm1', tier: 'default' }]);
    // 显式 models 覆盖
    const replaced = await upsertGateway(root, 'antigravity', {
      name: 'gw',
      baseUrl: 'https://c',
      authToken: 'k3',
      wireFormat: 'genai',
      models: [{ id: 'x' }, { id: 'y', tier: 'default' }],
    });
    expect(replaced.models).toEqual([{ id: 'x' }, { id: 'y', tier: 'default' }]);
    expect(replaced.model).toBe('y');
  });

  it('新档案只给单 model（无 models）→ 派生单条 default 清单；残条（缺 id/name）读入剔除', async () => {
    const root = tmpRoot();
    const entry = await upsertGateway(root, 'claude', {
      name: '单值档',
      baseUrl: 'https://gw',
      authToken: 'k',
      wireFormat: 'anthropic',
      model: 'solo',
    });
    expect(entry.models).toEqual([{ id: 'solo', tier: 'default' }]);
    // 手工塞残条验证读口剔除
    const file = path.join(root, 'claude', 'gateways.json');
    const store = JSON.parse(fs.readFileSync(file, 'utf8'));
    store.gateways.push({ baseUrl: 'https://broken' });
    fs.writeFileSync(file, JSON.stringify(store));
    const reread = await listGateways(root, 'claude');
    expect(reread.gateways.map((g) => g.id)).toEqual([entry.id]);
  });

  it('setActiveGateway / removeGateway（activeId 随删除清空）回归', async () => {
    const root = tmpRoot();
    const a = await upsertGateway(root, 'codex', { name: 'a', baseUrl: 'u', authToken: 'k', wireFormat: 'responses' });
    const b = await upsertGateway(root, 'codex', { name: 'b', baseUrl: 'u', authToken: 'k', wireFormat: 'responses' });
    await setActiveGateway(root, 'codex', a.id);
    expect((await listGateways(root, 'codex')).activeId).toBe(a.id);
    await removeGateway(root, 'codex', a.id);
    const store = await listGateways(root, 'codex');
    expect(store.activeId).toBeNull();
    expect(store.gateways.map((g) => g.id)).toEqual([b.id]);
  });
});
