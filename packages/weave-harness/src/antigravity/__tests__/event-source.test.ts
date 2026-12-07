import { describe, expect, it } from 'vitest';
import { HARNESS_EVENTS } from '@weavecode/core';
import { ANTIGRAVITY_EVENT_SOURCE } from '../event-source.js';
import { AGY_HOOK_EVENTS } from '../capture.js';

/**
 * agy 事件归一：transcript 兜底行（USER_INPUT/PLANNER_RESPONSE/ERROR_MESSAGE）与
 * hook 载荷（camelCase）两路都产出规范事件名（HARNESS_EVENTS.antigravity）。
 */
describe('agy 事件归一', () => {
  it('ERROR_MESSAGE 行 → ErrorMessage 事件，raw.error 带错文', () => {
    const out = ANTIGRAVITY_EVENT_SOURCE.normalize(
      {
        eventType: 'ErrorMessage',
        sessionId: 's1',
        cwd: 'D:/p',
        payload: {
          line: {
            step_index: 7,
            source: 'SYSTEM',
            type: 'ERROR_MESSAGE',
            status: 'DONE',
            error: 'API error (attempt 7): i/o timeout',
            created_at: '2026-12-07T03:00:00Z',
          },
        },
      },
      1,
    );
    expect(out.eventType).toBe('ErrorMessage');
    const raw = (JSON.parse(out.payload) as { raw: Record<string, unknown> }).raw;
    expect(raw.error).toBe('API error (attempt 7): i/o timeout');
    expect(raw.seq).toBe(7);
  });

  it('ErrorMessage 在 HARNESS_EVENTS.antigravity 词表里', () => {
    expect(HARNESS_EVENTS.antigravity).toContain('ErrorMessage');
  });

  it('capture 订阅集排除 ErrorMessage（hooks 无此事件，订阅白装）', () => {
    expect(AGY_HOOK_EVENTS).not.toContain('ErrorMessage');
    expect(AGY_HOOK_EVENTS).toContain('Stop');
  });

  it('Stop hook 载荷的 error 进 raw.error（弃回合的收尾错文）', () => {
    const out = ANTIGRAVITY_EVENT_SOURCE.normalize(
      {
        source: 'antigravity',
        eventType: 'Stop',
        sessionId: 's1',
        payload: JSON.stringify({
          hookEventName: 'Stop',
          conversationId: 's1',
          terminationReason: 'error',
          lastUserInput: '帮我看下',
          error: 'API error (attempt 5): dial tcp: i/o timeout',
        }),
      },
      1,
    );
    expect(out.eventType).toBe('Stop');
    const raw = (JSON.parse(out.payload) as { raw: Record<string, unknown> }).raw;
    expect(raw.error).toBe('API error (attempt 5): dial tcp: i/o timeout');
    expect(raw.last_user_input).toBe('帮我看下');
  });

  it('hook 载荷的 transcriptPath 提升到顶层（SessionProbe/旁白面读这个键，漏了整链 null）', () => {
    const out = ANTIGRAVITY_EVENT_SOURCE.normalize(
      {
        source: 'antigravity',
        eventType: 'SessionStart',
        sessionId: 's1',
        payload: JSON.stringify({
          hookEventName: 'SessionStart',
          conversationId: 's1',
          transcriptPath: 'D:/agy/brain/s1/logs/transcript.jsonl',
        }),
      },
      1,
    );
    const norm = JSON.parse(out.payload) as { transcriptPath?: unknown };
    expect(norm.transcriptPath).toBe('D:/agy/brain/s1/logs/transcript.jsonl');
  });
});
