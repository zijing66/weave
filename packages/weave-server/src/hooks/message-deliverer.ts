import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import type { Harness } from '@weavecode/core';
import {
  pidAliveOf,
  type CommandInputMode,
  type MessagingSurface,
  type MessageMeta,
  type RewindPoint,
} from '@weavecode/harness';
import { combinedLivenessOf } from '../daemon/liveness.js';
import type { SessionTerminal } from '../daemon/opener.js';
import { isImageMediaType } from '../repositories/uploads.js';
import { messagingSurfaceFor } from '../surfaces.js';
import type { HookEventBus } from './bus.js';
import { ACK_STALL_RELEASE_MS, type AckGate } from './delivery/ack-gate.js';
import type { ChannelAttemptDeps } from './delivery/channels.js';
import { MessageStore } from './delivery/message-store.js';
import { PaneLocator } from './delivery/pane-locator.js';
import { sendToPeer } from './delivery/peer.js';
import {
  deliverHeadless,
  deliverInject,
  deliverPrompt,
  failQueuedOffline,
  queueEntry,
  rearmSubmitProbe,
  settleRestoredDelivery,
} from './delivery/prompt.js';
import { DeliveryQueue, type QueueHost } from './delivery/queue-flush.js';
import { SessionControls } from './delivery/session-controls.js';
import { SurfaceResolver } from './delivery/surface-resolver.js';
import {
  INBOX_READY_POLL_MS,
  type AnswerResult,
  type MessageAttachment,
  type MessageDelivererDeps,
  type PipeMessage,
  type PromptTerminal,
  type SendInput,
  type SendResult,
  type SessionDeliveryDiagnosis,
} from './delivery/types.js';
import { HeadlessRunner } from './headless-runner.js';
import { INBOX_TARGETS_FILE, InboxSocketRegistry } from './inbox-socket.js';
import { hooksRoot } from './mirror.js';
import { readPromptbox } from './promptbox.js';

export * from './delivery/types.js';
export { promptTailOf, screenPasteFolded, screenTailMatches } from './delivery/probe.js';

/**
 * 消息域投递器（消息域重塑：纯递送管道，非记录系统）——消息不落任何 DB 行，
 * 唯一归宿是目标会话自己的转录；weave 仅投递前短暂持有：
 *
 *   prompt  → 层①-a 会话本地 inbox socket 直投（harness 声明才可用；手动面排除）
 *             层① 原生 peer 消息中继（claude SendMessage，经受限 headless 进程）
 *             层② 终端 send-text 兜底（无原生机制的 harness；TerminalBackend 通道）
 *             层③ promptbox 队列（`<dataDir>/hooks/promptbox/<shard>.jsonl`，送达即删行）
 *   inject  → outbox 顺延注入（fire-and-forget，随目标会话下一拍 hook 事件送达）
 *   headless → 无头强制回合（running → 终态）
 *   auto    → turnOpen 忙 → inject（绝不无头抢占）；闲 → headless
 *
 * 内存态注册表只放「pending 之后」的消息（投递中 / headless 在途 / 终态结果）；
 * pending 只存在于 promptbox 文件。重启即丢 headless 终态 = 显式高级选项的
 * 已文档代价。通道规格全部来自 MessagingSurface 能力面，本类不含 harness 硬编码。
 *
 * 层③ 只收「还有可能送达」的行：三层全无通路且目标已判死（claude 注册表
 * `pidAlive === false`）时**不入队**，落 failed + `reason: 'offline'`（web 出中文
 * 说明）——死会话的队列行永远不会被取走，排在那里只是骗人。判不动（null）不猜，
 * 照旧入队。
 *
 * **同一会话严格按发送顺序投递**（顺序即真相：到达顺序错乱比慢一拍更糟）：
 * 队头还压着（上一条终端投递没回执 / 队列有积压 / 泵在推进）时新消息只入队尾，
 * 由冲洗泵一条条推进；终端层把一条贴进输入框后必须等它的 UPS 回执才发下一条
 * ——再贴一份会在同一个框里叠成一段，两条消息并成一条提交（直投/中继不压：
 * 交出去即进入会话自己的队列，会话按序处理）。
 *
 * send() 校验失败同步返回错误码；成功立即返回（inject 已落 outbox，headless
 * 「已启动」，prompt 视层可用性返回 delivering/pending），终态经回调后台落定，
 * 绝不 throw 出 send()。
 */
export class MessageDeliverer implements QueueHost {
  readonly deps: MessageDelivererDeps;
  readonly hooksDir: string;
  readonly headless: HeadlessRunner;
  readonly inboxSockets: InboxSocketRegistry;
  private readonly paneLocator: PaneLocator;
  private readonly surfaces: SurfaceResolver;
  private readonly store: MessageStore;
  private readonly queue: DeliveryQueue;
  private readonly controls: SessionControls;

  get memory(): Map<string, PipeMessage> {
    return this.store.memory;
  }

  get stalled(): Map<string, { messageId: string; reason: 'unacked' | 'failed' }> {
    return this.store.stalled;
  }

  get awaitingAck(): Map<string, string> {
    return this.store.awaitingAck;
  }

  get gate(): AckGate {
    return this.store.gate;
  }

  get queuedSessions(): Set<string> {
    return this.queue.queuedSessions;
  }

  /** 未建档实例解析面（读端点会话归属闸与 send() 共用同一工厂——start.ts 装配
   *  经它把闸挂到 WeaveServerDeps，不再复制第二份实例账查法）。 */
  get unboundInstanceOf(): MessageDelivererDeps['unboundInstanceOf'] {
    return this.deps.unboundInstanceOf;
  }

  constructor(deps: MessageDelivererDeps) {
    this.deps = deps;
    this.headless =
      deps.headless ?? new HeadlessRunner({ spawnImpl: deps.spawnImpl, killImpl: deps.killImpl });
    this.hooksDir = deps.hooksDir ?? hooksRoot();
    // 直投凭据落盘：**只解 daemon 自己的重启**（凭据活在会话进程里，重启不动它），
    // 会话自己重启/resume 换了 socket 靠下一次 hook 事件覆盖（连不上即回落）。
    this.inboxSockets = new InboxSocketRegistry(join(this.hooksDir, INBOX_TARGETS_FILE));
    this.paneLocator = new PaneLocator({
      hooksDir: this.hooksDir,
      sessions: deps.sessions,
      projects: deps.projects,
      livenessOf: deps.livenessOf,
      harnessOfSession: (sessionId) =>
        this.surfaceOfSession(sessionId)?.harness ?? deps.unboundInstanceOf?.(sessionId)?.harness ?? null,
      terminalChannel: () => this.terminalChannel(),
    });
    this.surfaces = new SurfaceResolver({
      hookEvents: deps.hookEvents,
      sessions: deps.sessions,
      surfaceFor: deps.surfaceFor,
      rewindSurfaceFor: deps.rewindSurfaceFor,
      commandsFor: deps.commandsFor,
      terminal: deps.terminal,
      blockedByQuestion: deps.blockedByQuestion,
      transcriptPathOf: deps.transcriptPathOf,
      unboundInstanceOf: deps.unboundInstanceOf,
      paneLocator: this.paneLocator,
    });
    this.store = new MessageStore({
      hooksDir: this.hooksDir,
      sessions: deps.sessions,
      projects: deps.projects,
      hookEvents: deps.hookEvents,
      emit: (m) => this.bus(m),
      commandModeOf: (sessionId, text) => this.commandModeOf(sessionId, text),
      hasQueued: (sessionId) => this.hasQueued(sessionId),
      scheduleFlushContinuation: (sessionId) => this.scheduleFlushContinuation(sessionId),
      ackStallMs: deps.ackStallMs,
      ackStallReleaseMs: deps.ackStallReleaseMs,
      commandAckGraceMs: deps.commandAckGraceMs,
      visibleTtlMs: deps.visibleTtlMs,
    });
    this.queue = new DeliveryQueue(this, this.hooksDir);
    this.controls = new SessionControls({
      deps,
      surfaces: this.surfaces,
      paneLocator: this.paneLocator,
      emit: (m) => this.bus(m),
    });
    // 重启前在途的层② prompt：探针协程随旧进程死了——重启即重新布防（ pane 重定位
    // + 同一套正面证据循环），「已发出未回执」不再因重启漏补（2026-11-25 实测）。
    // delivering 也纳入：投递后 2s 内就重启的话行还没落成 delivered（2026-11-26
    // 实测：布防拍撞上重启窗，正文进框后无人补 CR）。探针每拍自验状态，行若
    // 已终态会自然退出。
    const releaseMs = deps.ackStallReleaseMs ?? ACK_STALL_RELEASE_MS;
    for (const msg of this.memory.values()) {
      // 恢复的 delivering 行 = 投递协程随旧进程死了（2026-11-30 实测：投递拍撞上
      // tsx watch 重启窗，行永远停在「投递中」、还占着 awaitingAck 闸把该会话
      // 队列永久冻住）。探针窗口（能认出框中正文并补 CR）过后仍未回执 → 落
      // delivered + stale（疑似未送达、可重发），并释放回执闸。
      if (msg.status === 'delivering' && msg.acked !== true) {
        const timer = setTimeout(() => settleRestoredDelivery(this, msg.id), releaseMs + 5_000);
        timer.unref?.();
      }
      if (msg.via !== 'terminal' || (msg.status !== 'delivered' && msg.status !== 'delivering')) {
        continue;
      }
      // 已 acked 的 delivering 行不补 CR（正文已进会话），但要收尾成 delivered
      //（探针/ack-gate 都够不着它的时序盲区：回执落在重启窗里，协程死了没人落定）。
      if (msg.acked === true) {
        if (msg.status === 'delivering') {
          const done: PipeMessage = { ...msg, status: 'delivered', settledAt: new Date().toISOString() };
          this.memory.set(msg.id, done);
          this.armAckWatch(done);
        }
        continue;
      }
      void rearmSubmitProbe(this, msg);
    }
    this.gate.onAutoRelease = (sessionId, messageId) => {
      // 层② 行到点落 stale（回执没来 = 很可能那记 CR 被吞、正文还压在输入框里）：
      // 探针窗结束时曾认「读不到证据就不补」——这里给最后一记兜底：正文若在框，
      // 一记 CR 直接救活（UPS 核销）；不在框，空框 CR 无副作用。与提交确认探针
      // 同源（等价于人手重发按钮那一下），不是新的自动补打场景。
      const msg = this.memory.get(messageId);
      if (msg && msg.via === 'terminal' && msg.status === 'delivered' && msg.acked !== true && msg.mode === 'prompt') {
        void rearmSubmitProbe(this, msg);
      }
      this.scheduleFlushContinuation(sessionId);
    };
  }

  /**
   * 裁决表（规格顺序）：session 404 → harness 无法判定 400 → 按模式落通道
   * （auto 忙闲 / prompt 层可用性）→ 通道不支持 409+reason → 无项目 400/404 →
   * headless 被占 409。通过后发号、广播 message.created 并立即投递。
   */
  async send(input: SendInput): Promise<SendResult> {
    // 跨机分流（D8 MessageRouter 特例，F1）：目标形如 `peer:<peerName>/<sessionId>`
    // 且不在本地 sessions → 查 peer 表按名解析 → 转发对端 /federation/call inject。
    // 只在明确给出 peer 目标时走远程，不做模糊匹配；对端拒绝/不可达如实报错。
    if (input.toSessionId.startsWith('peer:')) {
      return sendToPeer(input, this.deps);
    }
    // 未建档实例（懒建档宿主占位会话，sessionId = instanceId）：无库行无事件，
    // harness 归属从实例账取；projectId 同源。有实例行就继续走通道裁决。
    const unbound = this.deps.unboundInstanceOf?.(input.toSessionId) ?? null;
    const session = this.deps.sessions.getBySessionId(input.toSessionId);
    if (!session && !unbound) return { ok: false, status: 404, error: 'Session not found' };

    const surface = unbound
      ? this.deps.surfaceFor?.(unbound.harness) ?? messagingSurfaceFor(unbound.harness)
      : this.surfaceOfSession(input.toSessionId);
    if (!surface) {
      return { ok: false, status: 400, error: 'Session has no hook events to determine its harness' };
    }

    // 附件随 prompt 的对齐面归 harness（`attach`）：哪些类型收、怎么引用都由它答
    const attachments: MessageAttachment[] = input.attachments ? [...input.attachments] : [];
    if (attachments.length > 0) {
      if (!surface.attach) return { ok: false, status: 409, error: 'This harness cannot receive attachments' };
      if (attachments.some((a) => isImageMediaType(a.mediaType)) && !surface.attach.kinds.includes('image')) {
        return { ok: false, status: 409, error: 'This harness cannot receive images' };
      }
      if (attachments.some((a) => !isImageMediaType(a.mediaType)) && !surface.attach.kinds.includes('file')) {
        return { ok: false, status: 409, error: 'This harness cannot receive file attachments' };
      }
    }

    const channel = this.surfaces.channelFor(input.mode, input.toSessionId, surface);
    if (typeof channel !== 'string') return { ok: false, status: 409, error: channel.reason };

    // 所有通道都需要项目：inject 用 token 分片 outbox，headless 用 path 做 cwd，
    // prompt 用 token 分片 promptbox + 层② 的 pane cwd 匹配。
    const projectId = session?.projectId ?? unbound?.projectId ?? null;
    if (projectId == null) {
      return { ok: false, status: 400, error: 'Session is not bound to a project' };
    }
    const project = this.deps.projects.getById(projectId);
    if (!project) return { ok: false, status: 404, error: 'Project not found' };

    if (channel === 'headless' && this.headless.isBusy(input.toSessionId)) {
      return { ok: false, status: 409, error: 'Session already has a running run' };
    }

    const meta: MessageMeta = {
      fromLabel: input.fromKind === 'session' ? `session ${input.fromSessionId ?? 'unknown'}` : input.fromKind,
      at: input.at ?? new Date().toISOString(),
      mode: channel,
    };
    const entry: PipeMessage = {
      id: randomUUID(),
      sessionId: input.toSessionId,
      text: input.text,
      ...(attachments.length > 0 ? { attachments } : {}),
      mode: input.mode,
      oneWay: input.oneWay === true,
      ...(input.forceTerminal === true ? { forceTerminal: true } : {}),
      channel,
      status: 'pending',
      at: meta.at,
    };
    // 队头还压着（等回执 / 有积压 / 泵在推进 / 另一条直投还在途中）→ 只能排到队尾：
    // 越过前面那条先投，到达顺序就和发送顺序不一致了。抢占是同步的，两个并发请求
    // 只有一个拿得到直投权。
    const queuedAhead = channel === 'prompt' && !this.queue.tryStartSend(entry.sessionId);
    if (queuedAhead) {
      queueEntry(this, entry, project.token);
      this.scheduleFlushContinuation(entry.sessionId);
    }
    let result: SendResult;
    if (queuedAhead) {
      result = { ok: true, messageId: entry.id, status: 'pending', message: entry };
    } else if (channel === 'inject') {
      result = deliverInject(this, entry, project.token, meta, surface);
    } else if (channel === 'headless') {
      result = deliverHeadless(this, entry, project.path, meta, surface);
    } else {
      try {
        result = await deliverPrompt(
          this,
          entry,
          // 占位会话无库行：pane 定位只用到 id/title 两字段，合成之
          //（title null = 跳过标题启发式，直接走 paneOfSession 实例锚）。
          session ?? { sessionId: input.toSessionId, title: null },
          project,
          surface,
        );
      } finally {
        this.queue.endSend(entry.sessionId);
      }
    }
    // 诱导登记（outbox 写入单点，唯一咽喉）：非 manual 来源的成功投递都会让
    // 目标会话出一个回合——登记它，天然回合判定据此豁免（一次性核销）。
    if (result.ok && (input.origin ?? 'manual') !== 'manual') {
      this.registerInduction(input.toSessionId);
    }
    // created 广播放在**在途状态建立之后**：它同时是派生面（在途角标推送）的重算
    // 依据，早发会让刚进在途的消息漏一拍（投递中的消息不上角标）。
    this.bus({
      kind: 'message.created',
      messageId: entry.id,
      sessionId: entry.sessionId,
      mode: entry.mode,
      at: entry.at,
    });
    return result;
  }

  /**
   * hook 旁路上报的会话 inbox 目标（内存态；socket 空 = 该会话此刻不可直投）。
   * token 只在此存活，不落库、不进 UI、不写日志。
   */
  noteInboxSocket(sessionId: string, target: { socket: string; token: string | null } | null): void {
    this.inboxSockets.set(sessionId, target);
  }

  /**
   * 等会话的 inbox 凭据就位（投递方刚把会话拉起来时用）：凭据由会话自己的 hook
   * 进程随首个事件旁路上报，故按内存态轮询、到点即放弃。**只问有没有、不真连**
   * ——连不连得上由 `tryInboxDeliver` 现试现回落。机制缺席（无 `promptInbox`）或
   * 该平台要求 token 而凭据里没有 → 立刻 false，白等没有意义。
   */
  async awaitInboxReady(sessionId: string, timeoutMs: number): Promise<boolean> {
    const spec = this.surfaceOfSession(sessionId)?.promptInbox ?? null;
    if (!spec) return false;
    const ready = (): boolean => {
      const target = this.inboxSockets.get(sessionId);
      return !!target && (!spec.requiresAuthOn(process.platform) || !!target.token);
    };
    const deadline = Date.now() + timeoutMs;
    while (!ready()) {
      if (Date.now() >= deadline) return false;
      await new Promise((resolve) => setTimeout(resolve, INBOX_READY_POLL_MS));
    }
    return true;
  }

  /**
   * 会话退出（`SessionEnd` 到达）：旁路事实随进程作废——inbox 凭据出盘（旧 socket
   * 已死，留着只会让下一次投递白试一轮）、pane 定位清（窗口随会话关）。**会话行与
   * 它的对话照常保留**（那是历史，不是旁路事实），所以不走 `forgetSession` 的删会话
   * 级联；压队的行此刻也已成死信 → 一并按 offline 落定（同 A 的口径）。
   *
   * `handoff` = 同一 TUI 里 `/resume` 换会话（`SessionEnd{reason:'resume'}`）：
   * 进程没死，pane 归接班会话——不关 pane（关掉就是杀掉刚 resume 出来的会话），
   * 并把此前被旧会话挡住的那个会话认作正主（同一份 env）。
   */
  sessionExited(sessionId: string, opts: { handoff?: boolean } = {}): void {
    this.inboxSockets.forget(sessionId);
    this.paneLocator.detach(sessionId, opts);
    this.awaitingAck.delete(sessionId); // 进程没了，这一条的回执再也不会到
    this.store.forgetInduction(sessionId); // 被诱导的回合不会再来了
    const session = this.deps.sessions.getBySessionId(sessionId);
    const project = session?.projectId == null ? null : this.deps.projects.getById(session.projectId);
    if (!project) return;
    const entries = readPromptbox(this.hooksDir, project.token).filter((e) => e.sessionId === sessionId);
    failQueuedOffline(
      this,
      sessionId,
      entries.filter((e) => !this.queue.dismissedIds.has(e.id)),
    );
  }

  /**
   * 会话级投递诊断（只读内存态 + 既有 repo，纯现算）：三通道各自「现在能不能投」
   * + 队列积压/暂停闸。判定条件集就是投递路径的可用前提，不另立第二份事实源。
   *
   * 只回布尔与枚举——**socket 地址与 token 永不出栈**（与「凭据不进 UI/日志」同口径）。
   */
  diagnose(sessionId: string): SessionDeliveryDiagnosis {
    const surface = this.surfaceOfSession(sessionId);
    const row = this.deps.sessions.livenessRowOf(sessionId);
    const alive = row ? pidAliveOf(row, this.deps.livenessOf?.() ?? combinedLivenessOf()) : null;

    const inboxSpec = surface?.promptInbox ?? null;
    const target = this.inboxSockets.get(sessionId);
    const inbox: SessionDeliveryDiagnosis['inbox'] = !inboxSpec
      ? { status: 'unavailable', reason: 'no-mechanism' }
      : !target
        ? { status: 'unavailable', reason: 'no-credentials' }
        : inboxSpec.requiresAuthOn(process.platform) && !target.token
          ? { status: 'unavailable', reason: 'auth-token-required' }
          : { status: 'ready', reason: null };

    const queue: SessionDeliveryDiagnosis['queue'] = !surface?.queuedPrompt
      ? { status: 'unavailable', reason: 'no-mechanism' }
      : { status: 'ready', reason: null };

    const peer = surface?.prompt?.resolve(sessionId) ?? null;
    const relay: SessionDeliveryDiagnosis['relay'] = !surface?.prompt
      ? { status: 'unavailable', reason: 'no-mechanism' }
      : peer
        ? { status: 'ready', reason: null }
        : { status: 'unavailable', reason: 'no-peer-name' };

    const paneEnvReported = this.paneLocator.known(sessionId);
    const terminal: SessionDeliveryDiagnosis['terminal'] = !this.terminalChannel()
      ? { status: 'unavailable', reason: 'no-backend' }
      : paneEnvReported
        ? { status: 'ready', reason: null }
        : this.paneLocator.hasConflict(sessionId)
          ? { status: 'unavailable', reason: 'pane-env-conflict' }
          : { status: 'unknown', reason: 'no-pane-env' };

    const session = this.deps.sessions.getBySessionId(sessionId);
    const project = session?.projectId == null ? null : this.deps.projects.getById(session.projectId);
    const pending = project
      ? readPromptbox(this.hooksDir, project.token).filter((e) => e.sessionId === sessionId).length
      : 0;

    return {
      alive,
      inbox,
      queue,
      relay,
      terminal,
      paneEnvReported,
      pending,
      stalled: this.gate.isStalled(sessionId),
    };
  }

  getMessage(id: string): PipeMessage | null {
    return this.store.getMessage(id);
  }

  markCompleted(messageId: string): boolean {
    return this.store.markCompleted(messageId);
  }

  statusOf(sessionId: string, messageId: string): PipeMessage | null {
    return this.store.statusOf(sessionId, messageId);
  }

  listVisible(sessionId: string): PipeMessage[] {
    return this.store.listVisible(sessionId);
  }

  listInflightCounts(): Map<string, number> {
    return this.store.listInflightCounts();
  }

  listFailedCounts(): Map<string, number> {
    return this.store.listFailedCounts();
  }

  lastTurnOutput(sessionId: string): { output: string; at: string } | null {
    return this.store.lastTurnOutput(sessionId);
  }

  pendingTextsOf(sessionId: string): string[] {
    return this.store.pendingTextsOf(sessionId);
  }

  onSessionPrompt(sessionId: string, prompt: string, eventId?: number): string[] {
    return this.store.onSessionPrompt(sessionId, prompt, eventId);
  }

  noteActivity(sessionId: string): void {
    this.store.noteActivity(sessionId);
  }

  registerInduction(sessionId: string): void {
    this.store.registerInduction(sessionId);
  }

  consumeInduction(sessionId: string): boolean {
    return this.store.consumeInduction(sessionId);
  }

  notePaneEnv(sessionId: string, env: Record<string, string>, harness?: Harness | null): void {
    this.paneLocator.notePaneEnv(sessionId, env, harness);
  }

  paneEnvOf(sessionId: string): Record<string, string> | undefined {
    return this.paneLocator.envOf(sessionId);
  }

  paneEnvConflictOf(sessionId: string): string | null {
    return this.paneLocator.conflictOf(sessionId);
  }

  paneEnvKnown(sessionId: string): boolean {
    return this.paneLocator.known(sessionId);
  }

  ownPidsOfSession(sessionId: string, instanceIds: readonly string[]): number[] {
    return this.paneLocator.ownPidsOfSession(sessionId, instanceIds);
  }

  sessionIdOfInstance(instanceId: string): string | null {
    return this.paneLocator.sessionIdOfInstance(instanceId);
  }

  sessionIdOfPaneEnv(env: Record<string, string>): string | null {
    return this.paneLocator.sessionIdOfPaneEnv(env);
  }

  notePendingOrigin(origin: { harness: Harness; projectId: number; env: Record<string, string> }): void {
    this.paneLocator.notePendingOrigin(origin);
  }

  claimPendingOrigin(sessionId: string, harness: Harness, projectId: number): void {
    this.paneLocator.claimPendingOrigin(sessionId, harness, projectId);
  }

  async sessionTerminals(): Promise<Record<string, SessionTerminal | null>> {
    return this.paneLocator.sessionTerminals();
  }

  /** 层② 终端 send-text 通道是否装配（能力矩阵 prompt 列合成用）。 */
  hasTerminalChannel(): boolean {
    return this.terminalChannel() != null;
  }

  /**
   * prompt 通道可用性（与投递层序同口径）：宿主队列 || 层① 原生中继 || 层② 终端
   * send-text 兜底——能力矩阵 prompt 列的唯一派生点，调用方不自排。
   */
  static promptChannelOf(surface: MessagingSurface, terminalChannel: boolean): boolean {
    return surface.queuedPrompt !== null || surface.prompt !== null || terminalChannel;
  }

  /** 会话删除级联：内存态 + 队列行。返回清理行数（口径与旧 DB 计数一致）。 */
  forgetSession(sessionId: string): number {
    let removed = 0;
    for (const [id, msg] of this.memory) {
      if (msg.sessionId === sessionId) {
        this.memory.delete(id);
        removed++;
      }
    }
    removed += this.queue.forgetSessionQueue(sessionId);
    this.gate.clearStall(sessionId);
    this.gate.release(sessionId);
    this.inboxSockets.forget(sessionId); // 凭据随会话走（旧 socket 早已无效）
    this.paneLocator.forgetSession(sessionId);
    this.store.forgetInduction(sessionId);
    return removed;
  }

  /** 项目归档级联（内存态按会话→项目归属判定；队列行按会话逐个清）。 */
  forgetProject(projectId: number): number {
    let removed = 0;
    const dropped: string[] = [];
    for (const [id, msg] of this.memory) {
      const session = this.deps.sessions.getBySessionId(msg.sessionId);
      if (session?.projectId === projectId) {
        this.memory.delete(id);
        this.inboxSockets.forget(msg.sessionId);
        dropped.push(msg.sessionId);
        this.gate.clearStall(msg.sessionId);
        this.gate.release(msg.sessionId);
        removed++;
      }
    }
    this.paneLocator.forgetProject(projectId, dropped);
    for (const sessionId of [...this.queuedSessions]) {
      const session = this.deps.sessions.getBySessionId(sessionId);
      if (session?.projectId === projectId) removed += this.forgetSession(sessionId);
    }
    return removed;
  }

  hasQueued(sessionId: string): boolean {
    return this.queue.hasQueued(sessionId);
  }

  kickFlush(sessionId: string): void {
    this.queue.kickFlush(sessionId);
  }

  scheduleFlushContinuation(sessionId: string): void {
    this.queue.scheduleFlushContinuation(sessionId);
  }

  resend(messageId: string): Promise<SendResult> {
    return this.queue.resend(messageId);
  }

  dismiss(sessionId: string, messageId: string): AnswerResult {
    return this.queue.dismiss(sessionId, messageId);
  }

  flushSession(sessionId: string): Promise<void> {
    return this.queue.flushSession(sessionId);
  }

  flushAll(): Promise<void> {
    return this.queue.flushAll();
  }

  rewindOpen(sessionId: string) {
    return this.controls.rewindOpen(sessionId);
  }

  rewindPrepare(sessionId: string, index: number) {
    return this.controls.rewindPrepare(sessionId, index);
  }

  rewindCommit(sessionId: string, option: string) {
    return this.controls.rewindCommit(sessionId, option);
  }

  rewindCancel(sessionId: string): Promise<AnswerResult> {
    return this.controls.rewindCancel(sessionId);
  }

  rewindRevert(sessionId: string, turnId: string): Promise<AnswerResult> {
    return this.controls.rewindRevert(sessionId, turnId);
  }

  answer(sessionId: string, atoms: readonly string[]): Promise<AnswerResult> {
    return this.controls.answer(sessionId, atoms);
  }

  interrupt(sessionId: string) {
    return this.controls.interrupt(sessionId);
  }

  closeSidePanel(sessionId: string) {
    return this.controls.closeSidePanel(sessionId);
  }

  closePane(sessionId: string): Promise<AnswerResult> {
    return this.controls.closePane(sessionId);
  }

  cycleMode(sessionId: string): Promise<AnswerResult> {
    return this.controls.cycleMode(sessionId);
  }

  pressEnter(sessionId: string): Promise<AnswerResult> {
    return this.controls.pressEnter(sessionId);
  }

  pressCtrlC(sessionId: string): Promise<AnswerResult> {
    return this.controls.pressCtrlC(sessionId);
  }

  setModel(sessionId: string, name: string): Promise<AnswerResult> {
    return this.controls.setModel(sessionId, name);
  }

  setEffort(sessionId: string, level: string) {
    return this.controls.setEffort(sessionId, level);
  }

  askSideQuestion(sessionId: string, question: string) {
    return this.controls.askSideQuestion(sessionId, question);
  }

  surfaceOfSession(sessionId: string): MessagingSurface | null {
    return this.surfaces.surfaceOfSession(sessionId);
  }

  commandModeOf(sessionId: string, text: string): CommandInputMode | null {
    return this.surfaces.commandModeOf(sessionId, text);
  }

  rewindPointsOf(sessionId: string): Promise<RewindPoint[] | null> {
    return this.surfaces.rewindPointsOf(sessionId);
  }

  terminalPaneFor(
    session: { sessionId: string; title: string | null },
    project: { path: string },
  ): Promise<{ id: string } | null> {
    return this.surfaces.terminalPaneFor(session, project);
  }

  terminalChannel(): PromptTerminal | null {
    return this.surfaces.terminalChannel();
  }

  modalBlocked(sessionId: string): boolean {
    return this.surfaces.modalBlocked(sessionId);
  }

  wireTextOfEntry(entry: PipeMessage): string {
    return this.surfaces.wireTextOfEntry(entry);
  }

  hasImagesEntry(entry: PipeMessage): boolean {
    return this.surfaces.hasImagesEntry(entry);
  }

  pasteFirstEntry(entry: PipeMessage): boolean {
    return this.surfaces.pasteFirstEntry(entry);
  }

  armAckWatch(msg: PipeMessage): void {
    this.store.armAckWatch(msg);
  }

  armCommandAck(messageId: string): void {
    this.store.armCommandAck(messageId);
  }

  stall(sessionId: string, msg: PipeMessage, reason: 'unacked' | 'failed'): void {
    this.store.stall(sessionId, msg, reason);
  }

  /** bus 可选 → 必选形状（delivery 模块的入参）。 */
  busSafe(): Pick<HookEventBus, 'emit'> {
    return {
      emit: (m) => this.bus(m as Parameters<HookEventBus['emit']>[0]),
    };
  }

  /** 层① 通道尝试的依赖切片（delivery/channels.ts 的入参形状）。 */
  channelDeps(): ChannelAttemptDeps {
    return {
      setMemory: (msg: PipeMessage) => this.memory.set(msg.id, msg),
      deleteMemory: (messageId: string) => this.memory.delete(messageId),
      awaitAck: (sessionId: string, messageId: string) => this.gate.await(sessionId, messageId),
      commandModeOf: (text: string, sessionId: string) => this.commandModeOf(sessionId, text),
      armAckWatch: (msg: PipeMessage) => this.gate.armAckWatch(msg),
      armCommandAck: (messageId: string) =>
        this.gate.armCommandAck(messageId, (sessionId) => {
          if (this.queuedSessions.has(sessionId)) this.scheduleFlushContinuation(sessionId);
        }),
      emit: (m: { kind: string; [key: string]: unknown }) =>
        this.bus(m as Parameters<HookEventBus['emit']>[0]),
      ...(this.deps.spawnImpl ? { spawnImpl: this.deps.spawnImpl } : {}),
    };
  }

  bus(message: Parameters<HookEventBus['emit']>[0]): void {
    try {
      this.deps.bus?.emit(message);
    } catch {
      // 广播失败不影响投递
    }
  }
}
