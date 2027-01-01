import { describe, expect, it } from 'vitest';
import {
  CODEX_TRANSCRIPT_PROBE,
  codexContextTokensAt,
  codexContextWindowAt,
  codexEffortAt,
  codexInterruptMarkerAt,
  codexModelAt,
} from '../transcript';

describe('codex conversationTextOfLine', () => {
  const conv = (o: unknown): string | null => CODEX_TRANSCRIPT_PROBE.conversationTextOfLine!(JSON.stringify(o));

  it('user/assistant 消息行取正文，工具行/调试行跳过', () => {
    expect(conv({ type: 'event_msg', payload: { type: 'user_message', message: '问' } })).toBe('问');
    expect(conv({ type: 'event_msg', payload: { type: 'AgentMessage', message: '答' } })).toBe('答');
    expect(
      conv({
        type: 'event_msg',
        payload: { type: 'item_completed', item: { type: 'AgentMessage', content: [{ type: 'Text', text: '答2' }] } },
      }),
    ).toBe('答2');
    expect(
      conv({
        type: 'event_msg',
        payload: { type: 'item_completed', item: { type: 'UserMessage', content: [{ type: 'text', text: '问2' }] } },
      }),
    ).toBe('问2');
    expect(
      conv({
        type: 'response_item',
        payload: { type: 'function_call_output', output: '工具输出' },
      }),
    ).toBeNull();
    expect(conv({ type: 'event_msg', payload: { type: 'task_started' } })).toBeNull();
  });
});

/** 一条 rollout 中断行（实测 0.163：event_msg / turn_aborted，timestamp 在顶层）。 */
const abortLine = (at: string, reason = 'interrupted'): string =>
  JSON.stringify({
    timestamp: at,
    ordinal: 10,
    type: 'event_msg',
    payload: { type: 'turn_aborted', reason, duration_ms: 70_046 },
  });

describe('codexInterruptMarkerAt', () => {
  it('turn_aborted 行的时刻即中断时刻', () => {
    const tail = `${abortLine('2026-10-20T08:38:23.166Z')}\n`;
    expect(codexInterruptMarkerAt(tail)).toBe(Date.parse('2026-10-20T08:38:23.166Z'));
  });

  it('多条取最新', () => {
    const tail = [
      abortLine('2026-10-20T08:38:23.166Z'),
      abortLine('2026-10-20T09:01:00.000Z'),
    ].join('\n');
    expect(codexInterruptMarkerAt(tail)).toBe(Date.parse('2026-10-20T09:01:00.000Z'));
  });

  it('非 turn_aborted 的 event_msg 行不认', () => {
    const tail = `${JSON.stringify({
      timestamp: '2026-10-20T08:38:23.166Z',
      type: 'event_msg',
      payload: { type: 'task_complete', last_agent_message: null },
    })}\n`;
    expect(codexInterruptMarkerAt(tail)).toBeNull();
  });

  it('claude 的 user 条目标记不认（两套格式互不相交）', () => {
    const tail = `${JSON.stringify({
      type: 'user',
      timestamp: '2026-10-20T08:38:23.166Z',
      message: { content: [{ type: 'text', text: '[Request interrupted by user]' }] },
    })}\n`;
    expect(codexInterruptMarkerAt(tail)).toBeNull();
  });

  it('尾部半行 / 坏 JSON / 缺时间戳 → null（不猜）', () => {
    expect(codexInterruptMarkerAt('{"timestamp":"2026-10-20T08:38:2')).toBeNull();
    expect(codexInterruptMarkerAt('{broken\n')).toBeNull();
    expect(codexInterruptMarkerAt(`${JSON.stringify({ type: 'event_msg', payload: { type: 'turn_aborted' } })}\n`)).toBeNull();
    expect(codexInterruptMarkerAt('')).toBeNull();
  });
});

describe('codex transcript facts', () => {
  const line = (o: unknown): string => JSON.stringify(o);

  it('模型取最后一条 turn_context / thread_settings_applied，缺省回落 session_meta', () => {
    expect(
      codexModelAt(
        [
          line({ type: 'session_meta', payload: { base_instructions: { provenance: { model: 'gpt-5-mini' } } } }),
          line({
            type: 'turn_context',
            payload: { model: 'gpt-5-mini', collaboration_mode: { mode: 'default', settings: { model: 'gpt-5-mini' } } },
          }),
          line({
            type: 'event_msg',
            payload: { type: 'thread_settings_applied', thread_settings: { model: 'ftm' } },
          }),
        ].join('\n'),
      ),
    ).toBe('ftm');
    expect(
      codexModelAt(
        line({ type: 'session_meta', payload: { base_instructions: { provenance: { model: 'gpt-5-mini' } } } }),
      ),
    ).toBe('gpt-5-mini');
  });

  it('档位取 turn_context 顶层 effort 或 collaboration_mode.settings.reasoning_effort，带时刻', () => {
    expect(
      codexEffortAt(
        [
          line({ timestamp: '2026-12-31T10:00:00.000Z', type: 'turn_context', payload: { model: 'ftm', effort: 'high' } }),
          line({
            timestamp: '2026-12-31T11:00:00.000Z',
            type: 'turn_context',
            payload: { collaboration_mode: { settings: { reasoning_effort: 'xhigh' } } },
          }),
          line({ timestamp: '2026-12-31T12:00:00.000Z', type: 'turn_context', payload: { effort: null } }),
        ].join('\n'),
      ),
    ).toEqual({ level: 'xhigh', at: '2026-12-31T11:00:00.000Z' });
    expect(
      codexEffortAt(
        line({
          timestamp: '2026-12-30T10:00:00.000Z',
          type: 'event_msg',
          payload: { type: 'thread_settings_applied', thread_settings: { reasoning_effort: 'medium' } },
        }),
      ),
    ).toEqual({ level: 'medium', at: '2026-12-30T10:00:00.000Z' });
  });

  it('上下文占用取最后一条 token_count 的 input+output，窗口取 model_context_window', () => {
    expect(
      codexContextTokensAt(
        [
          line({
            timestamp: '2026-12-31T10:00:00.000Z',
            type: 'event_msg',
            payload: {
              type: 'token_count',
              info: { last_token_usage: { input_tokens: 100, cached_input_tokens: 20, output_tokens: 10 } },
            },
          }),
          line({
            timestamp: '2026-12-31T11:00:00.000Z',
            type: 'event_msg',
            payload: {
              type: 'token_count',
              info: {
                last_token_usage: { input_tokens: 1000, cached_input_tokens: 400, output_tokens: 100 },
                model_context_window: 258400,
              },
            },
          }),
          line({ type: 'event_msg', payload: { type: 'token_count', info: { last_token_usage: {} } } }),
        ].join('\n'),
      ),
    ).toBe(1100);
    expect(
      codexContextWindowAt(
        [
          line({ type: 'event_msg', payload: { type: 'task_started', model_context_window: 258400 } }),
          line({
            type: 'event_msg',
            payload: {
              type: 'token_count',
              info: {
                last_token_usage: { input_tokens: 10, output_tokens: 1 },
                model_context_window: 950000,
              },
            },
          }),
        ].join('\n'),
      ),
    ).toBe(950000);
    expect(codexContextTokensAt('')).toBeNull();
    expect(codexContextWindowAt('')).toBeNull();
  });
});
