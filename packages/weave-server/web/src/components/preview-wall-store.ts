/**
 * 实时画面墙（监控大屏）的窗口级 store：全机目标不绑项目/会话，预览时在墙里选。
 * 布局复用分屏引擎（网格补位 / 分隔条拖拽 / 动态容量），localStorage 快照恢复。
 */

import { useSyncExternalStore } from 'react';
import { targetKeyOf, type ScreenTarget } from '@/components/popup/core/screen-target';
import {
  adjustWeights as adjustWeightsTree,
  decodeLayout,
  encodeLayout,
  gridFill,
  paneIdsOf,
  placePane,
  removePane,
  type DropSide,
  type LayoutNode,
} from '@/components/popup/core/pane-layout';
import { capacityFor, gridShapeFor, isMobileViewport } from '@/components/popup/core/policy';
import { detachPopupPane, listPopupWindows } from '@/components/popup/core/records';
import {
  findPreviewInPopups,
  findPreviewInWall,
  PREVIEW_WALL_STORAGE_KEY,
  previewPaneOf,
  registerWallFocus,
  setWallPreviewTargets,
} from '@/components/popup/core/preview-target-index';
import { focusPopupRecord } from '@/components/popup/core/open';
import { openPopupWindow } from '@/components/popup/core/window';
import { isPopupWindowRoute } from '@/lib/sse';
import type { PopupPane, PopupViewport } from '@/components/popup/core/types';

export interface PreviewWallState {
  open: boolean;
  panes: Record<string, ScreenTarget>;
  layout: LayoutNode | null;
  pending: ScreenTarget[];
}

const STORAGE_KEY = PREVIEW_WALL_STORAGE_KEY;

let seq = 0;
function newPaneId(): string {
  return `pv${Date.now().toString(36)}${(seq++).toString(36)}`;
}

function viewport(): PopupViewport {
  if (typeof window === 'undefined') return { w: 1200, h: 800 };
  return { w: window.innerWidth, h: window.innerHeight };
}

function emptyState(): PreviewWallState {
  return { open: false, panes: {}, layout: null, pending: [] };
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
setWallPreviewTargets(state.panes);
const listeners = new Set<() => void>();
let saveTimer: ReturnType<typeof setTimeout> | null = null;

function persist(): void {
  try {
    localStorage.setItem(
      STORAGE_KEY,
      JSON.stringify({ panes: state.panes, layout: state.layout ? encodeLayout(state.layout) : null }),
    );
  } catch {
    /* 写不进就只活这一局 */
  }
}

function set(next: PreviewWallState): void {
  state = next;
  setWallPreviewTargets(state.panes);
  for (const l of listeners) l();
  if (saveTimer) clearTimeout(saveTimer);
  saveTimer = setTimeout(persist, 300);
}

/** 立即落盘（弹出新窗口前用：新窗开局从 localStorage 读）。 */
export function flushPreviewWall(): void {
  if (saveTimer) clearTimeout(saveTimer);
  saveTimer = null;
  persist();
}

if (typeof window !== 'undefined') {
  window.addEventListener('pagehide', flushPreviewWall);
  window.addEventListener('storage', (e) => {
    if (e.key !== STORAGE_KEY) return;
    const next = loadState();
    state = { ...next, open: state.open, pending: state.pending };
    setWallPreviewTargets(state.panes);
    for (const l of listeners) l();
  });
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

export function clearPreviewWall(): void {
  set({ ...emptyState(), open: false });
}

export type AddPreviewResult = {
  ok: boolean;
  reason?: 'limit' | 'duplicate' | 'spawned' | 'queued' | 'blocked';
  windowId?: string;
};

export function addPreviewTargetToWall(
  target: ScreenTarget,
  opts?: { open?: boolean },
): AddPreviewResult {
  const key = targetKeyOf(target);
  if (findPreviewInWall(state.panes, key)) {
    if (opts?.open !== false && !state.open) set({ ...state, open: true });
    return { ok: false, reason: 'duplicate' };
  }
  const vp = viewport();
  const capacity = capacityFor('preview', vp);
  if (Object.keys(state.panes).length >= capacity) {
    if (opts?.open !== false && !state.open) set({ ...state, open: true });
    return { ok: false, reason: 'limit' };
  }
  const paneId = newPaneId();
  const shape = gridShapeFor('preview', vp);
  const nextLayout =
    gridFill(state.layout, paneId, shape) ??
    (state.layout
      ? placePane(state.layout, paneIdsOf(state.layout).at(-1)!, null, 'right', paneId, capacity)
      : ({ kind: 'pane', paneId } as LayoutNode));
  if (!nextLayout) return { ok: false, reason: 'limit' };
  set({
    ...state,
    open: opts?.open === false ? state.open : true,
    panes: { ...state.panes, [paneId]: target },
    layout: nextLayout,
  });
  return { ok: true };
}

/** 加一格画面（重复目标 = 聚焦已有；主墙满时用户手势自动新开预览弹窗，
 *  异步自动添加只进 pending 队列）。 */
export function addPreviewTarget(
  target: ScreenTarget,
  opts?: { gesture?: boolean; open?: boolean },
): AddPreviewResult {
  const key = targetKeyOf(target);
  const popup = findPreviewInPopups(listPopupWindows(), key);
  if (popup) {
    if (isMobileViewport()) {
      const capacity = capacityFor('preview', viewport());
      if (Object.keys(state.panes).length < capacity) {
        for (const pane of Object.values(popup.panes)) {
          if (pane.kind === 'preview' && pane.targetKey === key) {
            detachPopupPane(popup.windowId, pane.paneId);
            break;
          }
        }
        return addPreviewTargetToWall(target, opts);
      }
    }
    if (opts?.open !== false) focusPopupRecord(popup, `preview:${key}`);
    return { ok: false, reason: 'duplicate', windowId: popup.windowId };
  }
  const wallPane = findPreviewInWall(state.panes, key);
  if (wallPane) {
    if (opts?.open !== false && !state.open) set({ ...state, open: true });
    return { ok: false, reason: 'duplicate' };
  }
  const vp = viewport();
  const capacity = capacityFor('preview', vp);
  if (Object.keys(state.panes).length >= capacity) {
    if (opts?.gesture === false) {
      set({ ...state, pending: [...state.pending, target] });
      return { ok: false, reason: 'queued' };
    }
    const opened = openPopupWindow('preview', previewPaneOf(target), { viewport: { w: 1200, h: 800 } });
    if (!opened.ok) return { ok: false, reason: 'blocked' };
    return { ok: true, reason: 'spawned', windowId: opened.windowId };
  }
  return addPreviewTargetToWall(target, opts);
}

export function takePendingPreviewTarget(): ScreenTarget | null {
  const first = state.pending[0] ?? null;
  if (!first) return null;
  set({ ...state, pending: state.pending.slice(1) });
  return first;
}

export function removePreviewPane(paneId: string): void {
  if (!state.panes[paneId]) return;
  const panes = { ...state.panes };
  delete panes[paneId];
  const layout = state.layout ? removePane(state.layout, paneId) : null;
  set({ ...state, panes, layout });
}

export function movePreviewPane(paneId: string, targetPaneId: string, side: DropSide): void {
  if (paneId === targetPaneId || !state.layout) return;
  const next = placePane(state.layout, targetPaneId, paneId, side, undefined, capacityFor('preview', viewport()));
  if (!next) return;
  set({ ...state, layout: next });
}

export function adjustPreviewWeights(path: number[], index: number, delta: number): void {
  if (!state.layout) return;
  set({ ...state, layout: adjustWeightsTree(state.layout, path, index, delta) });
}

export function previewWallPaneOf(target: ScreenTarget): PopupPane {
  return previewPaneOf(target);
}

if (!isPopupWindowRoute()) registerWallFocus(openPreviewWall);
