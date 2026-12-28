import { describe, expect, it } from 'vitest';
import { CODEX_TOOL_PREVIEW } from '../tool-preview.js';

describe('CODEX_TOOL_PREVIEW', () => {
  it('exec_command 展示命令/cwd/exit_code，playwright-cli 触发预览', () => {
    expect(
      CODEX_TOOL_PREVIEW.toolPreviewOf({
        eventType: 'PostToolUse',
        toolName: 'exec_command',
        toolInput: { command: 'playwright-cli open http://x', cwd: '/repo' },
        toolResponse: { exit_code: 0, status: 'completed' },
        raw: null,
      }),
    ).toMatchObject({
      name: 'exec_command',
      summary: 'exec_command playwright-cli open http://x',
      body: 'playwright-cli open http://x',
      fields: [
        { label: 'cwd', value: '/repo' },
        { label: 'exit_code', value: '0' },
        { label: 'status', value: 'completed' },
      ],
      opensPreview: true,
    });
  });

  it('apply_patch 展示路径；MCP 工具降级到通用字段', () => {
    expect(
      CODEX_TOOL_PREVIEW.toolPreviewOf({
        eventType: 'PostToolUse',
        toolName: 'apply_patch',
        toolInput: { paths: ['a.ts', 'b.ts'] },
        toolResponse: { success: true },
        raw: null,
      }),
    ).toMatchObject({ summary: 'apply_patch a.ts, b.ts', primary: 'a.ts, b.ts' });
    expect(
      CODEX_TOOL_PREVIEW.toolPreviewOf({
        eventType: 'PostToolUse',
        toolName: 'mcp__playwright__browser_click',
        toolInput: { selector: '#go' },
        toolResponse: { ok: true },
        raw: null,
      }),
    ).toMatchObject({ name: 'mcp__playwright__browser_click', opensPreview: true });
  });
});
