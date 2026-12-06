import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  LoginThrottle,
  LOGIN_THROTTLE_BASE_MS,
  LOGIN_THROTTLE_MAX_MS,
  LOGIN_THROTTLE_WINDOW_MS,
} from '../login-throttle.js';

/** 登录失败节流：指数退避 + 成功清零 + 滑动窗遗忘 + 容量护栏。 */

afterEach(() => {
  vi.useRealTimers();
});

describe('LoginThrottle', () => {
  it('无失败记录 → penalty 0；首败 300ms 起步', () => {
    const t = new LoginThrottle();
    expect(t.penaltyMs('a')).toBe(0);
    t.record('a', false);
    expect(t.penaltyMs('a')).toBe(LOGIN_THROTTLE_BASE_MS);
  });

  it('指数退避：每次失败翻倍，封顶 60s', () => {
    const t = new LoginThrottle();
    for (let i = 1; i <= 10; i++) t.record('a', false);
    expect(t.penaltyMs('a')).toBe(LOGIN_THROTTLE_MAX_MS);
    const t2 = new LoginThrottle();
    t2.record('b', false);
    t2.record('b', false);
    expect(t2.penaltyMs('b')).toBe(LOGIN_THROTTLE_BASE_MS * 2);
  });

  it('成功清零', () => {
    const t = new LoginThrottle();
    t.record('a', false);
    t.record('a', true);
    expect(t.penaltyMs('a')).toBe(0);
  });

  it('滑动窗过期遗忘：窗内无失败后 penalty 归 0', () => {
    vi.useFakeTimers();
    const t = new LoginThrottle();
    t.record('a', false);
    vi.advanceTimersByTime(LOGIN_THROTTLE_WINDOW_MS + 1000);
    expect(t.penaltyMs('a')).toBe(0);
  });

  it('窗内的旧失败不遗忘（退避持续生效）', () => {
    vi.useFakeTimers();
    const t = new LoginThrottle();
    t.record('a', false);
    vi.advanceTimersByTime(LOGIN_THROTTLE_WINDOW_MS - 1000);
    expect(t.penaltyMs('a')).toBe(LOGIN_THROTTLE_BASE_MS);
  });

  it('容量护栏：超限后仍能记新 key（清最老）', () => {
    const t = new LoginThrottle();
    for (let i = 0; i < 1000; i++) t.record(`k${i}`, false);
    t.record('fresh', false);
    expect(t.penaltyMs('fresh')).toBe(LOGIN_THROTTLE_BASE_MS);
  });

  it('key 互不牵连', () => {
    const t = new LoginThrottle();
    for (let i = 0; i < 5; i++) t.record('a', false);
    expect(t.penaltyMs('b')).toBe(0);
  });
});
