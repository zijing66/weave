import { describe, expect, it } from 'vitest';
import { displacedWebInstances, duplicateInstanceVerdict } from '../session-open.js';

describe('open-terminal 防双开判据（pid 时间序挤掉）', () => {
  it('没有活实例 = 放行', () => {
    expect(duplicateInstanceVerdict([], [])).toEqual({ ok: true, displacedIds: [] });
  });

  it('pid 账空但有活 web 实例（codex：liveness 无 instances 探测）= 照样挤掉放行', () => {
    expect(duplicateInstanceVerdict([], ['wvi-abc'])).toEqual({
      ok: true,
      displacedIds: ['wvi-abc'],
    });
    expect(duplicateInstanceVerdict([], ['wvi-abc', 'wvi-def'])).toEqual({
      ok: true,
      displacedIds: ['wvi-abc', 'wvi-def'],
    });
  });

  it('旧实例里有 web PTY（daemon 可杀）= 挤掉全部 web 实例放行（新挤旧）', () => {
    expect(duplicateInstanceVerdict([4242], ['wvi-abc'])).toEqual({
      ok: true,
      displacedIds: ['wvi-abc'],
    });
    expect(duplicateInstanceVerdict([4242, 5151], ['wvi-abc', 'wvi-def'])).toEqual({
      ok: true,
      displacedIds: ['wvi-abc', 'wvi-def'],
    });
  });

  it('旧实例全在外部终端（daemon 杀不了）= 409，错误里带 pid 让人找得到', () => {
    const one = duplicateInstanceVerdict([4242], []);
    expect(one).toMatchObject({ ok: false, status: 409 });
    expect(one.ok === false && one.error).toContain('4242');

    const two = duplicateInstanceVerdict([4242, 5151], []);
    expect(two.ok === false && two.error).toContain('4242');
    expect(two.ok === false && two.error).toContain('5151');
  });
});

describe('外部终端抢进来 → web 实例让位', () => {
  it('web 实例 + 一个更新的陌生 pid = 外部在后 → 让位', () => {
    expect(displacedWebInstances([4242, 5151], [{ id: 'wvi-abc' }], [4242])).toEqual(['wvi-abc']);
  });

  it('只有 web 实例自己的 pid（单开）= 不动', () => {
    expect(displacedWebInstances([4242], [{ id: 'wvi-abc' }], [4242])).toEqual([]);
  });

  it('认不出自己的 pid（hook env 还没上报）= 不动，绝不误杀', () => {
    expect(displacedWebInstances([4242, 5151], [{ id: 'wvi-abc' }])).toEqual([]);
    expect(displacedWebInstances([4242, 5151], [{ id: 'wvi-abc' }], [])).toEqual([]);
  });

  it('实例 osPid 与注册表 pid 不同源（真实形态）：osPid 当不了「自己」的凭据', () => {
    // osPid 是 PTY 子进程、注册表记的是 claude 进程——两者永远不等，
    // 只认 ownPids；认不出就绝不下手（否则会把活着的自己当外部杀掉）。
    expect(displacedWebInstances([4242, 5151], [{ id: 'wvi-abc', osPid: 999 }])).toEqual([]);
  });

  it('没有 web 实例（全在外部终端）= 无事可做', () => {
    expect(displacedWebInstances([4242, 5151], [], [4242])).toEqual([]);
  });

  it('最新的是 web 自己（外部更老、杀不了）= 不动，留双开告警', () => {
    expect(displacedWebInstances([5151, 4242], [{ id: 'wvi-abc' }], [4242])).toEqual([]);
  });

  it('多个 web 实例都让位（同一会话双 web + 外部）', () => {
    expect(
      displacedWebInstances(
        [1, 2, 3],
        [{ id: 'wvi-a' }, { id: 'wvi-b' }],
        [1, 2],
      ),
    ).toEqual(['wvi-a', 'wvi-b']);
  });
});
