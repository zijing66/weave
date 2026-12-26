import fs from 'node:fs';
import path from 'node:path';
import { dataRoots } from '../db/paths.js';
import type { HookEventBus } from '../hooks/bus.js';
import type { AgentInstanceRepository } from '../repositories/agent-instances.js';
import type { ResourceReportPayload } from '../runtime/protocol.js';
import type { RuntimeSupervisor } from '../runtime/supervisor.js';
import {
  readSystemSi,
  round1,
  type SystemHistoryPoint,
  type SystemReading,
  type SystemSample,
} from './metrics-system.js';
import {
  readProcessTree,
  resolveAgentReading,
  type PidReading,
  type ProcessTreeReading,
} from './metrics-process-tree.js';

export type { SystemSample, SystemHistoryPoint, SystemReading } from './metrics-system.js';
export type { ProcessTreeReading } from './metrics-process-tree.js';

/**
 * 资源监控采样器（agent-runtime-terminal-design.md §13.3）：
 * - daemon 自身：process API 差分（零开销，10s 一拍）；
 * - Runtime Host：`resource.updated` IPC 事件自报（Host 进程内同款零开销采样）；
 * - Agent（TUI 宿主）进程：60s 一枪批量查 pid（Windows = PowerShell Get-Process，
 *   POSIX = /proc 零开销）——只在有人看（SSE 有订阅者）时才打，没人看不起子进程；
 * - 帧走既有 hookBus 域（`metrics.snapshot`），与 dashboard.* 同一 SSE 通道。
 *
 * 不做的（如实缺席，不摆空壳）：WS 延迟 / 渲染耗时 / Journal 写入延迟
 * （Journal 本身未实现）。
 */

/** 零开销采样周期（daemon 自身 + Host 自报同拍）。 */
const SAMPLE_MS = 10_000;
/** Agent 进程采集周期（用户裁决 60s 粒度；Windows 每枪 ~0.5–1s）。 */
const AGENT_SAMPLE_MS = 60_000;
/** Host 自报过期窗：超窗没有新报告 → 视为失联，快照里如实置 null。 */
const HOST_STALE_MS = 30_000;
/** 历史环形：1 分钟一格 × 60 格 = 1 小时（首连下发，刷新不丢图）。 */
const HISTORY_MS = 60_000;
const HISTORY_MAX = 60;
/** 系统时序环形：10s 一格（与 SAMPLE_MS 同拍），窗口 1–24h 由快照读方裁剪。 */
const SYSTEM_SAMPLE_MS = 10_000;
const SYSTEM_MAX = 24 * 360; // 8640 点 ≈ 350KB
/** 系统历史落盘种子（daemon 重启续 24h 帐；cache 可弃）。 */
const SYSTEM_PERSIST_MS = 60_000;

export interface MetricsAgentSample {
  instanceId: string;
  /** 归属项目：全局仪表盘与项目/会话卡共用同一帧，前端按它切自己的视图。 */
  projectId: number;
  osPid?: number;
  harnessSessionId?: string;
  harness: string;
  /** 缺席 = 本拍没采到（Windows 首拍没有差分基线 / 进程已退 / 没人在看）。 */
  cpuPercent?: number;
  memRssBytes?: number;
  /** 最近一拍的 PTY 输出吞吐（字节/秒，Host resource.updated 差分）。 */
  outputBytesPerSec?: number;
  /** 该进程的磁盘 IO 速率（读+写字节/秒，与 CPU 同拍差分）；缺席 = 本拍没采到。 */
  diskBytesPerSec?: number;
}

export interface MetricsHistoryPoint {
  at: string;
  daemonCpuPercent: number;
  daemonMemRssBytes: number;
  hostCpuPercent?: number;
  hostMemRssBytes?: number;
}

export interface MetricsSnapshot {
  daemon: { cpuPercent: number; memRssBytes: number };
  host: { cpuPercent: number; memRssBytes: number; at: number } | null;
  /** Host 上活实例数（resource.updated 自报清单带 osPid 的条目）；Host 离线 = 0。 */
  hostRunningInstances: number;
  agents: MetricsAgentSample[];
  history: MetricsHistoryPoint[];
  /** 全局系统读数（整机 CPU/内存/磁盘）；采不到 = null（macOS 暂缺席）。 */
  system: SystemSample | null;
  /** 系统时序环形（10s 一格，最长 24h；按窗口裁剪由读方做）。
   *  增量拍（非首连）只带近 1h——全量 24h 史 ≈1MB，每 10s 两枪重发一遍是
   *  2026-11-23 OOM 的放大器（SSE 环形账与停滞客户端按帧全量积字节）。 */
  systemHistory: SystemHistoryPoint[];
}

export interface MetricsSamplerDeps {
  bus: Pick<HookEventBus, 'emit'>;
  supervisor: Pick<RuntimeSupervisor, 'onEvent'>;
  instances: Pick<AgentInstanceRepository, 'listHeadless'>;
  /** 外部终端会话的活进程清单（liveness instances 面：claude 注册表 / codex 锁）。
   *  headless 实例行之外唯一有真 pid 的来源——资源采样按它把跑在外部终端里的
   *  会话也并进 agents 帧（同一份采样链，前端芯片按 harnessSessionId 认）。 */
  externalSessions?: () => Array<{
    sessionId: string;
    pids: number[];
    harness: string;
    projectId: number | null;
  }>;
  /** 有人看才采 Agent 进程（Windows 一枪要起 PowerShell 子进程）。 */
  shouldSampleAgents?: () => boolean;
  /** 平台注入（测试）；缺省 = 真平台。 */
  platform?: NodeJS.Platform;
  /** PowerShell 可执行名（测试注入）。 */
  powershell?: string;
  /** 进程树读数（测试注入）。 */
  processTree?: () => Promise<Map<number, ProcessTreeReading>>;
  /** 系统读数（测试注入；缺省 = 按平台真读）。 */
  systemReader?: () => Promise<SystemReading>;
  /** 系统历史落盘目录（测试注入；缺省 = `<cache>/`）。 */
  systemCacheDir?: string;
}

export class MetricsSampler {
  private readonly timers: NodeJS.Timeout[] = [];
  private history: MetricsHistoryPoint[] = [];
  private lastHistoryAt = 0;
  private daemonCpuPercent = 0;
  private daemonMemRssBytes = 0;
  private lastDaemonCpu = process.cpuUsage();
  private lastDaemonAt = Date.now();
  private hostReport: ResourceReportPayload | null = null;
  private hostSeenAt = 0;
  /** 上拍 Agent 进程读数（CPU% 差分基线 + 上拍产出值，整枪失败时沿用）。 */
  private prevPidReadings = new Map<
    number,
    { reading: PidReading; processKey: string; at: number; cpuPercent?: number; diskBytesPerSec?: number }
  >();
  /** 上拍实例吞吐（累计字节 → 速率）。 */
  private prevOutputBytes = new Map<string, { bytes: number; at: number }>();
  private agentSamples = new Map<string, MetricsAgentSample>();
  private systemSample: SystemSample | null = null;
  private systemHistory: SystemHistoryPoint[] = [];
  private systemDirty = false;
  private lastSystemPersistAt = 0;
  private lastSentSystemAt = '';
  /** 整机 CPU 差分基线（/proc/stat 累计 jiffies / Windows 一次读两拍）。 */
  private prevSystemCpu: { idle: number; total: number } | null = null;
  private readonly platform: NodeJS.Platform;
  private readonly powershell: string;
  private readonly shouldSampleAgents: () => boolean;

  constructor(private readonly deps: MetricsSamplerDeps) {
    this.platform = deps.platform ?? process.platform;
    this.powershell = deps.powershell ?? 'powershell.exe';
    this.shouldSampleAgents = deps.shouldSampleAgents ?? (() => true);
    deps.supervisor.onEvent((frame) => {
      if (frame.type !== 'resource.updated') return;
      const report = (frame as { payload?: ResourceReportPayload }).payload;
      if (!report) return;
      this.hostReport = report;
      this.hostSeenAt = Date.now();
    });
  }

  start(): void {
    this.timers.push(setInterval(() => this.sampleDaemon(), SAMPLE_MS));
    this.timers.push(setInterval(() => this.sampleAgents(), AGENT_SAMPLE_MS));
    this.timers.push(
      setInterval(() => {
        if (this.history.length > 0 || this.lastHistoryAt === 0) this.pushHistoryPoint();
      }, HISTORY_MS),
    );
    this.timers.push(setInterval(() => void this.sampleSystem(), SYSTEM_SAMPLE_MS));
    this.timers.push(
      setInterval(() => {
        if (this.systemDirty && Date.now() - this.lastSystemPersistAt >= SYSTEM_PERSIST_MS) {
          this.persistSystemHistory();
        }
      }, 5_000),
    );
    for (const t of this.timers) t.unref();
    this.loadSystemHistory();
    this.sampleDaemon();
  }

  stop(): void {
    for (const t of this.timers) clearInterval(t);
    this.timers.length = 0;
  }

  /** 首连（SseHub onAttach）与手动刷新共用：全量快照一帧（systemHistory 带 24h 全量）。 */
  attach(): void {
    const snap = this.snapshot();
    this.lastSentSystemAt = snap.systemHistory[snap.systemHistory.length - 1]?.at ?? '';
    this.deps.bus.emit({ kind: 'metrics.snapshot', at: new Date().toISOString(), snapshot: snap });
  }

  /** 增量拍：只由 sampleDaemon 发（system/agents 异步采完随下一拍带走，不另发一帧）；
   *  systemHistory 只带上次发送之后的新点——首连 attach 给全量，断流靠 SseHub 重放/gap 刷新。 */
  private emitIncremental(): void {
    const snap = this.snapshot();
    const fresh = snap.systemHistory.filter((p) => p.at > this.lastSentSystemAt);
    if (fresh.length > 0) {
      this.lastSentSystemAt = fresh[fresh.length - 1]!.at;
      snap.systemHistory = fresh;
    } else {
      snap.systemHistory = [];
    }
    this.deps.bus.emit({ kind: 'metrics.snapshot', at: new Date().toISOString(), snapshot: snap });
  }

  snapshot(): MetricsSnapshot {
    const stale = !this.hostReport || Date.now() - this.hostSeenAt > HOST_STALE_MS;
    return {
      daemon: { cpuPercent: this.daemonCpuPercent, memRssBytes: this.daemonMemRssBytes },
      host: stale || !this.hostReport
        ? null
        : { cpuPercent: this.hostReport.hostCpuPercent, memRssBytes: this.hostReport.hostMemRssBytes, at: this.hostSeenAt },
      hostRunningInstances:
        !stale && this.hostReport ? this.hostReport.instances.filter((i) => i.osPid !== undefined).length : 0,
      agents: [...this.agentSamples.values()],
      history: this.history,
      system: this.systemSample,
      systemHistory: this.systemHistory,
    };
  }

  private sampleDaemon(): void {
    const now = Date.now();
    const usage = process.cpuUsage(this.lastDaemonCpu);
    this.lastDaemonCpu = process.cpuUsage();
    const elapsed = (now - this.lastDaemonAt) / 1000;
    this.lastDaemonAt = now;
    if (elapsed > 0) this.daemonCpuPercent = ((usage.user + usage.system) / 1e6 / elapsed) * 100;
    this.daemonMemRssBytes = process.memoryUsage().rss;
    this.pushHistoryPoint();
    this.emitIncremental();
  }

  private pushHistoryPoint(): void {
    const now = Date.now();
    if (now - this.lastHistoryAt < HISTORY_MS) return;
    this.lastHistoryAt = now;
    const host = this.snapshot().host;
    this.history.push({
      at: new Date(now).toISOString().slice(0, 19),
      daemonCpuPercent: round1(this.daemonCpuPercent),
      daemonMemRssBytes: this.daemonMemRssBytes,
      ...(host ? { hostCpuPercent: round1(host.cpuPercent), hostMemRssBytes: host.memRssBytes } : {}),
    });
    if (this.history.length > HISTORY_MAX) this.history.shift();
  }

  /** 全局系统采样：整机 CPU（差分）+ 内存 + 各逻辑盘。失败静默缺席（不拖慢请求路径）。 */
  private async sampleSystem(): Promise<void> {
    try {
      const s = this.deps.systemReader
        ? await this.deps.systemReader()
        : await readSystemSi();
      let cpuPercent = s.cpuPercent;
      // Windows 一枪拿不出差分（Typeperf 要等 1s）：用两次采样间的 PercentProcessorTime
      // 由 PowerShell 自身差分；Linux /proc/stat 由 prevSystemCpu 差分。
      if (this.prevSystemCpu && s.cpuTotal > 0 && s.cpuIdle >= 0) {
        const totalDelta = s.cpuTotal - this.prevSystemCpu.total;
        const idleDelta = s.cpuIdle - this.prevSystemCpu.idle;
        if (totalDelta > 0 && idleDelta >= 0) cpuPercent = round1((1 - idleDelta / totalDelta) * 100);
      }
      this.prevSystemCpu = { idle: s.cpuIdle, total: s.cpuTotal };
      this.systemSample = {
        cpuPercent,
        memTotalBytes: s.memTotalBytes,
        memUsedBytes: s.memUsedBytes,
        disks: s.disks,
        diskActivePercent: s.diskActivePercent,
        diskBytesPerSec: s.diskBytesPerSec,
      };
      const diskUsed = s.disks.reduce((sum, d) => sum + d.usedBytes, 0);
      const diskTotal = s.disks.reduce((sum, d) => sum + d.totalBytes, 0);
      this.systemHistory.push({
        at: new Date().toISOString().slice(0, 19),
        cpuPercent,
        memUsedBytes: s.memUsedBytes,
        memTotalBytes: s.memTotalBytes,
        diskUsedBytes: diskUsed,
        diskTotalBytes: diskTotal,
        ...(s.diskBytesPerSec !== undefined ? { diskBytesPerSec: s.diskBytesPerSec } : {}),
      });
      if (this.systemHistory.length > SYSTEM_MAX) this.systemHistory.shift();
      this.systemDirty = true;
    } catch {
      /* 本枪失败：缺席而非 0 */
    }
  }

  /** 系统历史落盘种子（cache 可弃；重启后 loadSystemHistory 接手，过窗裁掉）。 */
  private persistSystemHistory(): void {
    this.lastSystemPersistAt = Date.now();
    this.systemDirty = false;
    try {
      const cacheDir = this.deps.systemCacheDir ?? dataRoots().cache;
      fs.mkdirSync(cacheDir, { recursive: true });
      fs.writeFileSync(
        path.join(cacheDir, 'metrics-history.json'),
        JSON.stringify({ savedAt: Date.now(), points: this.systemHistory }),
      );
    } catch {
      /* 写不进去就算了：内存账还在 */
    }
  }

  private loadSystemHistory(): void {
    try {
      const cacheDir = this.deps.systemCacheDir ?? dataRoots().cache;
      const raw = fs.readFileSync(path.join(cacheDir, 'metrics-history.json'), 'utf8');
      const parsed = JSON.parse(raw) as { savedAt?: number; points?: SystemHistoryPoint[] };
      if (typeof parsed.savedAt !== 'number' || Date.now() - parsed.savedAt > 24 * 3_600_000 || !Array.isArray(parsed.points)) return;
      const oldest = Date.now() - 24 * 3_600_000;
      this.systemHistory = parsed.points.filter((p) => Date.parse(`${p.at}Z`) > oldest);
    } catch {
      /* 无种子 / 坏档：从零开始 */
    }
  }

  private async sampleAgents(): Promise<void> {
    const rows = this.deps.instances
      .listHeadless()
      .filter((r) => r.status === 'running' || r.status === 'starting');
    const byPid = new Map<number, { id: string; projectId: number; sessionId?: string; harness: string }>();
    for (const r of rows) if (r.osPid) byPid.set(r.osPid, { id: r.id, projectId: r.projectId, ...(r.harnessSessionId ? { sessionId: r.harnessSessionId } : {}), harness: r.harness });
    // 外部终端会话（无 headless 实例行）：liveness instances 面给的活 pid 并进同
    // 一份采样账；instanceId 合成 `ext:<sessionId>`（无实例行可指）。headless 行
    // 已绑同会话的跳过——同一逻辑会话两个 pid 不等（spawn 侧 os_pid ≠ 宿主注册
    // 表 pid），按 pid 去重挡不住，不跳就是一卡双算（2026-12-12 实测 49 vs 真实 26）。
    const boundSessions = new Set(rows.filter((r) => r.harnessSessionId).map((r) => r.harnessSessionId!));
    for (const ext of this.deps.externalSessions?.() ?? []) {
      if (boundSessions.has(ext.sessionId)) continue;
      for (const pid of ext.pids) {
        if (!byPid.has(pid)) {
          byPid.set(pid, { id: `ext:${ext.sessionId}`, projectId: ext.projectId ?? 0, sessionId: ext.sessionId, harness: ext.harness });
        }
      }
    }
    const now = Date.now();

    // 吞吐速率（Host 自报差分，10s 粒度内的最近一拍）
    const throughput = new Map<string, number>();
    if (this.hostReport) {
      for (const inst of this.hostReport.instances) {
        const prev = this.prevOutputBytes.get(inst.instanceId);
        if (prev && now > prev.at) {
          throughput.set(inst.instanceId, (inst.outputBytes - prev.bytes) / ((now - prev.at) / 1000));
        }
        this.prevOutputBytes.set(inst.instanceId, { bytes: inst.outputBytes, at: now });
      }
    }

    const samples: MetricsAgentSample[] = [];
    for (const r of rows) {
      samples.push({
        instanceId: r.id,
        projectId: r.projectId,
        ...(r.osPid ? { osPid: r.osPid } : {}),
        ...(r.harnessSessionId ? { harnessSessionId: r.harnessSessionId } : {}),
        harness: r.harness,
        ...(throughput.has(r.id) ? { outputBytesPerSec: round1(throughput.get(r.id)!) } : {}),
      });
    }
    // 外部会话条目（headless 条目之外，按合成 id 去重）。
    const seen = new Set(samples.map((s) => s.instanceId));
    for (const target of byPid.values()) {
      if (seen.has(target.id)) continue;
      seen.add(target.id);
      samples.push({
        instanceId: target.id,
        projectId: target.projectId,
        ...(target.sessionId ? { harnessSessionId: target.sessionId } : {}),
        harness: target.harness,
      });
    }

    const pids = [...byPid.keys()];
    if (pids.length > 0 && this.shouldSampleAgents()) {
      let tree: Map<number, ProcessTreeReading>;
      try {
        tree = await readProcessTree({
          platform: this.platform,
          powershell: this.powershell,
          processTree: this.deps.processTree,
        });
      } catch {
        // 整枪失败（PowerShell 超时等）≠ 实例消失：沿用上一拍读数，项目/会话卡
        // 不闪成「只剩两枚 —」（2026-11-23 实测）。实例行本身仍如实重建。
        for (const [pid, row] of byPid) {
          const last = this.prevPidReadings.get(pid);
          const sample = samples.find((s) => s.instanceId === row.id);
          if (last && sample) {
            sample.memRssBytes = last.reading.memRssBytes;
            sample.cpuPercent = last.cpuPercent;
            sample.diskBytesPerSec = last.diskBytesPerSec;
          }
        }
        this.agentSamples = new Map(samples.map((s) => [s.instanceId, s]));
        return;
      }
      const prev = this.prevPidReadings;
      for (const [pid, row] of byPid) {
        // PTY 根（如 cmd.exe /c）只是包装壳——只沿「壳 + 唯一直接子进程」链下钻到真宿主；
        // 差分基线带 processKey（启动身份），换进程/PID 复用时作废重建，绝不拿旧累计 CPU 做差。
        const cur = resolveAgentReading(pid, tree);
        if (!cur) continue; // 进程已退 / 本枪失败：缺席而非 0
        const sample = samples.find((s) => s.instanceId === row.id);
        if (sample) sample.memRssBytes = cur.memRssBytes;
        const last = prev.get(pid);
        if (last && last.processKey === cur.processKey && now > last.at && sample) {
          const cpuDelta = cur.cpuSeconds - last.reading.cpuSeconds;
          if (cpuDelta >= 0) sample.cpuPercent = round1((cpuDelta / ((now - last.at) / 1000)) * 100);
          // 每进程磁盘 IO 速率（读+写字节/秒）：同拍差分，累计倒退（IO 计数清零的容器等）缺席
          if (cur.diskBytes !== undefined && last.reading.diskBytes !== undefined) {
            const ioDelta = cur.diskBytes - last.reading.diskBytes;
            if (ioDelta >= 0) sample.diskBytesPerSec = Math.round(ioDelta / ((now - last.at) / 1000));
          }
        }
        prev.set(pid, {
          reading: cur,
          processKey: cur.processKey,
          at: now,
          ...(sample?.cpuPercent !== undefined ? { cpuPercent: sample.cpuPercent } : {}),
          ...(sample?.diskBytesPerSec !== undefined ? { diskBytesPerSec: sample.diskBytesPerSec } : {}),
        });
      }
    }

    this.agentSamples = new Map(samples.map((s) => [s.instanceId, s]));
  }
}
