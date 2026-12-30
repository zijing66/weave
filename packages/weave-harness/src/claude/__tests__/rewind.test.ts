import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CLAUDE_REWIND, createClaudeRevert, stepRewind, type RewindState } from '../rewind.js';

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'weave-rewind-'));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const write = (lines: unknown[]): string => {
  const path = join(dir, 'sess.jsonl');
  writeFileSync(path, lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
  return path;
};

/** 一条普通 prompt：宿主自己的轮次计数是回退的唯一痕迹。 */
const prompt = (text: string, ts: string, promptIndex: number) => ({
  type: 'user',
  isSidechain: false,
  parentUuid: 'prev',
  turnPosition: { promptIndex, turnIndex: promptIndex },
  message: { role: 'user', content: text },
  timestamp: ts,
});

const at = (h: number) => `2026-11-04T0${h}:00:00.000Z`;

/** 新格式（2.1.319+）：每行真 uuid、promptIndex 恒递增，回退的痕迹是 parentUuid 链回指。 */
let seq = 0;
const uuid = () => `00000000-0000-4000-8000-${String(++seq).padStart(12, '0')}`;
const turnAt = (h: number) => `2026-11-05T0${h}:00:00.000Z`;

/** 按链序造行：helper 持有链尾，newPrompt 让 parentUuid = 链尾（正常接尾）。 */
const chainy = () => {
  let tail: string | null = null;
  const rows: Array<Record<string, unknown>> = [];
  const newPrompt = (text: string, ts: string, p: number, origin = 'human') => {
    const u = uuid();
    rows.push({
      type: 'user', isSidechain: false, parentUuid: tail, uuid: u,
      turnPosition: { promptIndex: p, turnIndex: p }, turnOrigin: origin,
      promptSource: 'typed', origin: { kind: origin },
      message: { role: 'user', content: text }, timestamp: ts,
    });
    tail = u;
    return u;
  };
  const newTurn = (ts: string) => {
    const u = uuid();
    rows.push({
      type: 'system', subtype: 'turn_duration', parentUuid: tail, uuid: u,
      durationMs: 1000, messageCount: 1, timestamp: ts,
    });
    tail = u;
    return u;
  };
  /** 回退后的重发：parentUuid 指回 fork 目标（而不是链尾）。 */
  const forkPrompt = (forkTo: string, text: string, ts: string, p: number) => {
    const u = uuid();
    rows.push({
      type: 'user', isSidechain: false, parentUuid: forkTo, uuid: u,
      turnPosition: { promptIndex: p, turnIndex: p }, turnOrigin: 'human',
      promptSource: 'typed', origin: { kind: 'human' },
      message: { role: 'user', content: text }, timestamp: ts,
    });
    tail = u;
    return u;
  };
  /** 手工行入列（链尾跟着行自身的 uuid 走）。 */
  const push = (row: Record<string, unknown>): void => {
    rows.push(row);
    if (typeof row.uuid === 'string') tail = row.uuid;
  };
  /** 中间的工具结果行（无 turnPosition 的链行，走正则记账入口）。 */
  const newTool = (ts: string) => {
    const u = uuid();
    rows.push({
      type: 'user', isSidechain: false, parentUuid: tail, uuid: u,
      message: { role: 'user', content: [{ type: 'tool_result', content: 'x' }] }, timestamp: ts,
    });
    tail = u;
    return u;
  };
  return { rows, newPrompt, newTurn, newTool, forkPrompt, push, tailOf: () => tail };
};

/** 一轮收尾笔（宿主正常收尾；被打断时是中断行）。 */
const turnDone = (ts: string) => ({ type: 'system', subtype: 'turn_duration', timestamp: ts });

/** 排队后被吸收的消息：宿主面板列它，但转录里没有 turnPosition。 */
const queued = (text: string, ts: string) => ({
  type: 'attachment',
  isSidechain: false,
  attachment: { type: 'queued_command', prompt: text, source_uuid: 'u', delivery_id: 'd' },
  timestamp: ts,
});

describe('stepRewind', () => {
  const fresh = (): RewindState => ({
    turns: [],
    messages: [],
    prevP: null,
    prevTi: null,
    turnEnded: false,
    chain: [],
    tailUuid: null,
    forkRewound: false,
    marks: [],
  });

  it('正常递增（回退不存在）→ 无标记', () => {
    const s = fresh();
    stepRewind(s, JSON.stringify(prompt('a', at(1), 1)));
    stepRewind(s, JSON.stringify(prompt('b', at(2), 2)));
    stepRewind(s, JSON.stringify(prompt('c', at(3), 3)));
    expect(s.marks).toEqual([]);
  });

  it('退回最后一轮重发（计数相等 + 上一轮已收尾）→ 回退', () => {
    const s = fresh();
    stepRewind(s, JSON.stringify(prompt('a', at(1), 1)));
    stepRewind(s, JSON.stringify(turnDone(at(1))));
    stepRewind(s, JSON.stringify(prompt('b', at(2), 2)));
    stepRewind(s, JSON.stringify(turnDone(at(2))));
    stepRewind(s, JSON.stringify(prompt('b2', at(5), 2)));
    expect(s.marks).toEqual([{ at: at(5), boundaryAt: at(2) }]);
  });

  it('被打断的一轮同样算收尾（中断行）', () => {
    const s = fresh();
    stepRewind(s, JSON.stringify(prompt('a', at(1), 1)));
    stepRewind(s, JSON.stringify({ type: 'user', message: { content: '[Request interrupted by user]' }, timestamp: at(1) }));
    stepRewind(s, JSON.stringify(prompt('a2', at(4), 1)));
    expect(s.marks).toEqual([{ at: at(4), boundaryAt: at(1) }]);
  });

  it('weave / 别的会话注入的消息复用计数，不当作回退', () => {
    const s = fresh();
    stepRewind(s, JSON.stringify(prompt('a', at(1), 1)));
    stepRewind(s, JSON.stringify(turnDone(at(1))));
    stepRewind(s, JSON.stringify(prompt('[weave message] from=dashboard', at(2), 1)));
    stepRewind(s, JSON.stringify(turnDone(at(2))));
    stepRewind(s, JSON.stringify(prompt('a', at(3), 2)));
    expect(s.marks).toEqual([]);
  });

  it('同一轮里连发多条（计数相等）不算回退', () => {
    const s = fresh();
    stepRewind(s, JSON.stringify(prompt('a', at(1), 1)));
    stepRewind(s, JSON.stringify(prompt('b', at(2), 2)));
    stepRewind(s, JSON.stringify(prompt('b2', at(3), 2)));
    stepRewind(s, JSON.stringify(prompt('c', at(4), 3)));
    expect(s.marks).toEqual([]);
  });

  it('退到第一条之前：整段旧对话被退掉（boundaryAt = 第一条 prompt）', () => {
    const s = fresh();
    stepRewind(s, JSON.stringify(prompt('a', at(1), 1)));
    stepRewind(s, JSON.stringify(prompt('b', at(2), 2)));
    stepRewind(s, JSON.stringify(prompt('a', at(5), 1)));
    expect(s.marks).toEqual([{ at: at(5), boundaryAt: at(1) }]);
  });

  it('退到中间（p=3 → p=2）：boundaryAt = 旧状态第 2 轮，之后计数继续', () => {
    const s = fresh();
    stepRewind(s, JSON.stringify(prompt('a', at(1), 1)));
    stepRewind(s, JSON.stringify(prompt('b', at(2), 2)));
    stepRewind(s, JSON.stringify(prompt('c', at(3), 3)));
    stepRewind(s, JSON.stringify(prompt('b2', at(6), 2)));
    stepRewind(s, JSON.stringify(prompt('c2', at(7), 3)));
    expect(s.marks).toEqual([{ at: at(6), boundaryAt: at(2) }]);
  });

  it('压缩续跑的合成 prompt（计数重排）不当作回退', () => {
    const s = fresh();
    stepRewind(s, JSON.stringify(prompt('a', at(1), 1)));
    stepRewind(s, JSON.stringify(prompt('b', at(2), 2)));
    stepRewind(
      s,
      JSON.stringify(prompt('This session is being continued from a previous conversation: …', at(3), 1)),
    );
    expect(s.marks).toEqual([]);
  });

  it('压缩后的第一条人类 prompt（复用已用过的 p）不当作回退', () => {
    const s = fresh();
    stepRewind(s, JSON.stringify(prompt('a', at(1), 1)));
    stepRewind(s, JSON.stringify(turnDone(at(1))));
    stepRewind(s, JSON.stringify(prompt('b', at(2), 2)));
    stepRewind(s, JSON.stringify(turnDone(at(2))));
    // 实测：续跑行 isCompactSummary = true，p 退到压前（2），之后人类 prompt 又拿到 2
    stepRewind(
      s,
      JSON.stringify({
        ...prompt('This session is being continued from a previous conversation: …', at(3), 1),
        isCompactSummary: true,
      }),
    );
    stepRewind(s, JSON.stringify(prompt('c', at(4), 2)));
    expect(s.marks).toEqual([]);
  });

  it('没有 turnPosition 的行（工具结果、system、中断）一律跳过', () => {
    const s = fresh();
    stepRewind(s, JSON.stringify(prompt('a', at(1), 1)));
    stepRewind(s, JSON.stringify({ type: 'user', message: { content: '[Request interrupted by user]' }, timestamp: at(2) }));
    stepRewind(s, JSON.stringify({ type: 'user', isSidechain: true, turnPosition: { promptIndex: 1 }, timestamp: at(3) }));
    expect(s.marks).toEqual([]);
  });
});

describe('stepRewind · 链 fork 判据（2.1.319+）', () => {
  const fresh = (): RewindState => ({
    turns: [],
    messages: [],
    prevP: null,
    turnEnded: false,
    chain: [],
    tailUuid: null,
    forkRewound: false,
    marks: [],
  });
  const run = (rows: Array<Record<string, unknown>>) => {
    const s = fresh();
    for (const r of rows) stepRewind(s, JSON.stringify(r));
    return s;
  };

  it('human prompt 的 parentUuid 回指已知链行（计数照常递增）→ 回退', () => {
    const c = chainy();
    c.newPrompt('a', turnAt(1), 1);
    c.newTurn(turnAt(1));
    c.newPrompt('b', turnAt(2), 2);
    c.newTurn(turnAt(2));
    const forkTarget = c.rows[1]!.uuid; // 退回 a 之前？不——退回 b 之前 = 指向 a 轮的收尾行
    c.forkPrompt(forkTarget as string, 'b2', turnAt(5), 3);
    const s = run(c.rows);
    // 被退掉的段 = fork 点之后：b（用户消息）→ boundaryAt = b 的时刻
    expect(s.marks).toEqual([{ at: turnAt(5), boundaryAt: turnAt(2) }]);
    // 轮次表/消息表按链截断：只剩 a 与新 b2
    expect(s.messages.map((m) => m.text)).toEqual(['a', 'b2']);
    expect(s.turns).toHaveLength(2);
  });

  it('fork 指回用户消息行本身：boundaryAt = 被退掉的第一条消息（a 之后的 b）', () => {
    const c = chainy();
    c.newPrompt('a', turnAt(1), 1);
    c.newTurn(turnAt(1));
    c.newPrompt('b', turnAt(2), 2);
    c.newTurn(turnAt(2));
    c.forkPrompt(c.rows[0]!.uuid as string, 'a2', turnAt(6), 3);
    const s = run(c.rows);
    // fork 点 = a 行 ⇒ 被退段 = a 之后的一切，第一条被退消息 = b
    expect(s.marks).toEqual([{ at: turnAt(6), boundaryAt: turnAt(2) }]);
    expect(s.messages.map((m) => m.text)).toEqual(['a', 'a2']);
  });

  it('只退掉跑着的工具段（空段，没退用户消息）：区间为空，不灰任何气泡', () => {
    const c = chainy();
    c.newPrompt('a', turnAt(1), 1);
    c.newTool(turnAt(2));
    c.forkPrompt(c.rows[0]!.uuid as string, 'a2', turnAt(4), 2);
    const s = run(c.rows);
    expect(s.marks).toEqual([{ at: turnAt(4), boundaryAt: turnAt(4) }]);
    expect(s.messages.map((m) => m.text)).toEqual(['a', 'a2']);
  });

  it('注入消息（peer）链回指不算回退', () => {
    const c = chainy();
    c.newPrompt('a', turnAt(1), 1);
    const mid = c.rows[0]!.uuid;
    // peer 注入：parent 指回更早的链行、turnOrigin 不是 human
    c.push({
      type: 'user', isSidechain: false, parentUuid: mid, uuid: uuid(),
      turnPosition: { promptIndex: 1, turnIndex: 1 }, turnOrigin: 'peer',
      message: { role: 'user', content: 'Another Claude session sent a message: hi' }, timestamp: turnAt(2),
    });
    c.newPrompt('b', turnAt(3), 2);
    const s = run(c.rows);
    expect(s.marks).toEqual([]);
  });

  it('史前 parent（resume / 换文件开头）：不认作 fork', () => {
    const c = chainy();
    c.newPrompt('a', turnAt(1), 1);
    // 首行指向文件之前的 uuid（链上查无）
    c.rows[0]!.parentUuid = '99999999-9999-4999-8999-999999999999';
    const s = run(c.rows);
    expect(s.marks).toEqual([]);
  });

  it('fork 之后轮次表按链序维护（不再按 promptIndex 对位、不补空档）', () => {
    const c = chainy();
    c.newPrompt('a', turnAt(1), 1);
    c.newTurn(turnAt(1));
    c.newPrompt('b', turnAt(2), 2);
    c.newTurn(turnAt(2));
    const forkTarget = c.rows[1]!.uuid;
    c.forkPrompt(forkTarget as string, 'b2', turnAt(5), 3);
    c.newPrompt('c', turnAt(6), 4);
    const s = run(c.rows);
    expect(s.marks).toEqual([{ at: turnAt(5), boundaryAt: turnAt(2) }]);
    expect(s.messages.map((m) => m.text)).toEqual(['a', 'b2', 'c']);
    expect(s.turns.every((t) => t !== null)).toBe(true);
  });

  it('sessionRewindPoints：fork 后列表 = 当前分支，执行键 = 链行消息 uuid', async () => {
    const c = chainy();
    c.newPrompt('a', turnAt(1), 1);
    c.newTurn(turnAt(1));
    c.newPrompt('b', turnAt(2), 2);
    c.newTurn(turnAt(2));
    const forkTarget = c.rows[1]!.uuid;
    c.forkPrompt(forkTarget as string, 'b2', turnAt(5), 3);
    const path = write(c.rows);
    expect(await CLAUDE_REWIND.sessionRewindPoints!({ sessionId: 's', transcriptPath: path })).toEqual([
      { index: 0, text: 'a', at: turnAt(1), turnId: c.rows[0]!.uuid },
      { index: 1, text: 'b2', at: turnAt(5), turnId: c.tailOf() },
    ]);
  });

  it('无 uuid 的行不进链账（正则入口自洽闸：parentUuid 缺席不入账）', () => {
    const s = fresh();
    // 旧格式行：无 uuid，链账恒空 → 旧判据照常工作
    stepRewind(s, JSON.stringify(prompt('a', at(1), 1)));
    stepRewind(s, JSON.stringify(prompt('b', at(2), 2)));
    stepRewind(s, JSON.stringify(prompt('a2', at(5), 1)));
    expect(s.marks).toEqual([{ at: at(5), boundaryAt: at(1) }]);
    expect(s.chain).toEqual([]);
  });
});

describe('CLAUDE_REWIND.sessionRewinds', () => {
  it('增量读：第二次读只吃到新行，marks 不重复累积', async () => {
    const path = write([prompt('a', at(1), 1), prompt('b', at(2), 2)]);
    expect(await CLAUDE_REWIND.sessionRewinds({ sessionId: 's', transcriptPath: path })).toEqual([]);

    appendFileSync(path, JSON.stringify(prompt('a', at(5), 1)) + '\n');
    expect(await CLAUDE_REWIND.sessionRewinds({ sessionId: 's', transcriptPath: path })).toEqual([
      { at: at(5), boundaryAt: at(1) },
    ]);
    expect(await CLAUDE_REWIND.sessionRewinds({ sessionId: 's', transcriptPath: path })).toEqual([
      { at: at(5), boundaryAt: at(1) },
    ]);
  });

  it('多次回退各成一条（时间序）', async () => {
    const path = write([
      prompt('a', at(1), 1),
      prompt('b', at(2), 2),
      prompt('a2', at(5), 1),
      prompt('b2', at(6), 2),
      prompt('a3', at(8), 1),
    ]);
    expect(await CLAUDE_REWIND.sessionRewinds({ sessionId: 's', transcriptPath: path })).toEqual([
      { at: at(5), boundaryAt: at(1) },
      { at: at(8), boundaryAt: at(5) },
    ]);
  });

  it('路径未知 / 读不到 → null（不猜）', async () => {
    expect(await CLAUDE_REWIND.sessionRewinds({ sessionId: 's', transcriptPath: null })).toBeNull();
    expect(
      await CLAUDE_REWIND.sessionRewinds({ sessionId: 's', transcriptPath: join(dir, 'nope.jsonl') }),
    ).toBeNull();
  });
});

describe('CLAUDE_REWIND.sessionRewindPoints', () => {
  it('正常分支：每条 prompt 一条，文本取自转录正文', async () => {
    const path = write([
      prompt('改一下登录页', at(1), 1),
      turnDone(at(1)),
      prompt('加个测试', at(2), 2),
      turnDone(at(2)),
      prompt('再跑一遍', at(3), 3),
    ]);
    expect(await CLAUDE_REWIND.sessionRewindPoints!({ sessionId: 's', transcriptPath: path })).toEqual([
      { index: 0, text: '改一下登录页', at: at(1) },
      { index: 1, text: '加个测试', at: at(2) },
      { index: 2, text: '再跑一遍', at: at(3) },
    ]);
  });

  it('回退后只留当前分支（被退掉的不再出现在列表里）', async () => {
    const path = write([
      prompt('a', at(1), 1),
      turnDone(at(1)),
      prompt('b', at(2), 2),
      turnDone(at(2)),
      prompt('c', at(3), 3),
      turnDone(at(3)),
      prompt('b2', at(4), 2),
    ]);
    expect(await CLAUDE_REWIND.sessionRewindPoints!({ sessionId: 's', transcriptPath: path })).toEqual([
      { index: 0, text: 'a', at: at(1) },
      { index: 1, text: 'b2', at: at(4) },
    ]);
  });

  it('同一轮连发的真实消息各占一条；合成消息（weave 注入）不进列表', async () => {
    const path = write([
      prompt('a', at(1), 1),
      prompt('a2', '2026-11-04T01:00:01.000Z', 1),
      { ...prompt('[weave message] from=dashboard', at(1), 1), timestamp: '2026-11-04T01:00:02.000Z' },
      turnDone(at(1)),
      prompt('b', at(2), 2),
    ]);
    expect(await CLAUDE_REWIND.sessionRewindPoints!({ sessionId: 's', transcriptPath: path })).toEqual([
      { index: 0, text: 'a', at: at(1) },
      { index: 1, text: 'a2', at: '2026-11-04T01:00:01.000Z' },
      { index: 2, text: 'b', at: at(2) },
    ]);
  });

  it('排队后被吸收的消息（queued_command）也进列表，合成的那条不进', async () => {
    const path = write([
      prompt('a', at(1), 1),
      queued('对了，还有个问题', '2026-11-04T01:00:30.000Z'),
      queued('<task-notification>done', '2026-11-04T01:00:40.000Z'),
      turnDone(at(1)),
      prompt('b', at(2), 2),
    ]);
    expect(await CLAUDE_REWIND.sessionRewindPoints!({ sessionId: 's', transcriptPath: path })).toEqual([
      { index: 0, text: 'a', at: at(1) },
      { index: 1, text: '对了，还有个问题', at: '2026-11-04T01:00:30.000Z' },
      { index: 2, text: 'b', at: at(2) },
    ]);
  });

  it('回退按轮边界裁：边界之后的排队消息一并消失，之前的一并保留', async () => {
    const path = write([
      prompt('a', at(1), 1),
      queued('边界前', '2026-11-04T01:30:00.000Z'),
      turnDone(at(1)),
      prompt('b', at(2), 2),
      queued('边界后', '2026-11-04T02:30:00.000Z'),
      turnDone(at(2)),
      prompt('b2', at(4), 2),
    ]);
    expect(await CLAUDE_REWIND.sessionRewindPoints!({ sessionId: 's', transcriptPath: path })).toEqual([
      { index: 0, text: 'a', at: at(1) },
      { index: 1, text: '边界前', at: '2026-11-04T01:30:00.000Z' },
      { index: 2, text: 'b2', at: at(4) },
    ]);
  });

  it('多段 content 取 text 块拼接', async () => {
    const path = write([
      {
        type: 'user',
        isSidechain: false,
        turnPosition: { promptIndex: 1, turnIndex: 1 },
        message: {
          role: 'user',
          content: [
            { type: 'text', text: '第一段' },
            { type: 'text', text: '第二段' },
          ],
        },
        timestamp: at(1),
      },
    ]);
    expect(await CLAUDE_REWIND.sessionRewindPoints!({ sessionId: 's', transcriptPath: path })).toEqual([
      { index: 0, text: '第一段第二段', at: at(1) },
    ]);
  });

  it('轮次表有缺档（不知情的历史）→ null（调用方回落读屏）', async () => {
    const path = write([prompt('b', at(2), 2)]);
    expect(await CLAUDE_REWIND.sessionRewindPoints!({ sessionId: 's', transcriptPath: path })).toBeNull();
  });

  it('路径未知 / 读不到 → null', async () => {
    expect(await CLAUDE_REWIND.sessionRewindPoints!({ sessionId: 's', transcriptPath: null })).toBeNull();
    expect(
      await CLAUDE_REWIND.sessionRewindPoints!({ sessionId: 's', transcriptPath: join(dir, 'nope.jsonl') }),
    ).toBeNull();
  });
});

describe('CLAUDE_REWIND.revert（--bg 原地回退，保原 id）', () => {
  const ok = {
    stdout:
      'backgrounded · 16f282a9 (idle — send a prompt to start)\n  claude attach 16f282a9    open in this terminal\n',
    stderr: '',
  };

  it('点带执行键 → --bg --resume <id> --resume-session-at <uuid>', async () => {
    const calls: string[][] = [];
    const revert = createClaudeRevert({
      exec: async (args) => {
        calls.push(args);
        return ok;
      },
    });
    await revert({ sessionId: 's1', point: { index: 0, text: '', at: '', turnId: 'uuid-1' } });
    expect(calls).toEqual([['--bg', '--resume', 's1', '--resume-session-at', 'uuid-1']]);
  });

  it('已有活实例（宿主另起副本）→ 拒绝（副本 = fork 新 id）', async () => {
    const revert = createClaudeRevert({
      exec: async () => ({
        stdout: 'backgrounded · 73c80d07 (idle)\n',
        stderr:
          'note: session s1 is already running in the background, so this started a copy as 73c80d07.\n',
      }),
    });
    await expect(
      revert({ sessionId: 's1', point: { index: 0, text: '', at: '', turnId: 'uuid-1' } }),
    ).rejects.toThrow('会话实例仍在线');
  });

  it('无执行键 → 拒绝', async () => {
    const revert = createClaudeRevert({ exec: async () => ok });
    await expect(
      revert({ sessionId: 's1', point: { index: 0, text: '', at: '' } }),
    ).rejects.toThrow('执行键');
  });

  it('宿主输出没有 backgrounded → 拒绝（不假成功）', async () => {
    const revert = createClaudeRevert({ exec: async () => ({ stdout: '', stderr: '' }) });
    await expect(
      revert({ sessionId: 's1', point: { index: 0, text: '', at: '', turnId: 'uuid-1' } }),
    ).rejects.toThrow('回退没有生效');
  });
});
