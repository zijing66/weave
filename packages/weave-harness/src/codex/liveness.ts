import { readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import type { LivenessSurface } from '../driver.js';
import { probeHeldLocksUnsupported, probeHeldLocksWin32, type LockProbe } from '../shared/lock-probe.js';
import { CODEX_LOCK_GRACE_MS, LivenessMap } from '../shared/liveness.js';
import { codexHome } from './home.js';

export type { LockProbe };
export { CODEX_LOCK_GRACE_MS };

/**
 * codex 会话存活判定：codex 没有进程注册表，但每个活跃 thread 在
 * `<CODEX_HOME>/thread-writer-locks/<sessionId>.lock` 持一把**独占**写锁
 * （先于 rollout 创建、全程持有——实测跨回合与长空闲不释放、正常关闭即删、
 * 崩溃后句柄由内核释放但文件残留）——HELD = 活。
 * node 的 libuv 恒以全共享打开文件探不到独占锁，批量探测经 PowerShell 分枪扫
 * （shared/lock-probe：`[IO.File]::Open` 以 None 共享开，IOException = HELD）。
 * `.coordination.lock` 等非 UUID 命名不是 thread 锁，跳过。
 *
 * 失去 HELD（FREE）**不当场判死**：锁的释放瞬间（正在关闭、queue 命令触碰）
 * 不该让在途消息落定——宽限窗（`CODEX_LOCK_GRACE_MS`）内不输出（当未知），
 * 过窗才输出 false。宽限锚点 = 最后一次见到 HELD 的时刻；daemon 重启后状态
 * 清零，用 FREE 锁文件的 mtime 兜底（0 字节文件 mtime ≈ 创建时刻 ≤ 死亡时刻，
 * 宽限只会长不会短）。
 *
 * 锁文件消失（正常关闭即删）→ 不进图，由 `pidAliveOf` 的查无锁兜底判死
 * （豁免窗同 `CODEX_LOCK_GRACE_MS`）——Codex Desktop / TUI 关闭不发 SessionEnd，
 * 这是唯一的终态路径（2026-12-16 定案）。探针失败/不可用（非 win32 未实现）
 * → `readable:false` 空图，整拍不判（空集会被读成「全部 FREE」而误判死）。
 */

/** thread 锁文件名 = 裸 UUID（rollout 的 thread id）；其余（`.coordination.lock`）不认。 */
const THREAD_LOCK_NAME = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.lock$/i;

/** 锁目录（`home` 注入供测试；缺省 `codexHome()`）。 */
export function codexThreadLockDir(home?: string): string {
  return path.join(codexHome(home), 'thread-writer-locks');
}

/** 宽限锚点（sessionId → 最后一次见到 HELD 的 epoch ms）；daemon 生命周期内累积。 */
const lastHeldAt = new Map<string, number>();

/**
 * codex 存活图：目录里全部 thread 锁 → 一枪探针 → 合成宽限三态。
 * HELD → true（刷新锚点）；失去 HELD → 宽限期内不输出（当未知）、过窗 false；
 * 从没见过的 FREE 锁用 mtime 当锚点（重启后崩溃残留立即可判）。
 * 目录 ENOENT = 可靠空图（没装/没跑过，查无锁兜底照常）；readdir 其他失败或
 * 探针回 null → `readable:false` 空图（整拍不判）。`probeOverride` 供测试注假探针。
 */
export async function codexLivenessById(
  home?: string,
  now: number = Date.now(),
  probeOverride?: LockProbe,
): Promise<LivenessMap> {
  const dir = codexThreadLockDir(home);
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return new LivenessMap();
    return new LivenessMap([], false);
  }
  const locks = names.filter((n) => THREAD_LOCK_NAME.test(n));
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
    if (now - anchor >= CODEX_LOCK_GRACE_MS) map.set(id, false);
  }
  return map;
}

/**
 * codex 的存活面：锁探针异步批量（spawn 一枪）+ 宽限窗状态在本模块——
 * 消费方要同步 map，由装配层缓存（server 的判活装配按 15s 一拍刷新）。
 */
export const CODEX_LIVENESS: LivenessSurface = {
  harness: 'codex',
  alive(ids) {
    return codexLivenessById().then((map) => {
      if (map.readable === false) return map;
      if (!ids) return map;
      const out = new LivenessMap();
      for (const id of ids) {
        const v = map.get(id);
        if (v !== undefined) out.set(id, v);
      }
      return out;
    });
  },
};
