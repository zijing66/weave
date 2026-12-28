import { describe, expect, it } from 'vitest';
import { withToolPreviews } from '../tool-previews.js';

describe('withToolPreviews', () => {
  it('按事件源 harness 解析工具事件为抽象 preview；非工具/坏载荷原样返回', () => {
    const skill = {
      source: 'claude',
      eventType: 'PostToolUse',
      payload: JSON.stringify({
        eventType: 'PostToolUse',
        toolName: 'Skill',
        toolInput: { skill: 'playwright-cli', args: '打开页面' },
        toolResponse: { success: true },
        raw: null,
      }),
    };
    const prompt = {
      source: 'claude',
      eventType: 'UserPromptSubmit',
      payload: JSON.stringify({ eventType: 'UserPromptSubmit', toolName: null, raw: { prompt: 'hi' } }),
    };
    const bad = { source: 'claude', eventType: 'PreToolUse', payload: 'not-json' };
    const [withPreview, without, broken] = withToolPreviews([skill, prompt, bad]);
    expect(withPreview.toolPreview).toMatchObject({
      name: 'Skill',
      summary: 'Skill playwright-cli 打开页面',
      primary: 'playwright-cli',
      secondary: '打开页面',
    });
    expect(without.toolPreview).toBeUndefined();
    expect(broken).toEqual(bad);
  });

  it('codex 走对应 harness 面（exec_command）', () => {
    const [row] = withToolPreviews([
      {
        source: 'codex',
        eventType: 'PreToolUse',
        payload: JSON.stringify({ toolName: 'exec_command', toolInput: { command: 'ls' } }),
      },
    ]);
    expect(row.toolPreview).toMatchObject({ name: 'exec_command', summary: 'exec_command ls' });
  });
});
