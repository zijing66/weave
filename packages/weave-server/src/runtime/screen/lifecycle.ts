/**
 * 桌面采集 sidecar 的生命周期事件（供后续逻辑订阅：诊断、指标、自动重连策略等）。
 * 与 Runtime Host 的 onEvent/onStatus 同思路：采集器只发事实，订阅方各自裁决。
 */

export interface ScreenLifecycleWindow {
  id?: number;
  pid?: number;
  title?: string;
}

export type ScreenLifecycleEvent =
  | { type: 'spawn'; instanceId: string; pid?: number }
  | { type: 'adopt'; instanceId: string; pid?: number }
  | { type: 'ready'; instanceId: string; adopted: boolean }
  | { type: 'selected'; instanceId: string; window?: ScreenLifecycleWindow }
  | { type: 'window-gone'; instanceId: string }
  | { type: 'disconnected'; instanceId: string }
  | { type: 'reconnecting'; instanceId: string; attempt: number }
  | { type: 'reconnected'; instanceId: string }
  | { type: 'stalled'; instanceId: string; detail?: string }
  | { type: 'failed'; instanceId: string; detail?: string }
  | { type: 'exit'; instanceId: string }
  | { type: 'destroyed'; instanceId: string };

export type ScreenLifecycleListener = (event: ScreenLifecycleEvent) => void;

const listeners = new Set<ScreenLifecycleListener>();

export function subscribeScreenLifecycle(listener: ScreenLifecycleListener): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function emitScreenLifecycle(event: ScreenLifecycleEvent): void {
  for (const listener of listeners) {
    try {
      listener(event);
    } catch {
      // 订阅方异常不影响采集
    }
  }
}

/** 目标当前能否正常出画面（发现探测或采集状态事件写入，随 previewTargets 快照下发）。 */
export interface ScreenTargetHealth {
  status: 'ok' | 'unavailable';
  reason?: string;
  at: number;
}

const targetHealth = new Map<string, ScreenTargetHealth>();
const healthListeners = new Set<() => void>();

export function screenTargetHealthOf(key: string): ScreenTargetHealth | null {
  return targetHealth.get(key) ?? null;
}

export function subscribeScreenTargetHealth(listener: () => void): () => void {
  healthListeners.add(listener);
  return () => healthListeners.delete(listener);
}

export function setScreenTargetHealth(key: string, status: ScreenTargetHealth['status'], reason?: string): void {
  const prev = targetHealth.get(key);
  if (prev && prev.status === status && prev.reason === reason) return;
  targetHealth.set(key, { status, reason, at: Date.now() });
  for (const listener of healthListeners) {
    try {
      listener();
    } catch {
      // 订阅方异常不影响采集
    }
  }
}
