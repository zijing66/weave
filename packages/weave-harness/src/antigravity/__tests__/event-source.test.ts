import { describe, expect, it } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HARNESS_EVENTS } from '@weavecode/core';
import { ANTIGRAVITY_EVENT_SOURCE, agyEffortOfModelName } from '../event-source.js';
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

  it('Stop 载荷带 transcriptPath → 尾读转录补 last_assistant_message（收尾气泡的唯一文本载体）', () => {
    const dir = mkdtempSync(join(tmpdir(), 'agy-stop-summary-'));
    try {
      const transcript = join(dir, 'transcript.jsonl');
      writeFileSync(
        transcript,
        [
          JSON.stringify({ type: 'USER_INPUT', created_at: '2026-12-07T09:44:39Z', content: 'x' }),
          JSON.stringify({ type: 'PLANNER_RESPONSE', created_at: '2026-12-07T09:44:40Z', content: '中间段' }),
          JSON.stringify({ type: 'PLANNER_RESPONSE', created_at: '2026-12-07T09:44:41Z', content: '最终回答' }),
        ].join('\n') + '\n',
      );
      const out = ANTIGRAVITY_EVENT_SOURCE.normalize(
        {
          source: 'antigravity',
          eventType: 'Stop',
          sessionId: 's1',
          payload: JSON.stringify({
            hookEventName: 'Stop',
            conversationId: 's1',
            terminationReason: 'NO_TOOL_CALL',
            transcriptPath: transcript,
          }),
        },
        1,
      );
      const raw = (JSON.parse(out.payload) as { raw: Record<string, unknown> }).raw;
      expect(raw.last_assistant_message).toBe('最终回答');
      expect(raw.termination_reason).toBe('NO_TOOL_CALL');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('模型 slug 尾段析出档位 → raw.effort.level（server 管道认 claude 同形键，零改动命中）', () => {
    expect(agyEffortOfModelName('gemini-4-carbon-medium')).toBe('medium');
    expect(agyEffortOfModelName('gemini-3.1-pro-low')).toBe('low');
    expect(agyEffortOfModelName('gemini-3.1-pro-low-thinking')).toBe('low');
    expect(agyEffortOfModelName('gemini-3.1-pro-high')).toBe('high');
    // 无档位后缀 / 不在词表 = null（不猜）
    expect(agyEffortOfModelName('gemini-3.1-pro')).toBeNull();
    expect(agyEffortOfModelName('gemini-3.1-pro-minimal')).toBeNull();
    expect(agyEffortOfModelName(null)).toBeNull();

    const out = ANTIGRAVITY_EVENT_SOURCE.normalize(
      {
        source: 'antigravity',
        eventType: 'Stop',
        sessionId: 's1',
        payload: JSON.stringify({ hookEventName: 'Stop', conversationId: 's1', modelName: 'gemini-4-carbon-medium' }),
      },
      1,
    );
    const raw = (JSON.parse(out.payload) as { raw: { effort?: { level?: string } } }).raw;
    expect(raw.effort?.level).toBe('medium');
  });

  it('Stop 载荷无路径 / 转录读不到 → 不补 last_assistant_message（不猜）', () => {
    const noPath = ANTIGRAVITY_EVENT_SOURCE.normalize(
      {
        source: 'antigravity',
        eventType: 'Stop',
        sessionId: 's1',
        payload: JSON.stringify({ hookEventName: 'Stop', conversationId: 's1' }),
      },
      1,
    );
    expect(
      (JSON.parse(noPath.payload) as { raw: Record<string, unknown> }).raw.last_assistant_message,
    ).toBeUndefined();

    const missing = ANTIGRAVITY_EVENT_SOURCE.normalize(
      {
        source: 'antigravity',
        eventType: 'Stop',
        sessionId: 's1',
        payload: JSON.stringify({ hookEventName: 'Stop', transcriptPath: 'Z:/nope/x.jsonl' }),
      },
      1,
    );
    expect(
      (JSON.parse(missing.payload) as { raw: Record<string, unknown> }).raw.last_assistant_message,
    ).toBeUndefined();
  });
});
