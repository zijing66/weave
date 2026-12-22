import { describe, expect, it } from 'vitest';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CODEX_WIDGETS } from './widgets.js';

function tmpRollout(lines: string[]): string {
  const dir = mkdtempSync(join(tmpdir(), 'codex-widgets-'));
  const file = join(dir, 'rollout.jsonl');
  writeFileSync(file, lines.join('\n'), 'utf8');
  return file;
}

function mcpItemLine(item: Record<string, unknown>): string {
  return JSON.stringify({
    timestamp: '2026-12-08T10:00:00.000Z',
    type: 'event_msg',
    payload: { type: 'item_completed', item },
  });
}

const baseItem = {
  type: 'McpToolCall',
  id: 'chatcmpl-tool-1',
  server: 'figma',
  tool: 'use_figma',
  arguments: { nodeId: '1:2' },
  status: 'completed',
};

describe('CODEX_WIDGETS.sessionWidgets', () => {
  it('扫出 McpToolCall item，camelCase mcpAppUi 进 widget 声明', async () => {
    const file = tmpRollout([
      mcpItemLine({
        ...baseItem,
        mcpAppUi: { resourceUri: 'ui://figma/panel.html', preferredModelDisplayMode: 'Inline' },
      }),
    ]);
    const rows = await CODEX_WIDGETS.sessionWidgets({ sessionId: 's', transcriptPath: file });
    expect(rows).toHaveLength(1);
    expect(rows?.[0]).toMatchObject({
      callId: 'chatcmpl-tool-1',
      toolKey: 'figma/use_figma',
      server: 'figma',
      tool: 'use_figma',
      status: 'ok',
      at: '2026-12-08T10:00:00.000Z',
    });
    expect(rows?.[0].widget).toEqual({
      resourceUri: 'ui://figma/panel.html',
      visibility: ['model', 'app'],
      displayMode: 'inline',
    });
  });

  it('preferredModelDisplayMode 大小写不敏感；Fullscreen → fullscreen', async () => {
    const file = tmpRollout([
      mcpItemLine({
        ...baseItem,
        mcpAppUi: { resourceUri: 'ui://figma/panel.html', preferredModelDisplayMode: 'Fullscreen' },
      }),
    ]);
    const rows = await CODEX_WIDGETS.sessionWidgets({ sessionId: 's', transcriptPath: file });
    expect(rows?.[0].widget?.displayMode).toBe('fullscreen');
  });

  it('旧形 mcpAppResourceUri 兜底（displayMode null）', async () => {
    const file = tmpRollout([mcpItemLine({ ...baseItem, mcpAppResourceUri: 'ui://figma/old.html' })]);
    const rows = await CODEX_WIDGETS.sessionWidgets({ sessionId: 's', transcriptPath: file });
    expect(rows?.[0].widget).toEqual({
      resourceUri: 'ui://figma/old.html',
      visibility: ['model', 'app'],
      displayMode: null,
    });
  });

  it('未带 mcpAppUi 的调用也扫出（widget null，表示未触发 App 渲染）', async () => {
    const file = tmpRollout([mcpItemLine(baseItem)]);
    const rows = await CODEX_WIDGETS.sessionWidgets({ sessionId: 's', transcriptPath: file });
    expect(rows?.[0].widget).toBeNull();
  });

  it('非 McpToolCall 的 item_completed 不采；legacy rollout → 空数组', async () => {
    const file = tmpRollout([
      mcpItemLine({ type: 'CommandExecution', id: 'c1', command: 'ls' }),
      JSON.stringify({ type: 'event_msg', payload: { type: 'task_complete' } }),
    ]);
    expect(await CODEX_WIDGETS.sessionWidgets({ sessionId: 's', transcriptPath: file })).toEqual([]);
  });

  it('transcriptPath null → null', async () => {
    expect(await CODEX_WIDGETS.sessionWidgets({ sessionId: 's', transcriptPath: null })).toBeNull();
  });
});
