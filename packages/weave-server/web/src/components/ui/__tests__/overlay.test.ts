import { describe, expect, it } from 'vitest';
import { createOverlayStack } from '../overlay';
import { dialogWidthStyle } from '../dialog';

describe('createOverlayStack（Esc 关闭栈）', () => {
  it('空栈不消费；后挂的先退', () => {
    const stack = createOverlayStack();
    const calls: string[] = [];
    expect(stack.escape()).toBe(false);

    stack.push(() => calls.push('a'));
    const popB = stack.push(() => calls.push('b'));
    expect(stack.escape()).toBe(true);
    expect(calls).toEqual(['b']);

    popB();
    expect(stack.escape()).toBe(true);
    expect(calls).toEqual(['b', 'a']);
  });

  it('卸载移除对应层；重复移除无副作用', () => {
    const stack = createOverlayStack();
    const calls: string[] = [];
    const popA = stack.push(() => calls.push('a'));
    stack.push(() => calls.push('b'));
    popA();
    popA();
    expect(stack.escape()).toBe(true);
    expect(calls).toEqual(['b']);
  });
});

describe('dialogWidthStyle', () => {
  it('数字补 px，字符串原样', () => {
    expect(dialogWidthStyle(380)).toEqual({ width: '380px' });
    expect(dialogWidthStyle('min(860px, 100%)')).toEqual({ width: 'min(860px, 100%)' });
  });
});
