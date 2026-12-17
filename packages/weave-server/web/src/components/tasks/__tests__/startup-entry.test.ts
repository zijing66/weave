import { describe, expect, it } from 'vitest';
import { startupEntriesOf, type StartupInstance } from '../startup-entry';
import { countSessionsByHarness } from '../session-status';
import { remainingLabel, remainingMsOf } from '../SessionList';
import { zh } from '@/i18n/dict';
import { makeT } from '@/i18n/t';
import type { SessionRow } from '@/lib/api';

const t = makeT(zh, zh);

const inst = (id: string, over: Partial<StartupInstance> = {}): StartupInstance => ({
  id,
  projectId: 1,
  harness: 'claude',
  status: 'running',
  harnessSessionId: null,
  createdAt: '2026-12-08T00:00:00.000Z',
  ...over,
});

const row = (sessionId: string, over: Partial<SessionRow> = {}): SessionRow => ({
  sessionId,
  projectId: 1,
  title: null,
  pendingTitle: null,
  createdAt: '2026-12-08T00:00:00.000Z',
  lastSeenAt: '2026-12-08T00:00:00.000Z',
  ...over,
});

describe('startupEntriesOf — 启动实例派生仅渲染条目（会话列表只放真实会话）', () => {
  it('未绑活实例派生启动条目：sessionId = instanceId、placeholder 标记、harness 随行', () => {
    const out = startupEntriesOf([inst('wvi-1')], []);
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({
      sessionId: 'wvi-1',
      projectId: 1,
      harness: 'claude',
      webInstanceId: 'wvi-1',
      placeholder: true,
      pidAlive: true,
    });
  });

  it('显示名由调用方给（条目没有会话身份，不拿实例 id 片段冒充会话名）；不给 = 无标题', () => {
    expect(startupEntriesOf([inst('wvi-1')], [], '新会话')[0]!.title).toBe('新会话');
    expect(startupEntriesOf([inst('wvi-1')], [])[0]!.title).toBeNull();
  });

  it('已绑实例（harnessSessionId 非空）不派生——会话由真行承担', () => {
    expect(startupEntriesOf([inst('wvi-1', { harnessSessionId: 'sess-a' })], [])).toEqual([]);
  });

  it('同 instanceId 的真行已在账上（webInstanceId 精确相等）→ 剔除，防绑定落定一拍的双显', () => {
    const sessions = [row('sess-a', { webInstanceId: 'wvi-1' })];
    expect(startupEntriesOf([inst('wvi-1')], sessions)).toEqual([]);
    // 锚不匹配（别的实例）不剔除
    expect(startupEntriesOf([inst('wvi-2')], sessions)).toHaveLength(1);
  });

  it('多实例各派各的；无实例 = 空表', () => {
    const out = startupEntriesOf([inst('wvi-1'), inst('wvi-2', { harness: 'codex', projectId: 2 })], []);
    expect(out.map((r) => r.sessionId)).toEqual(['wvi-1', 'wvi-2']);
    expect(out[1].harness).toBe('codex');
    expect(startupEntriesOf([], [row('sess-a')])).toEqual([]);
  });

  it('给了 harness 集合 = 只出集合内的（卡片要等首条消息的 harness 才以条目进列表）', () => {
    const instances = [inst('wvi-1'), inst('wvi-2', { harness: 'antigravity' })];
    expect(startupEntriesOf(instances, [], '新会话', new Set(['antigravity'])).map((r) => r.sessionId)).toEqual([
      'wvi-2',
    ]);
  });

  it('保留期与没发过消息的会话同一档：到期的实例不再出条目，未到期的带上自动移除时刻', () => {
    const deadline = '2026-12-08T01:00:00.000Z';
    const out = startupEntriesOf(
      [
        inst('wvi-1', { autoDeleteAt: deadline }),
        inst('wvi-2', { autoDeleteAt: deadline, autoDeleteExpired: true }),
      ],
      [],
    );
    expect(out.map((r) => r.sessionId)).toEqual(['wvi-1']);
    expect(out[0]!.autoDeleteAt).toBe(deadline);
  });

  it('倒计时与其余会话卡同一口径：期限从卡片显示的时刻起算，首帧是 1 小时', () => {
    const out = startupEntriesOf(
      [inst('wvi-1', { autoDeleteAt: '2026-12-08T01:00:00.000Z' })],
      [],
    );
    expect(out[0]!.lastSeenAt).toBe('2026-12-08T00:00:00.000Z');
    expect(remainingLabel(t, remainingMsOf(out[0]!, Date.parse('2026-12-08T00:00:00.000Z')))).toBe(
      '1 小时后自动移除',
    );
  });

  it('列表与项目行计数读同一份条目：条目按 harness 计入「已打开」', () => {
    const real = [row('sess-a', { harness: 'claude' })];
    const entries = startupEntriesOf(
      [inst('wvi-1', { harness: 'antigravity' })],
      real,
      '新会话',
      new Set(['antigravity']),
    );
    expect(countSessionsByHarness([...real, ...entries], new Map(), ['claude', 'antigravity'])).toEqual([
      { harness: 'claude', running: 0, open: 1 },
      { harness: 'antigravity', running: 0, open: 1 },
    ]);
  });
});
