import { useSyncExternalStore } from 'react';

/** 全局搜索聊天命中 → 会话页文字筛选：按会话暂存一次待填充词，会话侧消费后清掉。 */
const pending = new Map<string, string>();
const openPending = new Set<string>();
const listeners = new Set<() => void>();

const emit = (): void => {
  for (const listener of listeners) listener();
};

const subscribe = (listener: () => void): (() => void) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};

export function handoffConvTextFilter(sessionId: string, query: string): void {
  const text = query.trim();
  if (!sessionId || !text) return;
  pending.set(sessionId, text);
  openPending.add(sessionId);
  emit();
}

export function usePendingConvTextFilter(sessionId: string): string | null {
  return useSyncExternalStore(
    subscribe,
    () => pending.get(sessionId) ?? null,
    () => null,
  );
}

export function consumeConvTextFilter(sessionId: string): void {
  if (pending.delete(sessionId)) emit();
}

export function useConvOpenIntent(sessionId: string | null): boolean {
  return useSyncExternalStore(
    subscribe,
    () => (sessionId ? openPending.has(sessionId) : false),
    () => false,
  );
}

export function consumeConvOpenIntent(sessionId: string): void {
  if (openPending.delete(sessionId)) emit();
}
