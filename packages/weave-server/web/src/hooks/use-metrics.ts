import { useRef, useSyncExternalStore } from 'react';
import { subscribeHook } from '@/lib/sse';

/**
 * 资源快照（§13.3）的唯一前端入口：daemon / Runtime Host / 各 Agent 实例的
 * CPU、内存、吞吐全来自同一条 SSE `metrics.snapshot` 帧——全局仪表盘、项目卡、
 * 会话卡各自切视图，数据源只有一个，不存在第二份接口各说各话。
 */

export interface MetricsAgentSample {
  instanceId: string;
  projectId: number;
  harnessSessionId?: string;
  harness: string;
  cpuPercent?: number;
  memRssBytes?: number;
  outputBytesPerSec?: number;
  /** 该进程的磁盘 IO 速率（读+写字节/秒，与 CPU 同拍差分）；缺席 = 本拍没采到。 */
  diskBytesPerSec?: number;
}

export interface SystemSample {
  cpuPercent: number;
  memTotalBytes: number;
  memUsedBytes: number;
  disks: Array<{ mount: string; totalBytes: number; usedBytes: number }>;
  /** 机器整体磁盘繁忙度 %（性能占用，非空间）；采不到缺席。 */
  diskActivePercent?: number;
  /** 机器整体磁盘吞吐（读+写字节/秒）；采不到缺席。 */
  diskBytesPerSec?: number;
}

export interface SystemHistoryPoint {
  at: string;
  cpuPercent: number;
  memUsedBytes: number;
  memTotalBytes: number;
  diskUsedBytes: number;
  diskTotalBytes: number;
  /** 磁盘吞吐（读+写字节/秒）；旧点缺席。 */
  diskBytesPerSec?: number;
}

export interface MetricsSnapshot {
  daemon: { cpuPercent: number; memRssBytes: number };
  host: { cpuPercent: number; memRssBytes: number } | null;
  /** Host 上活实例数（resource.updated 自报清单带 osPid 的条目）；Host 离线 = 0。 */
  hostRunningInstances: number;
  agents: MetricsAgentSample[];
  history: Array<{ at: string; daemonCpuPercent: number; hostCpuPercent?: number }>;
  /** 全局系统读数（整机 CPU/内存/磁盘）；采不到 = null。 */
  system: SystemSample | null;
  /** 系统时序环形（10s 一格，最长 24h）。 */
  systemHistory: SystemHistoryPoint[];
}

let latest: MetricsSnapshot | null = null;
const listeners = new Set<() => void>();
let wired = false;

/** 系统时序累计账：增量帧只带新点，24h 全量只在首连/刷新帧——按 at 合并保留 24h。 */
const SYSTEM_KEEP_MS = 24 * 3_600_000;
let systemHistory: SystemHistoryPoint[] = [];

export function mergeSystemHistory(
  prev: readonly SystemHistoryPoint[],
  incoming: readonly SystemHistoryPoint[],
  now = Date.now(),
): SystemHistoryPoint[] {
  const cutoff = now - SYSTEM_KEEP_MS;
  const kept = prev.filter((p) => Date.parse(`${p.at}Z`) >= cutoff);
  if (incoming.length === 0) return kept.length === prev.length ? (prev as SystemHistoryPoint[]) : kept;
  const inc = [...incoming].sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0));
  let ordered = true;
  for (let i = 1; i < kept.length; i += 1) {
    if (kept[i]!.at < kept[i - 1]!.at) {
      ordered = false;
      break;
    }
  }
  if (!ordered) {
    const byAt = new Map<string, SystemHistoryPoint>();
    for (const p of kept) byAt.set(p.at, p);
    for (const p of inc) byAt.set(p.at, p);
    return [...byAt.values()].sort((a, b) => (a.at < b.at ? -1 : 1));
  }
  const out: SystemHistoryPoint[] = [];
  let i = 0;
  let j = 0;
  while (i < kept.length || j < inc.length) {
    let p: SystemHistoryPoint;
    if (j >= inc.length || (i < kept.length && kept[i]!.at < inc[j]!.at)) p = kept[i++]!;
    else if (i >= kept.length || inc[j]!.at < kept[i]!.at) p = inc[j++]!;
    else {
      p = inc[j++]!;
      i += 1;
    }
    const tail = out[out.length - 1];
    if (tail && tail.at === p.at) out[out.length - 1] = p;
    else out.push(p);
  }
  return out;
}

function ensureWired(): void {
  if (wired) return;
  wired = true;
  subscribeHook((frame) => {
    if (frame.kind !== 'metrics.snapshot') return;
    const snap = (frame as unknown as { snapshot: MetricsSnapshot }).snapshot;
    systemHistory = mergeSystemHistory(systemHistory, snap.systemHistory);
    latest = { ...snap, systemHistory };
    for (const l of listeners) l();
  }, ['metrics.']);
}

const subscribeMetrics = (cb: () => void): (() => void) => {
  listeners.add(cb);
  return () => {
    listeners.delete(cb);
  };
};

export function useMetrics(): MetricsSnapshot | null {
  ensureWired();
  return useSyncExternalStore(subscribeMetrics, () => latest);
}

/** 按选择器订阅 metrics：选出的值语义相等时复用上一份引用——未变化的小组件
 *  （会话卡资源芯片、项目卡资源徽标）不跟随每 10s 快照重渲染。 */
export function useMetricsSelector<T>(
  select: (m: MetricsSnapshot | null) => T,
  equal: (a: T, b: T) => boolean,
): T {
  ensureWired();
  const cache = useRef<{ snap: MetricsSnapshot | null | undefined; value: T } | null>(null);
  return useSyncExternalStore(subscribeMetrics, () => {
    const snap = latest;
    const cur = cache.current;
    if (cur && cur.snap === snap) return cur.value;
    const next = select(snap);
    if (cur && equal(cur.value, next)) {
      cache.current = { snap, value: cur.value };
      return cur.value;
    }
    cache.current = { snap, value: next };
    return next;
  });
}

export function useAgentMetrics(sessionId: string): MetricsAgentSample | undefined {
  return useMetricsSelector(
    (m) => m?.agents.find((a) => a.harnessSessionId === sessionId),
    (a, b) =>
      a === b ||
      (!!a &&
        !!b &&
        a.instanceId === b.instanceId &&
        a.cpuPercent === b.cpuPercent &&
        a.memRssBytes === b.memRssBytes &&
        a.diskBytesPerSec === b.diskBytesPerSec &&
        a.outputBytesPerSec === b.outputBytesPerSec),
  );
}

export interface ProjectMetricsSummary {
  active: boolean;
  cpu: number | null;
  mem: number | null;
  io: number | null;
}

export function useProjectMetrics(projectId: number): ProjectMetricsSummary {
  const empty: ProjectMetricsSummary = { active: false, cpu: null, mem: null, io: null };
  return useMetricsSelector(
    (m) => {
      const agents = m?.agents.filter((a) => a.projectId === projectId) ?? [];
      if (agents.length === 0) return empty;
      const active = agents.length > 0;
      const cpu = agents.some((a) => a.cpuPercent !== undefined)
        ? Math.round(agents.reduce((s, a) => s + (a.cpuPercent ?? 0), 0) * 10) / 10
        : null;
      const anyMem = agents.some((a) => a.memRssBytes !== undefined);
      const mem = anyMem ? agents.reduce((s, a) => s + (a.memRssBytes ?? 0), 0) : null;
      const anyIo = agents.some((a) => a.diskBytesPerSec !== undefined);
      const io = anyIo ? Math.round(agents.reduce((s, a) => s + (a.diskBytesPerSec ?? 0), 0)) : null;
      return { active, cpu, mem, io };
    },
    (a, b) => a.active === b.active && a.cpu === b.cpu && a.mem === b.mem && a.io === b.io,
  );
}
