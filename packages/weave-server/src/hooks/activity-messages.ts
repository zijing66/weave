import type { SessionRepository } from '../repositories/sessions.js';
import type { NormalizedHookPayload } from './types.js';
import {
  MESSAGE_BODY_CAP,
  MESSAGE_THREAD_AWAIT_MS,
  MESSAGE_THREAD_RETIRE_MS,
  MESSAGE_TURN_STALE_MS,
  MESSAGES_CAP,
  firstLineOf,
  type MessagePeerState,
  type TrackedMessage,
  type TrackedMessageThread,
} from './activity-types.js';

/** 时序分轮：out 开新轮，同 peer 的 in 并进最近的 open 轮；in 先到自成轮，
 *  随后同 peer 的 out 并进去（接收+回复 = 一轮）。peer 变化即换轮。 */
export function groupMessageThreads(rows: readonly TrackedMessage[]): TrackedMessageThread[] {
  const threads: TrackedMessageThread[] = [];
  for (const m of rows) {
    const last = threads[threads.length - 1];
    const joinable =
      last !== undefined &&
      last.peer === m.peer &&
      (m.direction === 'in' ? last.rows.some((r) => r.direction === 'out') : !last.rows.some((r) => r.direction === 'out'));
    if (joinable && last) {
      last.rows.push(m);
      last.lastAt = m.at;
    } else {
      threads.push({
        rows: [m],
        peer: m.peer,
        ...(m.peerSessionId ? { peerSessionId: m.peerSessionId } : {}),
        ...(m.peerProjectId !== undefined ? { peerProjectId: m.peerProjectId } : {}),
        state: 'received',
        startedAt: m.at,
        lastAt: m.at,
        retired: false,
        awaiting: false,
      });
    }
  }
  for (const th of threads) {
    const hasOut = th.rows.some((r) => r.direction === 'out');
    const hasIn = th.rows.some((r) => r.direction === 'in');
    const failed = th.rows.some((r) => r.direction === 'out' && r.ok === false);
    th.state = failed ? 'failed' : hasOut && hasIn ? 'replied' : hasOut ? 'sent' : 'received';
  }
  return threads;
}

/** 服务端判定轮次归档与待回应；归档一旦成立即粘住，新消息进同轮（key 变）才重新计。 */
export function buildMessageThreads(
  rows: readonly TrackedMessage[],
  peerStateOf: (peerSessionId: string) => MessagePeerState | null,
  now: number,
  retiredKeys?: Set<string>,
): TrackedMessageThread[] {
  const threads = groupMessageThreads(rows);
  const alive = new Set<string>();
  for (const th of threads) {
    const key = `${th.startedAt}|${th.lastAt}|${th.peer}|${th.rows.length}`;
    alive.add(key);
    const lastMs = Date.parse(th.lastAt);
    const peer = th.peerSessionId ? peerStateOf(th.peerSessionId) : null;
    const peerLast = peer?.lastSeenAt ? Date.parse(peer.lastSeenAt) : NaN;
    const stoppedAt = Math.max(
      Number.isFinite(lastMs) ? lastMs : 0,
      Number.isFinite(peerLast) ? peerLast : 0,
    );
    const computed = !peer?.busy && stoppedAt > 0 && now >= stoppedAt + MESSAGE_THREAD_RETIRE_MS;
    const retired = computed || retiredKeys?.has(key) === true;
    if (retired) retiredKeys?.add(key);
    th.retired = retired;
    th.awaiting = th.state === 'sent' && Number.isFinite(lastMs) && now - lastMs > MESSAGE_THREAD_AWAIT_MS;
  }
  if (retiredKeys) for (const key of retiredKeys) if (!alive.has(key)) retiredKeys.delete(key);
  return threads;
}

export function hasRunningActivityOf(
  tracker:
    | {
        agentsOf(id: string): Map<string, { status: string }>;
        shellsOf(id: string): Map<string, { status: string }>;
        monitorsOf?(id: string): Map<string, { status: string }>;
        workflowsOf?(id: string): Map<string, { status: string }>;
      }
    | undefined,
  sessionId: string,
): boolean {
  if (!tracker) return false;
  for (const a of tracker.agentsOf(sessionId).values()) if (a.status === 'running') return true;
  for (const s of tracker.shellsOf(sessionId).values()) if (s.status === 'running') return true;
  for (const m of tracker.monitorsOf?.(sessionId).values() ?? []) if (m.status === 'running') return true;
  for (const w of tracker.workflowsOf?.(sessionId).values() ?? []) if (w.status === 'running') return true;
  return false;
}

export function sessionBusyForRetire(
  row: { lastSeenAt: string; turnOpen?: boolean | null } | null | undefined,
  flags: { runningActivity: boolean; runningDispatch: boolean },
  now: number,
): boolean {
  if (!row) return false;
  if (flags.runningActivity || flags.runningDispatch) return true;
  if (row.turnOpen !== true) return false;
  const seen = Date.parse(row.lastSeenAt);
  return Number.isFinite(seen) && now - seen < MESSAGE_TURN_STALE_MS;
}

/** 跨会话消息流水账（append-only，cap 滑窗）：发出 = PostToolUse(SendMessage)，收到 = UPS 包裹。 */
export class MessageLedger {
  private readonly messages = new Map<string, TrackedMessage[]>();
  private readonly retired = new Map<string, Set<string>>();

  constructor(
    private readonly deps: {
      sessions: Pick<SessionRepository, 'getBySessionId' | 'getByTitle'>;
    },
  ) {}

  /** 发出向流水：preview 取 message 首行（message 可能是协议对象非 string，判型）。 */
  recordOutgoing(sessionId: string, payload: NormalizedHookPayload, now: string): void {
    const input =
      payload.toolInput && typeof payload.toolInput === 'object'
        ? (payload.toolInput as Record<string, unknown>)
        : null;
    const to = input && typeof input.to === 'string' ? input.to : null;
    if (!to || !input) return;
    const resp =
      payload.toolResponse && typeof payload.toolResponse === 'object'
        ? (payload.toolResponse as Record<string, unknown>)
        : null;
    const ok = resp && typeof resp.success === 'boolean' ? resp.success : null;
    const message = input.message;
    const preview = typeof message === 'string' ? firstLineOf(message) : undefined;
    const body = typeof message === 'string' && message.trim() ? message.slice(0, MESSAGE_BODY_CAP) : undefined;
    const summary = typeof input.summary === 'string' && input.summary ? input.summary : undefined;
    const peer = this.resolvePeer(to);
    this.appendMessage(sessionId, {
      direction: 'out',
      ...peer,
      ok,
      at: now,
      ...(summary ? { summary } : {}),
      ...(preview ? { preview } : {}),
      ...(body ? { body } : {}),
    });
  }

  /** 收到向流水：剥 `<cross-session-message from=... from-name="名字" ...>` 包裹取发送方与首行。 */
  recordIncoming(sessionId: string, rawPrompt: string, now: string): void {
    const m = /<cross-session-message\b[^>]*from-name="([^"]*)"/.exec(rawPrompt);
    const fromName = m?.[1] ?? null;
    const fallback = /<cross-session-message\b[^>]*from="([^"]*)"/.exec(rawPrompt);
    const peer = this.resolvePeer(fromName ?? fallback?.[1] ?? 'unknown');
    const bodyStart = rawPrompt.indexOf('>', rawPrompt.indexOf('<cross-session-message'));
    const closing = rawPrompt.indexOf('</cross-session-message>');
    const body =
      bodyStart >= 0 && closing > bodyStart
        ? rawPrompt.slice(bodyStart + 1, closing)
        : rawPrompt;
    const preview = firstLineOf(body.replace(/\s+/g, ' ').trim());
    const trimmed = body.trim();
    const full = trimmed ? trimmed.slice(0, MESSAGE_BODY_CAP) : undefined;
    this.appendMessage(sessionId, {
      direction: 'in',
      ...peer,
      ok: null,
      at: now,
      ...(preview ? { preview } : {}),
      ...(full ? { body: full } : {}),
    });
  }

  /** 某会话的跨会话消息流水（append-only）。 */
  messagesOf(sessionId: string): TrackedMessage[] {
    return this.messages.get(sessionId) ?? [];
  }

  /** 某会话的消息轮次（含服务端归档/待回应判定；归档态按轮次 key 粘住）。 */
  threadsOf(
    sessionId: string,
    peerStateOf: (peerSessionId: string) => MessagePeerState | null,
    now: number,
  ): TrackedMessageThread[] {
    const rows = this.messages.get(sessionId) ?? [];
    if (rows.length === 0) return [];
    let retired = this.retired.get(sessionId);
    if (!retired) {
      retired = new Set();
      this.retired.set(sessionId, retired);
    }
    return buildMessageThreads(rows, peerStateOf, now, retired);
  }

  forget(sessionId: string): void {
    this.messages.delete(sessionId);
    this.retired.delete(sessionId);
  }

  /** 对端地址归一：`名称 [agent-ref]` / 裸会话 id / 会话名 → 唯一会话行；返回规范
   *  peer + peerSessionId + peerProjectId（同一会话的收发两侧归一到同一 peer 串）。 */
  private resolvePeer(raw: string): {
    peer: string;
    peerSessionId?: string;
    peerProjectId?: number | null;
  } {
    const clean = raw.replace(/\s+\[[0-9a-f]{4,12}\]$/i, '').trim();
    const looksId = /^[0-9a-f]{8}-[0-9a-f]{4}/i.test(clean) || /^[0-9a-f]{8,}$/i.test(clean);
    const row = looksId
      ? this.deps.sessions.getBySessionId(clean)
      : this.deps.sessions.getByTitle(clean);
    if (!row) return { peer: raw };
    return {
      peer: row.title ?? row.sessionId,
      peerSessionId: row.sessionId,
      peerProjectId: row.projectId,
    };
  }

  private appendMessage(sessionId: string, row: TrackedMessage): void {
    const list = this.messages.get(sessionId) ?? [];
    list.push(row);
    if (list.length > MESSAGES_CAP) list.splice(0, list.length - MESSAGES_CAP);
    this.messages.set(sessionId, list);
  }
}
