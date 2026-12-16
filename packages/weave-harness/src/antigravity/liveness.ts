import { readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import type { LivenessSurface } from '../driver.js';
import { probeHeldLocksUnsupported, probeHeldLocksWin32, type LockProbe } from '../shared/lock-probe.js';
import { LivenessMap } from '../shared/liveness.js';
import { agyHome } from './home.js';

/**
 * agy 会话存活判定（2026-12-07 活体定案，推翻「无锁文件」旧结论）：每个会话在
 * `<agyHome>/presence/<sessionId>.lock` 有一把锁文件，**活进程全程独占持有**
 * （实测：两个活 agy 进程里恰好它们的锁独占打开失败；退出进程的锁残留但可独占
 * 打开）——HELD = 活。node 的 libuv 恒以全共享打开文件探不到独占锁，批量探测
 * 经 PowerShell 分枪扫（shared/lock-probe，codex thread-writer-locks 同款手法）。
 *
 * 失去 HELD **不当场判死**：宽限窗（`AGY_LOCK_GRACE_MS`）内当未知，过窗才输出
 * false——锚点 = 最后一次见到 HELD 的时刻；daemon 重启后用 FREE 锁文件 mtime
 * 兜底（残留锁的 mtime ≈ 会话创建时刻 ≤ 死亡时刻，宽限只长不会短）。
 * weave spawn 的实例另有 server 侧 pid 账（kill 0），两账并合不冲突。
 * 探针失败/不可用（非 win32 未实现）→ `readable:false` 空图（整拍不判）。
 * 锁残留 ⇒ 查无锁不说明已死，不走查无登记兜底（shared/liveness 表里 null）。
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

/** 宽限锚点（sessionId → 最后一次见到 HELD 的 epoch ms）；daemon 生命周期内累积。 */
const lastHeldAt = new Map<string, number>();

/**
 * agy 存活图：presence 目录全部会话锁 → 一枪探针 → 合成宽限三态（codex
 * thread-writer-locks 同构）。目录 ENOENT = 可靠空图；readdir 其他失败或
 * 探针回 null → `readable:false` 空图（整拍不判）。`probeOverride` 供测试注假探针。
 */
export async function agyLivenessById(
  home?: string,
  now: number = Date.now(),
  probeOverride?: LockProbe,
): Promise<LivenessMap> {
  const dir = agyPresenceLockDir(home);
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return new LivenessMap();
    return new LivenessMap([], false);
  }
  const locks = names.filter((n) => PRESENCE_LOCK_NAME.test(n));
  if (locks.length === 0) return new LivenessMap();
  const probe: LockProbe =
    probeOverride ??
    (process.platform === 'win32'
      ? (ns) => probeHeldLocksWin32(ns, dir)
      : () => probeHeldLocksUnsupported());
  const held = await probe(locks);
  if (held === null) return new LivenessMap([], false);
  const map = new LivenessMap();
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
    if (map.readable === false) return map;
    if (!ids) return map;
    const out = new LivenessMap();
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
