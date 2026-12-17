import type { Harness } from '@weavecode/core';
import { pidAliveOf } from '@weavecode/harness';
import type {
  OrchestrationEdge,
  OrchestrationNode,
  OrchestrationRow,
  OrchestrationRunStatus,
  OrchestrationTrigger,
  RunEvent,
} from '../repositories/orchestrations.js';
import { graphDirections, pendingCountsOf } from '../repositories/orchestrations.js';
import { messagingSurfaceFor } from '../surfaces.js';
import { matchesMinute, minuteKey, parseCron } from '../daemon/cron.js';
import { combinedLivenessOf } from '../daemon/liveness.js';
import { ORCH_MAX_DELIVERIES, ORCH_MAX_FORKS, validateOrchestration } from './orchestration-graph.js';
import {
  AUTO_FIRE_COOLDOWN_MS,
  ENTRY_INDEX_TTL_MS,
  JUDGE_UPSTREAM_MAX_CHARS,
  PENDING_STALE_MS,
  UNRESOLVED_VAR,
  USER_PRESENT_WINDOW_MS,
  joined,
  judgeUpstreamOf,
  renderEdgeText,
  whenFastPathOf,
  type OrchestrationEngineDeps,
  type RecordInput,
  type Runtime,
} from './orchestration-support.js';
import { deliverEdge } from './orchestration-delivery.js';
import type { SessionRow } from '../repositories/sessions.js';

export type StartResult =
  | { ok: true; runId: number }
  | { ok: false; status: 404 | 409; error: string };

// 判断域已收敛进决策内核（decision-kernel.ts）：引擎与装配侧只从这里取类型与
// 缺省 fork 判断；编排的 when 预筛、ORCH_MAX_FORKS 预算与事件落痕仍在本域。
export type { ConditionDecision, ConditionJudge } from './decision-kernel.js';
export {
  parseConditionAnswer,
  createForkConditionJudge,
  createDecisionKernel,
  matchWhen,
  type DecisionModelTier,
  type EvalBatchItem,
  type EvalBatchOutcome,
} from './decision-kernel.js';
import {
  createDecisionKernel,
  type EvalBatchItem,
  type EvalBatchOutcome,
} from './decision-kernel.js';

/**
 * 跨会话编排引擎：有向图 + 消息传递推进。
 *
 * 语义：入口（无入边的节点，session 或 webhook）各自独立触发 → session 入口收
 * 首条消息，webhook 入口的载荷随出边正文下发 → 每个会话节点每完成一轮
 * （harness idleSignals）消耗一条待回并把它所有出边各投一次（扇入 = 每到一条
 * 执行一次，不等待其他前驱）。出口（无出边节点）若是 webhook 则出站 POST。
 * 中间节点只能是 session。成环由 POST/PUT 静态拒（validateOrchestration），
 * 运行时另有投递预算兜底。
 *
 * 状态：定义在 DB，运行态在内存（重启 → interrupted，不重发）；每次转场落一行日志。
 * 一切异常内部吞掉：编排失败永不影响采集与消息投递。
 */
export class OrchestrationEngine {
  private readonly runtime = new Map<number, Runtime>();
  /** ensureOpen 单飞：同一会话被多条边并发投递时只拉起一次。 */
  private readonly opening = new Map<
    string,
    Promise<{ ok: true; ack?: 'session-start' | 'registry' } | { ok: false; error: string }>
  >();

  constructor(readonly deps: OrchestrationEngineDeps) {}

  /**
   * 触发一次运行。`entryIds` 缺省 = 全部 session 入口（cron 语义）；显式给 =
   * 只跑这些入口（手动多选 / webhook 单入口）。载荷 `text` 投给选中的 session
   * 入口，并随 webhook 入口的出边正文下发。
   */
  async start(
    orchId: number,
    trigger: OrchestrationTrigger,
    text?: string,
    entryIds?: readonly string[],
  ): Promise<StartResult> {
    const orch = this.deps.orchestrations.getById(orchId);
    if (!orch) return { ok: false, status: 404, error: 'Orchestration not found' };
    const valid = validateOrchestration(orch);
    if (!valid.ok) return { ok: false, status: 409, error: valid.error };
    const { entries } = graphDirections(orch.nodes, orch.edges);
    const chosen = entryIds
      ? entries.filter((e) => entryIds.includes(e.id))
      : entries.filter((e) => e.kind === 'session');
    if (chosen.length === 0) {
      return { ok: false, status: 409, error: 'No matching entry node' };
    }
    // 并发分组（评审：Actions concurrency）：已有在跑 run 时不另起一份也不
    // 409 丢弃——把本次触发的首步并进在跑 run 的 pending（扇入语义本来就
    // 「每到一条执行一次」，多一条 pending 只是多一轮消费），runId 沿用在跑的。
    const active = this.activeOf(orchId);
    if (active) {
      await Promise.allSettled(
        chosen.map((entry) =>
          entry.kind === 'session'
            ? deliverEdge(this, active, {
                from: '',
                to: entry.id,
                edgeId: '',
                text: text?.trim() || orch.startText.trim() || orch.name,
              })
            : this.fireEdges(active, entry.id, text ?? ''),
        ),
      );
      this.maybeDone(active);
      return { ok: true, runId: active.id };
    }
    const row = this.deps.runs.insert({
      orchestrationId: orch.id,
      orchestrationName: orch.name,
      projectId: orch.projectId,
      trigger,
    });
    const rt: Runtime = {
      id: row.id,
      orchestrationId: orch.id,
      projectId: orch.projectId,
      trigger,
      name: orch.name,
      nodes: orch.nodes,
      edges: orch.edges,
      state: { pending: {}, events: [] },
      deliveries: 0,
      forks: 0,
      inflight: 0,
      running: true,
      finishing: false,
    };
    this.runtime.set(rt.id, rt);
    this.emitRun(rt, 'running');
    await Promise.allSettled(
      chosen.map((entry) =>
        entry.kind === 'session'
          ? deliverEdge(this, rt, {
              from: '',
              to: entry.id,
              edgeId: '',
              text: text?.trim() || orch.startText.trim() || orch.name,
            })
          : // webhook / trigger 入口：载荷随出边正文下发（不向入口本身投递）。
            this.fireEdges(rt, entry.id, text ?? ''),
      ),
    );
    this.maybeDone(rt);
    return { ok: true, runId: rt.id };
  }

  cancel(runId: number): boolean {
    const rt = this.runtime.get(runId);
    return rt ? this.finish(rt, 'cancelled') : false;
  }

  /** ingest 消费路径的钩子（同 WatchEngine 形态）：永不 throw、只入队。 */
  onEvent(input: { sessionId: string; eventType: string; source: Harness }): void {
    try {
      const surface = this.deps.surfaceFor?.(input.source) ?? messagingSurfaceFor(input.source);
      if (!surface.idleSignals.includes(input.eventType)) return;
      // 「编排回合」判据取**消费前**快照：这一轮若是任何编排投出来的，各 run 的
      // pending 都会在这同一拍被消费掉，消费后再判就永远是「自然回合」了。
      const orchestrationTurn = this.hasPendingAnywhere(input.sessionId);
      for (const rt of [...this.runtime.values()]) {
        const pending = rt.state.pending[input.sessionId];
        if (!rt.running || !pending || pending.length === 0) continue;
        const entry = pending.shift();
        this.persist(rt);
        // idle 消费那一拍顺手回写「已执行」到投递行（observer 字段，消息域不倒灌
        // 编排语义）：defer 占位的 `defer-` 发号在管道里查不到，markCompleted 自然
        // no-op——它承载的正文都还没真投出去，谈不上已执行。
        if (entry) this.deps.deliverer.markCompleted(entry.messageId);
        void this.fireEdges(rt, input.sessionId);
      }
      if (!orchestrationTurn) {
        // 诱导回合闸（登记咽喉在投递器 outbox 单点，一次性核销）：被编排投递/
        // 拉起诱导的会话，其首个收尾不是自然回合——无论隔多久（陈滞超窗的
        // 首轮同样不算，不再误判）。登记由投递侧写入，这里只消费。
        const induced = this.deps.deliverer.consumeInduction(input.sessionId);
        if (!induced) this.maybeAutoFire(input.sessionId);
      }
    } catch {
      // 面缺席/库错误都不影响采集
    }
  }

  /** 任何在跑 run 对该会话还有未消费的投递 ⇒ 这一轮是编排/投递驱动的，不是自然回合。 */
  private hasPendingAnywhere(sessionId: string): boolean {
    return [...this.runtime.values()].some(
      (rt) => (rt.state.pending[sessionId]?.length ?? 0) > 0,
    );
  }

  /**
   * 可自然触发节点（入口恒可 + autoFire 标记的中间节点）的自然回合 → 其出边
   * 直启（不走 start() 的首投：不再塞消息，`{upstream}` 就是这一轮的输出）。
   * 判据与护栏：编排 enabled、节点有出边（孤立节点不空转跑）、同编排无在飞
   * run、同节点 5s 冷却（Stop 与 SessionEnd 连拍不重复触发）。残余风险如实记：
   * 投递走投递器队列还没入 pending 的窗口里到达的 idle 会被误判成自然回合
   * （窗口毫秒级）。诱导回合闸走投递器的登记单点（一次性核销、无时间窗）——
   * 编排投递与拉起的会话首个收尾都不进这里。
   */
  private maybeAutoFire(sessionId: string): void {
    const now = Date.now();
    for (const orch of this.entryIndex().get(sessionId) ?? []) {
      if (!orch.enabled || this.activeOf(orch.id)) continue;
      const key = `${orch.id}:${sessionId}`;
      if (now - (this.lastAutoFireAt.get(key) ?? 0) < AUTO_FIRE_COOLDOWN_MS) continue;
      const node = orch.nodes.find((n) => n.id === sessionId && n.kind === 'session');
      if (!node || !orch.edges.some((edge) => edge.from === node.id)) continue;
      this.lastAutoFireAt.set(key, now);
      void this.fireFromEntry(orch, node.id);
    }
  }

  /** 入口会话的自然回合直启一份 run（快照语义与 start() 相同，只是跳过首投）。 */
  private async fireFromEntry(orch: {
    id: number;
    name: string;
    projectId: number;
    nodes: OrchestrationNode[];
    edges: OrchestrationEdge[];
  }, entryId: string, payload = '', payloadEntry = false, trigger: OrchestrationTrigger = 'manual'): Promise<void> {
    const valid = validateOrchestration(orch);
    if (!valid.ok) return;
    const row = this.deps.runs.insert({
      orchestrationId: orch.id,
      orchestrationName: orch.name,
      projectId: orch.projectId,
      trigger,
    });
    const rt: Runtime = {
      id: row.id,
      orchestrationId: orch.id,
      projectId: orch.projectId,
      trigger,
      name: orch.name,
      nodes: orch.nodes,
      edges: orch.edges,
      state: { pending: {}, events: [] },
      deliveries: 0,
      forks: 0,
      inflight: 0,
      running: true,
      finishing: false,
    };
    this.runtime.set(rt.id, rt);
    this.emitRun(rt, 'running');
    await this.fireEdges(rt, entryId, payload, payloadEntry);
    this.maybeDone(rt);
  }

  /**
   * 阻塞触发源（herdr `agent wait` 参考）：会话挂起等人（问答/权限确认）时触发
   * 勾了 `onBlocked` 的节点。`{upstream}` = 待答问题原文（下游可据此裁决/代答）。
   * 只认 question/permission——switch 只锁输入框不锁 agent（sticky），不算等人干活。
   */
  onQuestionBlocked(input: {
    sessionId: string;
    kind: 'question' | 'permission' | 'switch';
    text: string;
  }): void {
    try {
      if (input.kind === 'switch') return;
      const now = Date.now();
      for (const orch of this.blockedIndex().get(input.sessionId) ?? []) {
        if (!orch.enabled || this.activeOf(orch.id)) continue;
        const key = `blocked:${orch.id}:${input.sessionId}`;
        if (now - (this.lastAutoFireAt.get(key) ?? 0) < AUTO_FIRE_COOLDOWN_MS) continue;
        const node = orch.nodes.find(
          (n) => n.id === input.sessionId && n.kind === 'session' && n.onBlocked,
        );
        if (!node || !orch.edges.some((edge) => edge.from === node.id)) continue;
        this.lastAutoFireAt.set(key, now);
        // payloadEntry=false：走判断链（condition/extract 对问题原文仍生效），
        // 但 {upstream} 取问题原文而非上一轮陈旧输出。
        void this.fireFromEntry(orch, node.id, input.text, false, 'blocked');
      }
    } catch {
      // 面缺席/库错误都不影响采集
    }
  }

  /** 可自然触发/阻塞触发的节点 → 编排索引（TTL 缓存：定义变更 10s 内生效）。 */
  private entryIndexCache: {
    at: number;
    autoFire: Map<string, OrchestrationRow[]>;
    blocked: Map<string, OrchestrationRow[]>;
  } | null = null;
  private lastAutoFireAt = new Map<string, number>();

  private nodeIndex(): {
    at: number;
    autoFire: Map<string, OrchestrationRow[]>;
    blocked: Map<string, OrchestrationRow[]>;
  } {
    if (this.entryIndexCache && Date.now() - this.entryIndexCache.at < ENTRY_INDEX_TTL_MS) {
      return this.entryIndexCache;
    }
    const autoFire = new Map<string, OrchestrationRow[]>();
    const blocked = new Map<string, OrchestrationRow[]>();
    for (const orch of this.deps.orchestrations.list()) {
      if (!orch.enabled) continue;
      const entries = new Set(
        graphDirections(orch.nodes, orch.edges).entries.map((n) => n.id),
      );
      for (const node of orch.nodes) {
        if (node.kind !== 'session') continue;
        if (entries.has(node.id) || node.autoFire) {
          const list = autoFire.get(node.id) ?? [];
          list.push(orch);
          autoFire.set(node.id, list);
        }
        if (node.onBlocked) {
          const list = blocked.get(node.id) ?? [];
          list.push(orch);
          blocked.set(node.id, list);
        }
      }
    }
    this.entryIndexCache = { at: Date.now(), autoFire, blocked };
    return this.entryIndexCache;
  }

  /**
   * 自然触发的节点资格：入口 session 恒可；中间 session 节点显式 `autoFire`
   * 才可（画布节点检查器开关）。webhook 节点永远不在列。
   */
  private entryIndex(): Map<string, OrchestrationRow[]> {
    return this.nodeIndex().autoFire;
  }

  /** 阻塞触发的节点资格：session 节点显式 `onBlocked`（入口也要领这个标记）。 */
  private blockedIndex(): Map<string, OrchestrationRow[]> {
    return this.nodeIndex().blocked;
  }

  /** 定时触发（装配侧 30s 一枪）：同一编排同分钟只 fire 一次、跑着的跳过。 */
  cronTick(now: Date = new Date()): number {
    let fired = 0;
    try {
      const key = minuteKey(now);
      for (const orch of this.deps.orchestrations.list()) {
        if (!orch.enabled || !orch.cron || orch.lastCronAt === key) continue;
        const schedule = parseCron(orch.cron);
        if (!schedule || !matchesMinute(schedule, now)) continue;
        // cron 只驱动 session 入口；webhook-only 的编排没有可定时的入口。
        const { entries } = graphDirections(orch.nodes, orch.edges);
        if (!entries.some((e) => e.kind === 'session')) continue;
        this.deps.orchestrations.setCronFired(orch.id, key);
        if (this.activeOf(orch.id)) continue;
        void this.start(orch.id, 'cron');
        fired++;
      }
    } catch {
      // 定时触发失败不影响下一拍
    }
    return fired;
  }

  /**
   * daemon 重启：进行中的 run **最小续跑**——从落库 state 重建 Runtime（pending
   * 原样保留，重启后目标会话的下一次回合照常消费推进）；定义已删/校验不过的
   * 才落 interrupted。state 每拍都落库，重建即无损（评审：agent 链以小时计，
   * 重启全丢太伤；不必 event sourcing）。
   */
  rearm(): void {
    try {
      for (const row of this.deps.runs.listRunning()) {
        const orch = this.deps.orchestrations.getById(row.orchestrationId);
        const valid = orch ? validateOrchestration(orch) : { ok: false as const };
        if (!valid.ok) {
          this.deps.runs.finish(row.id, 'interrupted', 'daemon restarted — definition gone');
          continue;
        }
        const rt: Runtime = {
          id: row.id,
          orchestrationId: row.orchestrationId,
          projectId: row.projectId,
          trigger: row.trigger,
          name: row.orchestrationName,
          nodes: orch!.nodes,
          edges: orch!.edges,
          state: row.state,
          deliveries: row.deliveries,
          forks: 0,
          inflight: 0,
          running: true,
          finishing: false,
        };
        this.runtime.set(rt.id, rt);
        this.emitRun(rt, 'running');
      }
    } catch {
      // 恢复失败留待下次
    }
    try {
      this.deps.runs.prune();
    } catch {
      // 清理失败不影响启动
    }
  }

  /** terminated 补射（挂 SessionSweeper 同 tick）：待回目标判死 → 复活或丢弃。 */
  sweepTerminated(snapshot?: {
    rows: readonly SessionRow[];
    liveness: Map<string, boolean>;
  }): number {
    let touched = 0;
    try {
      const hasPending = [...this.runtime.values()].some(
        (rt) => rt.running && Object.values(rt.state.pending).some((list) => list.length > 0),
      );
      if (!hasPending) return 0;
      const liveness = snapshot?.liveness ?? this.deps.livenessOf?.() ?? combinedLivenessOf();
      const rows = new Map(
        (snapshot?.rows ?? this.deps.sessions.listWithCounts()).map((r) => [r.sessionId, r] as const),
      );
      const now = Date.now();
      for (const rt of [...this.runtime.values()]) {
        if (!rt.running) continue;
        for (const [sessionId, list] of Object.entries(rt.state.pending)) {
          if (list.length === 0) continue;
          const row = rows.get(sessionId);
          if (row && pidAliveOf(row, liveness) !== false) {
            // 活着但陈滞：最老一条待回超过时限 → 该会话的 pending 全部作废
            // （run 落 failed，释放「同编排单 run」闸——不然编排静默失能）。
            const oldest = Date.parse(list[0]!.at);
            if (Number.isFinite(oldest) && now - oldest > PENDING_STALE_MS) {
              this.staleOut(rt, sessionId, list[0]!.at);
              touched++;
            }
            continue;
          }
          void this.reviveOrDrop(rt, sessionId);
          touched++;
        }
      }
    } catch {
      return touched;
    }
    return touched;
  }

  /** pending 陈滞收尾：作废该会话全部待回并落 failed（原因带最老待回的时刻）。 */
  private staleOut(rt: Runtime, sessionId: string, oldestAt: string): void {
    const hours = ((Date.now() - Date.parse(oldestAt)) / 3_600_000).toFixed(1);
    this.dropPending(
      rt,
      sessionId,
      `pending stale ${hours}h (oldest ${oldestAt}) — target alive but never turned; run failed to release the single-run gate`,
    );
    this.finish(rt, 'failed', `pending stale on ${sessionId} (${hours}h) — run aborted`);
  }

  /** ensureOpen 单飞：并发的多条边/多个 run 对同一会话只拉起一次。 */
  ensureOpenOnce(
    sessionId: string,
  ): Promise<{ ok: true; ack?: 'session-start' | 'registry' } | { ok: false; error: string }> {
    const existing = this.opening.get(sessionId);
    if (existing) return existing;
    const task = (
      this.deps.ensureOpen?.(sessionId) ??
      Promise.resolve({ ok: true } as { ok: true; ack?: 'session-start' | 'registry' })
    ).finally(() => this.opening.delete(sessionId));
    this.opening.set(sessionId, task);
    return task;
  }

  private async reviveOrDrop(rt: Runtime, sessionId: string): Promise<void> {
    const opened = await this.ensureOpen(sessionId);
    if (opened.ok || !rt.running) return;
    this.dropPending(rt, sessionId, `pending dropped — session is not running: ${opened.error}`);
    this.maybeDone(rt);
  }

  /**
   * fan-out：把 `from` 的所有出边各投一次。每条边先渲染变量——`{upstream}` =
   * 上游这一轮最终输出（webhook 入口 = 触发载荷），`{summary}` = 按边的提取指令
   * fork 出的结果（失败回落 `{upstream}`，都没有则占位残留 → 记失败不投），
   * `{session}` = 上游会话名。webhook 入口的载荷直接拼在正文后（不渲染）。
   * 条件边先整批判定（一次 fork 出全边路由，token ÷N），再按判定结果投递。
   */
  private async fireEdges(
    rt: Runtime,
    from: string,
    payload = '',
    payloadEntry = payload !== '',
  ): Promise<void> {
    const edges = rt.edges.filter((edge) => edge.from === from);
    if (edges.length === 0) {
      this.maybeDone(rt);
      return;
    }
    const rawUpstream = payload || (this.deps.deliverer.lastTurnOutput?.(from)?.output ?? null);
    // 三本账统一后 carry 与判断证据同口径：32k 触顶头尾各半（不再「截前段加省略
    // 号」的半截硬裁——结尾是结论，丢了误下游）。扇入并置（见下方 judge 状态）。
    const upstream = rawUpstream ? judgeUpstreamOf(rawUpstream).text : null;
    // 扇入证据并置（2026-11-12 裁决）：fan-in 目标的出边判断不该只看单边上游——
    // 目标会话已送达、尚未消费的其余投递正文（deliverer 在途行）与当前边的
    // {upstream} 拼合成判断 state，多上游结论并置裁决；载荷入口（webhook）与
    // 无在途投递时不并置（判据自然回单边证据）。
    const fanIn = !payload ? (this.deps.deliverer.pendingTextsOf?.(from) ?? []) : [];
    const fanInOthers = fanIn.filter((t) => t !== rawUpstream);
    const judgeText =
      fanInOthers.length > 0
        ? [
            rawUpstream,
            `[weave: fan-in context — ${fanInOthers.length} other pending deliveries to this node]`,
            ...fanInOthers,
          ]
            .filter((part) => part != null)
            .join('\n\n')
        : rawUpstream;
    // 判断证据（when 快捷出口 + condition）用独立的宽预算：决策模型只看得到这份文本。
    const judgeUpstream = judgeText
      ? judgeUpstreamOf(judgeText)
      : { text: null as string | null, truncated: false };
    const session = this.deps.sessions.getBySessionId(from)?.title || from;

    // 判提合一（双形 fork，2026-11-12 批 2）：非载荷路径把本轮**全部**边的判断与
    // 提炼一次出齐——条件走三级链（决策模型快裁 → 组合 fork → 文本兜底），提炼
    // 与判断并批同一次组合 fork（模型放行的只提炼：prompt 无判断节；模型缺席/
    // 判不准的判提合一：一次 JSON 出 answers+briefs）。fork 预算闸经 forkGate 挂
    // 进内核（每次实际烧 fork 前过闸），不再逐边领名额。
    // 载荷路径（webhook/trigger 入口）没有会话可问，只有纯直投语义。
    const items: EvalBatchItem[] = [];
    if (!payloadEntry) {
      for (const edge of edges) {
        const fast = whenFastPathOf(edge, judgeUpstream.text);
        if (!fast && !edge.condition?.trim() && edge.when?.trim()) continue; // 纯 when 未命中：拦下，不烧 fork
        const condition = !fast && edge.condition?.trim() ? edge.condition.trim() : null;
        const summarize = edge.extract?.trim() || null;
        if (!condition && !summarize) continue;
        items.push({
          key: edge.id,
          ...(condition ? { condition } : {}),
          ...(summarize ? { summarize } : {}),
        });
      }
    }
    const outcomes = new Map<string, EvalBatchOutcome>();
    if (items.length > 0) {
      const batch = await this.kernelOf().evaluateBatch({
        sessionId: from,
        items,
        upstream: judgeUpstream.text,
        forkGate: () => this.takeFork(rt),
      });
      for (const [key, value] of batch) outcomes.set(key, value);
    }

    await Promise.allSettled(
      edges.map(async (edge) => {
        if (payloadEntry) {
          // webhook 入口：{upstream} = 触发载荷；模板没引用它就把载荷拼在正文后
          // （载荷不静默丢弃），正文空 = 只转发载荷。
          const rendered = renderEdgeText(edge.text, {
            upstream: payload,
            summary: payload,
            session: from,
          });
          const text = edge.text.includes('{upstream}')
            ? rendered
            : joined(rendered, payload);
          return deliverEdge(this, rt, { from, to: edge.to, edgeId: edge.id, text });
        }
        // when 快捷出口（2026-11-12 降权裁决）：命中 = 证据已足、跳过判断直接
        // 放行（省一次模型/fork），不落 stage 事件。不命中时条件边照常进判断链；
        // 纯 when 边不命中维持旧拦截（配置 when 即明示过滤意图）。
        const fastPath = whenFastPathOf(edge, judgeUpstream.text);
        const outcome = outcomes.get(edge.id);
        if (!fastPath && edge.condition?.trim()) {
          // 放行与拦下都落痕：谁判的（model/fork/text）、依据、截断注记。
          this.record(rt, {
            from,
            to: edge.to,
            edgeId: edge.id,
            ok: outcome?.ok ?? false,
            stage: 'condition',
            ...(outcome?.ok
              ? {}
              : { error: outcome?.reason ?? 'condition not satisfied — delivery blocked' }),
            ...(outcome ? { source: outcome.source } : {}),
            ...this.conditionDetail(outcome?.detail, judgeUpstream.truncated),
          });
          if (!outcome?.ok) return;
        } else if (!fastPath && !edge.condition?.trim() && edge.when?.trim()) {
          this.record(rt, {
            from,
            to: edge.to,
            edgeId: edge.id,
            ok: false,
            stage: 'condition',
            error: 'pre-filter no match — upstream output lacks all keywords',
          });
          return;
        }
        const text = renderEdgeText(edge.text, {
          upstream,
          summary: outcome?.summary ?? upstream,
          session,
        });
        if (UNRESOLVED_VAR.test(text)) {
          this.record(rt, {
            from,
            to: edge.to,
            edgeId: edge.id,
            ok: false,
            error: 'unresolved template variable — no upstream output and no extract result',
          });
          return;
        }
        return deliverEdge(this, rt, { from, to: edge.to, edgeId: edge.id, text });
      }),
    );
    this.maybeDone(rt);
  }


  /** 判断事件的 detail：判断依据 + 截断注记（有一样记一样，误判可诊断）。 */
  private conditionDetail(detail: string | undefined, truncated: boolean): { detail?: string } {
    const parts = [
      detail,
      truncated ? `state truncated to ${JUDGE_UPSTREAM_MAX_CHARS} chars` : null,
    ].filter(Boolean);
    return parts.length > 0 ? { detail: parts.join(' — ') } : {};
  }


  /** 投递预算：到顶即 failed（环路兜底）。 */
  checkBudget(rt: Runtime): void {
    if (rt.deliveries >= (this.deps.maxDeliveries ?? ORCH_MAX_DELIVERIES)) {
      this.finish(rt, 'failed', `delivery budget exceeded (${ORCH_MAX_DELIVERIES})`);
    }
  }

  /**
   * fork 预算闸：condition/extract 的无头回合都从这里领名额——到顶后不再烧
   * token（extract 回落 {upstream}、condition 拦下并记原因），run 不因此失败。
   */
  takeFork(rt: Runtime): boolean {
    if (rt.forks >= ORCH_MAX_FORKS) return false;
    rt.forks++;
    return true;
  }

  /** 判提合一内核（fireEdges 边级与记忆出口共用一个装法，fork 预算闸各自挂）。 */
  kernelOf() {
    return createDecisionKernel({
      decisionModel: this.deps.decisionModel,
      fork: {
        supports: (sessionId) => this.deps.supportsExtract?.(sessionId) ?? false,
        extract: (input) => this.deps.extract?.(input) ?? Promise.resolve(null),
      },
    });
  }

  record(rt: Runtime, input: RecordInput): void {
    if (!rt.running) return;
    const event: RunEvent = {
      at: new Date().toISOString(),
      from: input.from,
      to: input.to,
      edgeId: input.edgeId,
      ok: input.ok,
      ...(input.error ? { error: input.error } : {}),
      ...(input.stage ? { stage: input.stage } : {}),
      ...(input.ms === undefined ? {} : { ms: input.ms }),
      ...(input.source ? { source: input.source } : {}),
      ...(input.detail ? { detail: input.detail } : {}),
    };
    rt.state.events.push(event);
    // 日志行内事件上限：长期跑的大图不把 state 撑爆（保留最近的）。
    if (rt.state.events.length > 200) rt.state.events.splice(0, rt.state.events.length - 200);
    this.persist(rt);
    this.deps.bus.emit({
      kind: 'orchestration.delivery',
      orchestrationId: rt.orchestrationId,
      runId: rt.id,
      edgeId: input.edgeId,
      from: input.from,
      to: input.to,
      ok: input.ok,
      ...(input.error ? { error: input.error } : {}),
      deliveries: rt.deliveries,
      pendingCounts: pendingCountsOf(rt.state),
      at: event.at,
    });
  }

  private maybeDone(rt: Runtime): void {
    if (!rt.running || rt.finishing || rt.inflight > 0) return;
    if (Object.values(rt.state.pending).some((list) => list.length > 0)) return;
    rt.finishing = true;
    // 判定/defer 事件的 ok 不算「有成功投递」（它们没投东西）——只有真投递计。
    const delivered = rt.state.events.some((event) => event.ok && event.stage === undefined);
    if (
      !delivered &&
      rt.state.events.length > 0 &&
      rt.state.events.every((e) => e.stage === 'condition')
    ) {
      // 每条出边都被条件拦下：判断按预期工作，不是失败——run 正常落定。
      this.finish(rt, 'done');
      return;
    }
    const lastError = [...rt.state.events].reverse().find((event) => !event.ok)?.error ?? null;
    this.finish(rt, delivered ? 'done' : 'failed', delivered ? null : (lastError ?? 'no delivery succeeded'));
  }

  private finish(rt: Runtime, status: Exclude<OrchestrationRunStatus, 'running'>, error: string | null = null): boolean {
    if (!rt.running) return false;
    rt.running = false;
    if (!this.deps.runs.finish(rt.id, status, error, rt.state)) return false;
    this.runtime.delete(rt.id);
    this.emitRun(rt, status);
    try {
      this.deps.runs.prune();
    } catch {
      // 清理失败不影响落定
    }
    return true;
  }

  private persist(rt: Runtime): void {
    this.deps.runs.updateState(rt.id, rt.state, rt.deliveries);
    this.emitRun(rt, 'running');
  }

  private emitRun(rt: Runtime, status: OrchestrationRunStatus): void {
    this.deps.bus.emit({
      kind: 'orchestration.run',
      orchestrationId: rt.orchestrationId,
      runId: rt.id,
      status,
      trigger: rt.trigger,
      deliveries: rt.deliveries,
      pendingCounts: pendingCountsOf(rt.state),
      at: new Date().toISOString(),
    });
  }

  private dropPending(rt: Runtime, sessionId: string, error: string): void {
    delete rt.state.pending[sessionId];
    this.record(rt, { from: '', to: sessionId, edgeId: '', ok: false, error });
  }

  private activeOf(orchId: number): Runtime | undefined {
    return [...this.runtime.values()].find((rt) => rt.running && rt.orchestrationId === orchId);
  }

  aliveOf(sessionId: string): boolean | null {
    const row = this.deps.sessions.listWithCounts().find((r) => r.sessionId === sessionId);
    if (!row) return false;
    const liveness = this.deps.livenessOf?.() ?? combinedLivenessOf();
    return pidAliveOf(row, liveness);
  }

  /**
   * 人在场判据：目标闲着（回合已收）且最近 USER_PRESENT_WINDOW 内有过事件
   * （用户刚在看/正要打字）。回合开着不判在场——投递走队列/直投不扰回合；
   * 只挡「闲会话被层② 击键突袭」这一种打断。
   */
  userPresent(sessionId: string): boolean {
    if (this.deps.sessions.turnOpenOf(sessionId)) return false;
    const row = this.deps.sessions.listWithCounts().find((r) => r.sessionId === sessionId);
    if (!row) return false;
    const seen = Date.parse(row.lastSeenAt);
    return Number.isFinite(seen) && Date.now() - seen < USER_PRESENT_WINDOW_MS;
  }

  private async ensureOpen(sessionId: string): Promise<{ ok: true } | { ok: false; error: string }> {
    if (!this.deps.ensureOpen) return { ok: false, error: 'terminal auto-open unavailable' };
    try {
      return await this.deps.ensureOpen(sessionId);
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }
}
