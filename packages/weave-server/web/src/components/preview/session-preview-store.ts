import { useSyncExternalStore } from 'react';
import { api, type PreviewCandidate } from '@/lib/api';
import { subscribeHook } from '@/lib/sse';
import type { ScreenTarget } from '@/components/popup/core/screen-target';
import { baseTargetKeyOf, targetKeyOf } from '@/components/popup/core/screen-target';
import { isPreviewTool, screenTargetOfCandidate } from './preview-target';

const PREVIEW_ACTIVE_MS = 120_000;

let active: Record<string, true> = {};
let targets: Record<string, ScreenTarget> = {};
let manual: Record<string, true> = {};
let previewSince: Record<string, number> = {};
let pendingTabs: Record<string, true> = {};
const listeners = new Set<() => void>();
const timers = new Map<string, ReturnType<typeof setTimeout>>();
const inflight = new Map<string, Promise<ScreenTarget | null>>();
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

/** 会话目标 → 优先可用 CDP（多个取最新启动的），其次会话窗口/web 服务；不桌面兜底。 */
export function pickSessionPreviewCandidate(
  candidates: readonly PreviewCandidate[],
): PreviewCandidate | null {
  const usable = candidates.filter((candidate) => candidate.status !== 'unavailable');
  const cdp = usable
    .filter((candidate) => candidate.kind === 'cdp')
    .sort((a, b) => (b.startedAt ?? 0) - (a.startedAt ?? 0))[0];
  return (
    cdp ??
    usable.find((candidate) => candidate.kind === 'pid' || candidate.kind === 'url') ??
    null
  );
}

function scopedTarget(sessionId: string, target: ScreenTarget): ScreenTarget {
  const scope = `session:${sessionId}`;
  return target.scope === scope ? target : { ...target, scope };
}

export async function loadSessionPreviewTarget(
  sessionId: string,
  opts?: { auto?: boolean },
): Promise<ScreenTarget | null> {
  if (opts?.auto && manual[sessionId]) return targets[sessionId] ?? null;
  const existing = inflight.get(sessionId);
  if (existing) return existing;
  const run = (async () => {
    try {
      const result = await api.previewTargets(sessionId, previewSince[sessionId]);
      const candidate = pickSessionPreviewCandidate(result.targets);
      const current = targets[sessionId] ?? null;
      if (!candidate) return current;
      const next = scopedTarget(sessionId, screenTargetOfCandidate(candidate));
      if (!current || targetKeyOf(current) !== targetKeyOf(next)) {
        targets = { ...targets, [sessionId]: next };
        emit();
      }
      return next;
    } catch {
      return targets[sessionId] ?? null;
    } finally {
      inflight.delete(sessionId);
    }
  })();
  inflight.set(sessionId, run);
  return run;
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
      const now = Date.now();
      if (frame.eventType === 'PreToolUse') {
        const previous = previewSince[frame.sessionId];
        if (previous === undefined || now - previous > 10 * 60_000) {
          previewSince = { ...previewSince, [frame.sessionId]: now };
        }
      }
      if (frame.eventType === 'PostToolUse') {
        void loadSessionPreviewTarget(frame.sessionId, { auto: true });
      }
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

export function useSessionPreviewTarget(sessionId: string): ScreenTarget | null {
  return useSyncExternalStore(
    subscribe,
    () => targets[sessionId] ?? null,
    () => null,
  );
}

export function useOpenSessionPreviewKeys(): readonly string[] {
  const raw = useSyncExternalStore(
    subscribe,
    () => JSON.stringify([...new Set(Object.values(targets).map(baseTargetKeyOf))].sort()),
    () => '[]',
  );
  return JSON.parse(raw) as string[];
}

export function getSessionPreviewTarget(sessionId: string): ScreenTarget | null {
  return targets[sessionId] ?? null;
}

export function getSessionPreviewSince(sessionId: string): number | undefined {
  return previewSince[sessionId];
}

export function setSessionPreviewTarget(sessionId: string, target: ScreenTarget | null): void {
  if (target === null) {
    if (!targets[sessionId] && !manual[sessionId]) return;
    const next = { ...targets };
    delete next[sessionId];
    targets = next;
    const nextManual = { ...manual };
    delete nextManual[sessionId];
    manual = nextManual;
    emit();
    return;
  }
  manual = { ...manual, [sessionId]: true };
  const next = scopedTarget(sessionId, target);
  const current = targets[sessionId];
  if (current && targetKeyOf(current) === targetKeyOf(next)) return;
  targets = { ...targets, [sessionId]: next };
  emit();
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
