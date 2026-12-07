import { describe, expect, it } from 'vitest';
import { captureGroupsPresent, captureHookGroup, groupIsWeave, sweepWeaveHookEvents } from '../capture.js';

/**
 * agy hooks.json 判据：写入形（captureHookGroup 的 `{type,command,timeout}` 裸条目）
 * 与识别形（groupIsWeave）必须同层——错层时 installed 恒 false、清扫恒删光。
 */

const script = 'D:/Users/zj/.gemini/antigravity-cli/helpers/hook-handler.cjs';

describe('agy capture 判据与写入同层', () => {
  it('captureHookGroup 的条目被 groupIsWeave 认出', () => {
    const [entry] = captureHookGroup(script);
    expect(groupIsWeave(entry)).toBe(true);
  });

  it('用户条目（命令不含 handler 路径）不认', () => {
    expect(groupIsWeave({ type: 'command', command: 'node elsewhere.cjs', timeout: 10 })).toBe(false);
  });

  it('captureGroupsPresent 认 nested 形 hooks.<Event>=[条目]', () => {
    expect(captureGroupsPresent({ hooks: { SessionStart: captureHookGroup(script) } })).toBe(true);
    expect(captureGroupsPresent({ hooks: { SessionStart: [{ type: 'command', command: 'x' }] } })).toBe(false);
    expect(captureGroupsPresent({})).toBe(false);
  });

  it('sweep 只清 weave 条目、用户条目保留', () => {
    const hooks = {
      SessionStart: [...captureHookGroup(script), { type: 'command', command: 'user-own.cjs' }],
      PreInvocation: captureHookGroup(script),
    };
    const swept = sweepWeaveHookEvents(hooks);
    expect(swept['SessionStart']).toEqual([{ type: 'command', command: 'user-own.cjs' }]);
    expect(swept['PreInvocation']).toBeUndefined();
  });
});
