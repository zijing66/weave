import { describe, expect, it } from 'vitest';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CLAUDE_WIDGETS, splitMcpToolName } from './widgets.js';

function tmpTranscript(lines: string[]): string {
  const dir = mkdtempSync(join(tmpdir(), 'claude-widgets-'));
  const file = join(dir, 'transcript.jsonl');
  writeFileSync(file, lines.join('\n'), 'utf8');
  return file;
}

function toolUseLine(name: string, id: string, input: unknown): string {
  return JSON.stringify({
    type: 'assistant',
    timestamp: '2026-12-08T10:00:00.000Z',
    message: { content: [{ type: 'tool_use', id, name, input }] },
  });
}

function toolResultLine(id: string, content: unknown, isError?: boolean, mcpMeta?: unknown): string {
  const part: Record<string, unknown> = { type: 'tool_result', tool_use_id: id, content };
  if (isError) part.is_error = true;
  return JSON.stringify({
    type: 'user',
    message: { content: [part] },
    ...(mcpMeta !== undefined ? { mcpMeta } : {}),
  });
}

describe('splitMcpToolName', () => {
  it('第一个 __ 处切分（对齐宿主 so()），tool 段可含 __', () => {
    expect(splitMcpToolName('mcp__figma__use_figma')).toEqual({ server: 'figma', tool: 'use_figma' });
    expect(splitMcpToolName('mcp__deep__server__tool')).toEqual({ server: 'deep', tool: 'server__tool' });
  });

  it('plugin 通道 server 名可含冒号', () => {
    expect(splitMcpToolName('mcp__plugin:figma:figma__use_figma')).toEqual({
      server: 'plugin:figma:figma',
      tool: 'use_figma',
    });
  });

  it('非 mcp 形 / 空段 → null', () => {
    expect(splitMcpToolName('Bash')).toBeNull();
    expect(splitMcpToolName('mcp__')).toBeNull();
    expect(splitMcpToolName('mcp____tool')).toBeNull();
    expect(splitMcpToolName('mcp__srv')).toBeNull();
  });
});

describe('CLAUDE_WIDGETS.sessionWidgets', () => {
  it('扫出 mcp__ 调用并按 tool_use_id 配对结果', async () => {
    const file = tmpTranscript([
      toolUseLine('mcp__figma__use_figma', 'tu_1', { nodeId: '1:2' }),
      toolUseLine('Bash', 'tu_2', { command: 'ls' }),
      toolResultLine('tu_1', { ok: true }),
      toolResultLine('tu_9', { orphan: true }),
      toolUseLine('mcp__figma__use_figma', 'tu_1', { nodeId: 'replayed' }),
    ]);
    const rows = await CLAUDE_WIDGETS.sessionWidgets({ sessionId: 's', transcriptPath: file });
    expect(rows).toHaveLength(1);
    expect(rows?.[0]).toMatchObject({
      callId: 'tu_1',
      toolKey: 'mcp__figma__use_figma',
      server: 'figma',
      tool: 'use_figma',
      status: 'ok',
      at: '2026-12-08T10:00:00.000Z',
    });
    expect(rows?.[0].widget).toBeNull();
    expect(rows?.[0].input).toEqual({ nodeId: '1:2' });
  });

  it('is_error → status error；结果内容过 capFields', async () => {
    const file = tmpTranscript([
      toolUseLine('mcp__srv__tool', 'tu_1', {}),
      toolResultLine('tu_1', { text: 'x'.repeat(5000) }, true),
    ]);
    const rows = await CLAUDE_WIDGETS.sessionWidgets({ sessionId: 's', transcriptPath: file });
    expect(rows?.[0].status).toBe('error');
    expect((rows?.[0].output as { text: string }).text.endsWith('…')).toBe(true);
  });

  it('只有结果行 mcpMeta._meta.ui.resourceUri 才标成已触发 App 渲染', async () => {
    const file = tmpTranscript([
      toolUseLine('mcp__vxdock__serial_status_read', 'tu_1', {}),
      toolResultLine('tu_1', { ok: true }, false, {
        _meta: { ui: { resourceUri: 'ui://vxspace/mcp-ui/serial-realtime' } },
        structuredContent: { ok: true },
      }),
      toolUseLine('mcp__vxdock__device_time_read', 'tu_2', {}),
      toolResultLine('tu_2', { ok: true }, false, { structuredContent: { ok: true } }),
    ]);
    const rows = await CLAUDE_WIDGETS.sessionWidgets({ sessionId: 's', transcriptPath: file });
    expect(rows?.find((r) => r.callId === 'tu_1')?.widget).toEqual({
      resourceUri: 'ui://vxspace/mcp-ui/serial-realtime',
      visibility: ['model', 'app'],
      displayMode: null,
    });
    expect(rows?.find((r) => r.callId === 'tu_2')?.widget).toBeNull();
  });

  it('无 mcp 调用 → 空数组；transcriptPath null → null', async () => {
    const file = tmpTranscript([toolUseLine('Bash', 'tu_1', {})]);
    expect(await CLAUDE_WIDGETS.sessionWidgets({ sessionId: 's', transcriptPath: file })).toEqual([]);
    expect(await CLAUDE_WIDGETS.sessionWidgets({ sessionId: 's', transcriptPath: null })).toBeNull();
  });
});
