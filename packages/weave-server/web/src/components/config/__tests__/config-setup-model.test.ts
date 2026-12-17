import { describe, it, expect } from 'vitest';
import type { SetupStep } from '@/lib/api';
import { defaultSelected, stateLabel } from '../config-setup-model';

const step = (id: SetupStep['id'], state: SetupStep['state']): SetupStep =>
  ({ id, state }) as SetupStep;

describe('config-setup-model', () => {
  it('defaultSelected 前两步全 ok → 落通用配置；否则落最后一个完成里程碑', () => {
    expect(
      defaultSelected([step('install', 'ok'), step('authGateway', 'ok'), step('general', 'pending')]),
    ).toBe(2);
    expect(
      defaultSelected([step('install', 'ok'), step('authGateway', 'pending'), step('general', 'pending')]),
    ).toBe(0);
    expect(
      defaultSelected([step('install', 'pending'), step('authGateway', 'pending'), step('general', 'pending')]),
    ).toBe(0);
  });

  it('stateLabel 映射四态', () => {
    expect(stateLabel('ok')).toBe('cfg.setup.stateOk');
    expect(stateLabel('pending')).toBe('cfg.setup.statePending');
    expect(stateLabel('fail')).toBe('cfg.setup.stateFail');
    expect(stateLabel('unsupported')).toBe('cfg.setup.stateUnsupported');
  });
});
