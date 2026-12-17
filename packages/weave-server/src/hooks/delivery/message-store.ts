import { join } from 'node:path';
import { turnOutputOf, type CommandInputMode } from '@weavecode/harness';
import { writeJsonLedger } from '../../db/json-ledger.js';
import type { HookEventRepository } from '../../repositories/hook-events.js';
import type { ProjectRepository } from '../../repositories/projects.js';
import type { SessionRepository } from '../../repositories/sessions.js';
import type { HookEventBus } from '../bus.js';
import { readPromptbox } from '../promptbox.js';
import { ACK_STALL_RELEASE_MS, AckGate } from './ack-gate.js';
import {
  ACK_MIN_TEXT,
  ACK_STALL_MS,
  COMMAND_ACK_GRACE_MS,
  INDUCTIONS_FILE,
  PIPE_MEMORY_FILE,
  TURN_OUTPUT_LOOKBACK,
  VISIBLE_TTL_MS,
  readInductions,
  readPipeMemory,
  type PipeMessage,
} from './types.js';
import {
  listFailedCounts as listFailedCountsView,
  listInflightCounts as listInflightCountsView,
  listVisible as listVisibleView,
} from './views.js';

class PersistedMap<K, V> extends Map<K, V> {
  constructor(
    private readonly onChanged: () => void,
    entries?: readonly (readonly [K, V])[],
  ) {
    super(entries);
  }
  override set(key: K, value: V): this {
    super.set(key, value);
    this.onChanged();
    return this;
  }
  override delete(key: K): boolean {
    const had = super.delete(key);
    if (had) this.onChanged();
    return had;
  }
  override clear(): void {
    super.clear();
    this.onChanged();
  }
}

export interface MessageStoreDeps {
  hooksDir: string;
  sessions: Pick<SessionRepository, 'getBySessionId'>;
  projects: Pick<ProjectRepository, 'getById'>;
  hookEvents: Pick<HookEventRepository, 'listBySession'>;
  emit: (message: Parameters<HookEventBus['emit']>[0]) => void;
  commandModeOf: (sessionId: string, text: string) => CommandInputMode | null;
  hasQueued: (sessionId: string) => boolean;
  scheduleFlushContinuation: (sessionId: string) => void;
  ackStallMs?: number;
  ackStallReleaseMs?: number;
  commandAckGraceMs?: number;
  visibleTtlMs?: number;
}

/**
 * 投递管道内存账域：memory / stalled / awaitingAck 三张表、回执闸、诱导登记与
 * 落盘恢复；在途视图与计数的读侧也归这里。
 */
export class MessageStore {
  readonly memory: PersistedMap<string, PipeMessage>;
  readonly stalled: PersistedMap<string, { messageId: string; reason: 'unacked' | 'failed' }>;
  readonly awaitingAck: PersistedMap<string, string>;
  readonly gate: AckGate;
  private readonly inductions: Map<string, number>;
  private persistedPipeMemory = '';
  private lastSettledSweep = 0;

  constructor(private readonly deps: MessageStoreDeps) {
    this.memory = new PersistedMap<string, PipeMessage>(() => this.persistPipeMemory());
    this.stalled = new PersistedMap(() => this.persistPipeMemory());
    this.awaitingAck = new PersistedMap(() => this.persistPipeMemory());
    this.inductions = new Map(Object.entries(readInductions(join(deps.hooksDir, INDUCTIONS_FILE))));
    const loadedPipe = readPipeMemory(join(deps.hooksDir, PIPE_MEMORY_FILE));
    for (const msg of loadedPipe.memory) {
      if (msg?.id && typeof msg === 'object' && !msg.settledAt) this.memory.set(msg.id, msg);
    }
    for (const [sessionId, entry] of Object.entries(loadedPipe.stalled)) {
      this.stalled.set(sessionId, entry);
    }
    for (const [sessionId, messageId] of Object.entries(loadedPipe.awaitingAck)) {
      this.awaitingAck.set(sessionId, messageId);
    }
    this.persistedPipeMemory = this.pipeMemoryJson();
    this.gate = new AckGate(
      { awaitingAck: this.awaitingAck, stalled: this.stalled, memory: this.memory },
      {
        ackStallMs: deps.ackStallMs ?? ACK_STALL_MS,
        ackStallReleaseMs: deps.ackStallReleaseMs ?? ACK_STALL_RELEASE_MS,
        commandAckGraceMs: deps.commandAckGraceMs ?? COMMAND_ACK_GRACE_MS,
      },
      { emit: (m) => deps.emit(m as Parameters<HookEventBus['emit']>[0]) },
      (sessionId, text) => deps.commandModeOf(sessionId, text) !== null,
    );
  }

  getMessage(id: string): PipeMessage | null {
    return this.memory.get(id) ?? null;
  }

  markCompleted(messageId: string): boolean {
    const msg = this.memory.get(messageId);
    if (!msg || msg.completedAt) return false;
    this.memory.set(messageId, {
      ...msg,
      completedAt: new Date().toISOString(),
      settledAt: new Date().toISOString(),
    });
    return true;
  }

  statusOf(sessionId: string, messageId: string): PipeMessage | null {
    const msg = this.memory.get(messageId);
    if (msg && msg.sessionId === sessionId) return msg;
    const session = this.deps.sessions.getBySessionId(sessionId);
    if (session?.projectId == null) return null;
    const project = this.deps.projects.getById(session.projectId);
    if (!project) return null;
    const entry = readPromptbox(this.deps.hooksDir, project.token).find(
      (e) => e.id === messageId && e.sessionId === sessionId,
    );
    if (!entry) return null;
    return {
      id: entry.id,
      sessionId,
      text: entry.text,
      ...(entry.attachments && entry.attachments.length > 0
        ? { attachments: [...entry.attachments] }
        : {}),
      mode: 'prompt',
      oneWay: entry.oneWay === true,
      ...(entry.forceTerminal === true ? { forceTerminal: true } : {}),
      channel: 'prompt',
      status: 'pending',
      at: entry.at,
    };
  }

  listVisible(sessionId: string): PipeMessage[] {
    return listVisibleView(
      this.deps,
      this.deps.hooksDir,
      this.memory,
      sessionId,
      this.deps.visibleTtlMs ?? VISIBLE_TTL_MS,
      (text) => this.deps.commandModeOf(sessionId, text) !== null,
    );
  }

  listInflightCounts(): Map<string, number> {
    return listInflightCountsView(this.deps.hooksDir, this.memory);
  }

  listFailedCounts(): Map<string, number> {
    return listFailedCountsView(this.memory);
  }

  lastTurnOutput(sessionId: string): { output: string; at: string } | null {
    const rows = this.deps.hookEvents.listBySession(sessionId, TURN_OUTPUT_LOOKBACK);
    for (let i = rows.length - 1; i >= 0; i--) {
      const row = rows[i]!;
      let payload: { raw?: unknown } | null = null;
      try {
        payload = JSON.parse(row.payload) as { raw?: unknown };
      } catch {
        continue;
      }
      const output = turnOutputOf(payload?.raw);
      if (output) return { output, at: row.createdAt };
    }
    return null;
  }

  pendingTextsOf(sessionId: string): string[] {
    const out: string[] = [];
    for (const msg of this.memory.values()) {
      if (msg.sessionId === sessionId && msg.text) out.push(msg.text);
    }
    return out;
  }

  registerInduction(sessionId: string): void {
    this.inductions.set(sessionId, Date.now());
    this.persistInductions();
  }

  consumeInduction(sessionId: string): boolean {
    const had = this.inductions.has(sessionId);
    this.inductions.delete(sessionId);
    if (had) this.persistInductions();
    return had;
  }

  forgetInduction(sessionId: string): void {
    this.inductions.delete(sessionId);
    this.persistInductions();
  }

  onSessionPrompt(sessionId: string, prompt: string, eventId?: number): string[] {
    const imageIds = this.gate.acknowledge(sessionId, prompt, eventId, { ackMinText: ACK_MIN_TEXT });
    if (this.gate.hitLast && this.deps.hasQueued(sessionId)) {
      this.deps.scheduleFlushContinuation(sessionId);
    }
    return imageIds;
  }

  noteActivity(sessionId: string): void {
    if (this.gate.noteActivity(sessionId)) {
      if (this.deps.hasQueued(sessionId)) this.deps.scheduleFlushContinuation(sessionId);
      return;
    }
    if (this.gate.releaseStallOnActivity(sessionId)) {
      if (this.deps.hasQueued(sessionId)) this.deps.scheduleFlushContinuation(sessionId);
    }
  }

  armAckWatch(msg: PipeMessage): void {
    this.gate.armAckWatch(msg);
  }

  armCommandAck(messageId: string): void {
    this.gate.armCommandAck(messageId, (sessionId) => {
      if (this.deps.hasQueued(sessionId)) this.deps.scheduleFlushContinuation(sessionId);
    });
  }

  stall(sessionId: string, msg: PipeMessage, reason: 'unacked' | 'failed'): void {
    this.gate.stall(sessionId, msg, reason);
  }

  /** 诱导登记落盘（一次性核销语义保持：核销即从账删 + 落盘）；失败静默。 */
  private persistInductions(): void {
    writeJsonLedger(join(this.deps.hooksDir, INDUCTIONS_FILE), Object.fromEntries(this.inductions));
  }

  private pipeMemoryJson(): string {
    return JSON.stringify({
      memory: [...this.memory.values()],
      stalled: Object.fromEntries(this.stalled),
      awaitingAck: Object.fromEntries(this.awaitingAck),
    });
  }

  private sweepSettled(): void {
    const now = Date.now();
    if (now - this.lastSettledSweep < 120_000) return;
    this.lastSettledSweep = now;
    for (const [id, msg] of this.memory) {
      const acknowledged =
        msg.ackedEventId != null ||
        (msg.acked === true && this.deps.commandModeOf(msg.sessionId, msg.text) === null);
      if (!msg.settledAt || now - Date.parse(msg.settledAt) < 5 * 60_000 || !acknowledged) continue;
      this.memory.delete(id);
    }
  }

  private persistPipeMemory(): void {
    this.sweepSettled();
    const next = this.pipeMemoryJson();
    if (next === this.persistedPipeMemory) return;
    writeJsonLedger(join(this.deps.hooksDir, PIPE_MEMORY_FILE), JSON.parse(next));
    this.persistedPipeMemory = next;
  }
}
