import { readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import type { LivenessSurface } from '../driver.js';
import { agyHome } from './home.js';

/**
 * agy 会话存活判定（2026-12-07 活体定案，推翻「无锁文件」旧结论）：每个会话在
 * `<agyHome>/presence/<sessionId>.lock` 有一把锁文件，**活进程全程独占持有**
 * （实测：两个活 agy 进程里恰好它们的锁独占打开失败；退出进程的锁残留但可独占
 * 打开）——HELD = 活。node 的 libuv 恒以全共享打开文件探不到独占锁，批量探测
 * 经 PowerShell 一枪（codex thread-writer-locks 同款手法）。
 *
 * 失去 HELD **不当场判死**：宽限窗（`AGY_LOCK_GRACE_MS`）内当未知，过窗才输出
 * false——锚点 = 最后一次见到 HELD 的时刻；daemon 重启后用 FREE 锁文件 mtime
 * 兜底（残留锁的 mtime ≈ 会话创建时刻 ≤ 死亡时刻，宽限只长不会短）。
 * weave spawn 的实例另有 server 侧 pid 账（kill 0），两账并合不冲突。
 *
 * transcript mtime 新鲜度不作存活判据——写完一轮后长时间空闲的活会话会被误判死。
 */

/** 失去 HELD 后的宽限窗：期内当未知，过窗才判死。 */
export const AGY_LOCK_GRACE_MS = 90_000;

/** 锁文件名 = 裸 UUID（conversation id）。 */
const PRESENCE_LOCK_NAME = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.lock$/i;

/** presence 锁目录（`home` 注入供测试；缺省 `agyHome()`）。 */
export function agyPresenceLockDir(home?: string): string {
  return path.join(agyHome(home), 'presence');
}

/**
 * 批量锁探针的注入口（测试注入假实现）；缺省 spawn PowerShell 一枪探全部，
 * 回 HELD 的锁名集合。探针失败回空集——只损失 true（当未知），绝不产生错误的「死」。
 */
export type LockProbe = (lockNames: readonly string[]) => Promise<Set<string>>;

/**
 * 单枪锁数上限：锁目录会积残留（每会话一把、宿主不清），148 把时整条命令
 * 超 win32 32K argv 上限（spawn ENAMETOOLONG）→ 探针恒败回空集 → 判活恒未知、
 * 会话卡死「就绪」（2026-12-08 实测）。分枪扫，每枪远低于上限。
 */
const PROBE_BATCH_LOCKS = 40;

async function probeHeldLocksWin32(lockNames: readonly string[], dir: string): Promise<Set<string>> {
  const out = new Set<string>();
  for (let i = 0; i < lockNames.length; i += PROBE_BATCH_LOCKS) {
    for (const name of await probeBatchHeldLocks(lockNames.slice(i, i + PROBE_BATCH_LOCKS), dir)) {
      out.add(name);
    }
  }
  return out;
}

async function probeBatchHeldLocks(lockNames: readonly string[], dir: string): Promise<Set<string>> {
  const { spawn } = await import('node:child_process');
  const psQuote = (p: string) => p.replace(/'/g, "''");
  const script = [
    '$results = @()',
    ...lockNames.map((name) => {
      const full = path.win32.join(dir, name);
      return (
        `try { [void][IO.File]::Open('${psQuote(full)}','Open','ReadWrite','None') } ` +
        `catch [IO.IOException] { $results += '${psQuote(name)}' }`
      );
    }),
    '$results -join "`n"',
  ].join('; ');
  return new Promise((resolve) => {
    let out = '';
    const child = spawn(
      'powershell',
      ['-NoProfile', '-NonInteractive', '-Command', script],
      { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] },
    );
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      resolve(new Set());
    }, 5000);
    child.stdout?.on('data', (d: Buffer) => (out += d.toString()));
    child.on('error', () => {
      clearTimeout(timer);
      resolve(new Set());
    });
    child.on('close', () => {
      clearTimeout(timer);
      resolve(
        new Set(
          out
            .split(/\r?\n/)
            .map((l) => l.trim())
            .filter(Boolean),
        ),
      );
    });
  });
}

/** 非 win32 的锁探针：flock 语义不同，v1 不实现（空集 = 全不判）。 */
async function probeHeldLocksUnsupported(): Promise<Set<string>> {
  return new Set();
}

/** 宽限锚点（sessionId → 最后一次见到 HELD 的 epoch ms）；daemon 生命周期内累积。 */
const lastHeldAt = new Map<string, number>();

/**
 * agy 存活图：presence 目录全部会话锁 → 一枪探针 → 合成宽限三态（codex
 * thread-writer-locks 同构）。探针失败回空 map（全不判，不许误判死）。
 */
export async function agyLivenessById(home?: string, now: number = Date.now()): Promise<Map<string, boolean>> {
  const dir = agyPresenceLockDir(home);
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return new Map();
  }
  const locks = names.filter((n) => PRESENCE_LOCK_NAME.test(n));
  const probe: LockProbe =
    locks.length === 0
      ? async () => new Set()
      : process.platform === 'win32'
        ? (ns) => probeHeldLocksWin32(ns, dir)
        : () => probeHeldLocksUnsupported();
  const held = await probe(locks);
  const map = new Map<string, boolean>();
  for (const name of locks) {
    const id = name.replace(/\.lock$/i, '');
    if (held.has(name)) {
      lastHeldAt.set(id, now);
      map.set(id, true);
      continue;
    }
    let anchor = lastHeldAt.get(id);
    if (anchor === undefined) {
      // 重启后首见的 FREE 锁：mtime（≈创建时刻 ≤ 死亡时刻）当锚点，宽限只长不短
      try {
        anchor = statSync(path.join(dir, name)).mtimeMs;
      } catch {
        continue;
      }
      lastHeldAt.set(id, anchor);
    }
    if (now - anchor >= AGY_LOCK_GRACE_MS) map.set(id, false);
  }
  return map;
}

/**
 * agy 的存活面：锁探针异步批量 + 宽限窗状态在本模块——消费方要同步 map，由
 * server 装配层的 15s 缓存拍供给（与 codex 同一装配路径）。
 */
export const ANTIGRAVITY_LIVENESS: LivenessSurface = {
  harness: 'antigravity',
  async alive(ids) {
    const map = await agyLivenessById();
    if (!ids) return map;
    const out = new Map<string, boolean>();
    for (const id of ids) {
      const v = map.get(id);
      if (v !== undefined) out.set(id, v);
    }
    return out;
  },
};

/** transcript 目录（会话 id = 目录名）；存在性只作诊断，不作存活。 */
export function agyBrainDirOf(sessionId: string, home?: string): string {
  return path.join(agyHome(home), 'brain', sessionId);
}

/** transcript 最近写入时刻；读不到 = null（不猜）。 */
export function agyTranscriptMtimeOf(sessionId: string, home?: string): number | null {
  try {
    return statSync(path.join(agyBrainDirOf(sessionId, home), '.system_generated', 'logs', 'transcript.jsonl')).mtimeMs;
  } catch {
    return null;
  }
}
