import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  CLAUDE_REG_GRACE_MS,
  CODEX_LOCK_GRACE_MS,
  claudeLivenessById,
  claudeLiveInstances,
  parseClaudeSessionReg,
  setClaudeProcStartSnapshotForTest,
  pidAlive,
  pidAliveOf,
  LivenessMap,
} from '@weavecode/harness';

/** 拿一个「刚才确定死过」的 pid：spawn 后立刻等它退出。 */
async function deadPid(): Promise<number> {
  const { spawn } = await import('node:child_process');
  const child = spawn(process.execPath, ['-e', ''], { stdio: 'ignore' });
  const pid = child.pid!;
  await new Promise((resolve) => child.on('exit', resolve));
  return pid;
}

describe('parseClaudeSessionReg', () => {
  it('正常登记', () => {
    expect(parseClaudeSessionReg('{"pid":1234,"sessionId":"abc-1","status":"busy"}')).toEqual({
      pid: 1234,
      sessionId: 'abc-1',
    });
  });

  it('坏输入一律 null：坏 json、缺字段、pid 非整数/负数', () => {
    expect(parseClaudeSessionReg('not json')).toBeNull();
    expect(parseClaudeSessionReg('{}')).toBeNull();
    expect(parseClaudeSessionReg('{"pid":"1234","sessionId":"a"}')).toBeNull();
    expect(parseClaudeSessionReg('{"pid":1.5,"sessionId":"a"}')).toBeNull();
    expect(parseClaudeSessionReg('{"pid":-3,"sessionId":"a"}')).toBeNull();
    expect(parseClaudeSessionReg('{"pid":1,"sessionId":""}')).toBeNull();
    expect(parseClaudeSessionReg('{"pid":1}')).toBeNull();
  });
});

describe('pidAlive', () => {
  it('当前进程活着', () => {
    expect(pidAlive(process.pid)).toBe(true);
  });

  it('刚退出的进程死了', async () => {
    expect(pidAlive(await deadPid())).toBe(false);
  });
});

describe('claudeLivenessById', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'claude-liveness-'));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  const reg = (pid: number, sessionId: string) => JSON.stringify({ pid, sessionId });

  it('活/死按 pid 探活区分；非登记文件与坏 json 跳过', async () => {
    const dead = await deadPid();
    writeFileSync(join(dir, `${process.pid}.json`), reg(process.pid, 'alive-1'));
    writeFileSync(join(dir, `${dead}.json`), reg(dead, 'dead-1'));
    writeFileSync(join(dir, `${process.pid}.key`), 'not-json-should-be-skipped');
    writeFileSync(join(dir, 'broken.json'), '{oops');
    const map = claudeLivenessById(dir);
    expect(map.get('alive-1')).toBe(true);
    expect(map.get('dead-1')).toBe(false);
    expect(map.size).toBe(2);
  });

  it('目录不存在 → 空图（查不到登记不判死）', () => {
    expect(claudeLivenessById(join(dir, 'nope')).size).toBe(0);
  });

  it('同会话多行登记（双开）：任一活即算活', async () => {
    const dead = await deadPid();
    writeFileSync(join(dir, `${process.pid}.json`), reg(process.pid, 'dup-1'));
    writeFileSync(join(dir, `${dead}.json`), reg(dead, 'dup-1'));
    expect(claudeLivenessById(dir).get('dup-1')).toBe(true);
  });

  it('claudeLiveInstances 只回活 pid（同会话双开 = 两个）', async () => {
    const dead = await deadPid();
    const { spawn } = await import('node:child_process');
    const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { stdio: 'ignore' });
    try {
      writeFileSync(join(dir, `${process.pid}.json`), reg(process.pid, 'dup-2'));
      writeFileSync(join(dir, `${child.pid!}.json`), reg(child.pid!, 'dup-2'));
      writeFileSync(join(dir, `${dead}.json`), reg(dead, 'dup-3'));
      const instances = claudeLiveInstances(dir);
      expect(instances.get('dup-2')?.sort()).toEqual([process.pid, child.pid!].sort());
      // 死进程的登记不进清单（双开判据只认活 pid）
      expect(instances.get('dup-3')).toBeUndefined();
    } finally {
      child.kill();
    }
  });

  it('claudeLiveInstances 按 startedAt 升序（先来在前；缺 startedAt 排最前）', async () => {
    const { spawn } = await import('node:child_process');
    const children = [1, 2].map(() =>
      spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { stdio: 'ignore' }),
    );
    try {
      writeFileSync(
        join(dir, `${process.pid}.json`),
        JSON.stringify({ pid: process.pid, sessionId: 'order-1', startedAt: 2000 }),
      );
      writeFileSync(
        join(dir, `${children[0].pid!}.json`),
        JSON.stringify({ pid: children[0].pid!, sessionId: 'order-1', startedAt: 1000 }),
      );
      // 缺 startedAt 的旧行当最老的让位者（排最前）
      writeFileSync(
        join(dir, `${children[1].pid!}.json`),
        JSON.stringify({ pid: children[1].pid!, sessionId: 'order-1' }),
      );
      const instances = claudeLiveInstances(dir);
      expect(instances.get('order-1')).toEqual([children[1].pid!, children[0].pid!, process.pid]);
    } finally {
      for (const c of children) c.kill();
    }
  });

  it('procStart 不匹配（PID 复用）→ 判死；匹配或取不到探针 → 照常活着', () => {
    writeFileSync(
      join(dir, `${process.pid}.json`),
      JSON.stringify({ pid: process.pid, sessionId: 'pid-reuse', procStart: '111' }),
    );
    expect(claudeLivenessById(dir).get('pid-reuse')).toBe(true);
    setClaudeProcStartSnapshotForTest(new Map([[process.pid, '222']]));
    try {
      expect(claudeLivenessById(dir).get('pid-reuse')).toBe(false);
      expect(claudeLiveInstances(dir).get('pid-reuse')).toBeUndefined();
      setClaudeProcStartSnapshotForTest(new Map([[process.pid, '111']]));
      expect(claudeLivenessById(dir).get('pid-reuse')).toBe(true);
    } finally {
      setClaudeProcStartSnapshotForTest(null);
    }
  });

  it('目录读挂（readdir 失败）→ readable:false；ENOENT = 可靠空图', () => {
    // 目录路径挂一个普通文件：readdir 对文件路径报 ENOTDIR（非 ENOENT）→ 读挂
    const asFile = join(dir, 'occupied');
    writeFileSync(asFile, 'x');
    const broken = claudeLivenessById(asFile);
    expect(broken.readable).toBe(false);
    expect(broken.size).toBe(0);
    // 目录真不存在 = ENOENT = 「claude 没装」的可靠空图，兜底照常
    const absent = claudeLivenessById(join(dir, 'nope'));
    expect(absent.readable).toBe(true);
    expect(absent.size).toBe(0);
  });
});

describe('pidAliveOf（三态合成）', () => {
  const NOW = 1_700_000_000_000;
  const ago = (ms: number) => new Date(NOW - ms).toISOString();
  const row = (
    over: Partial<{
      sessionId: string;
      harness: string | null;
      lastSeenAt: string;
      lastEventType: string | null;
      eventCount: number;
    }>,
  ) => ({
    sessionId: 's1',
    harness: 'claude' as string | null,
    lastSeenAt: ago(10 * 60_000),
    ...over,
  });

  it('登记命中直接是探活结果', () => {
    const live = new Map([['s1', true]]);
    const dead = new Map([['s1', false]]);
    expect(pidAliveOf(row({}), live, NOW)).toBe(true);
    expect(pidAliveOf(row({}), dead, NOW)).toBe(false);
    // 命中优先于 harness——登记在案的最可信
    expect(pidAliveOf(row({ harness: 'codex' }), live, NOW)).toBe(true);
  });

  it('查无登记 + claude + 过豁免窗 → false（进程已死文件已清）', () => {
    expect(pidAliveOf(row({}), new Map(), NOW)).toBe(false);
  });

  it('查无登记但新鲜（启动竞态）→ null 不猜', () => {
    expect(pidAliveOf(row({ lastSeenAt: ago(CLAUDE_REG_GRACE_MS - 1) }), new Map(), NOW)).toBeNull();
    expect(pidAliveOf(row({ lastSeenAt: ago(CLAUDE_REG_GRACE_MS + 1) }), new Map(), NOW)).toBe(
      false,
    );
  });

  it('仅剩一条 SessionStart 的空壳行（/continue、compact 幽灵）→ null 不判死', () => {
    expect(
      pidAliveOf(row({ lastEventType: 'SessionStart', eventCount: 1 }), new Map(), NOW),
    ).toBeNull();
    // 有后续事件的正经会话不受豁免
    expect(
      pidAliveOf(row({ lastEventType: 'SessionStart', eventCount: 3 }), new Map(), NOW),
    ).toBe(false);
    expect(
      pidAliveOf(row({ lastEventType: 'PostToolUse', eventCount: 8 }), new Map(), NOW),
    ).toBe(false);
  });

  it('查无登记 + codex + 过豁免窗 → false（锁正常关闭即删，查无锁 = 会话已关闭）', () => {
    // 2026-12-16 实机：Codex Desktop 关闭不发 SessionEnd，锁删后查无锁是唯一终态路径
    expect(pidAliveOf(row({ harness: 'codex' }), new Map(), NOW)).toBe(false);
  });

  it('codex 查无锁但新鲜（豁免窗内）→ null，空壳行 → null', () => {
    expect(
      pidAliveOf(row({ harness: 'codex', lastSeenAt: ago(CODEX_LOCK_GRACE_MS - 1) }), new Map(), NOW),
    ).toBeNull();
    expect(
      pidAliveOf(row({ harness: 'codex', lastSeenAt: ago(CODEX_LOCK_GRACE_MS + 1) }), new Map(), NOW),
    ).toBe(false);
    expect(
      pidAliveOf(row({ harness: 'codex', lastEventType: 'SessionStart', eventCount: 1 }), new Map(), NOW),
    ).toBeNull();
  });

  it('查无登记 + antigravity/未知 harness → null（锁残留，查无锁不说明已死）', () => {
    expect(pidAliveOf(row({ harness: 'antigravity' }), new Map(), NOW)).toBeNull();
    expect(pidAliveOf(row({ harness: null }), new Map(), NOW)).toBeNull();
  });

  it('注册表读挂（readable:false）→ 兜底整拍降级 null，不集体判死', () => {
    // 2026-11-09 晚实机：一次目录读挂让所有过豁免窗的 claude 会话同拍「已终止」。
    const unreadable = new LivenessMap([], false);
    expect(pidAliveOf(row({}), unreadable, NOW)).toBeNull();
    // 登记命中的仍照常输出（那部分不依赖兜底）
    const partial = new LivenessMap([['s1', true]], false);
    expect(pidAliveOf(row({}), partial, NOW)).toBe(true);
    // 可读空图（真没装/真查无）兜底照常判死
    expect(pidAliveOf(row({}), new LivenessMap(), NOW)).toBe(false);
  });

  it('按 harness 不可读（unreadableHarnesses）→ 该 harness 兜底降级 null，其余照常', () => {
    // 合并图里 codex 探针失败/未预热只降级 codex，不牵连 claude（反之亦然）
    const codexDown = new LivenessMap([], true, new Set(['codex']));
    expect(pidAliveOf(row({ harness: 'codex' }), codexDown, NOW)).toBeNull();
    expect(pidAliveOf(row({ harness: 'claude' }), codexDown, NOW)).toBe(false);
  });
});
