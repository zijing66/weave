import { createRuntimeRegistry, LivenessMap, type LivenessSurface } from '@weavecode/harness';

/**
 * 判活装配：经 HarnessRegistry 的 liveness 槽枚举合并（新增带 liveness 槽的
 * harness 自动吸收）。探测零 spawn 的面（`aliveSync`，claude = 注册表现算）
 * 逐拍取新鲜值；探测有开销的面（codex 锁探针 spawn ~0.7s/轮）后台按 15s 一拍
 * 刷缓存、消费方读上次快照——判活消费点（队列落定/terminated 补射/诊断）都在
 * 事件路径上，等不起 spawn。
 */

const registry = createRuntimeRegistry();

/** 声明了 liveness 槽的 (harness, 面) 列表（注册顺序）——合并点据本表枚举。 */
function livenessSurfaces(): Array<{ harness: string; surface: LivenessSurface }> {
  return registry
    .all()
    .filter((d) => d.liveness !== undefined)
    .map((d) => ({ harness: d.id, surface: d.liveness! }));
}

/** 异步探测面的缓存：面 id → 上次快照（带 readable 位）。 */
const asyncCaches = new Map<string, Map<string, boolean> & { readable?: boolean }>();

/** 活 headless 实例账的会话 id 来源（装配入口登记）；合并图里这些会话恒判活。 */
let liveInstanceSource: (() => Iterable<string>) | null = null;

/**
 * 登记「活 headless 实例的会话 id」来源（supervisor 的 started/exited 权威账）。
 * 合并图里这些会话恒判活：codex 锁探针缓存 15s 一拍，新 resume 的旧会话在锁
 * 进缓存前查无登记，不并账会被「查无登记 → 判死」兜底误判（已终止/判死落定/
 * 拓扑清 pane 全中）。
 */
export function setLiveInstanceSource(fn: (() => Iterable<string>) | null): void {
  liveInstanceSource = fn;
}

async function refreshAsyncCache(surface: LivenessSurface): Promise<void> {
  try {
    asyncCaches.set(surface.harness, await surface.alive());
  } catch {
    /* 保持旧值 */
  }
}

let refreshTimer: NodeJS.Timeout | null = null;
let primed = false;

/** 异步探测面的周期刷新（与 livenessRefresher 的 15s 同拍；unref 不吊住退出）。 */
function ensureRefreshLoop(): void {
  if (refreshTimer) return;
  // 首拍先拉一次（否则合并图要等 15s 后才有异步面的数据）——挂在首次
  // combinedLivenessOf() 上而非模块加载期：import 本模块不该起锁探针 spawn
  // （测试 import 链大面积带到这里，S3″ 盲评指认）。
  if (!primed) {
    primed = true;
    for (const { surface } of livenessSurfaces()) {
      if (!surface.aliveSync) void refreshAsyncCache(surface);
    }
  }
  refreshTimer = setInterval(() => {
    for (const { surface } of livenessSurfaces()) {
      if (surface.aliveSync) continue;
      void refreshAsyncCache(surface);
    }
  }, CODEX_REFRESH_MS);
  refreshTimer.unref();
}

const CODEX_REFRESH_MS = 15_000;

/**
 * 全 harness 合并存活图：同步面现算 + 异步面缓存 + 活 headless 实例账。各面
 * 只输出判得动的条目，「查不到」当未知——消费方 `pidAliveOf` 的三态合成不受
 * 影响。可读位按 harness 并账（某面读挂/探针失败/首拍未预热 → 该 harness 的
 * 查无登记兜底整拍降级未知；其余 harness 不受牵连）。
 */
export function combinedLivenessOf(): LivenessMap {
  ensureRefreshLoop();
  const map = new Map<string, boolean>();
  const unreadable = new Set<string>();
  for (const { harness, surface } of livenessSurfaces()) {
    if (surface.aliveSync) {
      const snapshot = surface.aliveSync();
      if ((snapshot as LivenessMap).readable === false) unreadable.add(harness);
      for (const [id, v] of snapshot) map.set(id, v);
    } else {
      const snapshot = asyncCaches.get(harness);
      // 首拍未预热（缓存缺）= 这一拍判不动，按不可读降级
      if (!snapshot || snapshot.readable === false) unreadable.add(harness);
      for (const [id, v] of snapshot ?? []) map.set(id, v);
    }
  }
  for (const id of liveInstanceSource?.() ?? []) map.set(id, true);
  return new LivenessMap([...map], true, unreadable);
}

/** 指定 harness 的异步存活面立即刷新后再合成（送信前判活用：异步快照可能旧）。 */
export async function refreshCombinedLivenessFor(harnesses: Iterable<string>): Promise<LivenessMap> {
  const want = new Set(harnesses);
  await Promise.all(
    livenessSurfaces()
      .filter(({ harness, surface }) => want.has(harness) && !surface.aliveSync)
      .map(({ surface }) => refreshAsyncCache(surface)),
  );
  return combinedLivenessOf();
}

/**
 * 全 harness 的「同会话活实例清单」合并（只答声明了 instances 探测的面）。
 * 用途 = 双开检测与 open-terminal 防双开闸——同一会话被 Web 终端 PTY 与外部
 * 终端 `--resume` 同时打开时，两份进程写同一份转录。
 */
export function combinedInstancesOf(): Map<string, number[]> {
  const map = new Map<string, number[]>();
  for (const { surface } of livenessSurfaces()) {
    if (!surface.instances) continue;
    for (const [id, pids] of surface.instances()) {
      const prev = map.get(id);
      map.set(id, prev ? [...prev, ...pids] : pids);
    }
  }
  return map;
}

/** 「会话 → 活进程 pid 清单 + 归属 harness」合并（只答声明了 instances 探测的面）。 */
export function combinedInstancesWithHarness(): Array<{
  sessionId: string;
  pids: number[];
  harness: string;
}> {
  const out: Array<{ sessionId: string; pids: number[]; harness: string }> = [];
  for (const { harness, surface } of livenessSurfaces()) {
    if (!surface.instances) continue;
    for (const [sessionId, pids] of surface.instances()) {
      if (pids.length === 0) continue;
      out.push({ sessionId, pids, harness });
    }
  }
  return out;
}

/** 测试用：清缓存与刷新循环状态（primed 一并复位，重启后首拍语义复原）。 */
export function resetCombinedLivenessForTest(): void {
  if (refreshTimer) {
    clearInterval(refreshTimer);
    refreshTimer = null;
  }
  primed = false;
  asyncCaches.clear();
  liveInstanceSource = null;
}
