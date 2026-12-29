import type { RewindPoint } from '@weavecode/harness';
import { messagingSurfaceFor } from '../../surfaces.js';
import { readPromptbox, removePromptboxBySession, removePromptboxEntries, scanQueuedSessionIds } from '../promptbox.js';
import { promptHashOf, promptMatchesMessage } from './ack-gate.js';
import { sleep } from './keys.js';
import {
  deliverPrompt,
  failQueuedOffline,
  runRelay,
  runTerminalPrompt,
  runTerminalSubmit,
  sessionJudgedDead,
  tryInboxDeliver,
  tryQueuedDeliver,
  type PromptHost,
} from './prompt.js';
import {
  ACK_MIN_TEXT,
  DISMISS_GUARD_MAX,
  FLUSH_GAP_MS,
  RESEND_ACK_POLL_MS,
  RESEND_ACK_WAIT_MS,
  type AnswerResult,
  type PipeMessage,
  type SendResult,
} from './types.js';

export interface QueueHost extends PromptHost {
  readonly stalled: Map<string, { messageId: string; reason: 'unacked' | 'failed' }>;
  rewindPointsOf(sessionId: string): Promise<RewindPoint[] | null>;
}

/**
 * 队列冲洗域：promptbox 队列索引、串行冲洗泵、重发/删除与自续节拍。
 * 队列文件是唯一事实源；内存只保留索引与进行中的泵闸。
 */
export class DeliveryQueue {
  readonly queuedSessions: Set<string>;
  readonly dismissedIds = new Set<string>();
  readonly flushing = new Map<string, symbol>();
  private readonly flushScheduled = new Set<string>();
  private readonly sending = new Set<string>();

  constructor(
    private readonly host: QueueHost,
    hooksDir: string,
  ) {
    this.queuedSessions = scanQueuedSessionIds(hooksDir);
  }

  hasQueued(sessionId: string): boolean {
    return this.queuedSessions.has(sessionId);
  }

  kickFlush(sessionId: string): void {
    void this.flushSession(sessionId);
  }

  scheduleFlushContinuation(sessionId: string): void {
    if (this.flushScheduled.has(sessionId)) return;
    this.flushScheduled.add(sessionId);
    const timer = setTimeout(() => {
      this.flushScheduled.delete(sessionId);
      void this.flushSession(sessionId);
    }, this.host.deps.flushGapMs ?? FLUSH_GAP_MS);
    timer.unref?.();
  }

  private ackGateOpen(sessionId: string): boolean {
    return this.host.gate.open(sessionId);
  }

  private blockedAhead(sessionId: string): boolean {
    if (!this.ackGateOpen(sessionId)) return true;
    return (
      this.queuedSessions.has(sessionId) ||
      this.flushing.has(sessionId) ||
      this.sending.has(sessionId)
    );
  }

  /** 抢占该会话的直接投递权（与入队/冲洗互斥）：抢到才可走即时路径，否则排队。 */
  tryStartSend(sessionId: string): boolean {
    if (this.blockedAhead(sessionId)) return false;
    this.sending.add(sessionId);
    return true;
  }

  /** 直接投递路径收手：放行并让已排队的后续消息续上。 */
  endSend(sessionId: string): void {
    if (!this.sending.delete(sessionId)) return;
    if (this.queuedSessions.has(sessionId)) this.scheduleFlushContinuation(sessionId);
  }

  async resend(messageId: string): Promise<SendResult> {
    const msg = this.host.memory.get(messageId);
    if (!msg) return { ok: false, status: 404, error: 'Message not found' };
    if (this.sending.has(msg.sessionId)) {
      return { ok: false, status: 409, error: 'Another message is being sent for this session' };
    }
    this.sending.add(msg.sessionId);
    try {
      return await this.resendUnlocked(messageId);
    } finally {
      this.endSend(msg.sessionId);
    }
  }

  private async resendUnlocked(messageId: string): Promise<SendResult> {
    const msg = this.host.memory.get(messageId);
    if (!msg) return { ok: false, status: 404, error: 'Message not found' };
    const resendable =
      msg.channel === 'prompt' &&
      (msg.status === 'failed' || (msg.status === 'delivered' && !msg.acked));
    if (!resendable) return { ok: false, status: 409, error: 'Message is not resendable' };
    const session = this.host.deps.sessions.getBySessionId(msg.sessionId);
    const unbound = session ? null : this.host.deps.unboundInstanceOf?.(msg.sessionId) ?? null;
    if (!session && !unbound) return { ok: false, status: 404, error: 'Session not found' };
    const projectId = session?.projectId ?? unbound?.projectId ?? null;
    if (projectId == null) {
      return { ok: false, status: 400, error: 'Session is not bound to a project' };
    }
    const project = this.host.deps.projects.getById(projectId);
    if (!project) return { ok: false, status: 404, error: 'Project not found' };
    const surface = unbound
      ? this.host.deps.surfaceFor?.(unbound.harness) ?? messagingSurfaceFor(unbound.harness)
      : this.host.surfaceOfSession(msg.sessionId);
    if (!surface) {
      return { ok: false, status: 400, error: 'Session has no hook events to determine its harness' };
    }
    const recorded = await this.recordedPromptOf(msg);
    if (recorded) {
      this.host.gate.claim(msg.sessionId, messageId, recorded.eventId);
      if (this.queuedSessions.has(msg.sessionId)) this.scheduleFlushContinuation(msg.sessionId);
      return { ok: true, messageId, status: 'delivered', message: this.host.memory.get(messageId)! };
    }
    if (this.host.modalBlocked(msg.sessionId)) {
      return {
        ok: false,
        status: 409,
        error: 'Session has a pending question; answer it before resending',
      };
    }
    this.host.gate.clearStall(msg.sessionId, messageId);
    if (msg.status === 'delivered' && msg.via === 'terminal' && this.host.terminalChannel()) {
      const pane = await this.host.terminalPaneFor(
        session ?? { sessionId: msg.sessionId, title: null },
        project,
      );
      const live = this.host.memory.get(messageId);
      if (!live) return { ok: false, status: 404, error: 'Message not found' };
      if (live.acked === true) return { ok: true, messageId, status: 'delivered', message: live };
      if (pane) {
        this.host.memory.set(messageId, {
          ...live,
          status: 'delivering',
          stalled: false,
          stale: false,
          settledAt: null,
        });
        if (!this.host.awaitingAck.has(msg.sessionId)) {
          this.host.awaitingAck.set(msg.sessionId, messageId);
        }
        this.host.bus({
          kind: 'message.created',
          messageId,
          sessionId: msg.sessionId,
          mode: msg.mode,
          at: new Date().toISOString(),
        });
        await runTerminalSubmit(this.host, messageId, pane.id);
        if (await this.awaitRecorded(messageId)) {
          return { ok: true, messageId, status: 'delivered', message: this.host.memory.get(messageId)! };
        }
        if (!this.host.memory.has(messageId)) return { ok: false, status: 404, error: 'Message not found' };
        this.host.gate.clearStall(msg.sessionId, messageId);
      }
    }
    const base = this.host.memory.get(messageId) ?? msg;
    this.host.memory.delete(messageId);
    const entry: PipeMessage = {
      ...base,
      status: 'pending',
      stalled: false,
      stale: false,
      acked: false,
      settledAt: null,
      reason: undefined,
      error: null,
    };
    const result = await deliverPrompt(
      this.host,
      entry,
      session ?? { sessionId: msg.sessionId, title: null },
      project,
      surface,
    );
    this.host.bus({
      kind: 'message.created',
      messageId: entry.id,
      sessionId: entry.sessionId,
      mode: entry.mode,
      at: new Date().toISOString(),
    });
    return result;
  }

  private async recordedPromptOf(msg: PipeMessage): Promise<{ eventId?: number } | null> {
    const sinceMs = Date.parse(msg.at);
    const eventId = this.host.deps.hookEvents.findPromptHashSince(
      msg.sessionId,
      promptHashOf(this.host.wireTextOfEntry(msg)),
      msg.at,
    );
    if (eventId != null) return { eventId };
    const hit = this.host.deps.hookEvents
      .listPromptsSince(msg.sessionId, msg.at)
      .find((row) => promptMatchesMessage(row.prompt, msg, ACK_MIN_TEXT));
    if (hit) return { eventId: hit.id };
    const points = await this.host.rewindPointsOf(msg.sessionId);
    if (!points?.some((p) => Date.parse(p.at) >= sinceMs && promptMatchesMessage(p.text, msg, ACK_MIN_TEXT))) {
      return null;
    }
    return {};
  }

  private async awaitRecorded(messageId: string): Promise<boolean> {
    const deadline = Date.now() + (this.host.deps.resendAckWaitMs ?? RESEND_ACK_WAIT_MS);
    while (Date.now() < deadline) {
      await sleep(Math.min(RESEND_ACK_POLL_MS, deadline - Date.now()));
      const current = this.host.memory.get(messageId);
      if (!current) return false;
      if (current.acked === true) return true;
      if (current.status === 'failed') break;
    }
    const current = this.host.memory.get(messageId);
    if (!current) return false;
    const recorded = await this.recordedPromptOf(current);
    if (!recorded) return false;
    this.host.gate.claim(current.sessionId, messageId, recorded.eventId);
    if (this.queuedSessions.has(current.sessionId)) this.scheduleFlushContinuation(current.sessionId);
    return true;
  }

  dismiss(sessionId: string, messageId: string): AnswerResult {
    const msg = this.host.memory.get(messageId);
    if (msg) {
      if (msg.status === 'running') {
        return { ok: false, status: 409, error: 'Message is still in flight' };
      }
      if (msg.status === 'delivering' && this.host.gate.headOf(msg.sessionId) === messageId) {
        this.flushing.delete(msg.sessionId);
      }
      this.host.memory.delete(messageId);
      this.host.gate.clearStall(msg.sessionId, messageId);
      this.host.gate.release(msg.sessionId, messageId);
      if (this.queuedSessions.has(msg.sessionId)) this.scheduleFlushContinuation(msg.sessionId);
    } else if (!this.dropQueued(sessionId, messageId)) {
      return { ok: false, status: 404, error: 'Message not found' };
    }
    this.host.bus({
      kind: 'message.dismissed',
      messageId,
      sessionId,
      at: new Date().toISOString(),
    });
    return { ok: true };
  }

  private dropQueued(sessionId: string, messageId: string): boolean {
    const session = this.host.deps.sessions.getBySessionId(sessionId);
    if (session?.projectId == null) return false;
    const project = this.host.deps.projects.getById(session.projectId);
    if (!project) return false;
    const rows = readPromptbox(this.host.hooksDir, project.token);
    if (!rows.some((e) => e.id === messageId && e.sessionId === sessionId)) return false;
    removePromptboxEntries(this.host.hooksDir, project.token, new Set([messageId]));
    this.dismissedIds.add(messageId);
    while (this.dismissedIds.size > DISMISS_GUARD_MAX) {
      const oldest = this.dismissedIds.values().next().value;
      if (oldest === undefined) break;
      this.dismissedIds.delete(oldest);
    }
    if (!rows.some((e) => e.sessionId === sessionId && e.id !== messageId)) {
      this.queuedSessions.delete(sessionId);
    }
    return true;
  }

  async flushSession(sessionId: string): Promise<void> {
    if (this.host.stalled.has(sessionId)) return;
    if (this.flushing.has(sessionId)) return;
    if (this.sending.has(sessionId)) return;
    if (!this.queuedSessions.has(sessionId)) return;
    const token = Symbol(sessionId);
    this.flushing.set(sessionId, token);
    try {
      await this.flushSessionInner(sessionId);
    } catch {
      // 冲洗失败永不影响调用方
    } finally {
      if (this.flushing.get(sessionId) === token) this.flushing.delete(sessionId);
    }
  }

  private async flushSessionInner(sessionId: string): Promise<void> {
    if (!this.ackGateOpen(sessionId)) return;
    const session = this.host.deps.sessions.getBySessionId(sessionId);
    if (session?.projectId == null) return;
    const project = this.host.deps.projects.getById(session.projectId);
    if (!project) return;
    const entries = readPromptbox(this.host.hooksDir, project.token).filter((e) => e.sessionId === sessionId);
    if (entries.length === 0) {
      this.queuedSessions.delete(sessionId);
      return;
    }
    if (sessionJudgedDead(this.host, sessionId)) {
      failQueuedOffline(this.host, sessionId, entries.filter((e) => !this.dismissedIds.has(e.id)));
      return;
    }
    const surface = this.host.surfaceOfSession(sessionId);
    const relay = surface?.prompt ?? null;
    const blocked = this.host.modalBlocked(sessionId);
    for (const entry of entries) {
      if (this.host.stalled.has(sessionId)) return;
      if (this.dismissedIds.has(entry.id)) continue;
      const msg: PipeMessage = {
        id: entry.id,
        sessionId,
        text: entry.text,
        ...(entry.attachments && entry.attachments.length > 0 ? { attachments: entry.attachments } : {}),
        mode: 'prompt',
        oneWay: entry.oneWay === true,
        ...(entry.forceTerminal === true ? { forceTerminal: true } : {}),
        via: 'socket',
        channel: 'prompt',
        status: 'pending',
        at: entry.at,
      };
      if (!blocked && this.host.pasteFirstEntry(msg) && this.host.terminalChannel()) {
        const imgPane = await this.host.terminalPaneFor(session, project);
        if (imgPane) {
          removePromptboxEntries(this.host.hooksDir, project.token, new Set([entry.id]));
          this.host.memory.set(msg.id, { ...msg, via: 'terminal', status: 'delivering' });
          this.host.awaitingAck.set(sessionId, msg.id);
          await runTerminalPrompt(this.host, msg.id, imgPane.id, this.host.wireTextOfEntry(msg));
          this.settleQueueIndex(sessionId, project.token);
          return;
        }
      }
      if (surface && (await tryQueuedDeliver(this.host, msg, surface))) {
        removePromptboxEntries(this.host.hooksDir, project.token, new Set([entry.id]));
        this.settleQueueIndex(sessionId, project.token);
        return;
      }
      if (surface && (await tryInboxDeliver(this.host, msg, surface))) {
        removePromptboxEntries(this.host.hooksDir, project.token, new Set([entry.id]));
        this.settleQueueIndex(sessionId, project.token);
        return;
      }
      const peer = relay?.resolve(sessionId) ?? null;
      const layers: Array<'relay' | 'terminal'> =
        msg.forceTerminal === true
          ? ['terminal']
          : msg.oneWay === true
            ? ['terminal', 'relay']
            : ['relay', 'terminal'];
      for (const layer of layers) {
        if (layer === 'relay' && relay && peer) {
          this.host.memory.set(msg.id, { ...msg, status: 'delivering', via: 'relay' });
          if (!runRelay(this.host, msg, relay, peer.name)) {
            this.host.memory.delete(msg.id);
            return;
          }
          this.host.awaitingAck.set(sessionId, msg.id);
          removePromptboxEntries(this.host.hooksDir, project.token, new Set([entry.id]));
          break;
        }
        if (layer === 'terminal' && !blocked && this.host.terminalChannel()) {
          const pane = await this.host.terminalPaneFor(session, project);
          if (pane) {
            removePromptboxEntries(this.host.hooksDir, project.token, new Set([entry.id]));
            this.host.memory.set(msg.id, { ...msg, via: 'terminal', status: 'delivering' });
            this.host.awaitingAck.set(sessionId, msg.id);
            await runTerminalPrompt(this.host, msg.id, pane.id, this.host.wireTextOfEntry(msg));
            break;
          }
        }
      }
      if (this.host.awaitingAck.get(sessionId) === msg.id) {
        this.settleQueueIndex(sessionId, project.token);
        return;
      }
      return;
    }
    this.settleQueueIndex(sessionId, project.token);
  }

  private settleQueueIndex(sessionId: string, token: string): void {
    if (readPromptbox(this.host.hooksDir, token).every((e) => e.sessionId !== sessionId)) {
      this.queuedSessions.delete(sessionId);
    }
  }

  async flushAll(): Promise<void> {
    for (const sessionId of [...this.queuedSessions]) {
      await this.flushSession(sessionId);
    }
  }

  forgetSessionQueue(sessionId: string): number {
    const removed = removePromptboxBySession(this.host.hooksDir, sessionId);
    this.queuedSessions.delete(sessionId);
    return removed;
  }
}
