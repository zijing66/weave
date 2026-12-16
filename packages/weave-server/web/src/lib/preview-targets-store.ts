import { useSyncExternalStore } from 'react';
import { api, type PreviewCandidate } from './api';
import { subscribePush } from './sse';

export interface PreviewTargetsSnapshot {
  targets: PreviewCandidate[] | null;
  error: string | null;
}

let state: PreviewTargetsSnapshot = { targets: null, error: null };
const listeners = new Set<() => void>();
let started = false;
let pickerCount = 0;

function set(next: PreviewTargetsSnapshot): void {
  state = next;
  for (const listener of listeners) listener();
}

function ensureStarted(): void {
  if (started) return;
  started = true;
  subscribePush<{ targets: PreviewCandidate[] }>('previewTargets', (payload) => {
    set({ targets: payload.targets ?? [], error: null });
  });
}

function loadFallback(): void {
  api
    .previewTargets()
    .then((r) => set({ targets: r.targets, error: null }))
    .catch((e) => set({ targets: null, error: e instanceof Error ? e.message : String(e) }));
}

function subscribe(listener: () => void): () => void {
  ensureStarted();
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function getSnapshot(): PreviewTargetsSnapshot {
  return state;
}

export function usePreviewTargets(): PreviewTargetsSnapshot {
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

/** 当前快照（事件处理里同步读，避免再发一次慢请求）。 */
export function getPreviewTargets(): PreviewCandidate[] | null {
  ensureStarted();
  return state.targets;
}

/** 选择器打开期间切快扫并立即补上次快照；关闭回到常驻间隔。 */
export function beginPreviewPicker(): () => void {
  ensureStarted();
  pickerCount += 1;
  if (pickerCount === 1) {
    if (state.targets === null) loadFallback();
    void api
      .watchPreviewTargets(true)
      .then((r) => {
        if (!r.ok && state.targets === null) loadFallback();
      })
      .catch(() => {
        if (state.targets === null) loadFallback();
      });
  }
  let ended = false;
  return () => {
    if (ended) return;
    ended = true;
    pickerCount -= 1;
    if (pickerCount === 0) void api.watchPreviewTargets(false).catch(() => {});
  };
}
