import { describe, it, expect } from 'vitest';
import { zh } from '@/i18n/dict';
import { makeT } from '@/i18n/t';
import { mergeMessageSignal, messageSignalOf, messageSignalTooltip } from '../SessionList';

const t = makeT(zh, zh);

const base = { failedDeliveries: 0, inflight: 0, draftUnsent: false };

/**
 * 消息信号（会话卡消息徽标 / 项目卡汇总 / 项目卡 tooltip 共用一份判据）：
 * 一次只亮一档，优先级 failed > inflight > draft；failed 档把最新回合报错并入
 * 计数，纯回合报错（无投递失败）文案用 turnFailed，与投递失败区分。
 */

describe('messageSignalOf（单会话信号）', () => {
  it('无信号 = null', () => {
    expect(messageSignalOf(base)).toBeNull();
  });

  it('优先级 failed > inflight > draft', () => {
    expect(
      messageSignalOf({ ...base, failedDeliveries: 1, inflight: 2, draftUnsent: true })?.kind,
    ).toBe('failed');
    expect(messageSignalOf({ ...base, inflight: 2, draftUnsent: true })?.kind).toBe('inflight');
    expect(messageSignalOf({ ...base, draftUnsent: true })?.kind).toBe('draft');
  });

  it('最新回合报错并入 failed 计数；纯回合报错标 turnFailed', () => {
    expect(messageSignalOf({ ...base, lastTurnFailed: true })).toEqual({
      kind: 'failed',
      n: 1,
      turnFailed: true,
    });
    expect(messageSignalOf({ ...base, failedDeliveries: 2, lastTurnFailed: true })).toEqual({
      kind: 'failed',
      n: 3,
      turnFailed: false,
    });
    expect(messageSignalOf({ ...base, failedDeliveries: 2 })).toEqual({
      kind: 'failed',
      n: 2,
      turnFailed: false,
    });
  });
});

describe('mergeMessageSignal（项目卡汇总）', () => {
  const failed = (n: number, turnFailed: boolean) => ({ kind: 'failed' as const, n, turnFailed });
  const inflight = (n: number) => ({ kind: 'inflight' as const, n, turnFailed: false });
  const draft = { kind: 'draft' as const, n: 1, turnFailed: false };

  it('高档不顶低档，同档累加（draft 恒 1）', () => {
    expect(mergeMessageSignal(draft, inflight(2))).toEqual(inflight(2));
    expect(mergeMessageSignal(inflight(2), failed(1, true))).toEqual(failed(1, true));
    expect(mergeMessageSignal(failed(1, true), inflight(2))).toEqual(failed(1, true));
    expect(mergeMessageSignal(inflight(2), inflight(3))).toEqual(inflight(5));
    expect(mergeMessageSignal(draft, draft)).toEqual(draft);
  });

  it('turnFailed 取交集：全是回合报错才用回合报错文案', () => {
    expect(mergeMessageSignal(failed(1, true), failed(2, true))).toEqual(failed(3, true));
    expect(mergeMessageSignal(failed(1, true), failed(2, false))).toEqual(failed(3, false));
  });
});

describe('messageSignalTooltip（文案与会话卡一致）', () => {
  it('纯回合报错 → turnFailed；投递失败 → messageFailed(n)', () => {
    expect(messageSignalTooltip(t, { kind: 'failed', n: 1, turnFailed: true })).toBe(
      zh['tasks.turnFailed'],
    );
    expect(messageSignalTooltip(t, { kind: 'failed', n: 2, turnFailed: false })).toBe(
      t('tasks.messageFailed', { n: 2 }),
    );
  });

  it('inflight / draft', () => {
    expect(messageSignalTooltip(t, { kind: 'inflight', n: 2, turnFailed: false })).toBe(
      t('tasks.messageInflight', { n: 2 }),
    );
    expect(messageSignalTooltip(t, { kind: 'draft', n: 1, turnFailed: false })).toBe(
      zh['tasks.draftUnsent'],
    );
  });
});
