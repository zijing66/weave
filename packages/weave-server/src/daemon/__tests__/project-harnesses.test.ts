import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdirSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createRuntimeRegistry } from '@weavecode/harness';
import {
  harnessParamOf,
  harnessQueryOf,
  projectHarnesses,
  projectHarnessesPeek,
  projectHarnessIds,
  resolveProjectHarness,
  resolveProjectHarnesses,
  withProjectHarnesses,
} from '../project-harnesses.js';

/**
 * 「已接入 harness」= init 选择结果（`.weave/config.yaml` 的 `harnesses`），
 * 不是 marker 探测——codex 探测对任何 weave 项目都假阳性（init 恒建
 * `AGENTS.md → CLAUDE.md` 链接），故这里按 config.yaml 逐档断言。
 *
 * 版本探测走注入的 `versionOf`：真跑 `<bin> --version` 会让断言随机器的安装状态漂移。
 */

const registry = createRuntimeRegistry();
const NEW_ENOUGH = async (): Promise<string> => '2.1.300';
const TOO_OLD = async (): Promise<string> => '2.1.100';
const UNKNOWN = async (): Promise<null> => null;

function writeConfig(dir: string, harnesses: string): void {
  mkdirSync(path.join(dir, '.weave'), { recursive: true });
  writeFileSync(
    path.join(dir, '.weave', 'config.yaml'),
    `initVersion: 0.1.0\npreset: default\nharnesses: ${harnesses}\n`,
    'utf-8',
  );
}

let root: string;

beforeAll(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'weave-harnesses-'));
});

afterAll(async () => {
  await rm(root, { recursive: true, force: true });
});

describe('projectHarnesses', () => {
  it('已接入的都起得了：claude 过版本闸、codex 无闸', async () => {
    const dir = path.join(root, 'both');
    writeConfig(dir, '["claude","codex"]');
    expect(await projectHarnesses(dir, registry, NEW_ENOUGH)).toEqual([
      { id: 'claude', canStartSession: true, version: '2.1.300', minVersion: '2.1.287' },
      { id: 'codex', canStartSession: true },
    ]);
  });

  it('claude 版本低于下限 → 置灰，并带出实际版本与下限供 UI 说明', async () => {
    const dir = path.join(root, 'old');
    writeConfig(dir, '["claude"]');
    expect(await projectHarnesses(dir, registry, TOO_OLD)).toEqual([
      { id: 'claude', canStartSession: false, version: '2.1.100', minVersion: '2.1.287' },
    ]);
  });

  it('探不到版本不拦（低误报优先：拿不到 ≠ 不兼容）', async () => {
    const dir = path.join(root, 'unknown');
    writeConfig(dir, '["claude"]');
    expect(await projectHarnesses(dir, registry, UNKNOWN)).toEqual([
      { id: 'claude', canStartSession: true, version: null, minVersion: '2.1.287' },
    ]);
  });

  it('无 resume 槽的 harness 置灰（注册表里没有它 / 槽为 null）', async () => {
    const dir = path.join(root, 'noresume');
    writeConfig(dir, '["claude"]');
    // 空注册表 = 什么都查不到，等价于没有 resume 槽。
    expect(await projectHarnesses(dir, undefined, NEW_ENOUGH)).toEqual([
      { id: 'claude', canStartSession: false },
    ]);
  });

  it('无 config.yaml（未 weave 化）/ 无该字段 / 值非法 → 回落注册表首个，且行带 inferred（不是「已接入」事实）', async () => {
    const bare = path.join(root, 'bare');
    mkdirSync(bare, { recursive: true });
    const noField = path.join(root, 'no-field');
    mkdirSync(path.join(noField, '.weave'), { recursive: true });
    writeFileSync(path.join(noField, '.weave', 'config.yaml'), 'initVersion: 0.1.0\n', 'utf-8');
    const junk = path.join(root, 'junk');
    writeConfig(junk, 'not-json');
    for (const dir of [bare, noField, junk]) {
      expect(await projectHarnesses(dir, registry, NEW_ENOUGH)).toEqual([
        { id: 'claude', canStartSession: true, version: '2.1.300', minVersion: '2.1.287', inferred: true },
      ]);
    }
  });

  it('回落判定按整行携带：init 落档的行不带 inferred', async () => {
    const dir = path.join(root, 'recorded');
    writeConfig(dir, '["codex"]');
    expect(await projectHarnesses(dir, registry, NEW_ENOUGH)).toEqual([
      { id: 'codex', canStartSession: true },
    ]);
  });

  it('卡片时机随行下发：只有 resume 槽声明了 cardAt 的 harness 才带这个键', async () => {
    const dir = path.join(root, 'card-at');
    writeConfig(dir, '["claude","antigravity"]');
    const rows = await projectHarnesses(dir, registry, NEW_ENOUGH);
    expect(rows.map((r) => r.cardAt)).toEqual([undefined, 'first-turn']);
  });

  it('projectHarnessIds 维持回落口径（起会话默认/statusline 等消费方不认 inferred）', async () => {
    const bare = path.join(root, 'bare-ids');
    mkdirSync(bare, { recursive: true });
    expect(await projectHarnessIds(bare)).toEqual(['claude']);
    const recorded = path.join(root, 'recorded-ids');
    writeConfig(recorded, '["codex","antigravity"]');
    expect(await projectHarnessIds(recorded)).toEqual(['codex', 'antigravity']);
  });

  it('withProjectHarnesses 保留行原字段并逐行补 harnesses', async () => {
    const dir = path.join(root, 'row');
    writeConfig(dir, '["claude"]');
    expect(await withProjectHarnesses([{ id: 7, path: dir }], registry, NEW_ENOUGH)).toEqual([
      {
        id: 7,
        path: dir,
        harnesses: [{ id: 'claude', canStartSession: true, version: '2.1.300', minVersion: '2.1.287' }],
      },
    ]);
  });

  it('projectHarnessesPeek：没缓存乐观放行、后台刷新后回调；旧值直接给并刷新；新鲜缓存不刷新', async () => {
    const dir = path.join(root, 'peek');
    writeConfig(dir, '["claude"]');
    let refreshed = 0;
    const pending = Promise.resolve('2.1.100');
    const optimistic = await projectHarnessesPeek(
      dir,
      registry,
      () => refreshed++,
      () => ({ version: null, known: false, refresh: pending }),
    );
    expect(optimistic).toEqual([
      { id: 'claude', canStartSession: true, version: null, minVersion: '2.1.287' },
    ]);
    await pending;
    await Promise.resolve();
    expect(refreshed).toBe(1);

    const stale = await projectHarnessesPeek(
      dir,
      registry,
      () => refreshed++,
      () => ({ version: '2.1.100', known: true, refresh: Promise.resolve('2.1.300') }),
    );
    expect(stale).toEqual([
      { id: 'claude', canStartSession: false, version: '2.1.100', minVersion: '2.1.287' },
    ]);
    await Promise.resolve();
    await Promise.resolve();
    expect(refreshed).toBe(2);

    const fresh = await projectHarnessesPeek(
      dir,
      registry,
      () => refreshed++,
      () => ({ version: '2.1.300', known: true, refresh: null }),
    );
    expect(fresh).toEqual([
      { id: 'claude', canStartSession: true, version: '2.1.300', minVersion: '2.1.287' },
    ]);
    expect(refreshed).toBe(2);
  });
});

describe('harness 上下文参数归一与解析', () => {
  it('harnessParamOf：只认 harness，非法给固定文案', () => {
    expect(harnessParamOf({})).toEqual({ ok: true, harness: undefined });
    expect(harnessParamOf({ harness: 'codex' })).toEqual({ ok: true, harness: 'codex' });
    expect(harnessParamOf({ harness: 'nope' })).toEqual({ ok: false, error: 'Invalid "harness"' });
  });

  it('harnessQueryOf：缺省 undefined，非法固定文案', () => {
    expect(harnessQueryOf(new URLSearchParams(''))).toEqual({ ok: true, harness: undefined });
    expect(harnessQueryOf(new URLSearchParams('harness=codex'))).toEqual({ ok: true, harness: 'codex' });
    expect(harnessQueryOf(new URLSearchParams('harness=nope'))).toEqual({
      ok: false,
      error: 'Invalid "harness"',
    });
  });

  it('resolveProjectHarness：显式须已接入、缺省唯一才取、无项目须显式', async () => {
    const both = path.join(root, 'resolve-both');
    writeConfig(both, '["claude","codex"]');
    expect(await resolveProjectHarness(both, 'codex')).toEqual({ ok: true, harness: 'codex' });
    expect(await resolveProjectHarness(both, 'antigravity')).toEqual({
      ok: false,
      status: 409,
      error: 'Harness "antigravity" is not enabled for this project',
    });
    expect(await resolveProjectHarness(both, undefined)).toEqual({
      ok: false,
      status: 400,
      error: 'Missing harness context',
    });
    const single = path.join(root, 'resolve-single');
    writeConfig(single, '["codex"]');
    expect(await resolveProjectHarness(single, undefined)).toEqual({ ok: true, harness: 'codex' });
    expect(await resolveProjectHarness(null, undefined)).toEqual({
      ok: false,
      status: 400,
      error: 'Missing harness context',
    });
    expect(await resolveProjectHarness(null, 'claude')).toEqual({ ok: true, harness: 'claude' });
  });

  it('resolveProjectHarnesses：缺省全量、给出须已接入', async () => {
    const dir = path.join(root, 'resolve-many');
    writeConfig(dir, '["claude","codex"]');
    expect(await resolveProjectHarnesses(dir, undefined)).toEqual({
      ok: true,
      harnesses: ['claude', 'codex'],
    });
    expect(await resolveProjectHarnesses(dir, 'claude')).toEqual({ ok: true, harnesses: ['claude'] });
    expect(await resolveProjectHarnesses(dir, 'antigravity')).toEqual({
      ok: false,
      status: 409,
      error: 'Harness "antigravity" is not enabled for this project',
    });
  });
});
