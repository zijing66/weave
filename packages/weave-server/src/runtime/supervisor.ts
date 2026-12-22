import { dataRoots, getDataDir } from '../db/paths.js';
import { isTerminalStatus, reconcileInstances } from './instance-registry.js';
import {
  runtimePipePath,
  type AgentInstanceRecord,
  type AgentInstanceStatus,
  type HostInstanceSummary,
  type InstanceSpawnPayload,
} from './protocol.js';
import { RuntimeHostClient, RuntimeHostConnectError, type HostEventFrame } from './runtime-host-client.js';
import type { AgentInstanceRepository } from '../repositories/agent-instances.js';
import {
  killStaleHostProcess,
  readLocalToken,
  spawnHostProcess,
} from './host-process.js';

/** 启动重连失败后的重试间隔（Host 可能只是 tsx 冷加载慢）。 */
const RETRY_INTERVAL_MS = 30_000;
/** 周期对账间隔：把 Host 侧状态变化（exited 等）与卡死的 starting 行收进 DB。 */
const RECONCILE_INTERVAL_MS = 60_000;
/** 单次连接探测超时：只用于发现「有没有监听者」，超时不等于 Host 已死。 */
const CONNECT_TIMEOUT_MS = 1_500;
/** spawn 后轮询就绪的上限（connect/hello 成功即止，不固定 sleep）。 */
const SPAWN_WAIT_ATTEMPTS = 40;
/** 在位 Host 忙/超时时的退避重连次数（不 kill、不 spawn）。 */
const BUSY_RETRY_ATTEMPTS = 8;
const POLL_MIN_MS = 250;
const POLL_MAX_MS = 1_000;

const delay = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/**
 * Runtime Host 监督者（agent-runtime-host-design.md §4/§8）：探测 pipe → 不通则
 * WMI 断链 spawn Host → 握手 → 三向对账。daemon 崩溃/重启期间 Host 独立存活。
 */

export interface ReconcileResult {
  hostId: string;
  refreshed: string[];
  failed: string[];
  orphans: HostInstanceSummary[];
}

/** Host 生命周期转换态（资源卡 loading 的唯一真源；转换期互斥）。 */
export type HostPhase = 'idle' | 'starting' | 'stopping' | 'restarting';

export interface HostStatus {
  connected: boolean;
  phase: HostPhase;
}

export class RuntimeSupervisor {
  private client: RuntimeHostClient | null = null;
  private hostId: string | null = null;
  private readonly eventHandlers: Array<(frame: HostEventFrame) => void> = [];
  private statusHandler: ((reachable: boolean) => void) | null = null;
  private retryTimer: NodeJS.Timeout | null = null;
  private reconcileTimer: NodeJS.Timeout | null = null;
  /** 已报过命的孤儿实例（增量去重；消失即除名）。 */
  private readonly knownOrphans = new Set<string>();
  /** daemon 停机后不再拉起 Host（手动停止不复活）。 */
  private stopped = false;
  /** 用户手停 Host：抑制断线自愈与周期对账（ensureHost 即解除——用户动作优先于手停闸）。 */
  private manuallyStopped = false;
  /** 并发 ensureHost 共享一次连接/拉起（后台重连与用户开终端同时到达不双跑）。 */
  private inflight: Promise<void> | null = null;
  /** 生命周期转换态：转换期互斥（第二个动作 409），完成即回 idle。 */
  private phase: HostPhase = 'idle';
  private readonly stateHandlers: Array<(s: HostStatus) => void> = [];

  constructor(
    private readonly repo: AgentInstanceRepository,
    /** 配置根（`dataRoots` 的 dir 语义：`<configDir>/weave`）；测试可注入。 */
    private readonly dataDir: string = getDataDir(),
    private readonly log: (msg: string) => void = (m) => console.log(`[weave-runtime-sup] ${m}`),
    /** Host 拉起实现（测试注入假实现，避免测试里真起 node 进程）。 */
    private readonly spawnImpl: (() => Promise<void>) | null = null,
  ) {}

  /** 额外的事件消费者（终端网关、资源采样等多路）。落库那一路在 connect 时恒挂，不可被挤占。 */
  onEvent(cb: (frame: HostEventFrame) => void): () => void {
    this.eventHandlers.push(cb);
    this.client?.onEvent(cb);
    return () => {
      const i = this.eventHandlers.indexOf(cb);
      if (i >= 0) this.eventHandlers.splice(i, 1);
    };
  }

  onStatus(cb: (reachable: boolean) => void): void {
    this.statusHandler = cb;
  }

  /** Host 连上（含断线重连）即触发的回调组（多路不挤占；autostart sweep 挂这里）。
   *  不挂 onStatus——那是单槽 setter（后挂覆盖先挂），全仓已有消费者。 */
  onHostReady(cb: () => void): void {
    this.hostReadyHandlers.push(cb);
    if (this.client?.connected) cb();
  }

  private hostReadyHandlers: Array<() => void> = [];

  get pipePath(): string {
    return runtimePipePath(dataRoots(this.dataDir).data);
  }

  get connected(): boolean {
    return this.client?.connected ?? false;
  }

  get status(): HostStatus {
    return { connected: this.connected, phase: this.phase };
  }

  /** 状态订阅（连接真值变化与转换态变化都推；web 卡片经 SSE 帧消费）。 */
  onState(cb: (s: HostStatus) => void): void {
    this.stateHandlers.push(cb);
  }

  private emitState(): void {
    const s = this.status;
    for (const cb of this.stateHandlers) cb(s);
  }

  private setPhase(phase: HostPhase): void {
    this.phase = phase;
    this.emitState();
  }

  /** 转换期互斥：并发的第二个动作直接拒（动作本身不长，排队不如如实拒）。 */
  private assertIdle(): void {
    if (this.phase !== 'idle') throw new Error(`runtime host is ${this.phase}`);
  }

  /** 幂等确保 Host 在线（已连即复用；断线即重连/重拉）。并发调用共享同一次。
   *  用户动作优先于手停闸：手停后用户开终端/点启动都走这里，闸即解除。 */
  async ensureHost(): Promise<void> {
    if (this.stopped) throw new Error('runtime supervisor stopped');
    this.manuallyStopped = false;
    if (this.client?.connected) return;
    if (this.inflight) return this.inflight;
    this.inflight = this.connect().finally(() => (this.inflight = null));
    return this.inflight;
  }

  private async connect(): Promise<void> {
    const token = readLocalToken(this.dataDir);
    let spawned = false;
    let pollDelay = POLL_MIN_MS;
    let busyRetries = 0;
    let healed = false;
    for (let tries = 0; ; tries++) {
      let client!: RuntimeHostClient;
      client = new RuntimeHostClient(this.pipePath, token, () => {
        if (this.client !== client) return;
        this.log('runtime host disconnected');
        this.statusHandler?.(false);
        this.emitState();
        // 运行中断线也要自愈：不带这拍，断线后无新请求的窗口里 Host 永远离线
        //（reconcile interval 对 disconnected 直接 return）。
        this.scheduleRetry();
      });
      try {
        const ack = await client.connect(CONNECT_TIMEOUT_MS);
        this.client = client;
        this.hostId = ack.hostId;
        // 生命周期帧**恒**落库（daemon 唯一 writer），与终端网关等消费互不覆盖。
        client.onEvent((frame) => void this.handleEvent(frame));
        for (const h of this.eventHandlers) client.onEvent(h);
        this.statusHandler?.(true);
        this.emitState();
        for (const cb of this.hostReadyHandlers) cb();
        this.log(`connected (hostId ${ack.hostId}, ${ack.instances.length} instances)`);
        return;
      } catch (err) {
        client.disconnect();
        if (this.stopped) throw new Error('runtime supervisor stopped');
        const code = err instanceof RuntimeHostConnectError ? err.code : ((err as NodeJS.ErrnoException).code ?? '');
        if (code === 'ENOENT' || code === 'ECONNREFUSED') {
          // 确实没有监听者才算 stale：先 spawn，再轮询 connect/hello 直到就绪。
          if (!spawned) {
            spawned = true;
            this.log('no runtime host listening — spawning');
            await (this.spawnImpl ? this.spawnImpl() : spawnHostProcess(this.dataDir, this.log));
            continue;
          }
          if (tries >= SPAWN_WAIT_ATTEMPTS) {
            this.scheduleRetry();
            throw new Error('cannot reach or spawn the runtime host (runtime host did not come up)');
          }
          await delay(pollDelay);
          pollDelay = Math.min(pollDelay * 2, POLL_MAX_MS);
          continue;
        }
        if (code === 'EAUTH' || code === 'EPROTO') {
          // 握手被拒（token/协议不匹配）：重试无意义，也不该杀持有活实例的 Host。
          this.scheduleRetry();
          const msg = err instanceof Error ? err.message : String(err);
          throw new Error(`runtime host handshake failed (${msg})`);
        }
        // 在位 Host 忙 / 超时 / 握手无应答：不 kill、不 spawn，退避重连。
        if (busyRetries >= BUSY_RETRY_ATTEMPTS) {
          // 退避耗尽还是连不上 = 主线程卡死的僵尸 Host（pipe 占着但不 accept）：
          // 清掉重拉一次，自愈而不是把错误甩给下一次用户操作。
          if (!healed) {
            healed = true;
            this.log('runtime host unresponsive — killing stale host and respawning');
            await killStaleHostProcess(this.dataDir, this.log);
            spawned = true;
            await (this.spawnImpl ? this.spawnImpl() : spawnHostProcess(this.dataDir, this.log));
            busyRetries = 0;
            pollDelay = POLL_MIN_MS;
            continue;
          }
          this.scheduleRetry();
          const msg = err instanceof Error ? err.message : String(err);
          throw new Error(`cannot reach the runtime host (${msg})`);
        }
        busyRetries += 1;
        await delay(pollDelay);
        pollDelay = Math.min(pollDelay * 2, POLL_MAX_MS);
      }
    }
  }

  /** daemon 停机：停自愈与对账，不再拉起/重连 Host（Host 自身独立存活，不动）。 */
  stop(): void {
    this.stopped = true;
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
    if (this.reconcileTimer) {
      clearInterval(this.reconcileTimer);
      this.reconcileTimer = null;
    }
  }

  /**
   * 三向对账（设计稿 §4）：Host 为运行态真源；「DB 有 Host 无」= Host 崩溃
   * （PoC：子进程必死）落 failed；「Host 有 DB 无」= 孤儿，上报用户裁决。
   */
  async reconcile(known?: AgentInstanceRecord[]): Promise<ReconcileResult> {
    await this.ensureHost();
    const live = await this.client!.listInstances();
    const rows = known ?? this.repo.listHeadless();
    const plan = reconcileInstances(rows, live);
    for (const r of plan.refresh) this.repo.updatePid(r.id, r.osPid, r.harnessSessionId);
    for (const l of plan.lost) this.repo.markFailed(l.id, l.errorMessage);
    // Host 为状态真源：活行随 Host 汇报刷新（事件泵只覆盖在线窗口，
    // daemon 重启窗口里 exited 的实例靠这一拍收进 DB）。
    const liveById = new Map(live.map((s) => [s.id, s]));
    for (const row of rows) {
      const sum = liveById.get(row.id);
      if (!sum || isTerminalStatus(row.status)) continue;
      if (row.status !== sum.status) {
        this.repo.markStatus(row.id, sum.status as AgentInstanceStatus);
      }
    }
    // 终态对账兜底：Host 彻底不报的非终态行（daemon 重启窗口里 spawn 失败的）
    // 没有事件可等——补判 failed。
    for (const row of rows) {
      if (!isTerminalStatus(row.status) && !liveById.has(row.id)) {
        this.repo.markStatus(row.id, 'failed', 'runtime host no longer reports this instance');
      }
    }
    // 孤儿只报增量（已知集合不再刷屏——对账 60s 一拍，同一枚孤儿会连续报几十遍）；
    // 集合消失（Host 重启清空 / 被处置）后重报。
    const fresh = plan.unknown.filter((u) => !this.knownOrphans.has(u.id));
    if (fresh.length > 0) {
      this.log(`orphan instances (not in DB): ${fresh.map((u) => u.id).join(', ')}`);
      for (const u of plan.unknown) this.knownOrphans.add(u.id);
      for (const id of this.knownOrphans) {
        if (!plan.unknown.some((u) => u.id === id)) this.knownOrphans.delete(id);
      }
    } else if (plan.unknown.length === 0 && this.knownOrphans.size > 0) {
      this.knownOrphans.clear();
    }
    return {
      hostId: this.hostId ?? '',
      refreshed: plan.refresh.map((r) => r.id),
      failed: plan.lost.map((l) => l.id),
      orphans: plan.unknown,
    };
  }

  /** 启动重连失败后的周期自愈（ensureHost 幂等；连上即停）。手停后不再自愈。 */
  scheduleRetry(): void {
    if (this.stopped || this.manuallyStopped || this.retryTimer) return;
    this.retryTimer = setTimeout(
      () => {
        this.retryTimer = null;
        if (this.stopped || this.client?.connected) return;
        this.reconcile()
          .catch(() => this.scheduleRetry()); // 还不通就再等一轮
      },
      RETRY_INTERVAL_MS,
    );
    this.retryTimer.unref();
  }

  /** 周期对账：daemon 起来后常跑（事件泵只覆盖在线窗口，对账收离线窗口的尾巴）。手停后不再对账。 */
  scheduleReconcile(): void {
    if (this.stopped || this.manuallyStopped || this.reconcileTimer) return;
    this.reconcileTimer = setInterval(() => {
      if (!this.client?.connected) return;
      this.reconcile().catch(() => {});
    }, RECONCILE_INTERVAL_MS);
    this.reconcileTimer.unref();
  }

  /** 实例状态变更通知（项目卡终端角标把 headless 实例也计入，起/停要立刻对账；
   *  可选——daemon 装配时注入，测试缺省不通知）。 */
  onStatusChange?: () => void;

  /** headless 起会话：先落 created 行 → spawn → started 事件把行推到 running。
   *  opts.harnessSessionId 给了就在推帧前绑上——resume/预建场景 sessionId 已知，
     绑定晚于 onStatusChange 会让前端快照带未绑行，占位卡凭空多一张。 */
  async spawnInstance(
    payload: InstanceSpawnPayload,
    meta: { projectId: number; harness: string },
    opts?: { harnessSessionId?: string | null; launchEntryId?: string; sandbox?: InstanceSpawnPayload['sandbox'] },
  ): Promise<void> {
    await this.ensureHost();
    this.repo.create({
      id: payload.instanceId,
      projectId: meta.projectId,
      harness: meta.harness,
      executionMode: 'headless',
      workingDirectory: payload.cwd,
      command: [payload.command, ...payload.args].join(' '),
      launchEntryId: opts?.launchEntryId,
    });
    if (opts?.harnessSessionId) this.repo.bindSession(payload.instanceId, opts.harnessSessionId);
    const { osPid } = await this.client!.spawnInstance(
      opts?.sandbox ? { ...payload, sandbox: opts.sandbox } : payload,
    );
    this.repo.markStarting(payload.instanceId, this.hostId ?? '', osPid);
    this.onStatusChange?.();
  }

  /** 事件泵 → 落库（daemon 唯一 writer；terminal.output 不落库）。 */
  async handleEvent(frame: HostEventFrame): Promise<void> {
    const instanceId = String(frame.instanceId ?? '');
    if (!instanceId) return;
    try {
      switch (frame.type) {
        case 'instance.started':
          // spawn 流程里 markStarting 已落，这里把它推到 running（对账之外的正常路径）
          this.repo.markRunning(instanceId);
          this.onStatusChange?.();
          break;
        case 'instance.exited':
          this.repo.markExited(instanceId, Number(frame.exitCode ?? 0));
          this.onStatusChange?.();
          break;
        case 'instance.error':
          this.repo.markFailed(instanceId, String(frame.error ?? 'instance error'));
          this.onStatusChange?.();
          break;
        default:
          break; // terminal.*：ring 在 Host，B3 Gateway 接管
      }
    } catch (e) {
      // 事件泵跑在 socket 回调上：写库撞上瞬时 SQLITE_BUSY 若是未处理 rejection
      // 会直接炸 daemon；丢这一拍无害——状态由 60s 周期对账补回。
      this.log(
        `event handling failed (${frame.type}, ${instanceId}): ${e instanceof Error ? e.message : String(e)}`,
      );
    }
  }

  sendStdin(instanceId: string, data: string): Promise<unknown> {
    if (!this.client?.connected) return Promise.reject(new Error('runtime host not connected'));
    return this.client.sendStdin(instanceId, data);
  }

  /** Host 实报的活实例 id 集（角标等派生面的存活真源）。Host 不在线 = 空集：
   *  此刻 DB 里的 running/starting 行是失联前的旧账，不能当数。 */
  async liveInstanceIds(): Promise<Set<string>> {
    if (!this.client?.connected) return new Set();
    try {
      return new Set((await this.listInstances()).map((i) => i.id));
    } catch {
      return new Set();
    }
  }

  /** Host 活实例清单（Gateway attach 前的存活校验）。 */
  listInstances(): Promise<HostInstanceSummary[]> {
    if (!this.client?.connected) return Promise.reject(new Error('runtime host not connected'));
    return this.client.listInstances();
  }

  killInstance(instanceId: string): Promise<unknown> {
    if (!this.client?.connected) return Promise.reject(new Error('runtime host not connected'));
    return this.client.killInstance(instanceId);
  }

  /** Host ring 重放（Gateway 断连缺口的补拉通道）。 */
  async replayAfter(instanceId: string, afterSequence: number): Promise<import('./instance-manager.js').RingEntry[]> {
    if (!this.client?.connected) throw new Error('runtime host not connected');
    const raw = (await this.client.request('instance.replay', { after: afterSequence }, instanceId)) as {
      entries?: import('./instance-manager.js').RingEntry[];
    };
    return raw.entries ?? [];
  }

  /** 手停 Host（资源监控卡片「停止」）：请求优雅退出 + 置手停闸抑制自愈。
   *  Host 不在 = 已经死了，静默（闸照置）。请求落地后主动断开 daemon 侧连接
   *  （不等 Host 的 close 事件——restart 紧跟 ensureHost 时它可能还没到，
   *  ensureHost 会误判仍在线而复用半死的连接）。 */
  async stopHost(): Promise<void> {
    this.assertIdle();
    this.setPhase('stopping');
    try {
      await this.stopHostInner();
    } finally {
      this.setPhase('idle');
    }
  }

  private async stopHostInner(): Promise<void> {
    this.manuallyStopped = true;
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
    if (this.client?.connected) {
      try {
        await this.client.request('shutdown.graceful', undefined, undefined, 5_000);
      } catch {
        /* 不应答也走下面的兜底清 */
      }
      this.client.disconnect();
    }
    // graceful 的应答在 killAll 之前就回了——杀实例时主线程卡死（node-pty ConPTY
    // 关闭死锁）Host 进程还活着、pipe 还占着；无论应答与否都按命令行核实清掉。
    await killStaleHostProcess(this.dataDir, this.log);
  }

  /** 手启 Host（资源监控卡片「启动」）：解除手停闸 + ensureHost 拉起。 */
  async startHost(): Promise<void> {
    this.assertIdle();
    this.setPhase('starting');
    try {
      await this.ensureHost();
    } finally {
      this.setPhase('idle');
    }
  }

  /** 手重启 Host（资源监控卡片「重启」）：停 → ensureHost（会拉起新进程）。 */
  async restartHost(): Promise<void> {
    this.assertIdle();
    this.setPhase('restarting');
    try {
      await this.stopHostInner();
      this.manuallyStopped = false;
      await this.ensureHost();
    } finally {
      this.setPhase('idle');
    }
  }

  /** daemon 停机时收 Host（实例全杀 + 进程退出）：Host 是 daemon 的守护进程，
   *  生命周期一致（2026-11-23 用户裁决）。Host 不在 = 已经死了或自退了，静默。 */
  async shutdownHost(): Promise<void> {
    if (this.client?.connected) {
      try {
        await this.client.request('shutdown.graceful', undefined, undefined, 5_000);
      } catch {
        /* 不应答也走下面的兜底清 */
      }
      this.client.disconnect();
    }
    await killStaleHostProcess(this.dataDir, this.log);
  }

  resize(instanceId: string, cols: number, rows: number): Promise<unknown> {
    if (!this.client?.connected) return Promise.reject(new Error('runtime host not connected'));
    return this.client.resize(instanceId, cols, rows);
  }
}
