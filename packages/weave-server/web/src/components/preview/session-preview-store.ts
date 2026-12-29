import { useSyncExternalStore } from 'react';
import { api } from '@/lib/api';
import { subscribeHook } from '@/lib/sse';
import { getPreviewTargets } from '@/lib/preview-targets-store';
import { addPreviewTarget } from '@/components/preview-wall-store';
import { isPreviewTool, screenTargetOfCandidate } from './preview-target';

const PREVIEW_ACTIVE_MS = 120_000;
const AUTO_ADD_COOLDOWN_MS = 60_000;

let active: Record<string, true> = {};
let pendingTabs: Record<string, true> = {};
const listeners = new Set<() => void>();
const timers = new Map<string, ReturnType<typeof setTimeout>>();
const autoAt: Record<string, number> = {};
let started = false;

function emit(): void {
  for (const listener of listeners) listener();
}

function markActive(sessionId: string): void {
  const previous = timers.get(sessionId);
  if (previous) clearTimeout(previous);
  timers.set(
    sessionId,
    setTimeout(() => {
      timers.delete(sessionId);
      if (!active[sessionId]) return;
      const next = { ...active };
      delete next[sessionId];
      active = next;
      emit();
    }, PREVIEW_ACTIVE_MS),
  );
  if (active[sessionId]) return;
  active = { ...active, [sessionId]: true };
  emit();
}

async function autoAdd(sessionId: string): Promise<void> {
  const now = Date.now();
  if (now - (autoAt[sessionId] ?? 0) < AUTO_ADD_COOLDOWN_MS) return;
  autoAt[sessionId] = now;
  try {
    const cached = getPreviewTargets();
    const result =
      cached && cached.length > 0 ? { targets: cached } : await api.previewTargets();
    const first = result.targets.find((candidate) => candidate.kind === 'cdp') ?? result.targets[0];
    if (!first) return;
    addPreviewTarget(screenTargetOfCandidate(first), { gesture: false, open: false });
  } catch {
    /* 目标探测失败不影响会话实时画面提示 */
  }
}

function ensureStarted(): void {
  if (started) return;
  started = true;
  subscribeHook(
    (frame) => {
      if (
        (frame.eventType !== 'PreToolUse' && frame.eventType !== 'PostToolUse') ||
        !frame.sessionId ||
        !isPreviewTool(frame)
      ) {
        return;
      }
      markActive(frame.sessionId);
      void autoAdd(frame.sessionId);
    },
    ['event.ingested'],
  );
}

export function ensureSessionPreviewWatch(): void {
  ensureStarted();
}

function subscribe(listener: () => void): () => void {
  ensureStarted();
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useSessionPreviewActive(sessionId: string): boolean {
  return useSyncExternalStore(
    subscribe,
    () => active[sessionId] === true,
    () => false,
  );
}

export function requestPreviewTab(sessionId: string): void {
  if (pendingTabs[sessionId]) return;
  pendingTabs = { ...pendingTabs, [sessionId]: true };
  emit();
}

export function usePreviewTabPending(sessionId: string): boolean {
  return useSyncExternalStore(
    subscribe,
    () => pendingTabs[sessionId] === true,
    () => false,
  );
}

export function consumePreviewTab(sessionId: string): void {
  if (!pendingTabs[sessionId]) return;
  const next = { ...pendingTabs };
  delete next[sessionId];
  pendingTabs = next;
  emit();
}
