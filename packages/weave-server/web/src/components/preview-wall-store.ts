/**
 * 实时画面墙（监控大屏）的窗口级 store：全机目标不绑项目/会话，预览时在墙里选。
 * 布局复用终端分屏引擎（网格补位 / 分隔条拖拽 / 最多 MAX_PANES 格），
 * localStorage 快照恢复（刷新后原样回来）。
 */

import { useSyncExternalStore } from 'react';
import type { ScreenTarget } from '@/components/ScreenPane';
import {
  MAX_PANES,
  adjustWeights as adjustWeightsTree,
  decodeLayout,
  encodeLayout,
  gridFill,
  paneIdsOf,
  placePane,
  removePane,
  type LayoutNode,
} from '@/components/tasks/term-panes/pane-layout';

export interface PreviewWallState {
  open: boolean;
  panes: Record<string, ScreenTarget>;
  layout: LayoutNode | null;
}

const STORAGE_KEY = 'weave:preview-wall';

let seq = 0;
function newPaneId(): string {
  return `pv${Date.now().toString(36)}${(seq++).toString(36)}`;
}

function targetKeyOf(target: ScreenTarget): string {
  return `${target.peerId ?? ''}|${target.projectId ?? 0}|${target.target ?? target.instanceId}`;
}

function emptyState(): PreviewWallState {
  return { open: false, panes: {}, layout: null };
}

function loadState(): PreviewWallState {
  const state = emptyState();
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return state;
    const parsed = JSON.parse(raw) as { panes?: Record<string, ScreenTarget>; layout?: string };
    const layout = decodeLayout(parsed.layout ?? null);
    if (!layout) return state;
    for (const paneId of paneIdsOf(layout)) {
      const target = parsed.panes?.[paneId];
      if (target && typeof target.instanceId === 'string' && typeof target.label === 'string') {
        state.panes[paneId] = target;
      }
    }
    let node: LayoutNode | null = layout;
    while (node) {
      const orphans = paneIdsOf(node).filter((id) => !state.panes[id]);
      if (orphans.length === 0) break;
      node = removePane(node, orphans[0]!);
    }
    state.layout = node;
  } catch {
    return emptyState();
  }
  return state;
}

let state: PreviewWallState = typeof window === 'undefined' ? emptyState() : loadState();
const listeners = new Set<() => void>();
let saveTimer: ReturnType<typeof setTimeout> | null = null;

function set(next: PreviewWallState): void {
  state = next;
  for (const l of listeners) l();
  if (saveTimer) clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    try {
      localStorage.setItem(
        STORAGE_KEY,
        JSON.stringify({ panes: state.panes, layout: state.layout ? encodeLayout(state.layout) : null }),
      );
    } catch {
      /* 写不进就只活这一局 */
    }
  }, 300);
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function usePreviewWall(): PreviewWallState {
  return useSyncExternalStore(subscribe, () => state);
}

export function openPreviewWall(): void {
  if (!state.open) set({ ...state, open: true });
}

export function closePreviewWall(): void {
  if (state.open) set({ ...state, open: false });
}

export type AddPreviewResult = { ok: boolean; reason?: 'limit' | 'duplicate' };

/** 加一格画面（重复目标 = 直接打开墙；满格拒绝）。 */
export function addPreviewTarget(target: ScreenTarget): AddPreviewResult {
  const key = targetKeyOf(target);
  if (Object.values(state.panes).some((t) => targetKeyOf(t) === key)) {
    if (!state.open) set({ ...state, open: true });
    return { ok: false, reason: 'duplicate' };
  }
  if (Object.keys(state.panes).length >= MAX_PANES) {
    if (!state.open) set({ ...state, open: true });
    return { ok: false, reason: 'limit' };
  }
  const paneId = newPaneId();
  const layout = state.layout;
  const nextLayout =
    gridFill(layout, paneId) ??
    (layout
      ? placePane(layout, paneIdsOf(layout).at(-1)!, null, 'right', paneId)
      : ({ kind: 'pane', paneId } as LayoutNode));
  if (!nextLayout) return { ok: false, reason: 'limit' };
  set({ open: true, panes: { ...state.panes, [paneId]: target }, layout: nextLayout });
  return { ok: true };
}

export function removePreviewPane(paneId: string): void {
  if (!state.panes[paneId]) return;
  const panes = { ...state.panes };
  delete panes[paneId];
  const layout = state.layout ? removePane(state.layout, paneId) : null;
  set({ ...state, panes, layout });
}

export function adjustPreviewWeights(path: number[], index: number, delta: number): void {
  if (!state.layout) return;
  set({ ...state, layout: adjustWeightsTree(state.layout, path, index, delta) });
}
