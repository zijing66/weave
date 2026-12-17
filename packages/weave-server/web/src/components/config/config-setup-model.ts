import type { SetupStep } from '@/lib/api';
import type { MessageKey } from '@/i18n/dict';
import { CircleAlert, CircleCheck, CircleDashed, RefreshCw } from 'lucide-react';

export const STEP_LABEL: Record<SetupStep['id'], MessageKey> = {
  install: 'cfg.setup.stepInstall',
  authGateway: 'cfg.setup.stepAuthGateway',
  permissions: 'cfg.setup.stepPermissions',
  general: 'cfg.setup.stepGeneral',
};

export function stateIcon(state: SetupStep['state'], busy: boolean): typeof CircleCheck {
  if (busy) return RefreshCw;
  if (state === 'ok') return CircleCheck;
  if (state === 'pending') return CircleDashed;
  return CircleAlert;
}

export function stateColor(state: SetupStep['state'], busy: boolean): string {
  if (busy) return 'text-mac-accent animate-spin';
  if (state === 'ok') return 'text-emerald-400';
  if (state === 'pending') return 'text-neutral-500';
  if (state === 'fail') return 'text-red-400';
  return 'text-neutral-600';
}

export function stateLabel(state: SetupStep['state']): MessageKey {
  return state === 'ok'
    ? 'cfg.setup.stateOk'
    : state === 'pending'
      ? 'cfg.setup.statePending'
      : state === 'fail'
        ? 'cfg.setup.stateFail'
        : 'cfg.setup.stateUnsupported';
}

/**
 * 默认选中：前两步（里程碑）全 ok → 通用配置（管理落点）；否则最后一个完成的
 * 里程碑；一个都没完成 = 第一步。通用配置自身不算里程碑。
 */
export function defaultSelected(steps: SetupStep[]): number {
  let last = 0;
  let allOk = true;
  for (let i = 0; i < steps.length; i++) {
    const step = steps[i]!;
    if (step.id === 'general') continue;
    if (step.state === 'ok') last = i;
    else allOk = false;
  }
  return allOk ? steps.length - 1 : last;
}
