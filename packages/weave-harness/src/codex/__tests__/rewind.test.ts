import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CODEX_REWIND, createCodexRevert } from '../rewind.js';

/**
 * 续写 rollout 形状（0.167 隔离探针 + 桌面 0.166 期实档双证）：revert 落盘 =
 * 另起新文件从截断点续写——文件名 `rollout-<ts>-<threadId>_<windowId>.jsonl`，
 * 头行 session_meta 带 `history_base: {thread_id, end_ordinal_exclusive,
 * end_byte_offset}`。同 threadId 多档按文件名时间序排，续写档的截断点对前档
 * 行位判亏空 = 被退掉的区间。
 */

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'weave-codex-rewind-'));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const line = (obj: unknown): string => JSON.stringify(obj);
const meta = (ts: string, historyBase?: Record<string, unknown>): string =>
  line({
    timestamp: ts,
    ordinal: 0,
    type: 'session_meta',
    payload: {
      session_id: 'th-1',
      ...(historyBase ? { history_base: historyBase } : {}),
      context_window: { window_id: 'w-1' },
    },
  });
const userMsg = (ts: string, ordinal: number, text: string, turnId?: string): string =>
  line({
    timestamp: ts,
    ordinal,
    type: 'event_msg',
    payload: {
      type: 'item_completed',
      ...(turnId ? { turn_id: turnId } : {}),
      item: { type: 'UserMessage', id: `i-${ordinal}`, content: [{ type: 'text', text }] },
    },
  });
const filler = (ts: string, ordinal: number): string =>
  line({ timestamp: ts, ordinal, type: 'event_msg', payload: { type: 'task_started' } });

describe('CODEX_REWIND.sessionRewinds', () => {
  it('无续写档：空数组（没有回退不是读不到）', async () => {
    const main = join(dir, 'rollout-2026-12-06T10-00-00-th-1.jsonl');
    writeFileSync(main, [meta('2026-12-06T10:00:00.000Z'), userMsg('2026-12-06T10:01:00.000Z', 1, 'hi')].join('\n'));
    const marks = await CODEX_REWIND.sessionRewinds({ sessionId: 'th-1', transcriptPath: main });
    expect(marks).toEqual([]);
  });

  it('transcriptPath null → null；目录不在 → null', async () => {
    expect(await CODEX_REWIND.sessionRewinds({ sessionId: 'th-1', transcriptPath: null })).toBeNull();
    expect(
      await CODEX_REWIND.sessionRewinds({ sessionId: 'th-1', transcriptPath: join(dir, 'nope', 'rollout-x.jsonl') }),
    ).toBeNull();
  });

  it('续写档：history_base 截断点前的最后一条 UserMessage = boundaryAt，续写档头行 = at', async () => {
    // 主档：meta + 3 条 UserMessage + 填充行（共 8 行）
    const main = join(dir, 'rollout-2026-12-06T10-00-00-th-1.jsonl');
    writeFileSync(
      main,
      [
        meta('2026-12-06T10:00:00.000Z'),
        userMsg('2026-12-06T10:01:00.000Z', 1, 'first'),
        filler('2026-12-06T10:01:30.000Z', 2),
        userMsg('2026-12-06T10:02:00.000Z', 3, 'second'),
        userMsg('2026-12-06T10:03:00.000Z', 4, 'third'),
        filler('2026-12-06T10:03:30.000Z', 5),
        filler('2026-12-06T10:03:40.000Z', 6),
        filler('2026-12-06T10:03:50.000Z', 7),
      ].join('\n'),
    );
    // 续写档：退到第 3 行（ordinal 3）之前 = 退掉 second/third 两轮；boundary = 第 1 条 UserMessage
    const cont = join(dir, 'rollout-2026-12-06T10-00-00-th-1_w-2.jsonl');
    writeFileSync(
      cont,
      [
        meta('2026-12-06T10:05:00.000Z', { thread_id: 'th-1', end_ordinal_exclusive: 3, end_byte_offset: 999 }),
        userMsg('2026-12-06T10:06:00.000Z', 3, 'new branch'),
      ].join('\n'),
    );
    const marks = await CODEX_REWIND.sessionRewinds({ sessionId: 'th-1', transcriptPath: main });
    expect(marks).toEqual([{ at: '2026-12-06T10:05:00.000Z', boundaryAt: '2026-12-06T10:01:00.000Z' }]);
  });

  it('截断点前没有任何 UserMessage → boundaryAt null（从会话开头退起）', async () => {
    const main = join(dir, 'rollout-2026-12-06T11-00-00-th-2.jsonl');
    writeFileSync(main, [meta('2026-12-06T11:00:00.000Z'), filler('2026-12-06T11:00:10.000Z', 1)].join('\n'));
    const cont = join(dir, 'rollout-2026-12-06T11-00-00-th-2_w-2.jsonl');
    writeFileSync(
      cont,
      [meta('2026-12-06T11:01:00.000Z', { thread_id: 'th-2', end_ordinal_exclusive: 1, end_byte_offset: 10 })].join('\n'),
    );
    const marks = await CODEX_REWIND.sessionRewinds({ sessionId: 'th-2', transcriptPath: main });
    expect(marks).toEqual([{ at: '2026-12-06T11:01:00.000Z', boundaryAt: null }]);
  });

  it('两层续写：每档各记一枚 mark，priorCount 沿分支累加', async () => {
    const main = join(dir, 'rollout-2026-12-06T12-00-00-th-3.jsonl');
    writeFileSync(
      main,
      [
        meta('2026-12-06T12:00:00.000Z'),
        userMsg('2026-12-06T12:01:00.000Z', 1, 'a'),
        userMsg('2026-12-06T12:02:00.000Z', 2, 'b'),
      ].join('\n'),
    );
    const c1 = join(dir, 'rollout-2026-12-06T12-00-00-th-3_w-2.jsonl');
    writeFileSync(
      c1,
      [
        meta('2026-12-06T12:03:00.000Z', { thread_id: 'th-3', end_ordinal_exclusive: 2, end_byte_offset: 1 }),
        userMsg('2026-12-06T12:04:00.000Z', 2, 'c'),
      ].join('\n'),
    );
    const c2 = join(dir, 'rollout-2026-12-06T12-00-00-th-3_w-3.jsonl');
    writeFileSync(
      c2,
      [meta('2026-12-06T12:05:00.000Z', { thread_id: 'th-3', end_ordinal_exclusive: 3, end_byte_offset: 1 })].join('\n'),
    );
    // 第 2 层退掉 c1 的 ordinal 2 起的轮（branch = [meta, 12:01, 12:02, c1-meta, 12:04]，
    // 截断点 3 = 保留到 12:02 那条 ⇒ boundary = 12:02）
    const marks = await CODEX_REWIND.sessionRewinds({ sessionId: 'th-3', transcriptPath: main });
    expect(marks).toEqual([
      { at: '2026-12-06T12:03:00.000Z', boundaryAt: '2026-12-06T12:01:00.000Z' },
      { at: '2026-12-06T12:05:00.000Z', boundaryAt: '2026-12-06T12:02:00.000Z' },
    ]);
  });

  it('history_base 越界（对不上前档行位）：不猜，跳过该档', async () => {
    const main = join(dir, 'rollout-2026-12-06T13-00-00-th-4.jsonl');
    writeFileSync(main, [meta('2026-12-06T13:00:00.000Z'), userMsg('2026-12-06T13:01:00.000Z', 1, 'a')].join('\n'));
    const cont = join(dir, 'rollout-2026-12-06T13-00-00-th-4_w-2.jsonl');
    writeFileSync(
      cont,
      [meta('2026-12-06T13:02:00.000Z', { thread_id: 'th-4', end_ordinal_exclusive: 99, end_byte_offset: 1 })].join('\n'),
    );
    const marks = await CODEX_REWIND.sessionRewinds({ sessionId: 'th-4', transcriptPath: main });
    expect(marks).toEqual([]);
  });

  it('sessionRewindPoints：当前分支的 UserMessage 序列（被退掉的段不出现；turn_id 随行）', async () => {
    const main = join(dir, 'rollout-2026-12-06T14-00-00-th-5.jsonl');
    writeFileSync(
      main,
      [
        meta('2026-12-06T14:00:00.000Z'),
        userMsg('2026-12-06T14:01:00.000Z', 1, 'first', 'turn-1'),
        userMsg('2026-12-06T14:02:00.000Z', 2, 'second', 'turn-2'),
      ].join('\n'),
    );
    const cont = join(dir, 'rollout-2026-12-06T14-00-00-th-5_w-2.jsonl');
    writeFileSync(
      cont,
      [
        meta('2026-12-06T14:03:00.000Z', { thread_id: 'th-5', end_ordinal_exclusive: 2, end_byte_offset: 1 }),
        userMsg('2026-12-06T14:04:00.000Z', 2, 'new branch', 'turn-3'),
      ].join('\n'),
    );
    const points = await CODEX_REWIND.sessionRewindPoints({ sessionId: 'th-5', transcriptPath: main });
    // second（14:02）被退掉；分支上只剩 first 与 new branch
    expect(points).toEqual([
      { index: 0, text: 'first', at: '2026-12-06T14:01:00.000Z', turnId: 'turn-1' },
      { index: 1, text: 'new branch', at: '2026-12-06T14:04:00.000Z', turnId: 'turn-3' },
    ]);
  });

  it('sessionRewindPoints：transcriptPath null → null；无 UserMessage → 空数组', async () => {
    expect(await CODEX_REWIND.sessionRewindPoints({ sessionId: 'x', transcriptPath: null })).toBeNull();
    const main = join(dir, 'rollout-2026-12-06T15-00-00-th-6.jsonl');
    writeFileSync(main, [meta('2026-12-06T15:00:00.000Z'), filler('2026-12-06T15:00:10.000Z', 1)].join('\n'));
    const points = await CODEX_REWIND.sessionRewindPoints({ sessionId: 'th-6', transcriptPath: main });
    expect(points).toEqual([]);
  });
});

describe('CODEX_REWIND.revert（app-server thread/revert）', () => {
  /** 假 app-server：回放一行 JSON-RPC（initialize 回执后按脚本发），收到的请求记进 sent。 */
  function fakeServer(script: Array<{ result?: unknown; error?: { message: string } }>) {
    const sent: string[] = [];
    const handlers: Record<string, ((...a: unknown[]) => void)[]> = {};
    const on = (ev: string, cb: (...a: unknown[]) => void) => {
      (handlers[ev] ??= []).push(cb);
    };
    const emit = (ev: string, ...args: unknown[]) => {
      for (const cb of handlers[ev] ?? []) cb(...args);
    };
    const child = {
      stdin: {
        write: (s: string) => {
          sent.push(s.trim());
          const req = JSON.parse(s)!;
          if (req.id === 1) {
            // initialize 回执（id:1）；thread/revert 请求（id:2）到达后才按脚本回
            queueMicrotask(() => emit('data', `${JSON.stringify({ id: 1, result: {} })}\n`));
          }
          if (req.id === 2) {
            queueMicrotask(() => {
              for (const step of script) {
                emit(
                  'data',
                  `${JSON.stringify({ id: 2, ...(step.error ? { error: step.error } : { result: step.result ?? {} }) })}\n`,
                );
              }
            });
          }
          return true;
        },
        on,
      },
      stdout: { setEncoding: () => {}, on, emit },
      stderr: { on },
      on,
      kill: () => {},
      pid: 4242,
    };
    const spawnImpl = (() => child) as unknown as typeof import('node:child_process').spawn;
    return { revert: createCodexRevert({ spawnImpl }), child, sent };
  }

  it('initialize → thread/revert（threadId + beforeTurnId）→ 成功', async () => {
    const { revert, child, sent } = fakeServer([{ result: { thread: { id: 'th-9' } } }]);
    await expect(
      revert({
        sessionId: 'th-9',
        point: { index: 0, text: 'x', at: '', turnId: 'turn-7' },
      }),
    ).resolves.toBeUndefined();
    expect(sent.map((s) => JSON.parse(s)!.method ?? 'response')).toEqual([
      'initialize',
      'initialized',
      'thread/revert',
    ]);
    expect(JSON.parse(sent[2]!).params).toEqual({ threadId: 'th-9', beforeTurnId: 'turn-7' });
    child.kill();
  });

  it('宿主拒绝 → 抛宿主原话', async () => {
    const { revert, child } = fakeServer([{ error: { message: 'beforeTurnId not found' } }]);
    await expect(
      revert({
        sessionId: 'th-9',
        point: { index: 0, text: 'x', at: '', turnId: 'turn-404' },
      }),
    ).rejects.toThrow('beforeTurnId not found');
    child.kill();
  });

  it('回退点没有执行键 → 即刻报错（不起子进程）', async () => {
    const { revert } = fakeServer([]);
    await expect(
      revert({ sessionId: 'th-9', point: { index: 0, text: 'x', at: '' } }),
    ).rejects.toThrow('执行键');
  });
});
