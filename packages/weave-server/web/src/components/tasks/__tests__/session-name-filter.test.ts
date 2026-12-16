import { describe, it, expect } from 'vitest';
import type { SessionRow } from '@/lib/api';
import { filterSessionsByName } from '../SessionList';

const row = (over: Partial<SessionRow>): SessionRow => ({
  sessionId: 'abcdef123456',
  projectId: 1,
  title: null,
  pendingTitle: null,
  lastSeenAt: '2026-10-15T00:00:00.000Z',
  createdAt: '2026-10-15T00:00:00.000Z',
  ...over,
});

/**
 * 会话名称过滤口径：按列表显示名（title，缺省 sessionId 前 8 位）大小写不敏感
 * 子串匹配；查询先 trim，空查询原样返回全部。
 */

describe('filterSessionsByName（名称过滤）', () => {
  it('按标题大小写不敏感子串匹配', () => {
    const list = [
      row({ sessionId: 'a1', title: 'Fix Login bug' }),
      row({ sessionId: 'a2', title: 'Refactor API' }),
      row({ sessionId: 'a3', title: '登录页样式' }),
    ];
    expect(filterSessionsByName(list, 'login').map((s) => s.sessionId)).toEqual(['a1']);
    expect(filterSessionsByName(list, '登录').map((s) => s.sessionId)).toEqual(['a3']);
  });

  it('无标题时按 sessionId 前 8 位匹配（与列表显示名同口径）', () => {
    const list = [row({ sessionId: 'deadbeef-0000' }), row({ sessionId: 'cafebabe-1111' })];
    expect(filterSessionsByName(list, 'DEAD').map((s) => s.sessionId)).toEqual(['deadbeef-0000']);
    expect(filterSessionsByName(list, 'beef-')).toEqual([]);
  });

  it('查询首尾空白忽略；纯空白视为空查询，原样返回全部', () => {
    const list = [row({ sessionId: 'a1', title: 'alpha' }), row({ sessionId: 'a2', title: 'beta' })];
    expect(filterSessionsByName(list, '  alpha  ').map((s) => s.sessionId)).toEqual(['a1']);
    expect(filterSessionsByName(list, '   ').map((s) => s.sessionId)).toEqual(['a1', 'a2']);
    expect(filterSessionsByName(list, '').map((s) => s.sessionId)).toEqual(['a1', 'a2']);
  });

  it('无匹配返回空数组；不改动入参数组', () => {
    const list = [row({ sessionId: 'a1', title: 'alpha' })];
    expect(filterSessionsByName(list, 'zzz')).toEqual([]);
    expect(filterSessionsByName(list, '')).not.toBe(list);
    expect(list).toHaveLength(1);
  });
});
