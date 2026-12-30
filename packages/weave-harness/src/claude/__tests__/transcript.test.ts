import { describe, it, expect } from 'vitest';
import {
  CLAUDE_TRANSCRIPT_PROBE,
  currentContextTokensAt,
  currentEffortAt,
  currentModeAt,
  currentModelAt,
  interruptMarkerAt,
  interruptMarkerEndsTail,
  lastAssistantOutputAt,
  preQuestionTextAt,
} from '../transcript.js';

const line = (o: unknown): string => JSON.stringify(o);

describe('conversationTextOfLine', () => {
  const conv = (o: unknown): string | null => CLAUDE_TRANSCRIPT_PROBE.conversationTextOfLine!(line(o));

  it('user/assistant 的 text 分区保留，工具调用/结果/thinking/系统/子代理行跳过', () => {
    expect(conv({ type: 'user', message: { role: 'user', content: '你好' } })).toBe('你好');
    expect(
      conv({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: '答复' }] } }),
    ).toBe('答复');
    expect(
      conv({
        type: 'assistant',
        message: { role: 'assistant', content: [{ type: 'tool_use', id: 't', name: 'Read', input: { query: 'x' } }] },
      }),
    ).toBeNull();
    expect(
      conv({
        type: 'user',
        message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't', content: '结果' }] },
      }),
    ).toBeNull();
    expect(
      conv({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'thinking', thinking: '想' }] } }),
    ).toBeNull();
    expect(conv({ type: 'system', content: '系统' })).toBeNull();
    expect(
      conv({ type: 'assistant', isSidechain: true, message: { role: 'assistant', content: [{ type: 'text', text: '子' }] } }),
    ).toBeNull();
  });
});

const marker = (ts: string, text = '[Request interrupted by user]'): string =>
  line({
    type: 'user',
    timestamp: ts,
    message: { role: 'user', content: [{ type: 'text', text }] },
  });

describe('interruptMarkerAt', () => {
  it('取最后一条标记的时刻', () => {
    const tail = [
      line({ type: 'assistant', timestamp: '2026-10-16T03:00:00.000Z' }),
      marker('2026-10-16T03:03:30.157Z'),
      line({ type: 'assistant', timestamp: '2026-10-16T03:04:00.000Z' }),
      marker('2026-10-16T03:05:00.000Z'),
    ].join('\n');
    expect(interruptMarkerAt(tail)).toBe(Date.parse('2026-10-16T03:05:00.000Z'));
  });

  it('工具用中被中断的变体同样算', () => {
    const tail = marker('2026-10-16T03:00:00.000Z', '[Request interrupted by user for tool use]');
    expect(interruptMarkerAt(tail)).toBe(Date.parse('2026-10-16T03:00:00.000Z'));
  });

  it('没有标记、半行、坏行、以及「正文里提到这句话」都不算', () => {
    expect(interruptMarkerAt('')).toBeNull();
    expect(interruptMarkerAt(line({ type: 'assistant', timestamp: '' }))).toBeNull();
    expect(interruptMarkerAt('{"type":"user","timestamp":"2026-10-16T03')).toBeNull();
    expect(
      interruptMarkerAt(
        line({
          type: 'assistant',
          timestamp: '2026-10-16T03:00:00.000Z',
          message: { content: [{ type: 'text', text: '看到 [Request interrupted by user] 就判中断' }] },
        }),
      ),
    ).toBeNull();
    // user 消息里句中出现（不是开头）也不当标记
    expect(
      interruptMarkerAt(
        line({
          type: 'user',
          timestamp: '2026-10-16T03:00:00.000Z',
          message: { content: '问：什么叫 [Request interrupted by user]？' },
        }),
      ),
    ).toBeNull();
  });
});

describe('interruptMarkerEndsTail', () => {
  const bookkeeping = (type: string): string =>
    line({ type, timestamp: '2026-10-16T03:05:01.000Z', payload: { note: 'user' } });

  it('标记是最后一条对话条目：其后只有非对话行（附件 / 快照）仍算', () => {
    const tail = [
      line({ type: 'assistant', timestamp: '2026-10-16T03:04:00.000Z' }),
      marker('2026-10-16T03:05:00.000Z'),
      bookkeeping('attachment'),
      bookkeeping('file-history-snapshot'),
    ].join('\n');
    expect(interruptMarkerEndsTail(tail)).toBe(true);
  });

  it('标记之后有模型输出或新的用户输入 → 不算（新一轮开始了）', () => {
    const after = [
      line({ type: 'assistant', timestamp: '2026-10-16T03:05:05.000Z' }),
      line({
        type: 'user',
        timestamp: '2026-10-16T03:05:05.000Z',
        isMeta: true,
        message: { content: 'Another Claude session sent a message: …' },
      }),
      line({
        type: 'user',
        timestamp: '2026-10-16T03:05:05.000Z',
        message: { content: [{ type: 'tool_result', content: 'x' }] },
      }),
    ];
    for (const entry of after) {
      expect(interruptMarkerEndsTail([marker('2026-10-16T03:05:00.000Z'), entry].join('\n'))).toBe(false);
    }
  });

  it('以最后一条标记为准；没有标记 → false', () => {
    const tail = [
      marker('2026-10-16T03:03:00.000Z'),
      line({ type: 'assistant', timestamp: '2026-10-16T03:04:00.000Z' }),
      marker('2026-10-16T03:05:00.000Z'),
    ].join('\n');
    expect(interruptMarkerEndsTail(tail)).toBe(true);
    expect(interruptMarkerEndsTail(line({ type: 'assistant', timestamp: '' }))).toBe(false);
    expect(interruptMarkerEndsTail('')).toBe(false);
  });
});

describe('currentModelAt', () => {
  it('取最后一条真跑过的模型；合成行不算', () => {
    const tail = [
      line({ type: 'assistant', message: { model: 'opus' } }),
      line({ type: 'assistant', message: { model: '<synthetic>' } }),
      line({ type: 'assistant', message: { model: 'ftm' } }),
    ].join('\n');
    expect(currentModelAt(tail)).toBe('ftm');
  });

  it('没有模型 / 坏行 / 空串一律 null（不猜）', () => {
    expect(currentModelAt('')).toBeNull();
    expect(currentModelAt(line({ type: 'assistant', message: {} }))).toBeNull();
    expect(currentModelAt('{"type":"assistant","message":{"model":')).toBeNull();
    expect(currentModelAt(line({ type: 'assistant', message: { model: '' } }))).toBeNull();
    // 只有合成行 = 这一段没真跑过模型
    expect(currentModelAt(line({ type: 'assistant', message: { model: '<synthetic>' } }))).toBeNull();
  });
});

describe('currentModeAt', () => {
  it('取最后一条 permissionMode（尾部按时间序，最后一条即最新）', () => {
    const tail = [
      line({ type: 'user', permissionMode: 'default' }),
      line({ type: 'assistant', permissionMode: 'plan' }),
      line({ type: 'user', permissionMode: 'bypassPermissions' }),
    ].join('\n');
    expect(currentModeAt(tail)).toBe('bypassPermissions');
  });

  it('没有该字段 / 坏行 / 非串一律 null（不猜）', () => {
    expect(currentModeAt('')).toBeNull();
    expect(currentModeAt(line({ type: 'user' }))).toBeNull();
    expect(currentModeAt('{"type":"user","permissionMode":')).toBeNull();
    expect(currentModeAt(line({ type: 'user', permissionMode: 3 }))).toBeNull();
    expect(currentModeAt(line({ type: 'user', permissionMode: '' }))).toBeNull();
  });
});

describe('currentEffortAt', () => {
  it('取最后一条顶层 effort 串（尾部按时间序，最后一条即最新）', () => {
    const tail = [
      line({ type: 'assistant', effort: 'low' }),
      line({ type: 'assistant', effort: 'high' }),
      line({ type: 'user' }),
    ].join('\n');
    expect(currentEffortAt(tail)?.level).toBe('high');
  });

  it('工具参数里的 effort 不是事实：只认顶层字符串', () => {
    const tail = [
      line({ type: 'assistant', effort: 'medium' }),
      line({ type: 'assistant', message: { content: [{ type: 'tool_use', input: { effort: 'max' } }] } }),
    ].join('\n');
    expect(currentEffortAt(tail)?.level).toBe('medium');
  });

  it('`/effort` 的 stdout 也是事实——切换那拍就落、位次在后即胜出', () => {
    const cmd = (content: string): string => line({ type: 'user', message: { content } });
    // 切换发生在上一轮照会之后：stdout 的档位胜
    const switched = [
      line({ type: 'assistant', effort: 'high' }),
      cmd('<command-name>/effort</command-name>\n<command-args>max</command-args>'),
      cmd('<local-command-stdout>Set effort level to max (this session only): Maximum capability.</local-command-stdout>'),
    ].join('\n');
    expect(currentEffortAt(switched)).toMatchObject({ level: 'max' });
    // 切换后又跑了一轮：assistant 照会（位次更后）胜
    const turned = [
      cmd('<local-command-stdout>Set effort level to max (this session only).</local-command-stdout>'),
      line({ type: 'assistant', effort: 'low' }),
    ].join('\n');
    expect(currentEffortAt(turned)).toMatchObject({ level: 'low' });
  });

  it('stdout 两种落点都认；api-request-blob 的复述行不认（没时刻也不猜档位）', () => {
    const sys = line({
      type: 'system',
      subtype: 'local_command',
      timestamp: '2026-11-09T14:07:55.298Z',
      content: '<local-command-stdout>Set effort level to xhigh (this session only).</local-command-stdout>',
    });
    expect(currentEffortAt(sys)).toMatchObject({ level: 'xhigh', at: '2026-11-09T14:07:55.298Z' });
    const blob = line({
      type: 'api-request-blob',
      content: 'text <local-command-stdout>Set effort level to low (this session only)</local-command-stdout>',
    });
    expect(currentEffortAt(blob)).toBeNull();
  });

  it('事实带行上的落笔时刻（供上层与事件路比新旧）', () => {
    const tail = [
      line({ type: 'assistant', effort: 'high', timestamp: '2026-11-09T13:00:00.000Z' }),
    ].join('\n');
    expect(currentEffortAt(tail)).toEqual({ level: 'high', at: '2026-11-09T13:00:00.000Z' });
  });

  it('没有该字段 / 坏行 / 非串一律 null（不猜）', () => {
    expect(currentEffortAt('')).toBeNull();
    expect(currentEffortAt(line({ type: 'assistant' }))).toBeNull();
    expect(currentEffortAt('{"broken":')).toBeNull();
    expect(currentEffortAt(line({ type: 'assistant', effort: { level: 'high' } }))).toBeNull();
  });

  it('请求行的 output_config.effort 是事实（切换生效后的第一枪就带，比响应行早）', () => {
    const tail = [
      line({ type: 'assistant', effort: 'high', timestamp: '2026-12-14T02:35:00.000Z' }),
      line({
        type: 'api-request',
        timestamp: '2026-12-14T02:36:00.000Z',
        params: { output_config: { effort: 'max' } },
      }),
    ].join('\n');
    expect(currentEffortAt(tail)).toEqual({ level: 'max', at: '2026-12-14T02:36:00.000Z' });
  });
});

describe('lastAssistantOutputAt', () => {
  it('取最后一条 assistant 的时刻与 output tokens', () => {
    const tail = [
      line({ type: 'assistant', timestamp: '2026-12-14T02:30:00.000Z', usage: { output_tokens: 10 } }),
      line({ type: 'user', timestamp: '2026-12-14T02:31:00.000Z' }),
      line({ type: 'assistant', timestamp: '2026-12-14T02:32:00.000Z', usage: { output_tokens: 534 } }),
    ].join('\n');
    expect(lastAssistantOutputAt(tail)).toEqual({ at: '2026-12-14T02:32:00.000Z', outputTokens: 534 });
  });

  it('最后一条 assistant 缺 usage（流式中）= 按有输出算；没有 assistant / 坏行 = null', () => {
    expect(lastAssistantOutputAt(line({ type: 'assistant', timestamp: '2026-12-14T02:32:00.000Z' }))).toEqual({
      at: '2026-12-14T02:32:00.000Z',
      outputTokens: 1,
    });
    expect(lastAssistantOutputAt(line({ type: 'user', timestamp: '2026-12-14T02:32:00.000Z' }))).toBeNull();
    expect(lastAssistantOutputAt('')).toBeNull();
  });
});

describe('currentContextTokensAt', () => {
  const usageLine = (usage: Record<string, unknown>): string =>
    line({ type: 'assistant', message: { model: 'ftm', usage } });

  it('取最后一条 assistant 的 usage 四项之和', () => {
    const tail = [
      usageLine({ input_tokens: 100, output_tokens: 20, cache_read_input_tokens: 3000, cache_creation_input_tokens: 7 }),
      usageLine({ input_tokens: 2222, output_tokens: 4955, cache_read_input_tokens: 378880, cache_creation_input_tokens: 0 }),
    ].join('\n');
    expect(currentContextTokensAt(tail)).toBe(2222 + 4955 + 378880 + 0);
  });

  it('缺项按 0 计（cache_creation 常缺省）', () => {
    expect(currentContextTokensAt(usageLine({ input_tokens: 100, output_tokens: 5 }))).toBe(105);
  });

  it('没有 usage 的行跳过；全无 usage → null（不猜）', () => {
    const tail = [
      line({ type: 'assistant', message: { model: 'ftm' } }),
      line({ type: 'user', message: { content: 'hi' } }),
    ].join('\n');
    expect(currentContextTokensAt(tail)).toBeNull();
    expect(currentContextTokensAt('')).toBeNull();
    expect(currentContextTokensAt('{"type":"assistant","message":{"usage":')).toBeNull();
  });

  it('全零 usage 不算事实（合成/空轮）', () => {
    expect(currentContextTokensAt(usageLine({ input_tokens: 0, output_tokens: 0 }))).toBeNull();
  });
});

describe('preQuestionTextAt（阻塞提问前的 assistant 正文）', () => {
  // 实机形态：一条 assistant 消息拆成相邻多行（同 message.id），text 与 tool_use 各一行
  const assistantText = (id: string, ts: string, text: string): string =>
    line({ type: 'assistant', timestamp: ts, message: { id, content: [{ type: 'text', text }] } });
  const blockingTool = (id: string, ts: string, name: string): string =>
    line({ type: 'assistant', timestamp: ts, message: { id, content: [{ type: 'tool_use', name, input: {} }] } });

  it('取最后一条阻塞工具所在消息里的正文（同 id 相邻行拼接）', () => {
    const tail = [
      assistantText('msg_a', '2026-10-26T02:00:00.000Z', '上一轮的收尾总结'),
      assistantText('msg_b', '2026-10-26T02:19:24.521Z', '三个问题都有结论了。'),
      blockingTool('msg_b', '2026-10-26T02:19:24.524Z', 'AskUserQuestion'),
    ].join('\n');
    expect(preQuestionTextAt(tail)).toEqual({ at: '2026-10-26T02:19:24.521Z', text: '三个问题都有结论了。' });
  });

  it('正文与工具之间隔着别的行（同 id）也认', () => {
    const tail = [
      assistantText('msg_b', '2026-10-26T02:19:24.521Z', '说明'),
      line({ type: 'user', timestamp: '2026-10-26T02:19:25.000Z', message: { content: [{ type: 'tool_result' }] } }),
      blockingTool('msg_b', '2026-10-26T02:19:26.000Z', 'ExitPlanMode'),
    ].join('\n');
    expect(preQuestionTextAt(tail)?.text).toBe('说明');
  });

  it('多条阻塞工具只认最后一条（更早的说明不顶上来）', () => {
    const tail = [
      assistantText('msg_old', '2026-10-26T01:00:00.000Z', '旧的提问前说明'),
      blockingTool('msg_old', '2026-10-26T01:00:01.000Z', 'AskUserQuestion'),
      assistantText('msg_mid', '2026-10-26T01:30:00.000Z', '中间的普通回复'),
      assistantText('msg_new', '2026-10-26T02:00:00.000Z', '新的提问前说明'),
      blockingTool('msg_new', '2026-10-26T02:00:01.000Z', 'ExitPlanMode'),
    ].join('\n');
    expect(preQuestionTextAt(tail)).toEqual({ at: '2026-10-26T02:00:00.000Z', text: '新的提问前说明' });
  });

  it('提问前没写字 → null（不拿旧回复凑数）', () => {
    const tail = [
      assistantText('msg_a', '2026-10-26T02:00:00.000Z', '普通回复'),
      blockingTool('msg_b', '2026-10-26T02:19:24.524Z', 'AskUserQuestion'),
    ].join('\n');
    expect(preQuestionTextAt(tail)).toBeNull();
  });

  it('坏行 / 空串 / 无阻塞工具一律 null（不猜）', () => {
    expect(preQuestionTextAt('')).toBeNull();
    expect(preQuestionTextAt('{"type":"assistant","message":{"id":')).toBeNull();
    expect(preQuestionTextAt(line({ type: 'assistant', message: { content: [{ type: 'text', text: 'hi' }] } }))).toBeNull();
  });
});
