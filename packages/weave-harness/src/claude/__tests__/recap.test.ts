import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CLAUDE_RECAP, recapOfLine } from '../recap.js';

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'weave-recap-'));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const recapEntry = (content: string, extra: Record<string, unknown> = {}) => ({
  type: 'system',
  subtype: 'away_summary',
  timestamp: '2026-12-22T07:19:01.716Z',
  uuid: 'recap-1',
  content,
  ...extra,
});

describe('CLAUDE_RECAP', () => {
  it('认 away_summary 并摘掉两种版本的关闭提示后缀', () => {
    expect(recapOfLine(JSON.stringify(recapEntry('round18 已完成。 (turn off recaps in /config)')))).toEqual({
      at: '2026-12-22T07:19:01.716Z',
      text: 'round18 已完成。',
      uuid: 'recap-1',
    });
    expect(recapOfLine(JSON.stringify(recapEntry('旧版本摘要 (disable recaps in /config)')))).toEqual({
      at: '2026-12-22T07:19:01.716Z',
      text: '旧版本摘要',
      uuid: 'recap-1',
    });
  });

  it('非 away_summary / 空正文 / 坏行 → null', () => {
    expect(recapOfLine(JSON.stringify({ type: 'system', subtype: 'local_command', content: 'x' }))).toBeNull();
    expect(recapOfLine(JSON.stringify(recapEntry('  (turn off recaps in /config)  ')))).toBeNull();
    expect(recapOfLine('not json')).toBeNull();
  });

  it('只取最近一条，追加新行后增量更新', async () => {
    const path = join(dir, 'sess.jsonl');
    writeFileSync(
      path,
      `${JSON.stringify(recapEntry('第一条 (turn off recaps in /config)', { uuid: 'r1' }))}\n${JSON.stringify(recapEntry('第二条 (turn off recaps in /config)', { uuid: 'r2' }))}\n`,
    );
    expect(await CLAUDE_RECAP.sessionRecap({ sessionId: 's', transcriptPath: path })).toEqual({
      at: '2026-12-22T07:19:01.716Z',
      text: '第二条',
      uuid: 'r2',
    });
    appendFileSync(path, `${JSON.stringify(recapEntry('第三条 (turn off recaps in /config)', { uuid: 'r3' }))}\n`);
    expect(await CLAUDE_RECAP.sessionRecap({ sessionId: 's', transcriptPath: path })).toEqual({
      at: '2026-12-22T07:19:01.716Z',
      text: '第三条',
      uuid: 'r3',
    });
  });

  it('无 away_summary / 缺文件 / 路径 null → null', async () => {
    const path = join(dir, 'none.jsonl');
    writeFileSync(path, `${JSON.stringify({ type: 'assistant', message: { content: [] } })}\n`);
    expect(await CLAUDE_RECAP.sessionRecap({ sessionId: 's', transcriptPath: path })).toBeNull();
    expect(await CLAUDE_RECAP.sessionRecap({ sessionId: 's', transcriptPath: null })).toBeNull();
    expect(await CLAUDE_RECAP.sessionRecap({ sessionId: 's', transcriptPath: join(dir, 'missing.jsonl') })).toBeNull();
  });
});
