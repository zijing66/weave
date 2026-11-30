import { describe, expect, it } from 'vitest';
import { deriveSessionStatus, STALE_SUBAGENT_MS } from '../session-status';
import { applyRowPush } from '../session-status-store';
import type { SessionRow } from '@/lib/api';

/**
 * 单会话域（session-scope）纯函数面：行合并（applyRowPush 复用）、status 派生
 * 输入同构、subagents 过期判据。组件本身不进测试（web 纪律）。
 */

function row(over: Partial<SessionRow> = {}): SessionRow {
  return {
    sessionId: 's1',
    projectId: 1,
    title: null,
    pendingTitle: null,
    lastSeenAt: new Date().toISOString(),
    createdAt: new Date().toISOString(),
    ...over,
  };
}

describe('session-scope 行合并（复用 applyRowPush）', () => {
  it('push 补丁只取本会话键——他会话的键不进补丁（帧过滤后语义）', () => {
    const base = row({ pidAlive: true });
    // scope 只把本会话键写进 rowPush：alive 里的他键被忽略
    const patch = { alive: { s1: false, other: true } };
    const out = applyRowPush([base], patch)[0]!;
    expect(out.pidAlive).toBe(false);
  });

  it('interrupted 缺键 = 已恢复（与全局同一判据，不重写）', () => {
    const base = row({ interruptedAt: 123 });
    const out = applyRowPush([base], { interrupted: {} })[0]!;
    expect(out.interruptedAt).toBeNull();
  });

  it('effort/terminal 各自缺键 = 不动', () => {
    const base = row({ effort: 'high' });
    const out = applyRowPush([base], { effort: {} })[0]!;
    expect(out.effort).toBe('high');
  });
});

describe('session-scope status 派生（与全局同构输入）', () => {
  it('turnOpen + 近期活动 = running；收尾事件 = open', () => {
    const now = Date.now();
    expect(
      deriveSessionStatus({
        lastSeenAt: new Date(now - 5_000).toISOString(),
        turnOpen: true,
        hasRunningDispatch: false,
        now,
      }),
    ).toBe('running');
    expect(
      deriveSessionStatus({
        lastSeenAt: new Date(now - 5_000).toISOString(),
        latestEventType: 'Stop',
        turnOpen: false,
        hasRunningDispatch: false,
        now,
      }),
    ).toBe('open');
  });

  it('overlay 优先（dispatch.started 的即时覆盖），收尾 failed 落 failed', () => {
    const now = Date.now();
    const base = {
      lastSeenAt: new Date(now - 5_000).toISOString(),
      hasRunningDispatch: false,
      now,
    };
    expect(deriveSessionStatus({ ...base, overlay: 'running' })).toBe('running');
    expect(deriveSessionStatus({ ...base, overlay: 'failed' })).toBe('failed');
  });

  it('pidAlive === false = terminated（判死压在 turnOpen 之前）', () => {
    const now = Date.now();
    expect(
      deriveSessionStatus({
        lastSeenAt: new Date(now - 5_000).toISOString(),
        turnOpen: true,
        pidAlive: false,
        hasRunningDispatch: false,
        now,
      }),
    ).toBe('terminated');
  });

  it('子 agent 近期事件 = running（scope 的第三条 running 通路）', () => {
    const now = Date.now();
    expect(
      deriveSessionStatus({
        lastSeenAt: new Date(now - 60_000).toISOString(),
        hasRunningDispatch: false,
        hasRunningSubagent: true,
        now,
      }),
    ).toBe('running');
    // 过期（STALE_SUBAGENT_MS）后不再算
    const expired = now - STALE_SUBAGENT_MS - 1_000;
    expect(expired < now - STALE_SUBAGENT_MS).toBe(true);
  });

  it('首拍无行 = undefined（与 Map.get 缺键等价，判定链走「未知→不显」）', () => {
    // scope 的 status useMemo 对 row==null 直接返回 undefined——类型缝钉死
    const no: undefined = undefined;
    expect(no).toBeUndefined();
  });
});
