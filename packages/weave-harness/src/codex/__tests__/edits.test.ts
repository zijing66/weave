import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CODEX_EDITS } from '../edits.js';

/**
 * rollout 形状（2026-04-14 实样，codex 0.147 期）：`event_msg/item_completed` 的
 * `FileChange` 条目——`changes[path]` 按 `type` 分流：`add` 带全文 `content`、
 * `update` 带 `unified_diff`、`delete` 无文本。条目外层时刻在 rollout 行 `timestamp`。
 */

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'weave-codex-edits-'));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const write = (lines: unknown[]): string => {
  const path = join(dir, 'rollout.jsonl');
  writeFileSync(path, lines.map((l) => JSON.stringify(l)).join('\n'));
  return path;
};

const fileChange = (
  changes: Record<string, unknown>,
  id = 'call_1',
  ts?: string,
): Record<string, unknown> => ({
  type: 'event_msg',
  ...(ts ? { timestamp: ts } : {}),
  payload: { type: 'item_completed', item: { type: 'FileChange', id, changes, status: 'completed' } },
});

describe('CODEX_EDITS.sessionEdits', () => {
  it('add 条目：全文进 after、before 空串（新建也是一处改动）', async () => {
    const path = write([
      fileChange({ 'D:\\p\\AGENTS.md': { type: 'add', content: '# AGENTS\n\n正文' } }, 'call_a', '2026-04-14T10:18:31.305Z'),
    ]);
    const edits = await CODEX_EDITS.sessionEdits({ sessionId: 's', transcriptPath: path });
    expect(edits).toEqual([
      { path: 'D:\\p\\AGENTS.md', hunk: { before: '', after: '# AGENTS\n\n正文' }, at: '2026-04-14T10:18:31.305Z' },
    ]);
  });

  it('update 条目：unified_diff 拆成 before/after，上下文行两边都带、@@ 头剥掉', async () => {
    const diff = [
      '@@ -21,4 +21,4 @@',
      ' ## 4. Obsidian 配置现状',
      '-旧的一行',
      '-再旧一行',
      '+新的一行',
      '+再新一行',
      ' - 保持不动的一行',
      '',
    ].join('\n');
    const path = write([
      fileChange({ 'D:\\p\\a.md': { type: 'update', unified_diff: diff, move_path: null } }, 'call_b'),
    ]);
    const edits = await CODEX_EDITS.sessionEdits({ sessionId: 's', transcriptPath: path });
    expect(edits).toEqual([
      {
        path: 'D:\\p\\a.md',
        hunk: {
          before: '## 4. Obsidian 配置现状\n旧的一行\n再旧一行\n- 保持不动的一行',
          after: '## 4. Obsidian 配置现状\n新的一行\n再新一行\n- 保持不动的一行',
        },
        at: null,
      },
    ]);
  });

  it('delete 条目：空对不消失；同文件多条改动按时间序全带', async () => {
    const path = write([
      fileChange({ 'D:\\p\\gone.txt': { type: 'delete', move_path: null } }, 'call_c', '2026-04-14T10:20:00.000Z'),
      fileChange({ 'D:\\p\\a.md': { type: 'update', unified_diff: '+x' } }, 'call_d', '2026-04-14T10:21:00.000Z'),
    ]);
    const edits = await CODEX_EDITS.sessionEdits({ sessionId: 's', transcriptPath: path });
    expect(edits).toHaveLength(2);
    expect(edits![0]).toEqual({ path: 'D:\\p\\gone.txt', hunk: { before: '', after: '' }, at: '2026-04-14T10:20:00.000Z' });
    expect(edits![1]!.path).toBe('D:\\p\\a.md');
  });

  it('重放去重：同 id 的 FileChange 条目只算一次', async () => {
    const fc = fileChange({ 'D:\\p\\a.md': { type: 'add', content: 'x' } }, 'call_dup', '2026-04-14T10:00:00.000Z');
    const path = write([fc, fc]);
    const edits = await CODEX_EDITS.sessionEdits({ sessionId: 's', transcriptPath: path });
    expect(edits).toHaveLength(1);
  });

  it('非 event_msg / 非 item_completed / 非 FileChange 的行不认；transcriptPath null → null', async () => {
    const path = write([
      { type: 'response_item', payload: { type: 'message', role: 'assistant', content: [] } },
      fileChange({}, 'call_e'),
    ]);
    const edits = await CODEX_EDITS.sessionEdits({ sessionId: 's', transcriptPath: path });
    expect(edits).toEqual([]);
    expect(await CODEX_EDITS.sessionEdits({ sessionId: 's', transcriptPath: null })).toBeNull();
  });

  it('半路断行（截断 JSON）：坏行自弃，前面完好的条目照常交付', async () => {
    const fc = fileChange({ 'D:\\p\\a.md': { type: 'add', content: 'x' } }, 'call_ok');
    const path = join(dir, 'rollout-broken.jsonl');
    writeFileSync(path, `${JSON.stringify(fc)}\n{"type":"eve`);
    const edits = await CODEX_EDITS.sessionEdits({ sessionId: 's', transcriptPath: path });
    expect(edits).toHaveLength(1);
    expect(edits![0]!.path).toBe('D:\\p\\a.md');
  });
});
