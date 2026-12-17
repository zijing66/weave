import type { SessionRepository } from '../repositories/sessions.js';
import type { NormalizedHookPayload } from './types.js';
import {
  MESSAGE_BODY_CAP,
  MESSAGES_CAP,
  firstLineOf,
  type TrackedMessage,
} from './activity-types.js';

/** 跨会话消息流水账（append-only，cap 滑窗）：发出 = PostToolUse(SendMessage)，收到 = UPS 包裹。 */
export class MessageLedger {
  private readonly messages = new Map<string, TrackedMessage[]>();

  constructor(private readonly deps: { sessions: Pick<SessionRepository, 'getBySessionId'> }) {}

  /** 发出向流水：preview 取 message 首行（message 可能是协议对象非 string，判型）。
   *  收件人显示优先会话名——模型传的是会话 id 时按库反查（与 push-notify 同一口径
   *  `title ?? slice(0,8)`）；已像名字的（非 hex8/uuid 形）原样保留。 */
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
    const peer = this.peerDisplayOf(to);
    this.appendMessage(sessionId, {
      direction: 'out',
      peer,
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
    const peer = fromName ?? fallback?.[1] ?? 'unknown';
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
      peer,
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

  forget(sessionId: string): void {
    this.messages.delete(sessionId);
  }

  /** 对端显示名：像会话 id（uuid / 8+ 位 hex 串）才反查库取名，其余（已是名字、
   *  uds|bridge、agent id 形）原样。 */
  private peerDisplayOf(raw: string): string {
    const looksId = /^[0-9a-f]{8}-[0-9a-f]{4}/i.test(raw) || /^[0-9a-f]{8,}$/i.test(raw);
    if (!looksId) return raw;
    const row = this.deps.sessions.getBySessionId(raw);
    return row?.title ?? raw.slice(0, 8);
  }

  private appendMessage(sessionId: string, row: TrackedMessage): void {
    const list = this.messages.get(sessionId) ?? [];
    list.push(row);
    if (list.length > MESSAGES_CAP) list.splice(0, list.length - MESSAGES_CAP);
    this.messages.set(sessionId, list);
  }
}
