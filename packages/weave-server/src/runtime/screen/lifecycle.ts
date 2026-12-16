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
