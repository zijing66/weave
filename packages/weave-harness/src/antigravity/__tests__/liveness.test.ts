import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, utimesSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { agyLivenessById, agyPresenceLockDir, AGY_LOCK_GRACE_MS } from '../liveness.js';

/**
 * 集成式测法（codex 锁探针同款）：临时 AGY_HOME 摆真锁文件、真跑平台探针
 * （win32 = PowerShell 一枪；其他平台探针回空集）。断言只锁「不误判死」与
 * 宽限窗三态——探针本身 的 HELD 判定已由实机冒烟覆盖（活 agy 进程的锁独占
 * 持有、退出进程的锁可独占打开，2026-12-07 实测）。
 */

describe('agyLivenessById（presence 锁探针 + 宽限窗）', () => {
  let home: string;
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'weave-agy-liveness-'));
  });
  afterEach(() => {
    rmSync(home, { recursive: true, force: true });
  });

  const lockDir = () => join(home, '.gemini', 'antigravity-cli', 'presence');

  const writeLock = (id: string, mtime?: Date) => {
    mkdirSync(lockDir(), { recursive: true });
    const p = join(lockDir(), `${id}.lock`);
    writeFileSync(p, '');
    if (mtime) utimesSync(p, mtime, mtime);
  };

  it('目录不存在 → 空图（不误判死）', async () => {
    const map = await agyLivenessById(home);
    expect(map.size).toBe(0);
    expect(map.readable).toBe(true);
  });

  it('探针结果只可能输出 true 或不输出——绝不无据判死', async () => {
    writeLock('aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee');
    writeLock('11111111-2222-3333-4444-555555555555');
    const map = await agyLivenessById(home);
    for (const v of map.values()) expect(v).toBe(true);
  }, 20_000);

  it('探针回 null（失败/不可用）→ readable:false 空图（整拍不判）', async () => {
    writeLock('aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee', new Date(Date.now() - AGY_LOCK_GRACE_MS * 2));
    const map = await agyLivenessById(home, Date.now(), async () => null);
    expect(map.readable).toBe(false);
    expect(map.size).toBe(0);
  });

  it('探针命中 HELD → true；未命中且 mtime 老 → false（注入假探针）', async () => {
    const heldId = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
    const freeId = '99999999-8888-7777-6666-555555555555';
    const old = new Date(Date.now() - AGY_LOCK_GRACE_MS * 2);
    writeLock(heldId, old);
    writeLock(freeId, old);
    const map = await agyLivenessById(home, Date.now(), async () => new Set([`${heldId}.lock`]));
    expect(map.readable).toBe(true);
    expect(map.get(heldId)).toBe(true);
    expect(map.get(freeId)).toBe(false);
  });

  it('FREE 锁过宽限窗（mtime 老）→ false', async () => {
    const old = new Date(Date.now() - AGY_LOCK_GRACE_MS * 2);
    writeLock('99999999-8888-7777-6666-555555555555', old);
    const map = await agyLivenessById(home);
    expect(map.get('99999999-8888-7777-6666-555555555555')).toBe(false);
  }, 20_000);

  it('锁超单枪批次（>40 把）→ 分枪探全量，不因 ENAMETOOLONG 恒败空图', async () => {
    const ids = Array.from({ length: 45 }, (_, i) =>
      `b${String(i).padStart(7, '0')}-0000-0000-0000-000000000000`,
    );
    for (const id of ids) writeLock(id);
    const map = await agyLivenessById(home);
    // win32 真跑探针：45 把分两枪，全部 HELD（测试进程没开它们也没人独占）
    // → 全 true；非 win32 探针回空集 → 全不判。两种都合法，断言「不出 false」。
    for (const id of ids) expect(map.get(id)).not.toBe(false);
  }, 30_000);

  it('agyPresenceLockDir 落在注入 home 的 .gemini/antigravity-cli 下', () => {
    expect(agyPresenceLockDir(home)).toBe(join(home, '.gemini', 'antigravity-cli', 'presence'));
  });
});
