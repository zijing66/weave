import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { MetricsSampler, type MetricsSnapshot, type ProcessTreeReading, type SystemReading } from '../metrics-sampler.js';
import type { ResourceReportPayload } from '../../runtime/protocol.js';
import type { HookBusMessage } from '../../hooks/bus.js';

/** 系统历史落盘的隔离目录（每个 sampler 一份；测试不碰真 cache，也不互相吃种子）。 */
function newSystemCache(): string {
  return mkdtempSync(join(tmpdir(), 'weave-metrics-test-'));
}

/** 系统读数桩（零进程开销；测试按需改字段）。 */
function stubSystemReading(over: Partial<SystemReading> = {}): SystemReading {
  return {
    cpuPercent: 12.5,
    cpuIdle: 700,
    cpuTotal: 1000,
    memTotalBytes: 16 * 1024 ** 3,
    memUsedBytes: 8 * 1024 ** 3,
    disks: [{ mount: 'C:', totalBytes: 512 * 1024 ** 3, usedBytes: 256 * 1024 ** 3 }],
    diskActivePercent: 7.5,
    diskBytesPerSec: 1024 * 1024,
    ...over,
  };
}

/** supervisor 桩：记录订阅者，测试里手动喂 Host 帧。 */
function stubSupervisor() {
  const handlers: Array<(f: { type: string; payload?: unknown }) => void> = [];
  return {
    onEvent: (cb: (f: { type: string; payload?: unknown }) => void) => {
      handlers.push(cb);
      return () => {};
    },
    emit: (frame: { type: string; payload?: unknown }) => {
      for (const h of handlers) h(frame);
    },
  };
}

function report(over: Partial<ResourceReportPayload> = {}): ResourceReportPayload {
  return {
    hostId: 'h1',
    hostCpuPercent: 3.2,
    hostMemRssBytes: 64 * 1024 * 1024,
    instances: [],
    at: Date.now(),
    ...over,
  };
}

describe('MetricsSampler', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('daemon 自身采样进快照、帧走 metrics.snapshot', () => {
    const sup = stubSupervisor();
    const frames: HookBusMessage[] = [];
    const sampler = new MetricsSampler({
      bus: { emit: (m) => frames.push(m) },
      supervisor: sup,
      instances: { listHeadless: () => [] },
    systemReader: () => Promise.resolve(stubSystemReading()),
    systemCacheDir: newSystemCache(),
    });
    sampler.start();
    const snap = frames.find((f) => f.kind === 'metrics.snapshot') as {
      snapshot: MetricsSnapshot;
    };
    expect(snap).toBeDefined();
    expect(snap.snapshot.daemon.cpuPercent).toBeGreaterThanOrEqual(0);
    expect(snap.snapshot.daemon.memRssBytes).toBeGreaterThan(0);
    expect(snap.snapshot.host).toBeNull(); // 还没有 Host 自报
    expect(snap.snapshot.agents).toEqual([]);
    sampler.stop();
  });

  it('Host resource.updated 帧 → 快照；过期窗后回 null', () => {
    const sup = stubSupervisor();
    const sampler = new MetricsSampler({
      bus: { emit: () => {} },
      supervisor: sup,
      instances: { listHeadless: () => [] },
    systemReader: () => Promise.resolve(stubSystemReading()),
    systemCacheDir: newSystemCache(),
    });
    sampler.start();
    sup.emit({ type: 'resource.updated', payload: report() });
    expect(sampler.snapshot().host).toMatchObject({ cpuPercent: 3.2 });
    vi.advanceTimersByTime(31_000); // 过 HOST_STALE_MS
    expect(sampler.snapshot().host).toBeNull();
    sampler.stop();
  });

  it('Host 实例吞吐差分进 Agent 行；shouldSampleAgents=false 不打枪（CPU/Mem 缺席）', () => {
    const sup = stubSupervisor();
    const agentsShouldRun = false;
    const sampler = new MetricsSampler({
      bus: { emit: () => {} },
      supervisor: sup,
      instances: {
        listHeadless: () => [
          {
            id: 'wvt-1',
            projectId: 1,
            harness: 'claude',
            status: 'running',
            executionMode: 'headless',
            workingDirectory: '/x',
            command: 'claude',
            osPid: 1234,
            harnessSessionId: 'sess-1',
            createdAt: new Date().toISOString(),
          },
        ],
      },
      shouldSampleAgents: () => agentsShouldRun,
    });
    sampler.start();
    sup.emit({
      type: 'resource.updated',
      payload: report({ instances: [{ instanceId: 'wvt-1', osPid: 1234, outputBytes: 1000 }] }),
    });
    vi.advanceTimersByTime(60_000);
    sup.emit({
      type: 'resource.updated',
      payload: report({ instances: [{ instanceId: 'wvt-1', osPid: 1234, outputBytes: 4000 }] }),
    });
    vi.advanceTimersByTime(60_000); // 下一拍才差分出速率
    const agent = sampler.snapshot().agents.find((a) => a.instanceId === 'wvt-1');
    expect(agent).toBeDefined();
    expect(agent!.outputBytesPerSec).toBe(50); // (4000-1000)/60s
    expect(agent!.cpuPercent).toBeUndefined(); // 没人看 → 不采 Agent 进程
    expect(agent!.harnessSessionId).toBe('sess-1');
    sampler.stop();
  });

  it('PTY 包装壳归因到子树里真正的 TUI 宿主；首拍 RSS 即时报，CPU 等差分', async () => {
    const sup = stubSupervisor();
    const rows = [
      // 实例 1：PTY 根 = cmd.exe 包装壳，真宿主是子进程 claude.exe
      { id: 'wvt-1', osPid: 100, harnessSessionId: 'sess-1' },
      // 实例 2：PTY 根自己就是宿主（无包装壳）
      { id: 'wvt-2', osPid: 300, harnessSessionId: 'sess-2' },
    ].map((r) => ({
      projectId: 1,
      harness: 'claude',
      status: 'running',
      executionMode: 'headless',
      workingDirectory: '/x',
      command: 'claude',
      createdAt: new Date().toISOString(),
      ...r,
    }));
    let claudeCpu = 40;
    const tree = (): Promise<Map<number, ProcessTreeReading>> =>
      Promise.resolve(
        new Map<number, ProcessTreeReading>(
          [
            { pid: 100, parentPid: 90, processKey: '100', cpuSeconds: 1, memRssBytes: 4.6 * 1024 * 1024, wrapper: true }, // cmd.exe
            { pid: 200, parentPid: 100, processKey: '200', cpuSeconds: claudeCpu, memRssBytes: 320 * 1024 * 1024 }, // claude.exe
            { pid: 300, parentPid: 90, processKey: '300', cpuSeconds: 12, memRssBytes: 210 * 1024 * 1024 },
          ].map((p) => [p.pid, p]),
        ),
      );
    const sampler = new MetricsSampler({
      bus: { emit: () => {} },
      supervisor: sup,
      instances: { listHeadless: () => rows },
      processTree: tree,
      systemReader: () => Promise.resolve(stubSystemReading()),
    systemCacheDir: newSystemCache(),
    });
    sampler.start();
    await vi.advanceTimersByTimeAsync(60_000);
    let snap = sampler.snapshot();
    const a1 = snap.agents.find((a) => a.instanceId === 'wvt-1')!;
    const a2 = snap.agents.find((a) => a.instanceId === 'wvt-2')!;
    expect(a1.memRssBytes).toBe(320 * 1024 * 1024); // 不是壳的 4.6MiB
    expect(a2.memRssBytes).toBe(210 * 1024 * 1024);
    expect(a1.cpuPercent).toBeUndefined(); // 首拍无差分基线
    claudeCpu = 100;
    await vi.advanceTimersByTimeAsync(60_000);
    snap = sampler.snapshot();
    const a1b = snap.agents.find((a) => a.instanceId === 'wvt-1')!;
    expect(a1b.cpuPercent).toBeCloseTo(100, 0); // (100-40)/60s * 100
    sampler.stop();
  });

  it('外部终端会话（externalSessions）并进 agents 帧：合成 ext: id、按 pid 采样、与 headless 同 pid 去重', async () => {
    const sup = stubSupervisor();
    let cpuSeconds = 20;
    const tree = (): Promise<Map<number, ProcessTreeReading>> =>
      Promise.resolve(
        new Map<number, ProcessTreeReading>(
          [
            { pid: 500, parentPid: 90, processKey: 'E', cpuSeconds, memRssBytes: 150 * 1024 * 1024 },
            { pid: 600, parentPid: 90, processKey: 'F', cpuSeconds, memRssBytes: 120 * 1024 * 1024 },
          ].map((p) => [p.pid, p]),
        ),
      );
    const sampler = new MetricsSampler({
      bus: { emit: () => {} },
      supervisor: sup,
      instances: {
        listHeadless: () => [
          // headless 行占同一个 pid 600：外部清单不得重复出第二条
          {
            id: 'wvt-1', projectId: 2, harness: 'claude', status: 'running',
            executionMode: 'headless', workingDirectory: '/x', command: 'claude',
            osPid: 600, harnessSessionId: 'sess-head', createdAt: new Date().toISOString(),
          },
        ],
      },
      externalSessions: () => [
        { sessionId: 'sess-ext', pids: [500, 600], harness: 'claude', projectId: 7 },
      ],
      processTree: tree,
      shouldSampleAgents: () => true,
      systemReader: () => Promise.resolve(stubSystemReading()),
      systemCacheDir: newSystemCache(),
    });
    sampler.start();
    await vi.advanceTimersByTimeAsync(60_000);
    const agents = sampler.snapshot().agents;
    const ext = agents.find((a) => a.instanceId === 'ext:sess-ext')!;
    expect(ext).toBeDefined();
    expect(ext.projectId).toBe(7);
    expect(ext.harnessSessionId).toBe('sess-ext');
    expect(ext.memRssBytes).toBe(150 * 1024 * 1024);
    // pid 600 已被 headless 行占用：不重复出 ext 条目
    expect(agents.filter((a) => a.instanceId === 'ext:sess-ext')).toHaveLength(1);
    expect(agents.find((a) => a.instanceId === 'wvt-1')).toBeDefined();
    cpuSeconds = 80;
    await vi.advanceTimersByTimeAsync(60_000);
    const ext2 = sampler.snapshot().agents.find((a) => a.instanceId === 'ext:sess-ext')!;
    expect(ext2.cpuPercent).toBeCloseTo(100, 0);
    sampler.stop();
  });

  it('headless 行已绑会话 → 外部清单同 sessionId（pid 不同）不再合成第二条（防同会话双算）', async () => {
    const sup = stubSupervisor();
    const tree = (): Promise<Map<number, ProcessTreeReading>> =>
      Promise.resolve(
        new Map<number, ProcessTreeReading>(
          [
            { pid: 600, parentPid: 90, processKey: 'F', cpuSeconds: 10, memRssBytes: 100 },
          ].map((p) => [p.pid, p]),
        ),
      );
    const sampler = new MetricsSampler({
      bus: { emit: () => {} },
      supervisor: sup,
      instances: {
        listHeadless: () => [
          // spawn 侧 os_pid=600 与宿主注册表 pid=700 不等（同会话两套 pid 的实况）
          {
            id: 'wvt-1', projectId: 2, harness: 'claude', status: 'running',
            executionMode: 'headless', workingDirectory: '/x', command: 'claude',
            osPid: 600, harnessSessionId: 'sess-head', createdAt: new Date().toISOString(),
          },
        ],
      },
      externalSessions: () => [
        { sessionId: 'sess-head', pids: [700], harness: 'claude', projectId: 7 },
      ],
      processTree: tree,
      shouldSampleAgents: () => true,
      systemReader: () => Promise.resolve(stubSystemReading()),
      systemCacheDir: newSystemCache(),
    });
    sampler.start();
    await vi.advanceTimersByTimeAsync(60_000);
    const agents = sampler.snapshot().agents;
    expect(agents.filter((a) => a.instanceId === 'wvt-1')).toHaveLength(1);
    expect(agents.find((a) => a.instanceId === 'ext:sess-head')).toBeUndefined();
    sampler.stop();
  });

  it('同 pid 换进程（重启/复用）或累计倒退 → CPU 缺席重建基线，绝不为负', async () => {
    const sup = stubSupervisor();
    const rows = [
      { id: 'wvt-1', osPid: 300, harnessSessionId: 'sess-1' },
    ].map((r) => ({
      projectId: 1,
      harness: 'claude',
      status: 'running',
      executionMode: 'headless',
      workingDirectory: '/x',
      command: 'claude',
      createdAt: new Date().toISOString(),
      ...r,
    }));
    // 三拍：正常差分 → 累计倒退 → PID 复用成新进程（processKey 变）
    let cpuSeconds = 50;
    let processKey = 'A';
    const tree = (): Promise<Map<number, ProcessTreeReading>> =>
      Promise.resolve(
        new Map<number, ProcessTreeReading>(
          [
            { pid: 300, parentPid: 90, processKey, cpuSeconds, memRssBytes: 100 },
          ].map((p) => [p.pid, p]),
        ),
      );
    const sampler = new MetricsSampler({
      bus: { emit: () => {} },
      supervisor: sup,
      instances: { listHeadless: () => rows },
      processTree: tree,
      systemReader: () => Promise.resolve(stubSystemReading()),
    systemCacheDir: newSystemCache(),
    });
    sampler.start();
    await vi.advanceTimersByTimeAsync(60_000); // 首拍落基线（cpuSeconds=50）
    cpuSeconds = 110; // 正常差分：60s 内 60s CPU = 100%
    await vi.advanceTimersByTimeAsync(60_000);
    let agent = sampler.snapshot().agents.find((a) => a.instanceId === 'wvt-1')!;
    expect(agent.cpuPercent).toBeCloseTo(100, 0);
    cpuSeconds = 90; // 累计倒退（进程换了）：缺席而非负数
    await vi.advanceTimersByTimeAsync(60_000);
    agent = sampler.snapshot().agents.find((a) => a.instanceId === 'wvt-1')!;
    expect(agent.cpuPercent).toBeUndefined();
    cpuSeconds = 150;
    processKey = 'B'; // PID 被新进程复用：缺席，本拍只重建基线
    await vi.advanceTimersByTimeAsync(60_000);
    agent = sampler.snapshot().agents.find((a) => a.instanceId === 'wvt-1')!;
    expect(agent.cpuPercent).toBeUndefined();
    cpuSeconds = 210; // 新进程生命周期内差分恢复
    await vi.advanceTimersByTimeAsync(60_000);
    agent = sampler.snapshot().agents.find((a) => a.instanceId === 'wvt-1')!;
    expect(agent.cpuPercent).toBeCloseTo(100, 0);
    sampler.stop();
  });

  it('历史环形：1 分钟一格、上限 60、首连 attach 一帧全量', () => {
    const sup = stubSupervisor();
    const frames: HookBusMessage[] = [];
    const sampler = new MetricsSampler({
      bus: { emit: (m) => frames.push(m) },
      supervisor: sup,
      instances: { listHeadless: () => [] },
    systemReader: () => Promise.resolve(stubSystemReading()),
    systemCacheDir: newSystemCache(),
    });
    sampler.start();
    frames.length = 0;
    for (let i = 0; i < 80; i++) {
      vi.advanceTimersByTime(60_000);
      vi.advanceTimersByTime(10_000); // sampleDaemon 也拍（history 由它落点）
    }
    sampler.attach();
    const last = frames[frames.length - 1] as { snapshot: MetricsSnapshot };
    expect(last.snapshot.history.length).toBe(60);
    expect(last.snapshot.history[0].daemonCpuPercent).toBeGreaterThanOrEqual(0);
    sampler.stop();
  });

  it('系统采样进快照（system 即时值 + systemHistory 差分时序），失败枪缺席而非中断', async () => {
    const sup = stubSupervisor();
    const reading = stubSystemReading({ cpuPercent: 0, cpuIdle: 700, cpuTotal: 1000 });
    const sampler = new MetricsSampler({
      bus: { emit: () => {} },
      supervisor: sup,
      instances: { listHeadless: () => [] },
      systemReader: () => Promise.resolve(reading),
      systemCacheDir: newSystemCache(),
    });
    const snap0 = sampler.snapshot();
    expect(snap0.system).toBeNull();
    expect(snap0.systemHistory).toEqual([]);
    sampler.start();
    await vi.advanceTimersByTimeAsync(10_000); // 首拍：基线落定，CPU 0（无差分）
    let snap = sampler.snapshot();
    expect(snap.system).toMatchObject({ cpuPercent: 0, memTotalBytes: 16 * 1024 ** 3, diskActivePercent: 7.5, diskBytesPerSec: 1024 * 1024 });
    expect(snap.system!.disks).toHaveLength(1);
    expect(snap.systemHistory).toHaveLength(1);
    expect(snap.systemHistory[0]!.diskTotalBytes).toBe(512 * 1024 ** 3);
    expect(snap.systemHistory[0]!.diskBytesPerSec).toBe(1024 * 1024);
    reading.cpuIdle = 900; // 累计单调涨：total +300 内 idle +200 → busy 100/300 ≈ 33.3%
    reading.cpuTotal = 1300;
    await vi.advanceTimersByTimeAsync(10_000);
    snap = sampler.snapshot();
    expect(snap.system!.cpuPercent).toBeCloseTo(33.3, 1);
    expect(snap.systemHistory).toHaveLength(2);
    sampler.stop();
  });

  it('增量帧 systemHistory 只带新点；attach 才发全量', async () => {
    const sup = stubSupervisor();
    const frames: HookBusMessage[] = [];
    const sampler = new MetricsSampler({
      bus: { emit: (m) => frames.push(m) },
      supervisor: sup,
      instances: { listHeadless: () => [] },
      systemReader: () => Promise.resolve(stubSystemReading()),
      systemCacheDir: newSystemCache(),
    });
    sampler.start();
    await vi.advanceTimersByTimeAsync(30_000);
    const increments = frames
      .filter((f) => f.kind === 'metrics.snapshot')
      .map((f) => (f as unknown as { snapshot: MetricsSnapshot }).snapshot.systemHistory.length);
    expect(increments.every((n) => n <= 1)).toBe(true);
    expect(increments.some((n) => n === 1)).toBe(true);
    sampler.attach();
    const last = frames[frames.length - 1] as unknown as { snapshot: MetricsSnapshot };
    expect(last.snapshot.systemHistory.length).toBeGreaterThanOrEqual(2);
    sampler.stop();
  });

  it('系统历史环形上限 8640（24h×10s）；读数枪失败缺席不中断', async () => {
    const sup = stubSupervisor();
    let fail = false;
    const sampler = new MetricsSampler({
      bus: { emit: () => {} },
      supervisor: sup,
      instances: { listHeadless: () => [] },
      systemReader: () => {
        if (fail) return Promise.reject(new Error('gun failed'));
        return Promise.resolve(stubSystemReading());
      },
      systemCacheDir: newSystemCache(),
    });
    sampler.start();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(sampler.snapshot().systemHistory).toHaveLength(1);
    fail = true;
    await vi.advanceTimersByTimeAsync(20_000); // 两枪全失败：不进账
    expect(sampler.snapshot().systemHistory).toHaveLength(1);
    fail = false;
    await vi.advanceTimersByTimeAsync(10_000);
    expect(sampler.snapshot().systemHistory).toHaveLength(2);
    sampler.stop();
  });
});

describe('整枪失败沿用上一拍', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('processTree 抛错时 mem/CPU/IO 不闪空（沿用上拍），实例行仍如实重建', async () => {
    const sup = stubSupervisor();
    const rows = [
      { id: 'wvt-1', osPid: 300, harnessSessionId: 'sess-1' },
    ].map((r) => ({
      projectId: 1,
      harness: 'claude',
      status: 'running',
      executionMode: 'headless',
      workingDirectory: '/x',
      command: 'claude',
      createdAt: new Date().toISOString(),
      ...r,
    }));
    let fail = false;
    let cpuSeconds = 50;
    const tree = (): Promise<Map<number, ProcessTreeReading>> => {
      if (fail) return Promise.reject(new Error('boom'));
      return Promise.resolve(
        new Map<number, ProcessTreeReading>([[300, { pid: 300, parentPid: 90, processKey: 'A', cpuSeconds, memRssBytes: 100, diskBytes: 1000 }]]),
      );
    };
    const sampler = new MetricsSampler({
      bus: { emit: () => {} },
      supervisor: sup,
      instances: { listHeadless: () => rows },
      processTree: tree,
      systemReader: () => Promise.resolve(stubSystemReading()),
      systemCacheDir: newSystemCache(),
    });
    sampler.start();
    await vi.advanceTimersByTimeAsync(60_000);
    cpuSeconds = 110;
    await vi.advanceTimersByTimeAsync(60_000);
    let agent = sampler.snapshot().agents.find((a) => a.instanceId === 'wvt-1')!;
    expect(agent.cpuPercent).toBeCloseTo(100, 0);
    expect(agent.memRssBytes).toBe(100);
    expect(agent.diskBytesPerSec).toBeDefined();
    fail = true; // 下一整枪失败
    await vi.advanceTimersByTimeAsync(60_000);
    agent = sampler.snapshot().agents.find((a) => a.instanceId === 'wvt-1')!;
    expect(agent.memRssBytes).toBe(100); // 沿用，不闪空
    expect(agent.cpuPercent).toBeCloseTo(100, 0);
    sampler.stop();
  });
});
