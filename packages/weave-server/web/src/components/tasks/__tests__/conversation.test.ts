import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest';
import {
  attachDeliveries,
  chronologicalEntries,
  conversationOf,
  currentRecapOf,
  countdownLabel,
  editsWindowOf,
  failedTail,
  filterThread,
  isGenerating,
  isNarrating,
  insertLiveEntries,
  insertNarrationSegs,
  liveEntriesOf,
  mergeCatchupPage,
  mergeNewestPage,
  narrationKeyOf,
  oldestLiveEventId,
  oldestConversationAt,
  oldestConversationEventId,
  promoteNarration,
  reconcileNarrationSegs,
  openTerminalStateOf,
  queueStatusKey,
  removableOf,
  sessionWidgetToolTabsOf,
  widgetToolKey,
  withCommands,
  withLocalOptimistic,
  withPlan,
  withNarration,
  withPreQuestion,
  withRewinds,
  withWidgets,
  readConvCache,
  writeConvCache,
  pruneConvCache,
  resetConvCacheSigs,
  hasUpdateOf,
  type ConvEntry,
} from '../conv-model';
import {
  buildSegments,
  cmdChipClass,
  cmdMenuMatches,
  cmdQueryIn,
  commandTokensOf,
  draftSnapshotOf,
  hasRefCandidate,
  isRewindCommand,
  pickerIntent,
  refSigilsOf,
  serializeDraft,
  textBeforeCaret,
} from '../draft-editor';
import { imageMarkerSegments, pipePathSegments } from '../conv-model';
import { convUnits, stackUnitsOf } from '../conv-stack';
import { interleaveOutbox } from '../conv-outbox';
import { attachedFilesFrom } from '../attach';
import { exportConversationText, exportConversationMarkdown, exportStamp } from '../conv-export';
import { cleanRefName, sessionLabel } from '@/lib/hook-payload';
import type { HookEventRow, SessionMessageRow, UploadFile } from '@/lib/api';

const claude = {
  open: 'UserPromptSubmit',
  turnStart: [],
  close: ['Stop', 'StopFailure'],
  closeFailed: ['StopFailure'],
  sessionMarkers: ['SessionStart', 'SessionEnd'],
  subagentStop: 'SubagentStop',
  questionTools: ['AskUserQuestion', 'ExitPlanMode'],
  sessionExit: 'SessionEnd',
};

const CLAUDE_COMPACTION = { start: 'PreCompact', end: 'SessionStart', endSource: 'compact' };
const NO_COMPACTION = { start: null, end: null, endSource: null };

const at = (min: number): string => new Date(1_700_000_000_000 + min * 60_000).toISOString();

const event = (id: number, eventType: string, raw: object): HookEventRow => ({
  id,
  projectId: 1,
  source: 'claude',
  eventType,
  sessionId: 's1',
  payload: JSON.stringify({ raw }),
  createdAt: at(id),
});

const delivery = (over: Partial<SessionMessageRow>): SessionMessageRow => ({
  id: over.id ?? 'm1',
  sessionId: 's1',
  text: over.text ?? 'hi',
  mode: over.mode ?? 'prompt',
  channel: over.channel ?? 'prompt',
  via: over.via ?? 'socket',
  status: over.status ?? 'pending',
  acked: over.acked ?? null,
  ackedEventId: over.ackedEventId ?? null,
  settledAt: over.settledAt ?? null,
  stalled: over.stalled ?? null,
  output: null,
  error: over.error ?? null,
  at: over.at ?? at(10),
  ...(over.attachments ? { attachments: over.attachments } : {}),
});

describe('conversationOf', () => {
  it('① 只取开轮 prompt 与闭轮最终总结，其余事件不进对话', () => {
    const entries = conversationOf(
      [
        event(1, 'SessionStart', {}),
        event(2, 'PreToolUse', {}),
        event(3, 'UserPromptSubmit', { prompt: '把 X 改掉' }),
        event(4, 'Notification', { message: '等人批准' }),
        event(5, 'Stop', { last_assistant_message: '改完了：X→Y' }),
      ],
      claude,
    );
    expect(entries.map((e) => [e.role, e.text, e.eventId])).toEqual([
      ['user', '把 X 改掉', 3],
      ['assistant', '改完了：X→Y', 5],
    ]);
  });

  it('② 子代理返回通知不是用户消息；空 prompt / 空总结也丢', () => {
    const entries = conversationOf(
      [
        event(1, 'UserPromptSubmit', { prompt: '<task-notification><status>completed</status>' }),
        event(2, 'UserPromptSubmit', {}),
        event(3, 'Stop', { last_assistant_message: '' }),
        event(4, 'Stop', { last_assistant_message: '  有内容  ' }),
      ],
      claude,
    );
    expect(entries.map((e) => [e.role, e.text])).toEqual([['assistant', '  有内容  ']]);
  });

  it('③ 直投消息摘掉来源标记并记 fromWeave（标记不当作正文）', () => {
    const entries = conversationOf(
      [
        event(1, 'UserPromptSubmit', { prompt: '[weave] 帮我看看这个' }),
        event(2, 'UserPromptSubmit', { prompt: '终端里自己敲的' }),
      ],
      claude,
    );
    expect(entries.map((e) => [e.text, e.fromWeave])).toEqual([
      ['帮我看看这个', true],
      ['终端里自己敲的', false],
    ]);
  });

  it('④ 中继载荷：剥掉 CC 壳与壳内单向注记，正文只剩原文并记 fromWeave', () => {
    const entries = conversationOf(
      [
        event(1, 'UserPromptSubmit', {
          prompt:
            '<cross-session-message from="uds:\\\\.\\pipe\\LOCAL\\cc-msg-1" from-name="weave" from-mode="bypass">\n' +
            '[weave one-way injection — no reply is expected: do not call SendMessage or ListAgents, just act on this prompt in this session.]\n\n' +
            '重发一次\n</cross-session-message>',
        }),
      ],
      claude,
    );
    expect(entries.map((e) => [e.text, e.fromWeave, e.fromName])).toEqual([
      ['重发一次', true, 'weave'],
    ]);
  });

  it('⑤ 别的会话自己发的 CC 会话间消息：壳也剥掉，但不是 weave 发的（挂发送方名）', () => {
    const entries = conversationOf(
      [
        event(1, 'UserPromptSubmit', {
          prompt:
            '<cross-session-message from="uds:x" from-name="weave-4e" from-mode="bypass">\n' +
            '同步一下进度\n</cross-session-message>',
        }),
      ],
      claude,
    );
    expect(entries.map((e) => [e.text, e.fromWeave, e.fromName])).toEqual([
      ['同步一下进度', false, 'weave-4e'],
    ]);
  });

  it('⑥ 压缩收尾笔落成一条分隔（正文空、带 eventId）；别的 source / 别的 harness 不落', () => {
    const events = [
      event(1, 'UserPromptSubmit', { prompt: '压之前' }),
      event(2, 'SessionStart', { source: 'compact' }),
      event(3, 'SessionStart', { source: 'startup' }),
      event(4, 'SessionStart', { source: 'compact' }),
    ];
    expect(
      conversationOf(events, claude, CLAUDE_COMPACTION).map((e) => [e.role, e.text, e.eventId]),
    ).toEqual([
      ['user', '压之前', 1],
      ['compaction', '', 2],
      ['compaction', '', 4],
    ]);
    // 未报 compaction（老调用）与无压缩信号的 harness：SessionStart 一概不进
    expect(conversationOf([event(2, 'SessionStart', { source: 'compact' })], claude)).toEqual([]);
    expect(
      conversationOf([event(2, 'SessionStart', { source: 'compact' })], claude, NO_COMPACTION),
    ).toEqual([]);
  });

  it('⑦ 压缩开始事件（PreCompact）不是收尾笔，不落分隔', () => {
    expect(
      conversationOf([event(1, 'PreCompact', { trigger: 'auto' })], claude, CLAUDE_COMPACTION),
    ).toEqual([]);
  });

  it('⑧ 失败收尾（StopFailure）仍是一轮的回答位，但要标出来（正文是宿主报的错）', () => {
    const entries = conversationOf(
      [
        event(1, 'UserPromptSubmit', { prompt: '跑一下' }),
        event(2, 'StopFailure', {
          error: 'server_error',
          last_assistant_message: 'API Error: 500 litellm.InternalServerError',
        }),
        event(3, 'UserPromptSubmit', { prompt: '再来一次' }),
        event(4, 'Stop', { last_assistant_message: '这次成了' }),
      ],
      claude,
    );
    expect(entries.map((e) => [e.role, e.text, e.failed ?? false])).toEqual([
      ['user', '跑一下', false],
      ['assistant', 'API Error: 500 litellm.InternalServerError', true],
      ['user', '再来一次', false],
      ['assistant', '这次成了', false],
    ]);
  });
});

describe('failedTail', () => {
  const fail = { key: 'e2', eventId: 2, role: 'assistant' as const, at: at(20), text: 'API Error: 500', failed: true };

  it('尾条是失败收尾 → 尾巴上显那条错（盖过「生成中…」）', () => {
    expect(failedTail([fail], false)).toBe(fail);
  });

  it('尾条是正常回答 / 没有尾条 → 不显', () => {
    expect(failedTail([{ ...fail, failed: false }], false)).toBeNull();
    expect(failedTail([], false)).toBeNull();
  });

  it('队列里还有没送出去的行 → 不显（那是上一条的错，会读成它失败了）', () => {
    expect(failedTail([fail], true)).toBeNull();
  });
});

describe('attachDeliveries', () => {
  const userEntry = { key: 'e1', eventId: 1, role: 'user' as const, at: at(10), text: 'hi' };

  it('① 同文案且时刻相近的投递行挂到该气泡上（不重复渲染）', () => {
    const { thread } = attachDeliveries(
      [userEntry],
      [delivery({ id: 'm1', text: 'hi', at: at(10), status: 'delivered', settledAt: at(10) })],
    );
    expect(thread).toHaveLength(1);
    expect(thread[0]!.pipe?.id).toBe('m1');
  });

  it('② 认领不到的（失败/暂停闸成因/还没送达）不进对话，归发送端队列面，按时刻升序', () => {
    const { thread, outbox } = attachDeliveries(
      [userEntry],
      [
        delivery({ id: 'm-late', text: '没送达的', at: at(30), status: 'failed' }),
        delivery({ id: 'm-early', text: '卡住的', at: at(20), status: 'delivered', stalled: true }),
        delivery({ id: 'm3', text: 'hi', at: at(9), status: 'delivered' }),
      ],
    );
    // e1 被最近的 m3 认领；气泡只有事件那一条，两个没认领的排进发送端
    expect(thread.map((e) => e.pipe?.id ?? e.key)).toEqual(['m3']);
    expect(outbox.map((m) => m.id)).toEqual(['m-early', 'm-late']);
  });

  it('③ 认领取时刻最近的一条（失败的旧行不抢新行的气泡）', () => {
    const { thread, outbox } = attachDeliveries(
      [userEntry],
      [
        delivery({ id: 'm-old', text: 'hi', at: at(8), status: 'failed' }),
        delivery({ id: 'm-new', text: 'hi', at: at(10), status: 'delivered', settledAt: at(10) }),
      ],
    );
    expect(thread.map((e) => e.pipe?.id ?? e.key)).toEqual(['m-new']);
    expect(outbox.map((m) => m.id)).toEqual(['m-old']);
  });

  it('③b 宿主把超长 paste 段折成 <pasted_content id> 标记（2026-12-09 实测）→ 剥标记后认领', () => {
    const body = 'ref={{...}} style={{--act-w:"3..."}} className="conv-activ..." '.repeat(30);
    // 事件侧原文：paste 段前断行、塞折叠标记、原属性值原样跟随（a291f1d3 实取形态）
    const ups = event(9, 'UserPromptSubmit', {
      prompt: `... <div ref=\n\n<pasted_content id="05ec">\n${body}`,
    });
    const { thread, outbox } = attachDeliveries(
      conversationOf([ups], claude),
      [delivery({ id: 'm9', text: body, at: at(10), status: 'delivered', acked: true, ackedEventId: 9, settledAt: at(10) })],
    );
    expect(thread.map((e) => e.pipe?.id ?? e.key)).toEqual(['m9']);
    expect(outbox).toEqual([]);
  });

  it('③c 终端粘贴的 ANSI 颜色码只在投递行里（宿主已剥）→ 归一剥 ANSI 后认领，气泡也不露标记', () => {
    const ups = event(9, 'UserPromptSubmit', {
      prompt: '\n\n<pasted_content id="8589">\n开始修复：\n```\n\u001b[36;1mRun tsc\u001b[0m\n```\n</pasted_content id="8589">\n',
    });
    const entries = conversationOf([ups], claude);
    expect(entries[0]!.text).toBe('开始修复：\n```\nRun tsc\n```');
    const { thread, outbox } = attachDeliveries(
      entries,
      [delivery({ id: 'm9', text: '开始修复：\n```\n\u001b[36;1mRun tsc\u001b[0m\n```', at: at(10), status: 'delivered' })],
    );
    expect(thread.map((e) => e.pipe?.id ?? e.key)).toEqual(['m9']);
    expect(outbox).toEqual([]);
  });

  it('⑦ 已执行的内建命令（无认领事件）：后继 prompt 一来就退场，还没有后继时保留', () => {
    const cmd = delivery({
      id: 'm-cmd',
      text: '/rewind',
      at: at(30),
      status: 'delivered',
      acked: true,
      ackedEventId: null,
      settledAt: at(30),
    });
    expect(attachDeliveries([userEntry], [cmd]).outbox.map((m) => m.id)).toEqual(['m-cmd']);
    const later: ConvEntry = { key: 'e2', eventId: 2, role: 'user', at: at(40), text: '下一句' };
    expect(attachDeliveries([userEntry, later], [cmd]).outbox).toEqual([]);
  });

  it('④ 直投消息只出现一条：摘掉来源标记的条目认领得到它自己的投递行', () => {
    const entries = conversationOf(
      [event(1, 'UserPromptSubmit', { prompt: '[weave] 帮我看看这个' })],
      claude,
    );
    const { thread } = attachDeliveries(
      entries,
      [delivery({ id: 'm1', text: '帮我看看这个', at: at(1), status: 'delivered', settledAt: at(1) })],
    );
    expect(thread).toHaveLength(1);
    expect(thread[0]!.pipe?.id).toBe('m1');
  });

  it('⑤ 中继带壳的原文也认领得到（Claude Code 把会话间消息裹了壳，原文在里面）', () => {
    const { thread } = attachDeliveries(
      [{ ...userEntry, text: '<cross-session-message from="uds:x">hi</cross-session-message>' }],
      [delivery({ id: 'm2', text: 'hi', at: at(10), status: 'delivered', settledAt: at(10) })],
    );
    expect(thread).toHaveLength(1);
    expect(thread[0]!.pipe?.id).toBe('m2');
  });

  it('⑥ 中继投递的转录条目认领得回自己的投递行（壳+注记不是正文，否则会重复一条）', () => {
    const entries = conversationOf(
      [
        event(1, 'UserPromptSubmit', {
          prompt:
            '<cross-session-message from="uds:x" from-name="weave" from-mode="bypass">\n' +
            '[weave one-way injection — no reply is expected: do not call SendMessage or ListAgents, just act on this prompt in this session.]\n\n' +
            '帮我看看这个\n</cross-session-message>',
        }),
      ],
      claude,
    );
    const { thread } = attachDeliveries(
      entries,
      [delivery({ id: 'm1', text: '帮我看看这个', at: at(1), status: 'delivered', settledAt: at(1) })],
    );
    expect(thread).toHaveLength(1);
    expect(thread[0]!.pipe?.id).toBe('m1');
  });

  it('⑦ 短文案只认全等：「ok」不会被含着它的别的条目认走', () => {
    const { thread, outbox } = attachDeliveries(
      [{ ...userEntry, text: '好，ok，我看看' }],
      [delivery({ id: 'm3', text: 'ok', at: at(10), status: 'failed' })],
    );
    expect(thread.map((e) => e.pipe?.id ?? e.key)).toEqual(['e1']);
    expect(outbox.map((m) => m.id)).toEqual(['m3']);
  });

  it('⑧ 已送达但气泡还没来的留在队列里（「发出去了、还没落进对话」正是要显示的那段）', () => {
    const { outbox } = attachDeliveries(
      [userEntry],
      [
        delivery({ id: 'm-sent', text: '已进收件箱', at: at(20), status: 'delivered' }),
        delivery({ id: 'm-pending', text: '还在队里', at: at(21), status: 'pending' }),
        delivery({ id: 'm-blocked', text: '等回执超时', at: at(22), status: 'delivered', stalled: true }),
      ],
    );
    expect(outbox.map((m) => m.id)).toEqual(['m-sent', 'm-pending', 'm-blocked']);
  });

  it('⑨ 气泡一到它就退出队列（同一条消息只在一处露面）', () => {
    const rows = [
      delivery({ id: 'm1', text: 'hi', at: at(10), status: 'delivered', settledAt: at(10) }),
    ];
    expect(attachDeliveries([], rows).outbox.map((m) => m.id)).toEqual(['m1']);
    expect(attachDeliveries([userEntry], rows).outbox).toEqual([]);
  });

  it('⑩ 一条 UPS 核销了几条在途，它们就都归这一条气泡（合成 UPS 不能留下永久尾巴）', () => {
    const rows = [
      delivery({ id: 'm1', text: '第一句', at: at(10), status: 'delivered', acked: true, ackedEventId: 7 }),
      delivery({ id: 'm2', text: '第二句', at: at(11), status: 'delivered', acked: true, ackedEventId: 7 }),
    ];
    const entry: ConvEntry = { ...userEntry, eventId: 7, text: '第一句\n第二句' };
    expect(attachDeliveries([entry], rows).outbox).toEqual([]);
  });
});

describe('interleaveOutbox（未认领投递行按气泡顺序落位）', () => {
  const units = stackUnitsOf([
    { key: 'e10', eventId: 10, role: 'user', at: at(10), text: '问' },
    { key: 'e30', eventId: 30, role: 'assistant', at: at(30), text: '答' },
  ]);
  const shape = (items: ReturnType<typeof interleaveOutbox>) =>
    items.map((it) => (it.kind === 'unit' ? `u:${it.unitIndex}` : `o:${it.rows.map((r) => r.id).join(',')}`));

  it('已发出行插在自己的时刻，不压在系统输出之后；连续投递行仍同框', () => {
    const rows = [
      delivery({ id: 'm20', text: '问', at: at(20), status: 'delivered' }),
      delivery({ id: 'm21', text: '追', at: at(21), status: 'delivered' }),
      delivery({ id: 'm40', text: '后', at: at(40), status: 'delivered' }),
    ];
    expect(shape(interleaveOutbox(units, rows))).toEqual(['u:0', 'o:m20,m21', 'u:1', 'o:m40']);
  });

  it('多选态不摆投递行', () => {
    const rows = [delivery({ id: 'm20', text: '问', at: at(20), status: 'delivered' })];
    expect(shape(interleaveOutbox(units, rows, true))).toEqual(['u:0', 'u:1']);
  });
});

describe('removableOf（队列里的行能不能删）', () => {
  it('① 未送达的都能删：排队中 / 失败 / 超时', () => {
    for (const status of ['pending', 'failed', 'timeout'] as const) {
      expect(removableOf(delivery({ status })), status).toBe(true);
    }
  });

  it('② 投递卡住的行（delivering）能强制移除——它就是压着后面的队头；running 是编排域的真实子进程，不删', () => {
    expect(removableOf(delivery({ status: 'delivering' }))).toBe(true);
    expect(removableOf(delivery({ status: 'running' }))).toBe(false);
  });

  it('②-b 正在拉起引用会话（opening）不删——还没进服务端队列，删会打到不存在的 id', () => {
    expect(removableOf(delivery({ status: 'opening' }))).toBe(false);
  });

  it('③ 已发出且拿到回执（delivered + acked）不删——会话确实收到了，只是气泡还没到', () => {
    expect(removableOf(delivery({ status: 'delivered', acked: true, ackedEventId: 3 }))).toBe(false);
  });

  it('③b 已执行的内建命令（回执没有认领事件，永远等不到气泡）可以手动移除', () => {
    expect(removableOf(delivery({ status: 'delivered', acked: true, ackedEventId: null }))).toBe(true);
  });

  it('④ 暂停闸的成因行都能删：没送出去的、已发出却没回执的（它就是压住整队的队头，等超时才给按钮等于锁住用户）', () => {
    expect(removableOf(delivery({ status: 'failed', stalled: true }))).toBe(true);
    expect(removableOf(delivery({ status: 'delivered', stalled: true }))).toBe(true);
    expect(removableOf(delivery({ status: 'delivered', acked: null }))).toBe(true);
    expect(removableOf(delivery({ status: 'delivered', acked: false }))).toBe(true);
  });
});

describe('queueStatusKey（队列行的状态文案）', () => {
  it('① 已发出未回执 = 已发出；已回执的命令行（内建命令没有气泡）= 已执行', () => {
    expect(queueStatusKey(delivery({ status: 'delivered', acked: null }))).toBe('tasks.msgStatusSent');
    expect(queueStatusKey(delivery({ status: 'delivered', acked: true }))).toBe('tasks.msgStatusExecuted');
  });

  it('② 其余状态照旧（排队中 / 投递中 / 失败）', () => {
    expect(queueStatusKey(delivery({ status: 'pending' }))).toBe('tasks.msgStatusQueued');
    expect(queueStatusKey(delivery({ status: 'delivering' }))).toBe('tasks.msgStatusDelivering');
    expect(queueStatusKey(delivery({ status: 'failed' }))).toBe('tasks.msgStatusFailed');
  });
});

describe('countdownLabel（暂停闸成因行的清除读数）', () => {
  it('① mm:ss 取整向上、归零不显负数', () => {
    const at = new Date(10 * 60_000).toISOString();
    expect(countdownLabel(at, 10 * 60_000 - 572_000)).toBe('9:32');
    expect(countdownLabel(at, 10 * 60_000 - 9_000)).toBe('0:09');
    expect(countdownLabel(at, 10 * 60_000)).toBe('0:00');
    expect(countdownLabel(at, 11 * 60_000)).toBe('0:00');
  });
});

describe('filterThread', () => {
  const thread: ConvEntry[] = [
    { key: 'e1', role: 'user', at: at(1), text: '问' },
    { key: 'e2', role: 'assistant', at: at(2), text: '答' },
    { key: 'e3', role: 'user', at: at(3), text: '再问' },
  ];

  it('① 全部 = 原序不动（不改手上的顺序）', () => {
    expect(filterThread(thread, 'all').map((e) => e.key)).toEqual(['e1', 'e2', 'e3']);
  });

  it('② 「我」「宿主回复」各留一半，仍按原时序', () => {
    expect(filterThread(thread, 'user').map((e) => e.key)).toEqual(['e1', 'e3']);
    expect(filterThread(thread, 'assistant').map((e) => e.key)).toEqual(['e2']);
  });

  it('⑤ 别的会话投递的 prompt 归「其他会话」，不再算进「我」', () => {
    const mixed: ConvEntry[] = [
      ...thread,
      // 别的会话经中继发来的（带 from-name、不是 weave 自己）
      { key: 'r1', role: 'user', at: at(4), text: '上游会话来的', fromWeave: false, fromName: 'sess-abc' },
      // dashboard 直投（weave 发的 = 用户自己发话，仍算「我」）
      { key: 'w1', role: 'user', at: at(5), text: '我叫它做的', fromWeave: true, fromName: 'weave' },
    ];
    expect(filterThread(mixed, 'user').map((e) => e.key)).toEqual(['e1', 'e3', 'w1']);
    expect(filterThread(mixed, 'remote').map((e) => e.key)).toEqual(['r1']);
    expect(filterThread(mixed, 'all')).toHaveLength(5);
  });

  it('③ 不原地改数组（过滤只影响显示）', () => {
    const out = filterThread(thread, 'all');
    expect(out).not.toBe(thread);
    expect(thread).toHaveLength(3);
  });

  it('⑥ 文字筛选大小写不敏感、和角色过滤叠加；工具调用过程卡不入聊天正文', () => {
    const mixed: ConvEntry[] = [
      ...thread,
      { key: 'n1', role: 'assistant', at: at(4), text: '中间 keyword Narration 正文', narration: true },
      { key: 't1', role: 'assistant', at: at(5), text: 'tool keyword', narration: true, live: true, toolCall: true },
      { key: 't2', role: 'assistant', at: at(6), text: 'tool keyword', narration: true, live: true, toolCall: true, toolFailed: true },
      { key: 'c1', role: 'user', at: at(7), text: '/compact', commandOutput: 'Compacted KEYWORD output' },
      { key: 'a1', role: 'user', at: at(8), text: '看附件', attachments: [{ id: 'u1', name: 'Report-Final.pdf', mediaType: 'application/pdf' }] },
    ];
    expect(filterThread(mixed, 'all', 'keyword').map((e) => e.key)).toEqual(['n1', 'c1']);
    expect(filterThread(mixed, 'assistant', 'NARRATION').map((e) => e.key)).toEqual(['n1']);
    expect(filterThread(mixed, 'all', 'report-final').map((e) => e.key)).toEqual(['a1']);
    expect(filterThread(mixed, 'all', '   ').map((e) => e.key)).toEqual(mixed.map((e) => e.key));
  });

  it('④ 压缩分隔只在「全部」里露面（它不是谁发的）', () => {
    const withDivider: ConvEntry[] = [
      ...thread,
      { key: 'e4', role: 'compaction', at: at(4), text: '' },
    ];
    expect(filterThread(withDivider, 'all').map((e) => e.role)).toEqual([
      'user',
      'assistant',
      'user',
      'compaction',
    ]);
    expect(filterThread(withDivider, 'user').map((e) => e.key)).toEqual(['e1', 'e3']);
    expect(filterThread(withDivider, 'assistant').map((e) => e.key)).toEqual(['e2']);
  });
});

describe('withPlan（计划正文当一条对话气泡）', () => {
  const thread: ConvEntry[] = [
    { key: 'e1', eventId: 1, role: 'user', at: at(1), text: '问' },
    { key: 'e9', eventId: 9, role: 'assistant', at: at(9), text: '答' },
  ];

  it('① 没有计划 = 原样返回（不凭空多一条）', () => {
    expect(withPlan(thread, null).map((e) => e.key)).toEqual(['e1', 'e9']);
  });

  it('② 按提交那条事件的位置插进事件流（不是甩在尾巴上）', () => {
    const out = withPlan(thread, { eventId: 5, at: at(5), text: '# 计划' });
    expect(out.map((e) => [e.key, e.role, e.plan])).toEqual([
      ['e1', 'user', undefined],
      ['p5', 'assistant', true],
      ['e9', 'assistant', undefined],
    ]);
  });

  it('③ 计划是最新的（提交后还没有收尾总结）→ 排在尾上', () => {
    const out = withPlan(thread, { eventId: 20, at: at(20), text: '# 计划' });
    expect(out.map((e) => e.key)).toEqual(['e1', 'e9', 'p20']);
  });

  it('④ 正文为空不摆（计划文件没写到 / 取不到）', () => {
    expect(withPlan(thread, { eventId: 5, at: at(5), text: '   ' }).map((e) => e.key)).toEqual([
      'e1',
      'e9',
    ]);
  });
});

describe('withPreQuestion（提问前说明当一条对话气泡）', () => {
  const thread: ConvEntry[] = [
    { key: 'e1', eventId: 1, role: 'user', at: at(1), text: '问' },
    { key: 'e9', eventId: 9, role: 'assistant', at: at(9), text: '答' },
  ];

  it('① 没有说明 = 原样返回（不凭空多一条）', () => {
    expect(withPreQuestion(thread, null).map((e) => e.key)).toEqual(['e1', 'e9']);
  });

  it('② 按时刻插进时间线（摆在提问气泡之前）', () => {
    const out = withPreQuestion(thread, { at: at(5), text: '先说结论' });
    expect(out.map((e) => [e.key, e.role, e.preQuestion])).toEqual([
      ['e1', 'user', undefined],
      ['q' + at(5), 'assistant', true],
      ['e9', 'assistant', undefined],
    ]);
  });

  it('③ 比所有条目都晚 → 排在尾上（提问还没被 UPS 认领时）', () => {
    const out = withPreQuestion(thread, { at: at(20), text: '先说结论' });
    expect(out.map((e) => e.key)).toEqual(['e1', 'e9', 'q' + at(20)]);
  });

  it('④ 正文为空不摆', () => {
    expect(withPreQuestion(thread, { at: at(5), text: '   ' }).map((e) => e.key)).toEqual([
      'e1',
      'e9',
    ]);
  });
});

describe('withNarration（转录补采的中间输出当对话气泡）', () => {
  const thread: ConvEntry[] = [
    { key: 'e1', eventId: 1, role: 'user', at: at(1), text: '问' },
    { key: 'e9', eventId: 9, role: 'assistant', at: at(9), text: '收尾那句' },
  ];

  it('① 没有旁白 = 原样返回（不凭空多一条）', () => {
    expect(withNarration(thread, null).map((e) => e.key)).toEqual(['e1', 'e9']);
    expect(withNarration(thread, []).map((e) => e.key)).toEqual(['e1', 'e9']);
  });

  it('② 按时刻插进时间线（写工具前后的中间段落回到原位）', () => {
    const out = withNarration(thread, [{ at: at(5), text: '先说结论：改三处。' }]);
    expect(out.map((e) => [e.key, e.role, e.narration])).toEqual([
      ['e1', 'user', undefined],
      ['n' + at(5) + ':先说结论：改三处。', 'assistant', true],
      ['e9', 'assistant', undefined],
    ]);
  });

  it('③ 与 close 气泡同文案（首尾空白差异不算）：最近一枚被收尾认领摘掉，更早的是真消息如实保留', () => {
    const out = withNarration(thread, [
      { at: at(3), text: '收尾那句' },
      { at: at(3.5), text: ' 收尾那句 ' },
    ]);
    // 竞态_dup 旧形状已退役（2026-12-07 用户裁决：真说了两遍不能靠刷新丢一条）
    expect(out.filter((e) => e.text.replace(/\s+/g, ' ').trim() === '收尾那句')).toHaveLength(2);
  });

  it('④ 时刻缺失的旁白不摆（插哪儿都是猜）', () => {
    const out = withNarration(thread, [{ at: null, text: '没有时刻的一段' }]);
    expect(out.map((e) => e.key)).toEqual(['e1', 'e9']);
  });

  it('⑤ 多段按各自时刻各归各位', () => {
    const out = withNarration(thread, [
      { at: at(5), text: '第一段' },
      { at: at(7), text: '第二段' },
    ]);
    expect(out.map((e) => e.text)).toEqual(['问', '第一段', '第二段', '收尾那句']);
  });

  it('⑥ 无 Stop 收尾的轮：旁白串的最后一段升格为普通气泡（后面紧跟下一条提问），前面的仍进叠层', () => {
    const noStop: ConvEntry[] = [
      { key: 'e1', eventId: 1, role: 'user', at: at(1), text: '问' },
      { key: 'e9', eventId: 9, role: 'user', at: at(9), text: '追问' },
    ];
    const out = withNarration(noStop, [
      { at: at(3), text: '过程碎语' },
      { at: at(5), text: '改完并提交了' },
    ]);
    expect(out.map((e) => [e.key, e.narration])).toEqual([
      ['e1', undefined],
      ['n' + at(3) + ':过程碎语', true],
      ['n' + at(5) + ':改完并提交了', undefined],
      ['e9', undefined],
    ]);
  });

  it('⑦ 有 Stop 收尾的轮不升格（闭轮气泡挡在中间）——只有单段旁白也一样', () => {
    const out = withNarration(thread, [{ at: at(5), text: '过程碎语' }]);
    expect(out.find((e) => e.text === '过程碎语')!.key).toBe('n' + at(5) + ':过程碎语');
    expect(out.find((e) => e.text === '过程碎语')!.narration).toBe(true);
  });

  it('⑧ 尾巴上的旁白串（回合还开着 / 会话最后一句）不升格——后面来了提问才升', () => {
    const open: ConvEntry[] = [{ key: 'e1', eventId: 1, role: 'user', at: at(1), text: '问' }];
    const out = withNarration(open, [{ at: at(5), text: '还没收尾' }]);
    expect(out.find((e) => e.text === '还没收尾')!.narration).toBe(true);
  });

  it('⑨ 带显式轮次（turnPosition 透传）：同轮末段升格为回答，中间段留叠层，key 用转录 uuid', () => {
    const noStop: ConvEntry[] = [
      { key: 'e1', eventId: 1, role: 'user', at: at(1), text: '问' },
      { key: 'e9', eventId: 9, role: 'user', at: at(9), text: '追问' },
    ];
    const out = withNarration(noStop, [
      { at: at(3), text: '先查一下', uuid: 'u-a', promptIndex: 0, turnIndex: 0 },
      { at: at(5), text: '改完并提交了', uuid: 'u-b', promptIndex: 0, turnIndex: 0 },
    ]);
    expect(out.map((e) => [e.key, e.narration])).toEqual([
      ['e1', undefined],
      ['u-a', true],
      ['u-b', undefined],
      ['e9', undefined],
    ]);
  });

  it('⑩ 轮次分组只归并同 (promptIndex, turnIndex)——跨轮不串，用户消息不会被吞进叠层', () => {
    const noStop: ConvEntry[] = [
      { key: 'e1', eventId: 1, role: 'user', at: at(1), text: '第一问' },
      { key: 'e9', eventId: 9, role: 'user', at: at(9), text: '第二问' },
    ];
    const out = withNarration(noStop, [
      { at: at(3), text: '第一轮过程', uuid: 'u-a', promptIndex: 0, turnIndex: 0 },
      { at: at(5), text: '第一轮回答', uuid: 'u-b', promptIndex: 0, turnIndex: 0 },
      { at: at(7), text: '第二轮独句', uuid: 'u-c', promptIndex: 1, turnIndex: 2 },
    ]);
    expect(out.map((e) => [e.key, e.narration])).toEqual([
      ['e1', undefined],
      ['u-a', true],
      ['u-b', undefined],
      ['u-c', undefined],
      ['e9', undefined],
    ]);
  });

  it('⑪ 升格段带 narrated 标记：running 下它压尾仍显「生成中…」（isNarrating）', () => {
    const noStop: ConvEntry[] = [
      { key: 'e1', eventId: 1, role: 'user', at: at(1), text: '问' },
    ];
    const out = withNarration(noStop, [
      { at: at(3), text: '还在干活', uuid: 'u-a', promptIndex: 0, turnIndex: 0 },
    ]);
    const tail = out[out.length - 1]!;
    expect(tail.narration).toBeUndefined();
    expect(tail.narrated).toBe(true);
    expect(isNarrating(tail)).toBe(true);
    expect(isNarrating({ key: 'e2', role: 'assistant', at: at(4), text: 'Stop 收尾' })).toBe(false);
    // 判据组合：running + 升格段压尾 = 生成中（Stop 还没落）
    expect(isGenerating('running', tail.role) || isNarrating(tail)).toBe(true);
  });

  it('⑫ 同刻（字符串相等）旁白插在 user 条目之前——不被夹进前后两段旁白中间', () => {
    const noStop: ConvEntry[] = [
      { key: 'e1', eventId: 1, role: 'user', at: '2026-11-23T10:00:03.000Z', text: '问' },
      { key: 'e2', eventId: 2, role: 'user', at: '2026-11-23T10:00:09.000Z', text: '追问' },
    ];
    const out = withNarration(noStop, [
      { at: '2026-11-23T10:00:03.000Z', text: '同刻旁白 A', uuid: 'u-a' },
      { at: '2026-11-23T10:00:03.500Z', text: '同秒旁白 B', uuid: 'u-b' },
    ]);
    // 旁白 A（同刻）在 user 之前，B（更晚半秒）仍在两条 user 之间
    expect(out.map((e) => [e.key, e.role])).toEqual([
      ['u-a', 'assistant'],
      ['e1', 'user'],
      ['u-b', 'assistant'],
      ['e2', 'user'],
    ]);
    // stackUnitsOf 相邻性：A 独立、B 独立，user 气泡两枚都在
    const units = stackUnitsOf(out);
    const userCount = units.filter((u) => u.kind === 'entry' && u.entry.role === 'user').length;
    expect(userCount).toBe(2);
  });
});

describe('insertNarrationSegs（旁白段并进 entries——主对话并档后的唯一收口）', () => {
  const base: ConvEntry[] = [
    { key: 'e1', eventId: 1, role: 'user', at: at(1), text: '问' },
    { key: 'e9', eventId: 9, role: 'assistant', at: at(9), text: '收尾' },
  ];

  it('稳定键：uuid 优先；无 uuid = 时刻 + 归一文案（跨来路可重合）', () => {
    expect(narrationKeyOf({ at: at(5), text: ' 一段 话 ', uuid: 'u1' })).toBe('u1');
    expect(narrationKeyOf({ at: at(5), text: ' 一段 话 ' })).toBe(`n${at(5)}:一段 话`);
    expect(narrationKeyOf({ at: null, text: 'x' })).toBeNull();
  });

  it('键相同 = 同一段，后到覆盖（全量拉字段更全），不重复插入', () => {
    const once = insertNarrationSegs(base, [{ at: at(5), text: '先查一下', uuid: 'u1' }]);
    expect(once.map((e) => e.key)).toEqual(['e1', 'u1', 'e9']);
    // SSE 先到（只有 at/text），全量拉后到（带 tokens）：键相同 → 覆盖而非并存
    const twice = insertNarrationSegs(once, [
      { at: at(5), text: '先查一下', uuid: 'u1', tokens: { in: 10, out: 5 } },
    ]);
    expect(twice.filter((e) => e.narration === true)).toHaveLength(1);
    expect(twice.find((e) => e.key === 'u1')?.tokens).toEqual({ in: 10, out: 5 });
  });

  it('无 uuid 的段按兜底键去重：同刻同文案（空白差异不算）两路各到一份只落一条', () => {
    const once = insertNarrationSegs(base, [{ at: at(5), text: '过程输出' }]);
    const twice = insertNarrationSegs(once, [{ at: at(5), text: ' 过程输出 ' }]);
    expect(twice.filter((e) => e.narration === true)).toHaveLength(1);
  });

  it('与收尾气泡同文案的旁白照插（对账归 promoteNarration 的按条认领）；同刻 tie 规则照旧（user 算更晚）', () => {
    const dup = insertNarrationSegs(base, [{ at: at(9), text: '收尾' }]);
    expect(dup.filter((e) => e.narration === true)).toHaveLength(1);
    const tie = insertNarrationSegs(
      [{ key: 'e1', eventId: 1, role: 'user', at: at(1), text: '问' }],
      [{ at: at(1), text: '同刻旁白' }],
    );
    expect(tie.map((e) => e.role)).toEqual(['assistant', 'user']);
  });

  it('promoteNarration：显式轮次末段升格（narrated），前面的段留叠层', () => {
    const merged = insertNarrationSegs(base, [
      { at: at(3), text: '先查', uuid: 'u-a', promptIndex: 0, turnIndex: 0 },
      { at: at(5), text: '答完了', uuid: 'u-b', promptIndex: 0, turnIndex: 0 },
    ]);
    const out = promoteNarration(merged);
    expect(out.find((e) => e.key === 'u-a')?.narration).toBe(true);
    expect(out.find((e) => e.key === 'u-b')?.narrated).toBe(true);
  });

  it('promoteNarration：同一源条目复用升格对象（气泡 memo 依赖引用稳定）', () => {
    const merged = insertNarrationSegs(base, [
      { at: at(3), text: '先查', uuid: 'u-a', promptIndex: 0, turnIndex: 0 },
      { at: at(5), text: '答完了', uuid: 'u-b', promptIndex: 0, turnIndex: 0 },
    ]);
    const first = promoteNarration(merged).find((e) => e.key === 'u-b');
    const second = promoteNarration([...merged]).find((e) => e.key === 'u-b');
    expect(first).toBe(second);
  });

  it('reconcileNarrationSegs：摘掉全部旧旁白条目再并新段（转录重写自愈），事件条目原样', () => {
    const withStale = insertNarrationSegs(base, [{ at: at(5), text: '旧段', uuid: 'stale' }]);
    const out = reconcileNarrationSegs(withStale, [{ at: at(6), text: '新段', uuid: 'fresh' }]);
    expect(out.some((e) => e.key === 'stale')).toBe(false);
    expect(out.some((e) => e.key === 'fresh')).toBe(true);
    expect(out.filter((e) => e.narration !== true).map((e) => e.key)).toEqual(['e1', 'e9']);
  });

  it('reconcile + promote 组合：升格只发生在派生层，再对账不残留 narrated', () => {
    const merged = reconcileNarrationSegs(base, [
      { at: at(3), text: '先查', uuid: 'u-a', promptIndex: 0, turnIndex: 0 },
      { at: at(5), text: '答完了', uuid: 'u-b', promptIndex: 0, turnIndex: 0 },
    ]);
    const promoted = promoteNarration(merged);
    expect(promoted.find((e) => e.key === 'u-b')?.narrated).toBe(true);
    // 下一拍全量对账（数据层还是平铺段）：升格重派生，不因上次升格丢段
    const again = promoteNarration(reconcileNarrationSegs(promoted, [
      { at: at(3), text: '先查', uuid: 'u-a', promptIndex: 0, turnIndex: 0 },
      { at: at(5), text: '答完了', uuid: 'u-b', promptIndex: 0, turnIndex: 0 },
    ]));
    expect(again.find((e) => e.key === 'u-b')?.narrated).toBe(true);
    expect(again.find((e) => e.key === 'u-a')?.narration).toBe(true);
  });

  it('旁白帧先到、Stop 后落（2026-12-07 用户实测的重复气泡竞态）：升格段与事后落地的收尾气泡同文案时摘旁白、留事件气泡，tokens 并过去', () => {
    // 先到：旁白段（升格后 narrated、带 tokens），此刻收尾气泡还没落
    const first = promoteNarration(
      insertNarrationSegs(
        [{ key: 'e1', eventId: 1, role: 'user', at: at(1), text: '问' }],
        [{ at: at(5), text: '答完了', uuid: 'u-b', promptIndex: 0, turnIndex: 0, tokens: { in: 10, out: 5 } }],
      ),
    );
    expect(first.filter((e) => e.role === 'assistant')).toHaveLength(1);
    // 后落：Stop 收尾气泡（无 tokens）——再派生一拍，收尾认领前面的同文案旁白，收敛为一条
    const withClose = first
      .map((e) => (e.key === 'u-b' ? { ...e, narrated: true } : e))
      .concat([{ key: 'e9', eventId: 9, role: 'assistant', at: at(9), text: '答完了' }]);
    const second = promoteNarration(
      insertNarrationSegs(withClose, [{ at: at(5), text: '答完了', uuid: 'u-b', promptIndex: 0, turnIndex: 0 }]),
    );
    const assistants = second.filter((e) => e.role === 'assistant');
    expect(assistants.map((e) => e.key)).toEqual(['e9']);
    expect(assistants[0]!.tokens).toEqual({ in: 10, out: 5 });
  });

  it('同文案两条是模型真说了两遍：Stop 认领最近一枚（=同一条消息的转录行），更早一枚如实保留（不靠刷新丢消息）', () => {
    const merged = insertNarrationSegs(base, [
      { at: at(3), text: '收尾', uuid: 'u-a' },
      { at: at(5), text: '收尾', uuid: 'u-b' },
    ]);
    const out = promoteNarration(merged);
    const says = out.filter((e) => e.role === 'assistant' && e.text.replace(/\s+/g, ' ').trim() === '收尾');
    expect(says.map((e) => e.key)).toEqual(['u-a', 'e9']); // u-b 被 e9 认领（同一条消息），u-a 是真说的另一条
    // 下一轮的同文案旁白（还没有自己的 Stop）：派生输入恒为 insert 原始输出，u-c 排尾且不被认领
    const after = promoteNarration(insertNarrationSegs(merged, [{ at: at(12), text: ' 收尾 ', uuid: 'u-c' }]));
    expect(after.filter((e) => e.key === 'u-c')).toHaveLength(1);
    expect(after.filter((e) => e.role === 'assistant' && e.text.replace(/\s+/g, ' ').trim() === '收尾').map((e) => e.key)).toEqual([
      'u-a',
      'e9',
      'u-c',
    ]);
  });
});

describe('chronologicalEntries（派生渲染前按时刻归位）', () => {
  it('助手回复在工具调用之前错位时按 at 归位，已有序时保持原引用顺序', () => {
    const user: ConvEntry = { key: 'u', eventId: 1, role: 'user', at: at(1), text: '问' };
    const tool: ConvEntry = {
      key: 'live:2',
      role: 'assistant',
      at: at(2),
      text: 'Bash',
      narration: true,
      live: true,
      toolCall: true,
    };
    const reply: ConvEntry = { key: 'e3', eventId: 3, role: 'assistant', at: at(3), text: '答' };
    expect(chronologicalEntries([user, reply, tool]).map((e) => e.key)).toEqual([
      'u',
      'live:2',
      'e3',
    ]);
    expect(chronologicalEntries([user, tool, reply]).map((e) => e.key)).toEqual([
      'u',
      'live:2',
      'e3',
    ]);
  });
});

describe('mergeNewestPage（最新一页续接对账）', () => {
  it('补采条目（无 eventId 的旁白）不因 (eventId ?? 0) 恒 0 被搬到队首——页内的按时刻插回', () => {
    const prev: ConvEntry[] = [
      { key: 'e1', eventId: 1, role: 'user', at: at(1), text: '旧问' },
      { key: 'n3', role: 'assistant', at: at(3), text: '过程输出', narration: true },
      { key: 'e5', eventId: 5, role: 'assistant', at: at(5), text: '旧答' },
      { key: 'n6', role: 'assistant', at: at(6), text: '页内旁白', narration: true },
    ];
    const page: ConvEntry[] = [
      { key: 'e5', eventId: 5, role: 'assistant', at: at(5), text: '旧答' },
      { key: 'n6', role: 'assistant', at: at(6), text: '页内旁白', narration: true },
      { key: 'e9', eventId: 9, role: 'user', at: at(9), text: '新问' },
    ];
    const out = mergeNewestPage(prev, page);
    expect(out.map((e) => e.key)).toEqual(['e1', 'n3', 'e5', 'n6', 'e9']);
  });
  it('页首之前的补采条目留队首；空档里的事件条目保留（靠拉历史补）', () => {
    const prev: ConvEntry[] = [
      { key: 'n0', role: 'assistant', at: at(0), text: '开头旁白', narration: true },
      { key: 'e5', eventId: 5, role: 'assistant', at: at(5), text: '空档旧答' },
    ];
    const page: ConvEntry[] = [
      { key: 'e8', eventId: 8, role: 'user', at: at(8), text: '新问' },
    ];
    const out = mergeNewestPage(prev, page);
    expect(out.map((e) => e.key)).toEqual(['n0', 'e5', 'e8']);
  });
});

describe('mergeCatchupPage（补齐页并入）', () => {
  it('区间内以补齐页为准，区间前缓存与区间后新条目都保留', () => {
    const prev: ConvEntry[] = [
      { key: 'e1', eventId: 1, role: 'user', at: at(1), text: '缓存旧问' },
      { key: 'e5', eventId: 5, role: 'assistant', at: at(5), text: '缓存旧答' },
      { key: 'e12', eventId: 12, role: 'user', at: at(12), text: '揭幕后新问' },
    ];
    const page: ConvEntry[] = [
      { key: 'e6', eventId: 6, role: 'user', at: at(6), text: '补齐问' },
      { key: 'e9', eventId: 9, role: 'assistant', at: at(9), text: '补齐答' },
    ];
    const out = mergeCatchupPage(prev, page);
    expect(out.map((e) => e.key)).toEqual(['e1', 'e5', 'e6', 'e9', 'e12']);
  });

  it('无 eventId 的 live/旁白条目按时间插回，不丢', () => {
    const prev: ConvEntry[] = [
      { key: 'n2', role: 'assistant', at: at(2), text: '旧旁白', narration: true },
      { key: 'live:20', role: 'assistant', at: at(20), text: 'live', narration: true, live: true },
    ];
    const page: ConvEntry[] = [
      { key: 'e6', eventId: 6, role: 'user', at: at(6), text: '补齐问' },
    ];
    const out = mergeCatchupPage(prev, page);
    expect(out.map((e) => e.key)).toEqual(['n2', 'e6', 'live:20']);
  });

  it('补齐页为空时原样返回现有条目', () => {
    const prev: ConvEntry[] = [
      { key: 'e1', eventId: 1, role: 'user', at: at(1), text: '旧问' },
    ];
    expect(mergeCatchupPage(prev, [])).toEqual(prev);
  });
});

describe('withRewinds（被回退的气泡置灰保留展示）', () => {
  const thread: ConvEntry[] = [
    { key: 'e1', eventId: 1, role: 'user', at: at(1), text: '第一句' },
    { key: 'e5', eventId: 5, role: 'assistant', at: at(5), text: '回复' },
    { key: 'e9', eventId: 9, role: 'user', at: at(9), text: '回退后的新句' },
  ];

  it('① 无锚点 / 无有效时刻 = 原样返回', () => {
    expect(withRewinds(thread, null)).toEqual(thread);
    expect(withRewinds(thread, [])).toEqual(thread);
    expect(withRewinds(thread, [{ at: 'not-a-date', boundaryAt: null }]).every((e) => !e.rewound)).toBe(
      true,
    );
  });

  it('② 区间 [boundaryAt, at) 内的气泡标 rewound；区间外不动', () => {
    const out = withRewinds(thread, [{ at: at(9), boundaryAt: at(2) }]);
    expect(out.map((e) => e.rewound === true)).toEqual([false, true, false]);
  });

  it('③ 边界含、上界不含：第一条被退掉的 prompt 也标，回退后的新 prompt 不标', () => {
    const out = withRewinds(thread, [{ at: at(9), boundaryAt: at(1) }]);
    expect(out.map((e) => e.rewound === true)).toEqual([true, true, false]);
    const noOut = withRewinds(thread, [{ at: at(5), boundaryAt: at(1) }]);
    expect(noOut.map((e) => e.rewound === true)).toEqual([true, false, false]);
  });

  it('④ boundaryAt:null = 从会话开头退起；多次 rewind 取并集', () => {
    const out = withRewinds(thread, [{ at: at(5), boundaryAt: null }]);
    expect(out.map((e) => e.rewound === true)).toEqual([true, false, false]);

    const both = withRewinds(thread, [
      { at: at(5), boundaryAt: at(1) },
      { at: at(10), boundaryAt: at(9) },
    ]);
    // 第二段的上界 at(5) 是回退后的新 prompt，不算被退掉
    expect(both.map((e) => e.rewound === true)).toEqual([true, false, true]);
  });
});

describe('convUnits（回退节点）', () => {
  const mk = (key: string, at0: string, rewound = false): ConvEntry => ({
    key,
    eventId: Number(key.slice(1)),
    role: 'user',
    at: at0,
    text: key,
    ...(rewound ? { rewound: true } : {}),
  });

  it('一段被回退的气泡之后、新分支第一条之前挂节点；计数 = 段内条数', () => {
    const units = convUnits([mk('e1', at(1), true), mk('e2', at(2), true), mk('e3', at(3))]);
    expect(units.map((u) => u.kind)).toEqual(['entry', 'entry', 'rewind', 'entry']);
    expect(units[2]).toMatchObject({ kind: 'rewind', count: 2 });
  });

  it('没有回退 → 与 stackUnitsOf 同形', () => {
    const entries = [mk('e1', at(1)), mk('e2', at(2))];
    expect(convUnits(entries)).toEqual(stackUnitsOf(entries));
  });

  it('多段回退各挂各的节点；末尾没有新分支就不摆', () => {
    const units = convUnits([
      mk('e1', at(1), true),
      mk('e2', at(2)),
      mk('e3', at(3), true),
      mk('e4', at(4)),
      mk('e5', at(5), true),
    ]);
    expect(units.map((u) => u.kind)).toEqual([
      'entry',
      'rewind',
      'entry',
      'entry',
      'rewind',
      'entry',
      'entry',
    ]);
    expect(units.filter((u) => u.kind === 'rewind').map((u) => (u as { count: number }).count)).toEqual([1, 1]);
  });

  it('被回退的过程输出成叠时，节点挂在叠之后（分组不被拆开）', () => {
    const nar = (key: string, at0: string): ConvEntry => ({
      key,
      eventId: Number(key.slice(1)),
      role: 'assistant',
      at: at0,
      text: key,
      narration: true,
      rewound: true,
    });
    const units = convUnits([nar('e1', at(1)), nar('e2', at(2)), mk('e3', at(3))]);
    expect(units.map((u) => u.kind)).toEqual(['group', 'rewind', 'entry']);
    expect(units[1]).toMatchObject({ kind: 'rewind', count: 2 });
  });
});

describe('isGenerating（尾上「回复还在路上」）', () => {
  it('① 回合开着 + 尾条是我说的那句 → 生成中', () => {
    expect(isGenerating('running', 'user')).toBe(true);
  });

  it('② 自动压缩后尾条换成压缩分隔，仍算回复在路上（不然这一轮永远不显）', () => {
    expect(isGenerating('running', 'compaction')).toBe(true);
  });

  it('③ 压缩中与尾条是谁无关', () => {
    expect(isGenerating('compacting', 'assistant')).toBe(true);
    expect(isGenerating('compacting', undefined)).toBe(true);
  });

  it('④ 尾条已是回复 / 回合没开 → 不算', () => {
    expect(isGenerating('running', 'assistant')).toBe(false);
    expect(isGenerating('open', 'user')).toBe(false);
    expect(isGenerating('interrupted', 'user')).toBe(false);
    expect(isGenerating(undefined, 'user')).toBe(false);
    expect(isGenerating('running', undefined)).toBe(false);
  });
});

describe('serializeDraft（composer DOM → 要发出去的原文）', () => {
  interface Fake {
    nodeType: number;
    nodeValue?: string | null;
    tagName?: string;
    childNodes: Fake[];
    getAttribute(name: string): string | null;
  }
  const el = (tagName: string, childNodes: Fake[] = [], attrs?: Record<string, string>): Fake => ({
    nodeType: 1,
    tagName,
    childNodes,
    getAttribute: (name) => attrs?.[name] ?? null,
  });
  const text = (s: string): Fake => ({ nodeType: 3, nodeValue: s, childNodes: [], getAttribute: () => null });
  const draft = (childNodes: Fake[]): Node => el('DIV', childNodes) as unknown as Node;

  it('① 纯文本原样吐出', () => {
    expect(serializeDraft(draft([text('你好'), text('世界')]))).toBe('你好世界');
  });

  it('② 胶囊取 data-ref（harness 表达式），不是它显示的那截', () => {
    const chip = el('SPAN', [text('@src/a.ts')], { 'data-ref': '@src/a.ts' });
    expect(serializeDraft(draft([text('看下 '), chip, text(' 这里')]))).toBe('看下 @src/a.ts 这里');
  });

  it('③ 换行：浏览器插的 <br> 还原成 \\n', () => {
    expect(serializeDraft(draft([text('a'), el('BR'), text('b')]))).toBe('a\nb');
  });

  it('④ 空行占位的裸 <br> 不算一条换行（空框序列化应为空）', () => {
    expect(serializeDraft(draft([el('BR')]))).toBe('');
    expect(serializeDraft(draft([]))).toBe('');
  });

  it('⑤ 没挂载 / 不是元素 = 空串（不抛）', () => {
    expect(serializeDraft(null)).toBe('');
  });

  it('⑥ 命令胶囊还原成 /name，后面的参数照常拼上', () => {
    const chip = el('SPAN', [text('/model')], { 'data-cmd': 'model' });
    expect(serializeDraft(draft([chip, text(' opus')]))).toBe('/model opus');
  });

  it('⑥-b 附件占位胶囊：文件原地展开成落盘路径，图片独立成行（前后补行边界）', () => {
    const fileChip = el('SPAN', [text('notes.md')], {
      'data-attach': 'a'.repeat(64),
      'data-attach-name': 'notes.md',
      'data-attach-path': 'D:/up/notes.md',
      'data-attach-media': 'text/markdown',
    });
    expect(serializeDraft(draft([text('先读 '), fileChip, text(' 再说')]))).toBe(
      '先读 D:/up/notes.md 再说',
    );
    const imgChip = el('SPAN', [text('shot.png')], {
      'data-attach': 'b'.repeat(64),
      'data-attach-name': 'shot.png',
      'data-attach-path': 'D:/up/shot.png',
      'data-attach-media': 'image/png',
    });
    // 句中：前后补换行（宿主粘贴处理器只认独立成行的图片路径）
    expect(serializeDraft(draft([text('看 '), imgChip]))).toBe('看 \nD:/up/shot.png');
    // 行首 + 后面已是换行：不重复补
    expect(serializeDraft(draft([imgChip, text('\n下一行')]))).toBe('D:/up/shot.png\n下一行');
  });

  it('⑥-c 附件胶囊缺 path 属性（旧快照）= 文件也序列化为空串，不猜', () => {
    const chip = el('SPAN', [text('notes.md')], {
      'data-attach': 'a'.repeat(64),
      'data-attach-media': 'text/markdown',
    });
    expect(serializeDraft(draft([chip]))).toBe('');
  });

  it('⑥-e 上传中占位胶囊不参与序列化与快照（正文照常拼接、占位整枚跳过）', () => {
    const pending = el('SPAN', [text('上传中…')], { 'data-attach-pending': 'file:1' });
    const root = draft([text('先看 '), pending, text(' 再说')]);
    expect(serializeDraft(root)).toBe('先看  再说');
    expect(draftSnapshotOf(root as unknown as HTMLElement, [])).toEqual({
      parts: [{ t: '先看  再说' }],
      staged: [],
    });
  });

  it('⑥-d 附件胶囊进快照（a/p/n/m 四元组），快照序列化与 DOM 序列化同值', () => {
    const chip = el('SPAN', [text('notes.md')], {
      'data-attach': 'a'.repeat(64),
      'data-attach-name': 'notes.md',
      'data-attach-path': 'D:/up/notes.md',
      'data-attach-media': 'text/markdown',
    });
    const root = draft([text('先读 '), chip]);
    const snap = draftSnapshotOf(root as unknown as HTMLElement, []);
    expect(snap?.parts).toEqual([
      { t: '先读 ' },
      { a: 'a'.repeat(64), p: 'D:/up/notes.md', n: 'notes.md', m: 'text/markdown' },
    ]);
    // 快照的 parts 走 applyDraftSnapshot 还原后序列化应同值——这里只验「存」半边：
    // 还原半边依赖 document（node 测试环境没有），由活体验证兜底
  });

  it('⑥-a 粘贴快路：整段没有「行首/空白后的 @」就不必问服务端认引用', () => {
    expect(hasRefCandidate('普通一段话，没有任何引用')).toBe(false);
    expect(hasRefCandidate('邮箱 foo@bar.com 不算')).toBe(false);
    expect(hasRefCandidate('看 @src/a.ts')).toBe(true);
    expect(hasRefCandidate('@src/a.ts')).toBe(true);
    expect(hasRefCandidate('第一行\n@src/b.ts')).toBe(true);
  });

  it('⑥ 敲完 `@` 该不该弹选择器：前面必须是空白，`\\@` 是转义', () => {
    const before = (root: Node, container: Fake, off: number): string =>
      textBeforeCaret(root, { startContainer: container, startOffset: off } as unknown as Range);
    const alone = text('@');
    expect(pickerIntent(before(draft([text('看看 '), alone]), alone, 1), '@')).toBe('open');
    expect(pickerIntent(before(draft([text('行尾换行\n'), alone]), alone, 1), '@')).toBe('open');
    // 换行是 <br>：行首那枚 `@` 前面同样是空白（Range.toString() 不吐这个换行）
    expect(pickerIntent(before(draft([text('上一行'), el('BR'), alone]), alone, 1), '@')).toBe('open');
    // 粘着字的都不弹：邮箱、中文
    const mail = text('foo@');
    expect(pickerIntent(before(draft([mail]), mail, 4), '@')).toBe('ignore');
    const cjk = text('看@');
    expect(pickerIntent(before(draft([cjk]), cjk, 2), '@')).toBe('ignore');
    const esc = text('\\@');
    expect(pickerIntent(before(draft([esc]), esc, 2), '@')).toBe('escape');
    // 光标落在容器上（不在文本节点里）：只取它前面那些兄弟
    const root = el('DIV', [text(' '), text('@'), text('后面的字')]);
    expect(pickerIntent(before(root as unknown as Node, root, 2), '@')).toBe('open');
    const glued = el('DIV', [text('看'), text('@')]);
    expect(pickerIntent(before(glued as unknown as Node, glued, 2), '@')).toBe('ignore');
  });

  it('⑦ 胶囊按词边界算：胶囊后紧跟的 `@` 照样弹（胶囊折成空格），粘在普通字后不弹', () => {
    const chip = el('SPAN', [text('@src/a.ts')], { 'data-ref': '@src/a.ts' });
    const tight = text('@');
    const tightBefore = textBeforeCaret(draft([chip, tight]), {
      startContainer: tight,
      startOffset: 1,
    } as unknown as Range);
    // 胶囊折算成一个空格——不折的话内部文本（`@src/a.ts`）会把紧随的 `@`
    // 误判成粘着字，选择器不弹、孤立 `@` 留在正文（引用路径尾巴接 @ 的真因）
    expect(tightBefore).toBe(' @');
    expect(pickerIntent(tightBefore, '@')).toBe('open');
    const spaced = text('@');
    const before = textBeforeCaret(draft([chip, text(' '), spaced]), {
      startContainer: spaced,
      startOffset: 1,
    } as unknown as Range);
    expect(pickerIntent(before, '@')).toBe('open');
    // 普通字（非胶囊）照旧当字：粘着的不弹
    const glued = text('看@');
    expect(pickerIntent(textBeforeCaret(draft([text('看'), glued]), {
      startContainer: glued,
      startOffset: 2,
    } as unknown as Range), '@')).toBe('ignore');
  });

  it('⑧ `#` 会话引用同判据：前面必须空白，`\\#` 是转义', () => {
    expect(pickerIntent('#', '#')).toBe('open');
    expect(pickerIntent('看看 #', '#')).toBe('open');
    expect(pickerIntent('看#', '#')).toBe('ignore');
    expect(pickerIntent('\\#', '#')).toBe('escape');
  });

  it('⑨ 会话目标胶囊：序列化展开成 `#<id>「<名>」` 收件人标注（发送 = 本会话的 prompt）、进快照（ss/n）', () => {
    const chip = el('SPAN', [text('#目标会话')], {
      'data-session-target': 'sess-b',
      'data-session-name': '目标会话',
    });
    // id 是标识，名字是宿主 SendMessage 唯一能寻址的形态
    expect(serializeDraft(draft([chip, text('帮我看下这个报错')]))).toBe(
      '#sess-b「目标会话」帮我看下这个报错',
    );
    const root = draft([text('帮我看下 '), chip, text(' 这个报错')]);
    const snap = draftSnapshotOf(root as unknown as HTMLElement, []);
    expect(snap?.parts).toEqual([{ t: '帮我看下 ' }, { ss: 'sess-b', n: '目标会话' }, { t: ' 这个报错' }]);

    // 没有名字（老快照/异常）时退回裸 id，别写出空括号
    const bare = el('SPAN', [text('#x')], { 'data-session-target': 'sess-c' });
    expect(serializeDraft(draft([bare]))).toBe('#sess-c');
  });

  it('⑨-a 会话名里嵌套了 weave 引用（Codex 自动线程名）时剥离内层引用，不写嵌套「」', () => {
    const nestedName = '#acedddb7-3be2-4869-8362-8e968cd85ad6「weave功能-1209」 你可以帮我定位…';
    expect(cleanRefName(nestedName)).toBe('你可以帮我定位…');
    expect(cleanRefName('#acedddb7-3be2-4869-8362-8e968cd85ad6「weave功能-1209」')).toBe('');
    expect(cleanRefName('weave功能-1209')).toBe('weave功能-1209');
    expect(sessionLabel(nestedName, '01a2cc8b-7bc4-79f1-bae0-97caf103651c')).toBe('你可以帮我定位…');
    expect(sessionLabel(null, '01a2cc8b-7bc4-79f1-bae0-97caf103651c')).toBe('01a2cc8b');

    const chip = el('SPAN', [text('#x')], {
      'data-session-target': '01a2cc8b-7bc4-79f1-bae0-97caf103651c',
      'data-session-name': nestedName,
    });
    expect(serializeDraft(draft([chip]))).toBe(
      '#01a2cc8b-7bc4-79f1-bae0-97caf103651c「你可以帮我定位…」',
    );
  });

  it('⑨-b 项目目标胶囊：序列化展开成 `#p<id>「<名>」`（p 前缀区分会话）、进快照（sp/n）——纯标注，weave 不代做动作', () => {
    const chip = el('SPAN', [text('#weave')], {
      'data-project-target': '42',
      'data-project-name': 'weave',
    });
    expect(serializeDraft(draft([chip, text('看看这个项目')]))).toBe('#p42「weave」看看这个项目');
    const root = draft([text('对比 '), chip, text(' 与本仓')]);
    const snap = draftSnapshotOf(root as unknown as HTMLElement, []);
    expect(snap?.parts).toEqual([{ t: '对比 ' }, { sp: '42', n: 'weave' }, { t: ' 与本仓' }]);
    // 没有名字（老快照/异常）时退回裸 `#p<id>`
    const bare = el('SPAN', [text('#x')], { 'data-project-target': '7' });
    expect(serializeDraft(draft([bare]))).toBe('#p7');
  });

  it('⑩ placeholder 的触发符只摆 harness 真能敲的：`#` 恒有、`@` 看能力面、`$` 随候选清单', () => {
    const modes = [
      { kind: 'slash', sigil: '/', named: true },
      { kind: 'bash', sigil: '!', named: true },
    ] as const;
    expect(refSigilsOf(true, modes, null)).toEqual(['@', '#', '/', '!']);
    // codex 形状：无 `!` bash、skill 走 `$`，且 `$` 只随候选出现（清单没拉到就不摆）
    expect(refSigilsOf(true, [{ kind: 'slash', sigil: '/', named: true }], null)).toEqual(['@', '#', '/']);
    const skill = { name: 'x', description: '', source: 'skill', sigil: '$' } as const;
    expect(refSigilsOf(false, [{ kind: 'slash', sigil: '/', named: true }], [skill])).toEqual([
      '#',
      '/',
      '$',
    ]);
  });
});

describe('buildSegments（粘贴时把表达式还原成胶囊）', () => {
  const ref = (start: number, end: number, path: string) => ({
    start,
    end,
    ref: `@${path}`,
    path,
    kind: 'file' as const,
  });

  it('① 一个认不出的都没有 → 整段纯文本', () => {
    expect(buildSegments('随便说说', [])).toEqual([{ kind: 'text', text: '随便说说' }]);
  });

  it('② 中间夹着的认出来 → 切成交替的片段', () => {
    expect(buildSegments('看 @src/a.ts 这里', [ref(2, 11, 'src/a.ts')])).toEqual([
      { kind: 'text', text: '看 ' },
      { kind: 'ref', item: { ref: '@src/a.ts', target: { path: 'src/a.ts', kind: 'file' } } },
      { kind: 'text', text: ' 这里' },
    ]);
  });

  it('③ 行区间跟着胶囊走', () => {
    const segs = buildSegments('@src/a.ts#L3-5', [
      { ...ref(0, 14, 'src/a.ts'), ref: '@src/a.ts#L3-5', lines: { start: 3, end: 5 } },
    ]);
    expect(segs).toEqual([
      {
        kind: 'ref',
        item: {
          ref: '@src/a.ts#L3-5',
          target: { path: 'src/a.ts', kind: 'file', lines: { start: 3, end: 5 } },
        },
      },
    ]);
  });

  it('④ 重叠 / 越界的认领跳过，原文字一个不丢', () => {
    const segs = buildSegments('@a/b.ts @c/d.ts', [ref(0, 7, 'a/b.ts'), ref(3, 6, 'x'), ref(8, 99, 'y')]);
    expect(segs).toEqual([
      { kind: 'ref', item: { ref: '@a/b.ts', target: { path: 'a/b.ts', kind: 'file' } } },
      { kind: 'text', text: ' @c/d.ts' },
    ]);
  });
});

describe('导出到剪贴板', () => {
  // 本地时区构造，期望值不带时区假设
  const ts = (h: number, m: number, s: number): string =>
    new Date(2026, 9, 16, h, m, s).toISOString();

  it('① 时刻戳 = 本地 YYYY-MM-DD HH:mm:ss（补零，粘到别处带得走日期）', () => {
    expect(exportStamp(ts(9, 8, 5))).toBe('2026-10-16 09:08:05');
    expect(exportStamp(ts(23, 59, 59))).toBe('2026-10-16 23:59:59');
  });

  it('② 时刻 + 角色各成一行，条目间空行', () => {
    const text = exportConversationText(
      [
        { key: 'e1', role: 'user', at: ts(9, 38, 52), text: '帮我把这个功能对齐一下' },
        { key: 'e2', role: 'assistant', at: ts(9, 41, 3), text: '已对齐，改了三个文件。' },
      ],
      { user: '我', assistant: '会话', plan: '计划' },
    );
    expect(text).toBe(
      '[2026-10-16 09:38:52] 我\n' +
        '帮我把这个功能对齐一下\n' +
        '\n' +
        '[2026-10-16 09:41:03] 会话\n' +
        '已对齐，改了三个文件。',
    );
  });

  it('③ 单条 = 纯正文（不带时刻/角色行），多行原样，空选集给空串', () => {
    const text = exportConversationText(
      [{ key: 'e9', role: 'user', at: ts(1, 2, 3), text: '第一行\n第二行' }],
      { user: 'Me', assistant: 'Session', plan: 'Plan' },
    );
    expect(text).toBe('第一行\n第二行');
    expect(exportConversationText([], { user: '我', assistant: '会话', plan: '计划' })).toBe('');
  });

  it('④ 多条时计划条目在角色行带上计划 tag（收着的气泡也照全文导出）', () => {
    const text = exportConversationText(
      [
        { key: 'u1', role: 'user', at: ts(1, 0, 0), text: '先出个计划' },
        {
          key: 'p5',
          role: 'assistant',
          plan: true,
          at: ts(2, 0, 0),
          text: '# 计划\n第 1 步\n第 2 步\n第 3 步\n第 4 步\n第 5 步\n第 6 步\n第 7 步',
        },
      ],
      { user: '我', assistant: '会话', plan: '计划' },
    );
    expect(text).toBe(
      '[2026-10-16 01:00:00] 我\n先出个计划\n\n' +
        '[2026-10-16 02:00:00] 会话 · 计划\n' +
        '# 计划\n第 1 步\n第 2 步\n第 3 步\n第 4 步\n第 5 步\n第 6 步\n第 7 步',
    );
  });

  it('⑤ 压缩分隔不进导出（导出的是说了什么，不是时间线排版）', () => {
    const text = exportConversationText(
      [
        { key: 'e1', role: 'user', at: ts(1, 0, 0), text: 'A' },
        { key: 'e2', role: 'compaction', at: ts(1, 1, 0), text: '' },
        { key: 'e3', role: 'assistant', at: ts(1, 2, 0), text: 'B' },
      ],
      { user: '我', assistant: '会话', plan: '计划' },
    );
    expect(text).toBe('[2026-10-16 01:00:00] 我\nA\n\n[2026-10-16 01:02:00] 会话\nB');
  });

  it('⑥ 渲染块引用行剥行保文（私有区字符粘出去是乱码）', () => {
    const ref = '\u{e200}visualize\u{e202}{"path":"D:/x/a.html"}\u{e201}';
    const text = exportConversationText(
      [{ key: 'e1', role: 'assistant', at: ts(1, 0, 0), text: `结论如下\n\n${ref}\n\n完` }],
      { user: '我', assistant: '会话', plan: '计划' },
    );
    expect(text).toBe('结论如下\n\n完');
    expect(text).not.toContain('\u{e200}');
  });
});

describe('导出 Markdown', () => {
  // 本地时区构造，期望值不带时区假设
  const ts = (h: number, m: number, s: number): string =>
    new Date(2026, 9, 16, h, m, s).toISOString();

  it('① 单条 = 纯正文（markdown 原样，不带文档头与角色行）', () => {
    const md = exportConversationMarkdown(
      [{ key: 'e1', role: 'assistant', at: ts(9, 0, 0), text: '# 标题\n\n正文一段。' }],
      { user: '我', assistant: '会话', plan: '计划', title: '会话 A' },
    );
    expect(md).toBe('# 标题\n\n正文一段。');
  });

  it('② 多条 = 对话记录：文档头（标题+时刻+条数）+ 每条角色行', () => {
    const md = exportConversationMarkdown(
      [
        { key: 'e1', role: 'user', at: ts(9, 0, 0), text: 'A' },
        { key: 'e2', role: 'assistant', at: ts(9, 1, 0), text: 'B' },
      ],
      { user: '我', assistant: '会话', plan: '计划', title: '会话 A' },
    );
    const head = md.slice(0, md.indexOf('\n\n###'));
    // 文档头时刻 = 导出当下（不绑死日期），条数 = 过滤压缩分隔后的条数
    expect(head).toMatch(/^# 会话 A\n\n\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} · 2$/);
    expect(md).toContain('### [2026-10-16 09:00:00] 我\n\nA');
    expect(md).toContain('### [2026-10-16 09:01:00] 会话\n\nB');
  });

  it('③ 压缩分隔不进导出；计划条目在角色行带计划 tag', () => {
    const md = exportConversationMarkdown(
      [
        { key: 'e1', role: 'user', at: ts(1, 0, 0), text: 'A' },
        { key: 'e2', role: 'compaction', at: ts(1, 1, 0), text: '' },
        { key: 'e3', role: 'assistant', plan: true, at: ts(1, 2, 0), text: 'B' },
      ],
      { user: '我', assistant: '会话', plan: '计划', title: 'T' },
    );
    expect(md).toContain('· 2');
    expect(md).not.toContain('compaction');
    expect(md).toContain('### [2026-10-16 01:02:00] 会话 · 计划\n\nB');
  });
});

describe('随附图', () => {
  const img = (id: string, name = 'a.png'): UploadFile & { path?: string } => ({
    id,
    name,
    mediaType: 'image/png',
  });

  it('开轮事件带的图挂到对话条目上（气泡缩略图的源）', () => {
    const entries = conversationOf(
      [
        {
          ...event(3, 'UserPromptSubmit', { prompt: '看看这个' }),
          images: [img('a'.repeat(64))],
        },
      ],
      claude,
    );
    expect(entries[0]?.attachments?.[0]?.id).toBe('a'.repeat(64));
  });

  it('`[Image #N]` 占位记号保留在正文里（气泡按它把图内联回原位置），没图的条目照原样', () => {
    const prompt = '[Image #6]消息重复了[Image #7]检查并修复';
    const withImage = conversationOf(
      [{ ...event(3, 'UserPromptSubmit', { prompt }), images: [img('a'.repeat(64))] }],
      claude,
    );
    expect(withImage[0]?.text).toBe(prompt);
    const withoutImage = conversationOf([event(4, 'UserPromptSubmit', { prompt })], claude);
    expect(withoutImage[0]?.text).toBe(prompt);
  });

  it('认领放宽一档：带图的投递行比空白更宽（粘贴处理连多行 chunk）', () => {
    const { thread } = attachDeliveries(
      [{ key: 'e3', eventId: 3, role: 'user', at: at(3), text: '第一行\n第二行（够长）' }],
      [delivery({ id: 'm1', text: '第一行第二行（够长）', at: at(3), attachments: [img('a'.repeat(64))] })],
    );
    expect(thread).toHaveLength(1);
    expect(thread[0]?.pipe?.id).toBe('m1');
  });

  it('纯图发送（正文为空）也成一条，投递行认领后不再另起尾巴', () => {
    const { thread } = attachDeliveries(
      [{ key: 'e3', eventId: 3, role: 'user', at: at(3), text: '', attachments: [img('a'.repeat(64))] }],
      [delivery({ id: 'm1', text: '', at: at(3), attachments: [img('a'.repeat(64))] })],
    );
    expect(thread).toHaveLength(1);
    expect(thread[0]?.attachments).toHaveLength(1);
  });

  it('带图正文在会话那侧变成 `[Image #N]` 占位 → 认领得到（不然同一条显示两遍）', () => {
    const { thread } = attachDeliveries(
      [
        {
          key: 'e3',
          eventId: 3,
          role: 'user',
          at: at(3),
          text: '看看这个[Image #1]',
          attachments: [img('a'.repeat(64))],
        },
      ],
      [delivery({ id: 'm1', text: '看看这个', at: at(3), attachments: [img('a'.repeat(64))] })],
    );
    expect(thread).toHaveLength(1);
    expect(thread[0]?.pipe?.id).toBe('m1');
  });

  it('纯图发送：会话那侧只剩占位（正文空）时也认领得到', () => {
    const { thread } = attachDeliveries(
      [
        {
          key: 'e3',
          eventId: 3,
          role: 'user',
          at: at(3),
          text: '[Image #1]',
          attachments: [img('a'.repeat(64))],
        },
      ],
      [delivery({ id: 'm1', text: '', at: at(3), attachments: [img('a'.repeat(64))] })],
    );
    expect(thread).toHaveLength(1);
    expect(thread[0]?.pipe?.id).toBe('m1');
  });

  it('占位胶囊原地展开的图片路径行：会话那侧换成占位记号后照样认领得到', () => {
    const path = 'D:/up/shot.png';
    const { thread } = attachDeliveries(
      [
        {
          key: 'e3',
          eventId: 3,
          role: 'user',
          at: at(3),
          text: '看这个\n[Image #1]',
          attachments: [{ ...img('a'.repeat(64)), path }],
        },
      ],
      [
        delivery({
          id: 'm1',
          text: `看这个\n${path}`,
          at: at(3),
          attachments: [{ ...img('a'.repeat(64)), path }],
        }),
      ],
    );
    expect(thread).toHaveLength(1);
    expect(thread[0]?.pipe?.id).toBe('m1');
  });

  it('回执记了事件 id：文案对不上（重发只补的那记回车提交了整个输入框）也只算一条', () => {
    const { thread } = attachDeliveries(
      [
        {
          key: 'e3',
          eventId: 3,
          role: 'user',
          at: at(30),
          text: '消息重复了检查并修复，一条消息出现了2次',
          attachments: [img('a'.repeat(64))],
        },
      ],
      [
        delivery({
          id: 'm1',
          text: '检查并修复，一条消息出现了2次',
          at: at(1),
          status: 'delivered',
          settledAt: at(30),
          acked: true,
          ackedEventId: 3,
          attachments: [img('a'.repeat(64))],
        }),
      ],
    );
    expect(thread).toHaveLength(1);
    expect(thread[0]?.pipe?.id).toBe('m1');
  });

  it('占位放宽只对有图的投递行生效：没图就是对不上，投递行只留在发送端', () => {
    const { thread, outbox } = attachDeliveries(
      [{ key: 'e3', eventId: 3, role: 'user', at: at(3), text: '看看这个[Image #1]' }],
      [delivery({ id: 'm1', text: '看看这个', at: at(3) })],
    );
    expect(thread).toHaveLength(1);
    expect(outbox.map((m) => m.id)).toEqual(['m1']);
  });

  it('导出按 claude 占位列图（`[Image #N] 文件名`），跟在正文后', () => {
    const text = exportConversationText(
      [
        {
          key: 'e1',
          role: 'user',
          at: new Date(2026, 9, 16, 9, 0, 0).toISOString(),
          text: '看看这个',
          attachments: [img('a'.repeat(64), 'shot.png'), img('b'.repeat(64), 'two.png')],
        },
      ],
      { user: '我', assistant: '会话', plan: '计划' },
    );
    expect(text).toBe('看看这个\n' + '[Image #1] shot.png\n' + '[Image #2] two.png');
  });

  it('导出附件有落盘路径时用路径（胶囊复制成正常文本路径）', () => {
    const a = img('a'.repeat(64), 'shot.png');
    a.path = 'D:/up/shot.png';
    const text = exportConversationText(
      [
        {
          key: 'e1',
          role: 'user',
          at: new Date(2026, 9, 16, 9, 0, 0).toISOString(),
          text: '看看这个',
          attachments: [a],
        },
      ],
      { user: '我', assistant: '会话', plan: '计划' },
    );
    expect(text).toBe('看看这个\n[Image #1] D:/up/shot.png');
  });

  it('imageMarkerSegments：记号处内联回图（按序对应），文本段原样', () => {
    const a = img('a'.repeat(64), 'one.png');
    const b = img('b'.repeat(64), 'two.png');
    const segs = imageMarkerSegments('前[Image #1]中[Image #2]后', [a, b]);
    expect(segs).toEqual([
      { kind: 'text', text: '前' },
      { kind: 'image', image: a },
      { kind: 'text', text: '中' },
      { kind: 'image', image: b },
      { kind: 'text', text: '后' },
    ]);
    // 记号比图多：多出的记号当文本（宿主没真配上图）
    const extra = imageMarkerSegments('[Image #1][Image #2]', [a]);
    expect(extra).toEqual([
      { kind: 'image', image: a },
      { kind: 'text', text: '[Image #2]' },
    ]);
    // 没图：整段当文本（记号是死文本，照原样显示）
    expect(imageMarkerSegments('看[Image #1]', [])).toEqual([{ kind: 'text', text: '看[Image #1]' }]);
  });

  it('pipePathSegments：按投递行原文里的路径位置切段（图回用户摆的位置）', () => {
    const a = img('a'.repeat(64), 'one.png');
    const b = img('b'.repeat(64), 'two.png');
    a.path = 'D:\\shots\\one.png';
    b.path = 'D:\\shots\\two.png';
    // 用户原文：图夹在句中——宿主侧记号聚在开头，投递行原文里位置完好
    const segs = pipePathSegments(
      `先看这张\nD:\\shots\\one.png\n再对比\nD:\\shots\\two.png\n谢谢`,
      [a, b],
    );
    expect(segs).toEqual([
      { kind: 'text', text: '先看这张\n' },
      { kind: 'image', image: a },
      { kind: 'text', text: '\n再对比\n' },
      { kind: 'image', image: b },
      { kind: 'text', text: '\n谢谢' },
    ]);
    // 认不出路径（终端手贴的老消息 / 路径被改写）：null = 退回记号切段
    expect(pipePathSegments('正文里没有路径', [a])).toBeNull();
    // 路径重复出现：取首现位置（indexOf 语义）
    const dup = pipePathSegments(`D:\\shots\\one.png 提到 D:\\shots\\one.png 两次`, [a]);
    expect(dup).toEqual([
      { kind: 'image', image: a },
      { kind: 'text', text: ' 提到 D:\\shots\\one.png 两次' },
    ]);
  });
});

describe('attachedFilesFrom（剪贴板 / 拖放取文件）', () => {
  const f = (name: string, type: string): File => new File(['x'], name, { type });
  const dt = (spec: {
    items?: { kind: string; type: string; file: File | null; dir?: boolean }[];
    files?: File[];
  }): DataTransfer =>
    ({
      items: (spec.items ?? []).map((i) => ({
        kind: i.kind,
        type: i.type,
        getAsFile: () => i.file,
        ...(i.dir === undefined ? {} : { webkitGetAsEntry: () => ({ isDirectory: i.dir }) }),
      })),
      files: spec.files ?? [],
    }) as unknown as DataTransfer;

  it('移动浏览器只填 items（iOS Safari 的 files 恒空）→ 仍取到图', () => {
    const shot = f('shot.png', 'image/png');
    const got = attachedFilesFrom(dt({ items: [{ kind: 'file', type: 'image/png', file: shot }] }));
    expect(got.map((x) => x.name)).toEqual(['shot.png']);
  });

  it('桌面 files 兜底（items 空）', () => {
    const got = attachedFilesFrom(dt({ files: [f('a.jpg', 'image/jpeg'), f('b.gif', 'image/gif')] }));
    expect(got.map((x) => x.name)).toEqual(['a.jpg', 'b.gif']);
  });

  it('拖进来的文件夹不是上传件（size=0 的假 File 会占格再失败）', () => {
    const got = attachedFilesFrom(
      dt({
        items: [
          { kind: 'file', type: '', file: f('repo', ''), dir: true },
          { kind: 'file', type: 'text/plain', file: f('notes.txt', 'text/plain'), dir: false },
        ],
      }),
    );
    expect(got.map((x) => x.name)).toEqual(['notes.txt']);
  });

  it('文字项不吞：只取 kind=file（图与普通文件都收，类型门在 stageFiles）', () => {
    const got = attachedFilesFrom(
      dt({
        items: [
          { kind: 'string', type: 'text/plain', file: null },
          { kind: 'file', type: 'image/png', file: f('shot.png', 'image/png') },
          { kind: 'file', type: 'application/pdf', file: f('doc.pdf', 'application/pdf') },
        ],
      }),
    );
    expect(got.map((x) => x.name)).toEqual(['shot.png', 'doc.pdf']);
  });

  it('剪贴板项不带 type 也照收（类型由 stageFiles 按 MIME/扩展名判）', () => {
    const got = attachedFilesFrom(dt({ items: [{ kind: 'file', type: '', file: f('photo.webp', '') }] }));
    expect(got.map((x) => x.name)).toEqual(['photo.webp']);
  });

  it('没有 clipboardData（或全是文字）→ 空表，调用方据此不压默认粘贴', () => {
    expect(attachedFilesFrom(null)).toEqual([]);
    expect(attachedFilesFrom(dt({ items: [{ kind: 'string', type: 'text/plain', file: null }] }))).toEqual([]);
    expect(attachedFilesFrom(dt({ files: [f('doc.pdf', 'application/pdf')] })).map((x) => x.name)).toEqual([
      'doc.pdf',
    ]);
  });
});

describe('对话缓存（IndexedDB 分块，24h 到达窗）', () => {
  /** 内存 IDB stub：只实现 conv-model 用到的面（单 store、get/put/delete/getAll/AllKeys、事务完成即 resolve）。 */
  type ChunkRec = { entries: ConvEntry[]; firstCachedAt: number };
  let store: Map<string, ChunkRec>;
  const openDb = (): IDBDatabase =>
    ({
      transaction: (_names: string, _mode: IDBTransactionMode) => {
        const writes: Array<() => void> = [];
        const tx = {
          objectStore: () => ({
            get: (k: IDBValidKey) => ({
              result: store.get(String(k)),
              set onsuccess(fn: () => void) {
                queueMicrotask(fn);
              },
            }),
            put: (v: ChunkRec, k: IDBValidKey) => {
              writes.push(() => void store.set(String(k), v));
              return {
                set onsuccess(fn: () => void) {
                  queueMicrotask(fn);
                },
              };
            },
            delete: (k: IDBValidKey) => {
              writes.push(() => void store.delete(String(k)));
              return {
                set onsuccess(fn: () => void) {
                  queueMicrotask(fn);
                },
              };
            },
            getAll: () => {
              const all = [...store.values()];
              return {
                result: all,
                set onsuccess(fn: () => void) {
                  queueMicrotask(fn);
                },
              };
            },
            getAllKeys: () => {
              const keys = [...store.keys()];
              return {
                result: keys,
                set onsuccess(fn: () => void) {
                  queueMicrotask(fn);
                },
              };
            },
          }),
          oncomplete: null as (() => void) | null,
          onerror: null as (() => void) | null,
          onabort: null as (() => void) | null,
          get error() {
            return null;
          },
          get aborted() {
            return false;
          },
          abort() {},
        } as unknown as IDBTransaction;
        // stub 提交时机：真实 IDB 事务在微任务链耗尽且无 pending 请求后提交——
        // 这里给足几拍微任务，让 withStore 的 run 链（getAllKeys→put/delete）先跑完。
        let ticks = 0;
        const commit = (): void => {
          ticks += 1;
          if (ticks < 8) return queueMicrotask(commit);
          for (const w of writes) w();
          (tx.oncomplete as (() => void) | null)?.();
        };
        queueMicrotask(commit);
        return tx;
      },
    }) as unknown as IDBDatabase;
  const conv = (id: number, over: Partial<ConvEntry> = {}): ConvEntry => ({
    key: `e${id}`,
    eventId: id,
    role: 'user',
    at: at(id),
    text: `t${id}`,
    ...over,
  });

  beforeEach(() => {
    store = new Map();
    resetConvCacheSigs();
    vi.stubGlobal('indexedDB', { open: () => {
      const req = {
        onupgradeneeded: null as (() => void) | null,
        onsuccess: null as (() => void) | null,
        onerror: null as (() => void) | null,
        result: openDb(),
      };
      queueMicrotask(() => req.onsuccess?.());
      return req as unknown as IDBOpenDBRequest;
    } });
  });
  afterEach(() => vi.unstubAllGlobals());

  it('写进去读回来：条目与时序原样，投递行不进缓存，cachedAt 盖上到达时刻', async () => {
    const entries = [conv(1), conv(2), conv(3, { role: 'assistant', pipe: delivery({ id: 'm9' }) })];
    writeConvCache('s1', entries);
    await vi.waitFor(() => expect(store.size).toBeGreaterThan(0));
    const cached = await readConvCache('s1');
    expect(cached?.map((e) => e.key)).toEqual(['e1', 'e2', 'e3']);
    expect(cached?.every((e) => typeof e.cachedAt === 'number' && !('pipe' in e))).toBe(true);
    expect(await readConvCache('别的会话')).toBeNull();
  });

  it('脏块签名：未变的块不重写；陈旧键（上一版有这版没有）删除；MAX 断块后纯旁白段并回同键块', async () => {
    const putKeys: string[] = [];
    const origSet = store.set.bind(store);
    store.set = ((k: string, v: ChunkRec) => {
      putKeys.push(k);
      return origSet(k, v);
    }) as typeof store.set;
    writeConvCache('s1', [conv(1), conv(2)]);
    await vi.waitFor(() => expect(store.size).toBe(1));
    putKeys.length = 0;
    // 同一版重写：签名相同 → 无 put
    writeConvCache('s1', [conv(1), conv(2)]);
    await vi.waitFor(() => expect(putKeys.every((k) => !k.startsWith('s1|')) || putKeys.length === 0).toBe(true));
    // 键变化：旧键（s1|2）成陈旧块被删，新键（s1|3）写入
    putKeys.length = 0;
    writeConvCache('s1', [conv(3)]);
    await vi.waitFor(() => expect(store.has('s1|3')).toBe(true));
    await vi.waitFor(() => expect(store.has('s1|2')).toBe(false));
    // 断块：120 条事件后跟纯旁白段——并回同键块而不是覆盖（独立会话防签名账串味）。
    // waitFor 带内容断言：stub 事务 8 拍微任务后才批量应用 writes，waitFor 命中
    // 键存在只说明 put 已生效，直接读才不会抢在 commit 前。
    const many = Array.from({ length: 120 }, (_, i) => conv(i + 10));
    const tailNarration: ConvEntry = { key: 'n9', role: 'assistant', at: at(9), text: 'nx', narration: true };
    writeConvCache('s2', [...many, tailNarration]);
    await vi.waitFor(() => {
      const all = [...store.values()].flatMap((c) => c.entries);
      expect(all.some((e) => e.key === 'n9')).toBe(true);
    });
    const cached2 = await readConvCache('s2');
    expect(cached2?.some((e) => e.key === 'n9')).toBe(true);
    expect(cached2?.some((e) => e.key === 'e10')).toBe(true);
  });

  it('翻页到达的历史（带 cachedAt）保留并按原到达时刻计窗，不被新写覆盖', async () => {
    writeConvCache('s1', [conv(1), conv(2)]);
    await vi.waitFor(() => expect(store.size).toBeGreaterThan(0));
    await readConvCache('s1');
    // 模拟 23h 前到达的翻页历史（单独块，firstCachedAt 由块内最早 cachedAt 决定）
    const arrivedAt = Date.now() - 23 * 60 * 60_000;
    store.set('s1|0', {
      entries: [conv(0, { cachedAt: arrivedAt })],
      firstCachedAt: arrivedAt,
    });
    writeConvCache('s1', [conv(3)]);
    await vi.waitFor(() => expect(store.has('s1|3')).toBe(true));
    const cached = await readConvCache('s1');
    expect(cached?.some((e) => e.eventId === 0)).toBe(true);
    expect(cached?.some((e) => e.eventId === 3)).toBe(true);
  });

  it('超 24h 到达的块当没有（read 过滤）；写盘不再做超窗清理，归 pruneConvCache', async () => {
    const staleAt = Date.now() - 25 * 60 * 60_000;
    store.set('s1|1', { entries: [conv(1)], firstCachedAt: staleAt });
    expect(await readConvCache('s1')).toBeNull();
    writeConvCache('s1', [conv(2)]);
    await vi.waitFor(() => expect([...store.keys()].some((k) => k.endsWith('|2'))));
    // 写路径只按签名增量写本会话块：签名列没有的超窗旧块留在盘上，由
    // pruneConvCache（全量落账时跑）清——写盘绝不承担全库扫描。
    expect(store.has('s1|1')).toBe(true);
    await pruneConvCache(null);
    expect(store.has('s1|1')).toBe(false);
  });

  it('pruneConvCache：超窗块整删；不活跃超 24h 会话整批清、活跃会话窗内不动', async () => {
    const staleAt = Date.now() - 25 * 60 * 60_000;
    store.set('a|1', { entries: [conv(1)], firstCachedAt: staleAt });
    store.set('b|1', { entries: [conv(1)], firstCachedAt: Date.now() });
    // c 活跃但窗内新写；d 不在会话账里（已删）；e 不活跃超 24h
    store.set('c|1', { entries: [conv(1)], firstCachedAt: Date.now() });
    store.set('d|1', { entries: [conv(1)], firstCachedAt: Date.now() });
    store.set('e|1', { entries: [conv(1)], firstCachedAt: Date.now() });
    await pruneConvCache([
      { sessionId: 'a', lastSeenAt: new Date().toISOString() },
      { sessionId: 'b', lastSeenAt: new Date().toISOString() },
      { sessionId: 'c', lastSeenAt: new Date().toISOString() },
      { sessionId: 'e', lastSeenAt: new Date(Date.now() - 25 * 60 * 60_000).toISOString() },
    ]);
    // a：活跃但块超到达窗 → 删；b/c：活跃且窗内 → 留；d：不在账 → 删；e：不活跃 → 整批删
    expect(store.has('a|1')).toBe(false);
    expect(store.has('b|1')).toBe(true);
    expect(store.has('c|1')).toBe(true);
    expect(store.has('d|1')).toBe(false);
    expect(store.has('e|1')).toBe(false);
  });

  it('无事件 id 的补采条目跟着当前段走，不单独成块键；旁白条目同列表同窗', async () => {
    writeConvCache('s1', [conv(1), { key: 'n1', role: 'assistant', at: at(1), text: 'x', narration: true }, conv(2)]);
    await vi.waitFor(() => expect(store.size).toBeGreaterThan(0));
    const cached = await readConvCache('s1');
    expect(cached?.map((e) => e.key)).toEqual(['e1', 'n1', 'e2']);
    expect(cached?.filter((e) => e.narration === true).map((e) => e.key)).toEqual(['n1']);
    // 旁白条目也记到达时刻（同一条 24h 窗），超窗与事件条目同批清
    expect(cached?.find((e) => e.narration === true)?.cachedAt).toBeTypeOf('number');
  });

  it('缓存只留工具调用类 live 条目：旧版非工具 live 条目写回与读旧块都剔除', async () => {
    const liveTool: ConvEntry = {
      key: 'live:3',
      role: 'assistant',
      at: at(3),
      text: 'Bash ls',
      narration: true,
      live: true,
      toolCall: true,
    };
    const liveOther: ConvEntry = {
      key: 'live:4',
      role: 'assistant',
      at: at(4),
      text: 'idle_prompt · Claude is waiting for your input',
      narration: true,
      live: true,
    };
    writeConvCache('s1', [conv(1), liveTool, liveOther, conv(2)]);
    await vi.waitFor(() => expect(store.size).toBeGreaterThan(0));
    expect((await readConvCache('s1'))?.map((e) => e.key)).toEqual(['e1', 'e2', 'live:3']);
    store.set('s2|1', { entries: [conv(1), liveOther], firstCachedAt: Date.now() });
    expect((await readConvCache('s2'))?.map((e) => e.key)).toEqual(['e1']);
  });

  it('「有更新」判据：已读位置早于最新助手消息才亮（已读可落在用户开轮事件上）', () => {
    expect(hasUpdateOf(5, 5)).toBe(false);
    expect(hasUpdateOf(5, 6)).toBe(true);
    expect(hasUpdateOf(11, 10)).toBe(false);
    expect(hasUpdateOf(null, 6)).toBe(false);
    expect(hasUpdateOf(undefined, 6)).toBe(false);
    expect(hasUpdateOf(5, null)).toBe(false);
    expect(hasUpdateOf(5, undefined)).toBe(false);
  });
});

describe('editsWindowOf（按轮取数的窗口）', () => {
  const conv = (id: number, over: Partial<ConvEntry> = {}): ConvEntry => ({
    key: `e${id}`,
    eventId: id,
    role: 'user',
    at: at(id),
    text: `t${id}`,
    ...over,
  });

  it('回复锚：上界是自己、下界是前一条回复', () => {
    const entries = [
      conv(1, { role: 'assistant' }),
      conv(2),
      conv(3, { role: 'assistant' }),
      conv(4),
      conv(5, { role: 'assistant' }),
    ];
    expect(editsWindowOf(entries, 'e3')).toEqual({ since: at(1), until: at(3) });
  });

  it('用户锚：取包夹它的两条回复；同一轮里的气泡窗口相同', () => {
    const entries = [
      conv(1, { role: 'assistant' }),
      conv(2),
      conv(3, { role: 'assistant' }),
      conv(4),
      conv(5, { role: 'assistant' }),
    ];
    expect(editsWindowOf(entries, 'e4')).toEqual({ since: at(3), until: at(5) });
    expect(editsWindowOf(entries, 'e2')).toEqual(editsWindowOf(entries, 'e3'));
  });

  it('尾巴上的用户条目（回合还在跑）：until = null', () => {
    const entries = [conv(1, { role: 'assistant' }), conv(2)];
    expect(editsWindowOf(entries, 'e2')).toEqual({ since: at(1), until: null });
  });

  it('会话开头没有更早的回复：since = null', () => {
    const entries = [conv(1), conv(2, { role: 'assistant' })];
    expect(editsWindowOf(entries, 'e1')).toEqual({ since: null, until: at(2) });
  });

  it('全程没有回复条目 → 双 null（退化为全部）；找不到的 key 同样', () => {
    expect(editsWindowOf([conv(1), conv(2)], 'e1')).toEqual({ since: null, until: null });
    expect(editsWindowOf([conv(1)], 'e999')).toEqual({ since: null, until: null });
  });

  it('旁白/计划/提问前说明（转录补采、无事件）不充当轮界——2026-11-04 实测：过程输出气泡插进轮次中间后，本轮 since 被拉近到旁白段，窗口错位', () => {
    const entries = [
      conv(1, { role: 'assistant' }), // 上一轮回复（真轮界）
      conv(2), // 本轮 prompt
      conv(3, { role: 'assistant', narration: true, eventId: undefined, at: at(2.5) }), // 本轮旁白
      conv(4, { role: 'assistant' }), // 本轮回复
    ];
    // 锚 = 旁白本身（右键旁白气泡）：since 仍是上一轮回复 e1，不是它自己
    expect(editsWindowOf(entries, 'e3')).toEqual({ since: at(1), until: at(4) });
    // 锚 = 本轮 prompt：包夹窗口同样跨过旁白
    expect(editsWindowOf(entries, 'e2')).toEqual({ since: at(1), until: at(4) });
  });
});

describe('commandTokensOf（气泡里的命令 token 识别）', () => {
  type Src = 'builtin' | 'command' | 'skill' | 'plugin';
  const table: Record<string, { source: Src; inline?: boolean }> = {
    'compact': { source: 'builtin' },
    'model': { source: 'builtin' },
    'goal': { source: 'builtin' },
    'init': { source: 'builtin', inline: true },
    'deploy': { source: 'command', inline: true },
    'minimax-docx': { source: 'skill', inline: true },
    'plug:design': { source: 'plugin', inline: true },
    'triage': { source: 'skill', inline: true },
  };
  /** codex 的 skill 走 `$`；其余一律 `/`。 */
  const src = (sigil: '/' | '$', name: string): { source: Src; sigil: '/' | '$'; inline?: boolean } | undefined => {
    const hit = sigil === '$' ? (name === 'triage' ? table[name] : undefined) : table[name];
    return hit ? { source: hit.source, sigil, inline: hit.inline } : undefined;
  };

  it('句首的官方命令：名字成 token，参数留作文字', () => {
    expect(commandTokensOf('/compact', src)).toEqual([{ cmd: 'compact', source: 'builtin', sigil: '/' }]);
    expect(commandTokensOf('  /model opus  ', src)).toEqual([
      { text: '  ' },
      { cmd: 'model', source: 'builtin', sigil: '/' },
      { text: ' opus  ' },
    ]);
    expect(commandTokensOf('/goal 完成\n然后提交', src)).toEqual([
      { cmd: 'goal', source: 'builtin', sigil: '/' },
      { text: ' 完成\n然后提交' },
    ]);
  });

  it('inline 命令可以插在句中任何位置（前后须空白）', () => {
    expect(commandTokensOf('帮我用 /minimax-docx 生成文档', src)).toEqual([
      { text: '帮我用 ' },
      { cmd: 'minimax-docx', source: 'skill', sigil: '/' },
      { text: ' 生成文档' },
    ]);
    expect(commandTokensOf('/plug:design 和 /minimax-docx', src)).toEqual([
      { cmd: 'plug:design', source: 'plugin', sigil: '/' },
      { text: ' 和 ' },
      { cmd: 'minimax-docx', source: 'skill', sigil: '/' },
    ]);
    // 自定义命令也是 prompt 型（claude mention 扫描认它）
    expect(commandTokensOf('先 /deploy 再说', src)).toEqual([
      { text: '先 ' },
      { cmd: 'deploy', source: 'command', sigil: '/' },
      { text: ' 再说' },
    ]);
  });

  it('codex 的 skill 用 `$`（同样是空白包围、可插句中）', () => {
    expect(commandTokensOf('请用 $triage 看一下', src)).toEqual([
      { text: '请用 ' },
      { cmd: 'triage', source: 'skill', sigil: '$' },
      { text: ' 看一下' },
    ]);
  });

  it('inline 命令贴着字就不认（与引用表达式同一条判据）', () => {
    expect(commandTokensOf('用/minimax-docx生成', src)).toEqual([{ text: '用/minimax-docx生成' }]);
    expect(commandTokensOf('/minimax-docx，帮我', src)).toEqual([{ text: '/minimax-docx，帮我' }]);
    expect(commandTokensOf('价格$5', src)).toEqual([{ text: '价格$5' }]);
  });

  it('非 inline 命令只在整条输入开头：句中不认（多行第二行的行首也不算）', () => {
    expect(commandTokensOf('看看 /model', src)).toEqual([{ text: '看看 /model' }]);
    expect(commandTokensOf('第一行\n/compact 第二行', src)).toEqual([
      { text: '第一行\n/compact 第二行' },
    ]);
    // inline 的内建（prompt 型）不受此限
    expect(commandTokensOf('记得 /init 一下', src)).toEqual([
      { text: '记得 ' },
      { cmd: 'init', source: 'builtin', sigil: '/' },
      { text: ' 一下' },
    ]);
  });

  it('认不出的名字当普通文字', () => {
    expect(commandTokensOf('/nope', src)).toEqual([{ text: '/nope' }]);
    expect(commandTokensOf('a/b', src)).toEqual([{ text: 'a/b' }]);
    expect(commandTokensOf('/', src)).toEqual([{ text: '/' }]);
  });

  it('胶囊配色：skill / 插件红，官方与自定义命令黄', () => {
    expect(cmdChipClass('skill')).toContain('red');
    expect(cmdChipClass('plugin')).toContain('red');
    expect(cmdChipClass('builtin')).toContain('amber');
    expect(cmdChipClass('command')).toContain('amber');
    expect(cmdChipClass(undefined)).toContain('amber');
  });
});

describe('cmdQueryIn / cmdMenuMatches（菜单触发与候选池）', () => {
  const commands = [
    { name: 'compact', description: '', source: 'builtin' as const },
    { name: 'init', description: '', source: 'builtin' as const, inline: true },
    { name: 'deploy', description: '', source: 'command' as const, inline: true },
    { name: 'triage', description: '', source: 'skill' as const, sigil: '$' as const, inline: true },
  ];

  it('触发位识别：空白后的触发符 + 片段，head 判据 = 整条输入开头', () => {
    expect(cmdQueryIn('/com')).toEqual({ sigil: '/', query: 'com', head: true });
    expect(cmdQueryIn('  /com')).toEqual({ sigil: '/', query: 'com', head: true });
    expect(cmdQueryIn('看看 /mo')).toEqual({ sigil: '/', query: 'mo', head: false });
    expect(cmdQueryIn('第一行\n/com')).toEqual({ sigil: '/', query: 'com', head: false });
    expect(cmdQueryIn('$tri')).toEqual({ sigil: '$', query: 'tri', head: true });
    // 贴着字不算触发位
    expect(cmdQueryIn('abc/def')).toBeNull();
    // 名字字符集外的尾巴不算片段
    expect(cmdQueryIn('/com.')).toBeNull();
  });

  it('菜单开闸：开头位只要有该触发符的候选就开；句中要有 inline 候选才开', () => {
    const opens = (pool: Parameters<typeof cmdMenuMatches>[0], sigil: '/' | '$', head: boolean): boolean =>
      cmdMenuMatches(pool, sigil, '', head).length > 0;
    expect(opens(commands, '/', true)).toBe(true);
    expect(opens(commands, '/', false)).toBe(true); // init/deploy 是 inline
    expect(opens(commands, '$', false)).toBe(true);
    // 全是非 inline 的候选时句中不开
    const builtinOnly = [{ name: 'compact', description: '', source: 'builtin' as const }];
    expect(opens(builtinOnly, '/', false)).toBe(false);
    expect(opens(builtinOnly, '/', true)).toBe(true);
  });

  it('候选池：句中滤掉非 inline；前缀优先、包含殿后、截 40', () => {
    expect(cmdMenuMatches(commands, '/', '', true).map((c) => c.name)).toEqual(['compact', 'init', 'deploy']);
    expect(cmdMenuMatches(commands, '/', '', false).map((c) => c.name)).toEqual(['init', 'deploy']);
    expect(cmdMenuMatches(commands, '$', '', true).map((c) => c.name)).toEqual(['triage']);
    // 前缀命中排前
    const pool = [
      ...commands,
      { name: 'deploy-fast', description: '', source: 'command' as const, inline: true },
    ];
    expect(cmdMenuMatches(pool, '/', 'depl', false).map((c) => c.name)).toEqual(['deploy', 'deploy-fast']);
  });
});

describe('withCommands（命令执行插进对话流）', () => {
  const conv = (id: number, over: Partial<ConvEntry> = {}): ConvEntry => ({
    key: `e${id}`,
    eventId: id,
    role: 'user',
    at: at(id),
    text: `msg ${id}`,
    ...over,
  });

  it('按时刻插入，气泡是 /name + 参数，回显挂在同一条上', () => {
    const entries = [conv(1), conv(3, { role: 'assistant' })];
    const out = withCommands(entries, [
      { name: 'compact', args: '', at: at(2), output: 'Compacted' },
    ]);
    expect(out.map((e) => e.key)).toEqual(['e1', 'x' + at(2) + ':compact', 'e3']);
    expect(out[1]).toMatchObject({
      role: 'user',
      text: '/compact',
      commandOutput: 'Compacted',
    });
  });

  it('bash 模式（sigil `!`）：展示原文拼 `!`，气泡带 commandSigil 染品红', () => {
    const out = withCommands([conv(1)], [
      { name: 'echo hi', args: '', at: at(2), output: 'hi', sigil: '!' },
    ]);
    expect(out[1]).toMatchObject({
      role: 'user',
      text: '!echo hi',
      commandOutput: 'hi',
      commandSigil: '!',
    });
  });

  it('晚于所有事件的执行排在尾巴（正在发生的命令）', () => {
    const out = withCommands([conv(1)], [{ name: 'model', args: 'opus', at: at(9) }]);
    expect(out[out.length - 1]).toMatchObject({ text: '/model opus' });
  });

  it('没有记录面（null）或空表 → 原样返回', () => {
    const entries = [conv(1)];
    expect(withCommands(entries, null)).toEqual(entries);
    expect(withCommands(entries, [])).toEqual(entries);
  });
});

describe('stackUnitsOf（连续过程输出折成叠层）', () => {
  const narr = (id: number, at: string): ConvEntry => ({
    key: `n${id}`,
    role: 'assistant',
    at,
    text: `段${id}`,
    narration: true,
  });
  const user = (id: number, at: string): ConvEntry => ({
    key: `u${id}`,
    role: 'user',
    at,
    text: '问',
  });
  const close = (id: number, at: string): ConvEntry => ({
    key: `e${id}`,
    role: 'assistant',
    at,
    text: '答',
  });

  it('① 连续 narration 折成一组；单段不成叠', () => {
    const entries = [user(1, 'a'), narr(2, 'b'), narr(3, 'c'), close(4, 'd')];
    const units = stackUnitsOf(entries);
    expect(units).toEqual([
      { kind: 'entry', entry: entries[0] },
      { kind: 'group', group: { key: 'stk:n2', at: 'c', segs: [entries[1], entries[2]] } },
      { kind: 'entry', entry: entries[3] },
    ]);
  });

  it('② 中间插最终消息即断组（各成一叠或单条）', () => {
    const entries = [narr(1, 'a'), close(2, 'b'), narr(3, 'c')];
    const units = stackUnitsOf(entries);
    expect(units).toHaveLength(3);
    expect(units[0]).toEqual({ kind: 'entry', entry: entries[0] });
    expect(units[2]).toEqual({ kind: 'entry', entry: entries[2] });
  });

  it('③ 多选态不摊平：连续段保持成叠（摊平退役，2026-11-28）', () => {
    const entries = [narr(1, 'a'), narr(2, 'b'), narr(3, 'c')];
    const units = stackUnitsOf(entries);
    expect(units.map((u) => (u.kind === 'entry' ? u.entry.key : 'GROUP'))).toEqual(['GROUP']);
  });

  it('④ 全是 narration 也只折一叠；空表出空表', () => {
    const entries = [narr(1, 'a'), narr(2, 'b')];
    expect(stackUnitsOf(entries)).toEqual([
      { kind: 'group', group: { key: 'stk:n1', at: 'b', segs: entries } },
    ]);
    expect(stackUnitsOf([])).toEqual([]);
  });

  it('⑤ 并行子 agent 交替输出各自归自己的叠；子 agent 不打断主 agent 叠层（主工具调用跨子 agent 继续合并）', () => {
    const tool = (id: number, agentId?: string): ConvEntry => ({
      key: `live:${id}`,
      role: 'assistant',
      at: at(id),
      text: `t${id}`,
      narration: true,
      live: true,
      toolCall: true,
      ...(agentId ? { agentId, agentType: 'Explore' } : {}),
    });
    const entries = [tool(1), tool(2), tool(3, 'a'), tool(4, 'a'), tool(5, 'b'), tool(6, 'a'), tool(7)];
    const units = stackUnitsOf(entries);
    expect(
      units.map((u) =>
        u.kind === 'group'
          ? [u.group.key, u.group.agentId, u.group.segs.map((e) => e.key)]
          : [u.entry.key],
      ),
    ).toEqual([
      ['stk:live:1', undefined, ['live:1', 'live:2', 'live:7']],
      ['stk:live:3', 'a', ['live:3', 'live:4', 'live:6']],
      ['live:5'],
    ]);
  });

  it('⑥ 主 agent 过程输出/工具调用穿插按实际顺序另起气泡，不并回旧叠', () => {
    const tool = (id: number): ConvEntry => ({
      key: `live:${id}`,
      role: 'assistant',
      at: at(id),
      text: `t${id}`,
      narration: true,
      live: true,
      toolCall: true,
    });
    const live = (id: number): ConvEntry => ({
      key: `live:${id}`,
      role: 'assistant',
      at: at(id),
      text: `l${id}`,
      narration: true,
      live: true,
    });
    const entries = [
      narr(1, 'a'),
      narr(2, 'b'),
      tool(3),
      tool(4),
      narr(5, 'e'),
      live(6),
      tool(7),
      tool(8),
    ];
    const units = stackUnitsOf(entries);
    expect(
      units.map((u) =>
        u.kind === 'group'
          ? [u.group.key, u.group.segs.map((e) => e.key)]
          : [u.entry.key],
      ),
    ).toEqual([
      ['stk:n1', ['n1', 'n2']],
      ['stk:live:3', ['live:3', 'live:4']],
      ['n5'],
      ['live:6'],
      ['stk:live:7', ['live:7', 'live:8']],
    ]);
  });
});

describe('currentRecapOf（只展示仍是会话最新状态的 recap）', () => {
  const entry = (at: string): ConvEntry => ({ key: `e${at}`, role: 'user', at, text: '问' });

  it('recap 晚于最后一条对话 → 展示；其后已有新对话 → 过时隐藏', () => {
    const recap = { at: '2026-12-23T10:05:47.000Z', text: '回顾', uuid: 'r1' };
    expect(currentRecapOf(recap, [entry('2026-12-23T10:02:45.000Z')])).toEqual(recap);
    expect(currentRecapOf(recap, [entry('2026-12-23T10:05:52.000Z')])).toBeNull();
    expect(currentRecapOf(recap, [])).toEqual(recap);
  });

  it('无 recap / 无时间戳 → null', () => {
    expect(currentRecapOf(null, [])).toBeNull();
    expect(currentRecapOf({ at: null, text: '回顾' }, [])).toBeNull();
  });
});

describe('liveEntriesOf（生成中事件 → 过程输出气泡）', () => {
  const row = (
    id: number,
    eventType: string,
    payload: Record<string, unknown>,
  ): HookEventRow => {
    const base: HookEventRow = {
      id,
      projectId: 1,
      source: 'claude',
      eventType,
      sessionId: 's1',
      payload: JSON.stringify(payload),
      createdAt: at(id),
    };
    const toolName = typeof payload.toolName === 'string' ? payload.toolName : null;
    if (!toolName || !eventType.includes('ToolUse')) return base;
    const input = (payload.toolInput && typeof payload.toolInput === 'object'
      ? payload.toolInput
      : {}) as Record<string, unknown>;
    const response = (payload.toolResponse && typeof payload.toolResponse === 'object'
      ? payload.toolResponse
      : {}) as Record<string, unknown>;
    const raw = (payload.raw && typeof payload.raw === 'object'
      ? payload.raw
      : {}) as Record<string, unknown>;
    const s = (v: unknown): string => (typeof v === 'string' ? v : '');
    const body = s(input.command);
    const primary =
      s(input.file_path) ||
      s(input.skill) ||
      s(input.pattern) ||
      s(input.description) ||
      s(input.query) ||
      undefined;
    const secondary = s(input.args) || undefined;
    const result =
      eventType === 'PostToolUseFailure'
        ? s(raw.error) || undefined
        : eventType === 'PostToolUse' && typeof response.stdout === 'string'
          ? response.stdout
          : undefined;
    const summary =
      toolName === 'Bash' || toolName === 'exec_command'
        ? `${toolName} ${body}`.trim()
        : toolName === 'Skill'
          ? [toolName, primary, secondary].filter(Boolean).join(' ')
          : primary
            ? `${toolName} ${primary}`
            : toolName;
    const diff =
      toolName === 'Edit'
        ? { before: s(input.old_string), after: s(input.new_string) }
        : toolName === 'Write'
          ? { before: s(response.prepend), after: s(input.content) }
          : undefined;
    const fields =
      toolName === 'Grep' && s(input.path) ? [{ label: 'path', value: s(input.path) }] : undefined;
    return {
      ...base,
      toolPreview: {
        name: toolName,
        summary,
        ...(primary ? { primary } : {}),
        ...(secondary ? { secondary } : {}),
        ...(body ? { body } : {}),
        ...(fields ? { fields } : {}),
        ...(result !== undefined ? { result } : {}),
        ...(diff ? { diff } : {}),
      },
    };
  };

  it('① 只取工具调用（PreToolUse/PostToolUse 带 toolName）；通知/子 agent 收尾/普通 prompt 不进', () => {
    const events = [
      row(1, 'PreToolUse', { toolName: 'Bash', toolInput: { command: 'ls' } }),
      row(2, 'UserPromptSubmit', { raw: { prompt: 'hi' } }),
      row(3, 'PreToolUse', { toolName: 'Read', toolInput: { file_path: 'a.ts' } }),
      row(4, 'UserPromptSubmit', {
        raw: {
          prompt:
            '<task-notification><status>completed</status><summary>done</summary></task-notification>',
        },
      }),
      row(5, 'PreCompact', { raw: {} }),
      row(6, 'Notification', { raw: { notification_type: 'idle_prompt', message: 'Claude is waiting for your input' } }),
    ];
    const out = liveEntriesOf(events);
    expect(out.map((e) => e.key)).toEqual(['live:1', 'live:3']);
    expect(out.every((e) => e.role === 'assistant' && e.narration === true && e.live === true && e.toolCall === true)).toBe(true);
    expect(out[0]).toMatchObject({ text: 'Bash ls' });
    expect(out[1]).toMatchObject({ text: 'Read a.ts' });
  });

  it('①b Skill / Grep 工具条目透传抽象 tool 预览（气泡展示 skill 名与参数）', () => {
    const out = liveEntriesOf([
      row(1, 'PostToolUse', {
        toolName: 'Skill',
        toolInput: { skill: 'playwright-cli', args: '打开页面截图' },
        toolResponse: { success: true, commandName: 'playwright-cli' },
      }),
      row(2, 'PreToolUse', {
        toolName: 'Grep',
        toolInput: { pattern: 'foo', path: 'src' },
      }),
    ]);
    expect(out[0]).toMatchObject({
      text: 'Skill playwright-cli 打开页面截图',
      tool: { name: 'Skill', primary: 'playwright-cli', secondary: '打开页面截图' },
    });
    expect(out[1]).toMatchObject({
      text: 'Grep foo',
      tool: { name: 'Grep', primary: 'foo', fields: [{ label: 'path', value: 'src' }] },
    });
  });

  it('② 非工具事件排除；Edit/Write 带 diff 对', () => {
    const events = [
      row(1, 'PreToolUse', {
        toolName: 'Edit',
        toolInput: { file_path: 'a.ts', old_string: 'old', new_string: 'new' },
      }),
      row(2, 'SubagentStop', { raw: { last_assistant_message: 'sub done' } }),
      row(3, 'PostToolUse', { toolName: 'Write', toolInput: { file_path: 'b.ts', content: 'new' }, toolResponse: { prepend: 'old' } }),
    ];
    const out = liveEntriesOf(events);
    expect(out).toHaveLength(2);
    expect(out[0]).toMatchObject({
      key: 'live:1',
      role: 'assistant',
      text: 'Edit a.ts',
      narration: true,
      live: true,
      toolCall: true,
      diff: { before: 'old', after: 'new' },
    });
    expect(out[1]).toMatchObject({
      key: 'live:3',
      toolCall: true,
      diff: { before: 'old', after: 'new' },
    });
  });

  it('②b PostToolUse 结果展示完整输出，不只截首行', () => {
    const out = liveEntriesOf([
      row(1, 'PostToolUse', {
        toolName: 'Bash',
        toolInput: { command: "sed -n '300,460p' a.ts" },
        toolResponse: { stdout: '<button\n  type="button"\n  onClick={go}\n>' },
      }),
    ]);
    expect(out[0]!.text).toBe('Bash sed -n \'300,460p\' a.ts → <button type="button" onClick={go} >');
  });

  it('③ 连续过程输出按类型分叠：工具调用被非工具 live 穿插后另起气泡', () => {
    const entries: ConvEntry[] = [
      { key: 'n1', role: 'assistant', at: at(1), text: '旁白1', narration: true },
      { key: 'n2', role: 'assistant', at: at(2), text: '旁白2', narration: true },
      { key: 'live:3', role: 'assistant', at: at(3), text: 'Bash ls', narration: true, live: true, toolCall: true },
      { key: 'live:4', role: 'assistant', at: at(4), text: 'Read a.ts', narration: true, live: true, toolCall: true },
      { key: 'live:5', role: 'assistant', at: at(5), text: 'completed · done', narration: true, live: true },
      { key: 'live:6', role: 'assistant', at: at(6), text: 'Edit a.ts', narration: true, live: true, toolCall: true },
    ];
    const units = stackUnitsOf(entries);
    expect(units).toEqual([
      { kind: 'group', group: { key: 'stk:n1', at: at(2), segs: [entries[0], entries[1]] } },
      { kind: 'group', group: { key: 'stk:live:3', at: at(4), segs: [entries[2], entries[3]] } },
      { kind: 'entry', entry: entries[4] },
      { kind: 'entry', entry: entries[5] },
    ]);
  });

  it('④ live 条目按时刻并入、按 key 幂等，且不被旁白对账/升格吃掉', () => {
    const base: ConvEntry[] = [
      { key: 'e1', eventId: 1, role: 'user', at: at(1), text: '问' },
      { key: 'e9', eventId: 9, role: 'assistant', at: at(9), text: '答' },
    ];
    const live = liveEntriesOf([
      row(3, 'PreToolUse', { toolName: 'Bash', toolInput: { command: 'ls' } }),
    ]);
    const merged = insertLiveEntries(base, live);
    expect(merged.map((e) => e.key)).toEqual(['e1', 'live:3', 'e9']);
    expect(insertLiveEntries(merged, live)).toEqual(merged);
    expect(oldestLiveEventId(merged)).toBe(3);
    expect(oldestLiveEventId(base)).toBeUndefined();
    expect(oldestConversationEventId(merged)).toBe(1);
    expect(oldestConversationEventId(live)).toBeUndefined();
    expect(oldestConversationAt(live)).toBeUndefined();
    expect(oldestConversationAt(merged)).toBe(at(1));
    const reconciled = reconcileNarrationSegs(merged, [
      { at: at(5), text: '旁白段', uuid: 'n5' },
    ]);
    expect(reconciled.some((e) => e.key === 'live:3')).toBe(true);
    expect(reconciled.some((e) => e.key === 'n5')).toBe(true);
    const withEarly = insertNarrationSegs(reconciled, [{ at: at(0), text: '早旁白', uuid: 'n0' }]);
    expect(oldestConversationAt(withEarly)).toBe(at(0));
    const promoted = promoteNarration([...merged, { key: 'e10', eventId: 10, role: 'user', at: at(10), text: '下一问' }]);
    expect(promoted.find((e) => e.key === 'live:3')).toMatchObject({ live: true, narration: true });
  });

  it('⑤ 子 agent 工具调用带 agentId/agentType；SubagentStop 出回复气泡；PostToolUseFailure 标失败', () => {
    const events = [
      row(1, 'PreToolUse', {
        toolName: 'Bash',
        toolInput: { command: 'ls' },
        raw: { agent_id: 'ag1', agent_type: 'Explore' },
      }),
      row(2, 'PostToolUseFailure', {
        toolName: 'Read',
        toolInput: { file_path: 'x' },
        raw: { agent_id: 'ag1', error: 'boom' },
      }),
      row(3, 'SubagentStop', { raw: { agent_id: 'ag1', last_assistant_message: 'done' } }),
      row(4, 'PostToolUse', { toolName: 'Agent', toolResponse: { agentId: 'ag1' } }),
    ];
    const out = liveEntriesOf(events);
    expect(out.map((e) => e.key)).toEqual(['live:1', 'live:2', 'live:3', 'live:4']);
    expect(out[0]).toMatchObject({ agentId: 'ag1', agentType: 'Explore', toolCall: true });
    expect(out[1]).toMatchObject({
      agentId: 'ag1',
      agentType: 'Explore',
      toolFailed: true,
      text: 'Read x → boom',
    });
    expect(out[2]).toMatchObject({
      agentId: 'ag1',
      agentType: 'Explore',
      agentReply: true,
      text: 'done',
    });
    expect(out[3].agentId).toBeUndefined();
  });

  it('⑥ 增量 SubagentStop 缺 agent_type 时从已有条目回填', () => {
    const base = liveEntriesOf([
      row(1, 'PreToolUse', {
        toolName: 'Bash',
        raw: { agent_id: 'ag1', agent_type: 'Explore' },
      }),
    ]);
    const stop = liveEntriesOf([
      row(2, 'SubagentStop', { raw: { agent_id: 'ag1', last_assistant_message: 'done' } }),
    ]);
    expect(insertLiveEntries(base, stop).find((e) => e.key === 'live:2')).toMatchObject({
      agentId: 'ag1',
      agentType: 'Explore',
      agentReply: true,
    });
  });

  it('⑦ 内部摘要子代理（agent_type 为空串）的 SubagentStop 不进对话气泡', () => {
    const out = liveEntriesOf([
      row(1, 'SubagentStop', {
        raw: { agent_id: 'ag-recap', agent_type: '', last_assistant_message: '上一轮做了很多事' },
      }),
      row(2, 'SubagentStop', {
        raw: { agent_id: 'ag-real', agent_type: 'Explore', last_assistant_message: '真实子代理返回' },
      }),
    ]);
    expect(out.map((e) => e.key)).toEqual(['live:2']);
    expect(out[0]).toMatchObject({ agentId: 'ag-real', agentReply: true, text: '真实子代理返回' });
  });
});

describe('isRewindCommand（`/rewind` 拦截）', () => {
  it('① 只有它（可带首尾空白）才算——命令胶囊序列化后尾随空格也命中', () => {
    expect(isRewindCommand('/rewind')).toBe(true);
    expect(isRewindCommand('  /rewind ')).toBe(true);
    expect(isRewindCommand('/rewind\n')).toBe(true);
  });

  it('② 带别的字、大小写不同、前缀相同都不拦（那仍是普通 prompt）', () => {
    expect(isRewindCommand('/rewind 到第二条')).toBe(false);
    expect(isRewindCommand('/Rewind')).toBe(false);
    expect(isRewindCommand('/rewinds')).toBe(false);
    expect(isRewindCommand('')).toBe(false);
  });
});

describe('withLocalOptimistic（全量刷新保住还没落定的乐观行）', () => {
  // 夹具时刻在 2023-11，对 Date.now() 全部超龄 ⇒ TTL 判定注入同一个基准「现在」。
  const now = 1_700_000_000_000 + 10.5 * 60_000;
  const local = (over: Partial<SessionMessageRow> = {}): SessionMessageRow =>
    delivery({ id: 'local:1', text: 'hi', at: at(10), status: 'pending', ...over });
  const run = (prev: readonly SessionMessageRow[], rows: readonly SessionMessageRow[]): SessionMessageRow[] =>
    withLocalOptimistic(prev, rows, 's1', now);

  it('① 服务端还没有这条（拉起会话期间）→ 乐观行原样留在末尾', () => {
    const rows = [delivery({ id: 'm0', text: '旧消息', at: at(1), status: 'delivered' })];
    expect(run([local()], rows).map((m) => m.id)).toEqual(['m0', 'local:1']);
  });

  it('② 服务端出现同文案、不早于它的行 → 乐观行让位（不会重复一条）', () => {
    const rows = [delivery({ id: 'm1', text: 'hi', at: at(10), status: 'delivering' })];
    expect(run([local()], rows).map((m) => m.id)).toEqual(['m1']);
  });

  it('③ 同文案连发：服务端只回来一条时只接走一条乐观行', () => {
    const prev = [local(), local({ id: 'local:2', at: at(11) })];
    const rows = [delivery({ id: 'm1', text: 'hi', at: at(10), status: 'delivered' })];
    expect(run(prev, rows).map((m) => m.id)).toEqual(['m1', 'local:2']);
  });

  it('③′ 前一条已换成服务端行（已在 prev 里）时，同文案的后一条乐观行仍保留', () => {
    const first = delivery({ id: 'm1', text: 'hi', at: at(10), status: 'delivering' });
    const prev = [first, local({ id: 'local:2', at: at(11) })];
    expect(run(prev, [first]).map((m) => m.id)).toEqual(['m1', 'local:2']);
  });

  it('④ 同文案即让位（POST 在飞的兜底窗口只有 1–2s，误接历史行的代价是行短暂消失，比恒久双行小）', () => {
    const rows = [delivery({ id: 'm-old', text: 'hi', at: at(5), status: 'delivered' })];
    expect(run([local()], rows).map((m) => m.id)).toEqual(['m-old']);
  });

  it('④′ 服务端行的时刻早于乐观行（两钟有差）→ 照样让位（不比时刻）', () => {
    // 浏览器钟快 1s：点击时记 at=10，服务端建行落在 at=9.5——旧判据 r.at>=m.at 永不成立，
    // 乐观行（「排队中」）与服务端行并排挂着 = 「发一条多出一条排队中」。
    const rows = [delivery({ id: 'm1', text: 'hi', at: at(9.5), status: 'delivering' })];
    expect(run([local()], rows).map((m) => m.id)).toEqual(['m1']);
  });

  it('④″ 超过 60s 还没被服务端接住的乐观行自清（僵尸「排队中」不常驻）', () => {
    const stale = local({ at: new Date(Date.parse(at(10)) - 61_000).toISOString() });
    const rows = [delivery({ id: 'm0', text: '旧消息', at: at(1), status: 'delivered' })];
    expect(run([stale], rows).map((m) => m.id)).toEqual(['m0']);
  });

  it('⑤ 别的会话的乐观行不保留', () => {
    expect(withLocalOptimistic([{ ...local(), sessionId: 's2' }], [], 's1', now)).toEqual([]);
  });
});

describe('openTerminalStateOf（终端按钮：本地反馈优先，其次服务端拉起态）', () => {
  it('本地这次点击的 loading / success 优先（拉起态不覆盖它）', () => {
    expect(openTerminalStateOf('loading', false)).toBe('loading');
    expect(openTerminalStateOf('success', true)).toBe('success');
  });

  it('本地 idle + 服务端正在拉起 → loading（按钮转圈并禁用）', () => {
    expect(openTerminalStateOf('idle', true)).toBe('loading');
  });

  it('两边都没有 → idle', () => {
    expect(openTerminalStateOf('idle', false)).toBe('idle');
  });
});

describe('withWidgets（widget 附着按时刻落轮）', () => {
  const conv = (id: number, over: Partial<ConvEntry> = {}): ConvEntry => ({
    key: `e${id}`,
    eventId: id,
    role: 'user',
    at: at(id),
    text: `msg ${id}`,
    ...over,
  });
  const widget = { resourceUri: 'ui://x/y.html', visibility: ['model' as const], displayMode: null };
  const widgets = (callId: string, callAtMin: number) => ({
    supported: true,
    calls: [{ callId, at: at(callAtMin), toolKey: 'srv/tool', server: 'srv', tool: 'tool', input: {}, status: 'ok' as const, output: null, widget }],
    bindings: [{ callId, server: 'srv', tool: 'tool', widget }],
  });

  it('调用落到所属轮的收尾气泡（时刻 ≤ 收尾的第一枚 assistant）', () => {
    const entries = [conv(1), conv(5, { role: 'assistant' }), conv(9, { role: 'assistant' })];
    const out = withWidgets(entries, widgets('c1', 3));
    expect(out[1]?.widgets).toHaveLength(1);
    expect(out[1]?.widgets?.[0]).toMatchObject({ callId: 'c1', server: 'srv' });
    expect(out[2]?.widgets).toBeUndefined();
  });

  it('widget=null 的绑定不摆；旁白段不算收尾气泡', () => {
    const entries = [conv(1), conv(5, { role: 'assistant', narration: true }), conv(9, { role: 'assistant' })];
    const out = withWidgets(entries, {
      supported: true,
      calls: [{ callId: 'c1', at: at(3), toolKey: 's/t', server: 's', tool: 't', input: {}, status: null, output: null, widget: null }],
      bindings: [{ callId: 'c1', server: 's', tool: 't', widget: null }],
    });
    expect(out.every((e) => e.widgets === undefined)).toBe(true);
  });

  it('调用轮还没有收尾（生成中）→ 暂不挂，等下一拍重并', () => {
    const entries = [conv(1)];
    const out = withWidgets(entries, widgets('c1', 3));
    expect(out.every((e) => e.widgets === undefined)).toBe(true);
  });

  it('调用所属旧轮不在已加载窗口 → 不误挂到窗口里第一枚助手气泡', () => {
    const entries = [conv(10, { role: 'user' }), conv(20, { role: 'assistant' })];
    const out = withWidgets(entries, widgets('c1', 3));
    expect(out.every((e) => e.widgets === undefined)).toBe(true);
    const sameTurn = withWidgets(entries, widgets('c2', 15));
    expect(sameTurn[1]?.widgets?.[0]?.callId).toBe('c2');
  });

  it('同轮多次调用各自保留一个 widget 实例（按调用时刻排序，不按 server+uri 折叠）', () => {
    const entries = [conv(1), conv(9, { role: 'assistant' })];
    const out = withWidgets(entries, {
      supported: true,
      calls: [
        { callId: 'c1', at: at(3), toolKey: 'srv/a', server: 'srv', tool: 'a', input: { slot: 1 }, status: 'ok', output: 'old', widget },
        { callId: 'c2', at: at(4), toolKey: 'srv/b', server: 'srv', tool: 'b', input: { slot: 2 }, status: 'error', output: 'bad', widget },
        { callId: 'c3', at: at(5), toolKey: 'srv/c', server: 'srv', tool: 'c', input: { slot: 3 }, status: 'ok', output: 'new', widget },
      ],
      bindings: [
        { callId: 'c1', server: 'srv', tool: 'a', widget },
        { callId: 'c2', server: 'srv', tool: 'b', widget },
        { callId: 'c3', server: 'srv', tool: 'c', widget },
      ],
    });
    expect(out[1]?.widgets).toHaveLength(3);
    expect(out[1]?.widgets?.map((w) => w.callId)).toEqual(['c1', 'c2', 'c3']);
    expect(out[1]?.widgets?.map((w) => w.readOnly)).toEqual([true, true, false]);
    expect(out[1]?.widgets?.[0]).toMatchObject({
      callId: 'c1',
      input: { slot: 1 },
      status: 'ok',
      output: 'old',
    });
    expect(out[1]?.widgets?.[2]).toMatchObject({
      callId: 'c3',
      input: { slot: 3 },
      status: 'ok',
      output: 'new',
    });
  });
});

describe('sessionWidgetToolTabsOf（右列按卡片工具分页 + 归档历史）', () => {
  const widget = { resourceUri: 'ui://x/y.html', visibility: ['model' as const], displayMode: null };
  const calls = [
    { callId: 'a1', at: at(1), toolKey: 's/a', server: 's', tool: 'a', input: { n: 1 }, status: 'ok' as const, output: 'old', widget },
    { callId: 'b1', at: at(2), toolKey: 's/b', server: 's', tool: 'b', input: {}, status: 'ok' as const, output: 'other', widget: { ...widget, resourceUri: 'ui://x/z.html' } },
    { callId: 'a2', at: at(3), toolKey: 's/a', server: 's', tool: 'a', input: { n: 2 }, status: 'error' as const, output: 'bad', widget },
  ];
  const bindings = [
    { callId: 'a1', server: 's', tool: 'a', widget },
    { callId: 'b1', server: 's', tool: 'b', widget: { ...widget, resourceUri: 'ui://x/z.html' } },
    { callId: 'a2', server: 's', tool: 'a', widget },
  ];

  it('只把已归档实例放进右栏；当前活跃实例留在气泡内联', () => {
    const tabs = sessionWidgetToolTabsOf({ supported: true, calls, bindings });
    expect(tabs.map((t) => t.key)).toEqual([widgetToolKey('s', 'a')]);
    const a = tabs[0]!;
    expect(a.latest.callId).toBe('a1');
    expect(a.history.map((h) => h.callId)).toEqual(['a1']);
    expect(a.history.map((h) => h.readOnly)).toEqual([true]);
    expect(a.history[0]!.binding).toMatchObject({ input: { n: 1 }, status: 'ok', output: 'old' });
  });

  it('已提交实例进入归档；新调用后旧实例归档、新实例不进右栏', () => {
    const consumed = sessionWidgetToolTabsOf({
      supported: true,
      calls: calls.slice(0, 1),
      bindings: [{ ...bindings[0]!, consumed: true, consumedAt: at(2), consumedSummary: 'picked A' }],
    });
    expect(consumed[0]!.latest.readOnly).toBe(true);
    expect(consumed[0]!.latest.consumedSummary).toBe('picked A');

    const next = sessionWidgetToolTabsOf({
      supported: true,
      calls: [...calls, { callId: 'a3', at: at(4), toolKey: 's/a', server: 's', tool: 'a', input: {}, status: 'ok' as const, output: 'new', widget }],
      bindings: [...bindings, { callId: 'a3', server: 's', tool: 'a', widget }],
    });
    expect(next.map((t) => t.key)).toEqual([widgetToolKey('s', 'a')]);
    expect(next[0]!.history.map((h) => h.callId)).toEqual(['a2', 'a1']);
    expect(next[0]!.history.map((h) => h.readOnly)).toEqual([true, true]);
  });

  it('同一资源跨工具时，旧调用归档进对应工具页，只有最新实例留在内联', () => {
    const tabs = sessionWidgetToolTabsOf({
      supported: true,
      calls: [
        { callId: 'a1', at: at(1), toolKey: 's/a', server: 's', tool: 'a', input: {}, status: 'ok' as const, output: 'old', widget },
        { callId: 'b1', at: at(2), toolKey: 's/b', server: 's', tool: 'b', input: {}, status: 'ok' as const, output: 'new', widget },
      ],
      bindings: [
        { callId: 'a1', server: 's', tool: 'a', widget },
        { callId: 'b1', server: 's', tool: 'b', widget },
      ],
    });
    expect(tabs.map((tab) => tab.tool)).toEqual(['a']);
    expect(tabs[0]!.latest.callId).toBe('a1');
    expect(tabs[0]!.latest.readOnly).toBe(true);
  });
});
