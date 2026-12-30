import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ANTIGRAVITY_NARRATION, narrationOfLine } from '../narration.js';
import { ANTIGRAVITY_TRANSCRIPT_PROBE } from '../rollout.js';

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'weave-agy-narr-'));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const write = (lines: unknown[]): string => {
  const path = join(dir, 'transcript.jsonl');
  writeFileSync(path, lines.map((l) => JSON.stringify(l)).join('\n'));
  return path;
};

const planner = (text: string, at?: string) => ({
  step_index: 1,
  source: 'MODEL',
  type: 'PLANNER_RESPONSE',
  status: 'DONE',
  ...(at ? { created_at: at } : {}),
  model: 'gemini-4-carbon-medium',
  content: text,
});

describe('conversationTextOfLine', () => {
  const conv = (o: unknown): string | null =>
    ANTIGRAVITY_TRANSCRIPT_PROBE.conversationTextOfLine!(JSON.stringify(o));

  it('USER_INPUT 剥信封、PLANNER_RESPONSE 取正文，GENERIC/ERROR 跳过', () => {
    expect(
      conv({ type: 'USER_INPUT', content: '<USER_REQUEST>\n你好\n</USER_REQUEST>' }),
    ).toBe('你好');
    expect(conv(planner('答复'))).toBe('答复');
    expect(conv({ type: 'GENERIC', content: '工具输出' })).toBeNull();
    expect(conv({ type: 'ERROR_MESSAGE', content: '错' })).toBeNull();
  });
});

describe('narrationOfLine', () => {
  it('PLANNER_RESPONSE 行出段', () => {
    expect(narrationOfLine(JSON.stringify(planner('ok', '2026-12-05T06:07:24Z')))).toEqual({
      at: '2026-12-05T06:07:24Z',
      text: 'ok',
    });
  });
  it('USER_INPUT / GENERIC / 坏 JSON / 空正文 → null', () => {
    expect(narrationOfLine(JSON.stringify({ type: 'USER_INPUT', content: 'hi' }))).toBeNull();
    expect(narrationOfLine(JSON.stringify({ type: 'GENERIC', content: 'err' }))).toBeNull();
    expect(narrationOfLine('not json')).toBeNull();
    expect(narrationOfLine(JSON.stringify(planner('   ')))).toBeNull();
  });
  it('created_at 缺席 → at null', () => {
    expect(narrationOfLine(JSON.stringify(planner('x')))).toEqual({ at: null, text: 'x' });
  });
});

describe('ANTIGRAVITY_NARRATION.sessionNarration', () => {
  it('多段按时间序全给', async () => {
    const path = write([
      planner('第一段', '2026-12-05T06:00:00Z'),
      { type: 'USER_INPUT', content: 'x' },
      planner('第二段', '2026-12-05T06:00:05Z'),
    ]);
    const segs = await ANTIGRAVITY_NARRATION.sessionNarration({ sessionId: 's', transcriptPath: path });
    expect(segs).toEqual([
      { at: '2026-12-05T06:00:00Z', text: '第一段' },
      { at: '2026-12-05T06:00:05Z', text: '第二段' },
    ]);
  });
  it('路径缺失 / 读不到 → null', async () => {
    expect(await ANTIGRAVITY_NARRATION.sessionNarration({ sessionId: 's', transcriptPath: null })).toBeNull();
    expect(
      await ANTIGRAVITY_NARRATION.sessionNarration({ sessionId: 's', transcriptPath: join(dir, 'nope.jsonl') }),
    ).toBeNull();
  });
  it('lineParser 与全量读共用同一文法', () => {
    const line = JSON.stringify(planner('ok'));
    expect(ANTIGRAVITY_NARRATION.lineParser?.(line)).toEqual(narrationOfLine(line));
  });
});
