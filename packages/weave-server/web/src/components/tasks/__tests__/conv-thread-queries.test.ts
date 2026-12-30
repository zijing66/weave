import { afterEach, describe, expect, it, vi } from 'vitest';
import { api, type ConversationTimelineItem, type HarnessDescriptor, type HookEventRow } from '@/lib/api';
import {
  CATCHUP_PAGE,
  CONV_MAX_BATCHES,
  fetchConversationAfter,
  fetchConversationBackward,
  fetchEventsAfter,
  fetchEventsAfterWindow,
  fetchLiveBefore,
  fetchLiveBeforeWindow,
  timelineItemsToEntries,
} from '../conv-thread-queries';

function row(id: number): HookEventRow {
  return {
    id,
    projectId: 1,
    source: 'claude',
    eventType: 'Stop',
    sessionId: 's',
    payload: '{}',
    createdAt: new Date(id * 1000).toISOString(),
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('fetchEventsAfter（增量游标之后全部事件）', () => {
  it('水位线之后超过一页（>20 条）时向前翻页补齐，不漏不重', async () => {
    const all = Array.from({ length: 1200 }, (_, i) => row(i + 1));
    const spy = vi
      .spyOn(api, 'listSessionHooks')
      .mockImplementation(async (_projectId, _sessionId, limit = 300, beforeId, _types, afterId) => {
        const filtered = all.filter(
          (e) => (beforeId === undefined || e.id < beforeId) && (afterId === undefined || e.id > afterId),
        );
        return filtered.slice(Math.max(0, filtered.length - limit));
      });
    const out = await fetchEventsAfter(1, 's', ['Stop'], 10);
    expect(out.map((e) => e.id)).toEqual(all.slice(10).map((e) => e.id));
    expect(spy.mock.calls.length).toBeGreaterThanOrEqual(3);
  });

  it('beforeId 限定上界，返回区间内全部事件', async () => {
    const all = Array.from({ length: 30 }, (_, i) => row(i + 1));
    vi.spyOn(api, 'listSessionHooks').mockImplementation(
      async (_projectId, _sessionId, limit = 300, beforeId, _types, afterId) => {
        const filtered = all.filter(
          (e) => (beforeId === undefined || e.id < beforeId) && (afterId === undefined || e.id > afterId),
        );
        return filtered.slice(Math.max(0, filtered.length - limit));
      },
    );
    const out = await fetchEventsAfter(1, 's', ['Stop'], 5, 21);
    expect(out.map((e) => e.id)).toEqual(all.slice(5, 20).map((e) => e.id));
  });

  it('单页内事件按升序返回', async () => {
    const all = Array.from({ length: 5 }, (_, i) => row(i + 1));
    vi.spyOn(api, 'listSessionHooks').mockResolvedValue(all);
    const out = await fetchEventsAfter(1, 's', ['Stop'], 0);
    expect(out.map((e) => e.id)).toEqual([1, 2, 3, 4, 5]);
    expect(CATCHUP_PAGE).toBe(500);
  });
});

describe('fetchLiveBefore（按时刻往前补齐 live 事件）', () => {
  it('从最新页往前翻到 minAt 时刻，不漏不重', async () => {
    const all = Array.from({ length: 1200 }, (_, i) => row(i + 1));
    const spy = vi
      .spyOn(api, 'listSessionHooks')
      .mockImplementation(async (_projectId, _sessionId, limit = 300, beforeId) => {
        const filtered = all.filter((e) => beforeId === undefined || e.id < beforeId);
        return filtered.slice(Math.max(0, filtered.length - limit));
      });
    const minAtMs = Date.parse(row(100).createdAt);
    const out = await fetchLiveBefore(1, 's', undefined, minAtMs);
    expect(out.map((e) => e.id)).toEqual(all.slice(99).map((e) => e.id));
    expect(spy.mock.calls.length).toBeGreaterThanOrEqual(3);
  });

  it('beforeId 限定上界，只收 minAt 之后的事件', async () => {
    const all = Array.from({ length: 30 }, (_, i) => row(i + 1));
    vi.spyOn(api, 'listSessionHooks').mockImplementation(
      async (_projectId, _sessionId, limit = 300, beforeId) => {
        const filtered = all.filter((e) => beforeId === undefined || e.id < beforeId);
        return filtered.slice(Math.max(0, filtered.length - limit));
      },
    );
    const out = await fetchLiveBefore(1, 's', 21, Date.parse(row(10).createdAt));
    expect(out.map((e) => e.id)).toEqual(all.slice(9, 20).map((e) => e.id));
  });

  it('maxRows 封顶返回最新那批（长会话不做无界历史回灌）', async () => {
    const all = Array.from({ length: 50 }, (_, i) => row(i + 1));
    const spy = vi.spyOn(api, 'listSessionHooks').mockImplementation(
      async (_projectId, _sessionId, limit = 300, beforeId) => {
        const filtered = all.filter((e) => beforeId === undefined || e.id < beforeId);
        return filtered.slice(Math.max(0, filtered.length - limit));
      },
    );
    const out = await fetchLiveBefore(1, 's', undefined, 0, undefined, 10);
    expect(out.map((e) => e.id)).toEqual(all.slice(-10).map((e) => e.id));
    expect(spy.mock.calls[0]?.[2]).toBe(10);
  });

  it('截断时 complete=false，避免把被裁掉的区间误标为已覆盖', async () => {
    const all = Array.from({ length: 50 }, (_, i) => row(i + 1));
    vi.spyOn(api, 'listSessionHooks').mockImplementation(
      async (_projectId, _sessionId, limit = 300, beforeId) => {
        const filtered = all.filter((e) => beforeId === undefined || e.id < beforeId);
        return filtered.slice(Math.max(0, filtered.length - limit));
      },
    );
    const truncated = await fetchLiveBeforeWindow(1, 's', undefined, 0, undefined, 10);
    expect(truncated.events.map((e) => e.id)).toEqual(all.slice(-10).map((e) => e.id));
    expect(truncated.complete).toBe(false);
    const full = await fetchLiveBeforeWindow(1, 's', undefined, 0, undefined, 60);
    expect(full.events).toHaveLength(50);
    expect(full.complete).toBe(true);

    const afterTruncated = await fetchEventsAfterWindow(
      1,
      's',
      ['Stop'],
      0,
      undefined,
      undefined,
      10,
    );
    expect(afterTruncated.events.map((e) => e.id)).toEqual(all.slice(-10).map((e) => e.id));
    expect(afterTruncated.complete).toBe(false);
    const afterFull = await fetchEventsAfterWindow(
      1,
      's',
      ['Stop'],
      0,
      undefined,
      undefined,
      60,
    );
    expect(afterFull.events).toHaveLength(50);
    expect(afterFull.complete).toBe(true);
  });
});



const convDescriptor = {
  lifecycle: { open: 'UserPromptSubmit', close: ['Stop', 'StopFailure'], closeFailed: ['StopFailure'] },
} as unknown as HarnessDescriptor;

const atOf = (n: number): string => new Date(Date.UTC(2026, 11, 27, 0, 0, n)).toISOString();
const offsetOf = (n: number): string =>
  `${String(n).padStart(16, '0')}.0.h${String(n).padStart(16, '0')}`;

function hookItem(
  id: number,
  role: 'user' | 'assistant',
  opts?: { remote?: boolean; text?: string },
): ConversationTimelineItem {
  const at = atOf(id * 2);
  const eventType = role === 'user' ? 'UserPromptSubmit' : 'Stop';
  const payload =
    role === 'user'
      ? JSON.stringify({
          raw: {
            prompt: opts?.remote
              ? `<cross-session-message from="uds" from-name="peer">q${id}</cross-session-message>`
              : (opts?.text ?? `q${id}`),
          },
        })
      : JSON.stringify({ raw: { last_assistant_message: opts?.text ?? `a${id}` } });
  return {
    kind: 'hook',
    at,
    offset: offsetOf(id),
    event: {
      id,
      projectId: 1,
      source: 'claude',
      eventType,
      sessionId: 's',
      payload,
      createdAt: at,
    },
  };
}

function mockConversation(all: ConversationTimelineItem[]) {
  return vi
    .spyOn(api, 'sessionConversation')
    .mockImplementation(async (_sessionId, opts) => {
      const limit = opts?.limit ?? 50;
      const sorted = [...all].sort((a, b) => (a.offset < b.offset ? -1 : a.offset > b.offset ? 1 : 0));
      if (opts?.after) {
        const newer = sorted.filter((x) => x.offset > opts.after!);
        const page = newer.slice(0, limit);
        return { items: page, hasMore: false, hasMoreAfter: newer.length > page.length };
      }
      const older = sorted.filter((x) => !opts?.before || x.offset < opts.before);
      const page = older.slice(Math.max(0, older.length - limit));
      return { items: page, hasMore: older.length > page.length, hasMoreAfter: false };
    });
}

describe('统一对话时间线客户端分页', () => {
  it('时间线条目转换：hook/命令/作答都带统一 offset，文案保持既有形状', () => {
    const items: ConversationTimelineItem[] = [
      hookItem(1, 'user'),
      {
        kind: 'command',
        at: atOf(10),
        offset: offsetOf(10),
        execution: { name: 'model', args: 'fable', at: atOf(10), output: 'Set model', sigil: '/' },
      },
      {
        kind: 'answer',
        at: atOf(12),
        offset: offsetOf(12),
        key: 'answer:5:0',
        question: '选哪个？',
        answer: 'A',
      },
    ];
    const entries = timelineItemsToEntries(items, convDescriptor);
    expect(entries.map((e) => [e.key, e.role, e.offset])).toEqual([
      ['e1', 'user', offsetOf(1)],
      ['x' + atOf(10) + ':model', 'user', offsetOf(10)],
      ['answer:5:0', 'user', offsetOf(12)],
    ]);
    expect(entries[1]!.commandOutput).toBe('Set model');
    expect(entries[2]!.answer).toBe(true);
    expect(entries[2]!.text).toBe('选哪个？\n→ A');
  });

  it('最新一页按对话条目凑页：统一 API 一次取够，页首不落在半轮', async () => {
    const all = Array.from({ length: 120 }, (_, i) =>
      hookItem(i + 1, i % 2 === 0 ? 'user' : 'assistant'),
    );
    const spy = mockConversation(all);
    const out = await fetchConversationBackward({ sessionId: 's', descriptor: convDescriptor });
    expect(out.entries.length).toBeGreaterThanOrEqual(30);
    expect(out.entries[0]?.role).toBe('user');
    expect(out.entries.every((e) => e.offset !== undefined)).toBe(true);
    expect(out.headDone).toBe(false);
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it('页首落在闭轮时用小批向前补齐到开轮，不整页多取', async () => {
    const all = Array.from({ length: 121 }, (_, i) =>
      hookItem(i + 1, i % 2 === 0 ? 'user' : 'assistant'),
    );
    const spy = mockConversation(all);
    const out = await fetchConversationBackward({ sessionId: 's', descriptor: convDescriptor });
    expect(out.entries[0]?.role).toBe('user');
    expect(out.headDone).toBe(false);
    expect(spy).toHaveBeenCalledTimes(2);
    expect(spy.mock.calls[1]?.[1]?.limit).toBeLessThan(50);
  });

  it('过滤态按命中数向后补页：我不因跨会话消息被稀释', async () => {
    const all: ConversationTimelineItem[] = [];
    for (let turn = 1; turn <= 60; turn += 1) {
      all.push(hookItem(turn * 2 - 1, 'user', { remote: turn % 2 === 0 }));
      all.push(hookItem(turn * 2, 'assistant'));
    }
    const spy = mockConversation(all);
    const out = await fetchConversationBackward({
      sessionId: 's',
      descriptor: convDescriptor,
      filter: 'user',
      minEntries: 20,
    });
    expect(out.entries[0]?.role).toBe('user');
    expect(out.headDone).toBe(false);
    expect(spy.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(
      out.entries.filter((e) => e.role === 'user' && e.fromName == null).length,
    ).toBeGreaterThanOrEqual(20);
  });

  it('文字筛选按命中数向后补页：词只命中较早消息也会往回扫', async () => {
    const all: ConversationTimelineItem[] = [];
    for (let turn = 1; turn <= 120; turn += 1) {
      all.push(hookItem(turn * 2 - 1, 'user', { text: turn % 10 === 0 ? 'needle' : 'noise' }));
      all.push(hookItem(turn * 2, 'assistant', { text: 'answer' }));
    }
    const spy = mockConversation(all);
    const out = await fetchConversationBackward({
      sessionId: 's',
      descriptor: convDescriptor,
      text: 'needle',
      minEntries: 5,
    });
    expect(spy.mock.calls.length).toBeGreaterThan(1);
    expect(out.entries.filter((e) => e.text === 'needle').length).toBeGreaterThanOrEqual(5);
  });

  it('过滤命中极少时批量上限收口：不无限往后拉', async () => {
    const all = Array.from({ length: 300 }, (_, i) =>
      hookItem(i + 1, i % 2 === 0 ? 'user' : 'assistant', { remote: true }),
    );
    const spy = mockConversation(all);
    const out = await fetchConversationBackward({
      sessionId: 's',
      descriptor: convDescriptor,
      filter: 'user',
      minEntries: 20,
    });
    expect(spy).toHaveBeenCalledTimes(CONV_MAX_BATCHES);
    expect(out.headDone).toBe(false);
    expect(out.entries.every((e) => e.role !== 'user' || e.fromName != null)).toBe(true);
  });

  it('after 游标补拉新条目，超过窗口返回 truncated 交调用方重置', async () => {
    const small = Array.from({ length: 10 }, (_, i) => hookItem(i + 1, i % 2 === 0 ? 'user' : 'assistant'));
    mockConversation(small);
    const after = await fetchConversationAfter({
      sessionId: 's',
      descriptor: convDescriptor,
      after: offsetOf(3),
      maxItems: 100,
    });
    expect(after.entries.map((e) => e.eventId)).toEqual([4, 5, 6, 7, 8, 9, 10]);
    expect(after.truncated).toBe(false);

    vi.restoreAllMocks();
    const many = Array.from({ length: 250 }, (_, i) => hookItem(i + 1, i % 2 === 0 ? 'user' : 'assistant'));
    mockConversation(many);
    const truncated = await fetchConversationAfter({
      sessionId: 's',
      descriptor: convDescriptor,
      after: offsetOf(1),
      maxItems: 100,
    });
    expect(truncated.truncated).toBe(true);
  });
});
