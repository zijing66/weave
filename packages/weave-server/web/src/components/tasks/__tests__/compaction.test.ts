import { describe, it, expect } from 'vitest';
import { isCompactionEnd } from '@/lib/harness-catalog-core';

const CLAUDE_COMPACTION = { start: 'PreCompact', end: 'SessionStart', endSource: 'compact' };
const NO_COMPACTION = { start: null, end: null, endSource: null };

describe('isCompactionEnd（「这一笔是压缩」的判据）', () => {
  it('claude：SessionStart 且 raw.source=compact 才算（类型对、来源不对都不算）', () => {
    expect(isCompactionEnd(CLAUDE_COMPACTION, 'SessionStart', 'compact')).toBe(true);
    expect(isCompactionEnd(CLAUDE_COMPACTION, 'SessionStart', 'startup')).toBe(false);
    expect(isCompactionEnd(CLAUDE_COMPACTION, 'SessionStart', 'resume')).toBe(false);
    expect(isCompactionEnd(CLAUDE_COMPACTION, 'SessionStart', undefined)).toBe(false);
    expect(isCompactionEnd(CLAUDE_COMPACTION, 'UserPromptSubmit', 'compact')).toBe(false);
    // 压缩开始事件不是「那一笔」（实时态另有判据）
    expect(isCompactionEnd(CLAUDE_COMPACTION, 'PreCompact', 'compact')).toBe(false);
  });

  it('无压缩信号的 harness / 未知来源一律不认（表里全 null 即无压缩概念）', () => {
    expect(isCompactionEnd(NO_COMPACTION, 'SessionStart', 'compact')).toBe(false);
    expect(isCompactionEnd(null, 'SessionStart', 'compact')).toBe(false);
    expect(isCompactionEnd(undefined, 'SessionStart', 'compact')).toBe(false);
  });
});
