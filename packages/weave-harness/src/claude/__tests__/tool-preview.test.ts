import { describe, expect, it } from 'vitest';
import { CLAUDE_TOOL_PREVIEW } from '../tool-preview.js';
import type { ToolPreviewInput } from '../../driver/tool-preview.js';

const preview = (partial: Partial<ToolPreviewInput> & { toolName: string }) =>
  CLAUDE_TOOL_PREVIEW.toolPreviewOf({
    eventType: 'PreToolUse',
    toolInput: null,
    toolResponse: null,
    raw: null,
    ...partial,
  });

describe('CLAUDE_TOOL_PREVIEW — 按工具类型抽取抽象展示模型', () => {
  it('Skill 展示 skill 与 args', () => {
    expect(
      preview({
        toolName: 'Skill',
        toolInput: { skill: 'playwright-cli', args: '打开页面截图' },
      }),
    ).toMatchObject({
      name: 'Skill',
      summary: 'Skill playwright-cli 打开页面截图',
      primary: 'playwright-cli',
      secondary: '打开页面截图',
      opensPreview: true,
    });
    const post = preview({
      eventType: 'PostToolUse',
      toolName: 'Skill',
      toolInput: { skill: 'weave-harness-onboarding' },
      toolResponse: { success: true, commandName: 'weave-harness-onboarding' },
    });
    expect(post).toMatchObject({
      summary: 'Skill weave-harness-onboarding',
      primary: 'weave-harness-onboarding',
    });
  });

  it('WebSearch / Grep / Glob / AskUserQuestion 按类型取关键参数', () => {
    expect(preview({ toolName: 'WebSearch', toolInput: { query: 'foo bar' } })).toMatchObject({
      summary: 'WebSearch foo bar',
      primary: 'foo bar',
    });
    expect(
      preview({ toolName: 'Grep', toolInput: { pattern: 'foo', path: 'src', output_mode: 'content' } }),
    ).toMatchObject({
      summary: 'Grep foo',
      primary: 'foo',
      fields: [
        { label: 'path', value: 'src' },
        { label: 'output_mode', value: 'content' },
      ],
    });
    expect(
      preview({
        toolName: 'AskUserQuestion',
        toolInput: {
          questions: [{ header: '确认操作', question: '继续吗？', options: [{ label: '是' }, { label: '否' }] }],
        },
      }),
    ).toMatchObject({
      summary: 'AskUserQuestion 确认操作',
      primary: '确认操作',
      secondary: '继续吗？',
      fields: [{ label: 'options', value: '是 / 否' }],
    });
  });

  it('MCP / 未知工具降级到标量参数', () => {
    expect(
      preview({
        toolName: 'mcp__weave-sessions__open_terminal',
        toolInput: { sessionId: 's-1', wait: true },
      }),
    ).toMatchObject({
      summary: 'mcp__weave-sessions__open_terminal s-1',
      primary: 's-1',
      fields: [{ label: 'wait', value: 'true' }],
    });
  });

  it('Bash 的命令/说明/结果与 Read 的路径/行窗字段拆分', () => {
    expect(
      preview({
        eventType: 'PostToolUse',
        toolName: 'Bash',
        toolInput: { command: 'pnpm test', description: '跑测试' },
        toolResponse: { stdout: '870 passed\nline2' },
      }),
    ).toMatchObject({
      name: 'Bash',
      summary: 'Bash pnpm test',
      secondary: '跑测试',
      body: 'pnpm test',
      result: '870 passed\nline2',
    });
    expect(
      preview({
        toolName: 'Read',
        toolInput: { file_path: 'a.ts', offset: 10, limit: 20 },
      }),
    ).toMatchObject({
      summary: 'Read a.ts',
      primary: 'a.ts',
      fields: [
        { label: 'offset', value: '10' },
        { label: 'limit', value: '20' },
      ],
    });
  });

  it('Bash 只有真正的 playwright-cli 命令触发预览，路径里的 .playwright-cli 不触发', () => {
    expect(
      preview({
        toolName: 'Bash',
        toolInput: { command: 'ls -la "src/.playwright-cli" | grep x' },
      }).opensPreview,
    ).toBeUndefined();
    expect(
      preview({
        toolName: 'Bash',
        toolInput: { command: 'playwright-cli open http://x' },
      }).opensPreview,
    ).toBe(true);
    expect(
      preview({
        toolName: 'Bash',
        toolInput: { command: 'npx playwright-cli -s=abc open http://x' },
      }).opensPreview,
    ).toBe(true);
  });

  it('只读/检查命令与普通工具结果里提到 playwright-cli 不触发预览', () => {
    const negatives: Array<Partial<ToolPreviewInput> & { toolName: string }> = [
      { toolName: 'Bash', toolInput: { command: 'which playwright-cli 2>/dev/null' } },
      { toolName: 'Bash', toolInput: { command: 'ls -l /c/nvm4w/nodejs/playwright-cli 2>/dev/null' } },
      { toolName: 'Bash', toolInput: { command: 'grep -rn playwright-cli packages docs | head -20' } },
      {
        eventType: 'PostToolUse',
        toolName: 'Bash',
        toolInput: { command: 'git show HEAD -- docs/preview.md' },
        toolResponse: { stdout: 'playwright-cli open http://x\n' },
      },
      { toolName: 'Bash', toolInput: { command: 'playwright-cli --help' } },
      {
        eventType: 'PostToolUse',
        toolName: 'Bash',
        toolInput: { command: 'npx playwright-cli --help' },
        toolResponse: { stdout: 'playwright-cli - run playwright mcp commands from terminal\n' },
      },
      {
        eventType: 'PostToolUse',
        toolName: 'Read',
        toolInput: { file_path: 'preview.ts' },
        toolResponse: { content: 'playwright-cli open http://x --remote-debugging-port=9222' },
      },
    ];
    for (const input of negatives) {
      expect(preview(input).opensPreview, JSON.stringify(input.toolInput)).toBeUndefined();
    }
    for (const command of [
      'cd /repo && playwright-cli -s=abc open http://x',
      'FOO=1 npx -y playwright-cli open http://x',
      'timeout 30 playwright-cli attach',
    ]) {
      expect(preview({ toolName: 'Bash', toolInput: { command } }).opensPreview).toBe(true);
    }
  });

  it('Bash 输出里认出 playwright-cli 也触发预览（脚本封装调用）', () => {
    expect(
      preview({
        eventType: 'PostToolUse',
        toolName: 'Bash',
        toolInput: { command: 'node scripts/env-check.mjs' },
        toolResponse: { stdout: '[1/5] playwright-cli 版本: 0.1.23\n' },
      }).opensPreview,
    ).toBe(true);
    expect(
      preview({
        eventType: 'PostToolUse',
        toolName: 'Bash',
        toolInput: { command: 'node scripts/other.mjs' },
        toolResponse: { stdout: 'all good' },
      }).opensPreview,
    ).toBeUndefined();
  });

  it('Edit / Write 产出 diff 对；PostToolUseFailure 的 result 取错误文本', () => {
    expect(
      preview({
        toolName: 'Edit',
        toolInput: { file_path: 'a.ts', old_string: 'old', new_string: 'new' },
      }),
    ).toMatchObject({
      summary: 'Edit a.ts',
      primary: 'a.ts',
      diff: { before: 'old', after: 'new' },
    });
    expect(
      preview({
        eventType: 'PostToolUse',
        toolName: 'Write',
        toolInput: { file_path: 'b.ts', content: 'new' },
        toolResponse: { prepend: 'old' },
      }),
    ).toMatchObject({
      summary: 'Write b.ts',
      diff: { before: 'old', after: 'new' },
    });
    expect(
      preview({
        eventType: 'PostToolUseFailure',
        toolName: 'Read',
        toolInput: { file_path: 'x' },
        raw: { error: 'boom' },
      }),
    ).toMatchObject({
      summary: 'Read x',
      result: 'boom',
    });
  });
});
