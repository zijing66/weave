import type { Harness } from '@weavecode/core/harness';
import { cn } from '@/lib/utils';
import { STATUS_DOT, isSessionBusy, type SessionStatus } from './session-status';
import { HarnessIcon } from './HarnessIcon';

/**
 * 会话状态图标（唯一渲染点）：在干活（运行中/压缩中——压缩期间宿主不发事件，
 * 但会话确实在跑）= harness 跑马灯动效，打开/占位（启动中）/失败 = 同 harness
 * 静态形（失败态的表意走红框与消息图标，图标不换成状态点——2026-12-13 用户
 * 裁决），关闭/终止/中断/丢弃 = 状态点。会话行、项目行徽标、全局总览共用。
 */
export function SessionStatusIcon({
  status,
  harness,
}: {
  status: SessionStatus;
  harness?: Harness | null;
}) {
  if (
    status === 'open' ||
    status === 'placeholder' ||
    status === 'failed' ||
    isSessionBusy(status)
  ) {
    return <HarnessIcon harness={harness} running={isSessionBusy(status)} />;
  }
  return <span className={cn('h-2 w-2 shrink-0 rounded-full', STATUS_DOT[status])} />;
}
