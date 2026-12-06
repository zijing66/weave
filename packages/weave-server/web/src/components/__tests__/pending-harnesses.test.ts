import { describe, expect, it } from 'vitest';
import { pendingHarnessesOf } from '../InitHarnessDialog';

describe('pendingHarnessesOf', () => {
  const ORDER = ['claude', 'codex', 'antigravity'] as const;

  it('空 existing = 全量名单（首接项目）', () => {
    expect(pendingHarnessesOf(ORDER, [])).toEqual(['claude', 'codex', 'antigravity']);
  });

  it('部分接入 = 求差集且保持名单序', () => {
    expect(pendingHarnessesOf(ORDER, ['claude'])).toEqual(['codex', 'antigravity']);
    expect(pendingHarnessesOf(ORDER, ['codex', 'antigravity'])).toEqual(['claude']);
  });

  it('全接入 = 空数组（「无可补装」判据）', () => {
    expect(pendingHarnessesOf(ORDER, ['claude', 'codex', 'antigravity'])).toEqual([]);
  });
});
