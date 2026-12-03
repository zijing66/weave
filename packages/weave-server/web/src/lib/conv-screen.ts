import { useSyncExternalStore } from 'react';

/**
 * 「<lg 整屏对话占用」标记（TasksPanel 置位）。曾经的消费者（AI 浮球让位）
 * 已退役——浮球恒贴视口右下角 fixed 定位，无让位计算（2026-12-02 用户裁决）。
 * 置位口保留：后续若有「整屏对话时退场」类需求再接。
 */
let open = false;
const listeners = new Set<() => void>();

export function setConvOverlayOpen(next: boolean): void {
  setConvScreenOpen(next);
}

export function setConvScreenOpen(next: boolean): void {
  if (open === next) return;
  open = next;
  for (const listener of listeners) listener();
}

export function convScreenOpen(): boolean {
  return open;
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useConvScreenOpen(): boolean {
  return useSyncExternalStore(subscribe, convScreenOpen);
}
