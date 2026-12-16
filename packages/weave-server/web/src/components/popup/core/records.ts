import { useSyncExternalStore } from 'react';
import {
  type DropSide,
  type LayoutNode,
  adjustWeights as adjustWeightsTree,
  appendPane,
  decodeLayout,
  encodeLayout,
  paneIdsOf,
  placePane,
  removePane,
} from './pane-layout';
import {
  activeFillCandidates,
  capacityFor,
  findWindowContaining,
  gridShapeFor,
  groupKeyOf,
  paneKeyOf,
  paneKeyOfRecord,
} from './policy';
import type { PopupKind, PopupPane, PopupViewport, PopupWindowRecord } from './types';

const PREFIX = 'weave:popup:';
const CHANGE = 'weave:popup-changed';
const RECLAIM_PREFIX = 'weave:popup-reclaim:';

export function newId(prefix: string): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') return `${prefix}${crypto.randomUUID()}`;
  return `${prefix}${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

function storageKey(windowId: string): string {
  return PREFIX + windowId;
}

function viewportOf(win: Pick<Window, 'innerWidth' | 'innerHeight'> = window): PopupViewport {
  return { w: win.innerWidth, h: win.innerHeight };
}

export function validPopupWindowRecord(value: unknown): value is PopupWindowRecord {
  if (!value || typeof value !== 'object') return false;
  const r = value as Partial<PopupWindowRecord>;
  if (r.schema !== 3 || typeof r.windowId !== 'string' || typeof r.kind !== 'string') return false;
  if (r.kind !== 'conversation' && r.kind !== 'terminal' && r.kind !== 'preview') return false;
  if (r.state !== 'opening' && r.state !== 'active' && r.state !== 'minimized' && r.state !== 'closing') return false;
  if (r.groupKey !== null && typeof r.groupKey !== 'string') return false;
  if (!r.panes || typeof r.panes !== 'object') return false;
  if (typeof r.capacity !== 'number' || !r.gridShape || typeof r.gridShape.cols !== 'number' || typeof r.gridShape.rows !== 'number') return false;
  if (typeof r.revision !== 'number') return false;
  for (const [paneId, pane] of Object.entries(r.panes)) {
    if (!pane || typeof pane !== 'object') return false;
    const p = pane as Partial<PopupPane>;
    if (p.paneId !== paneId || p.kind !== r.kind) return false;
    if (p.kind === 'conversation') {
      if (typeof p.sessionId !== 'string' || typeof p.label !== 'string' || typeof p.projectId !== 'number' || typeof p.projectLabel !== 'string') return false;
    } else if (p.kind === 'terminal') {
      if (typeof p.instanceId !== 'string' || p.instanceId.length === 0 || typeof p.label !== 'string') return false;
      if (p.sessionId !== undefined && typeof p.sessionId !== 'string') return false;
    } else if (p.kind === 'preview') {
      if (!p.target || typeof p.target.instanceId !== 'string' || typeof p.target.label !== 'string' || typeof p.targetKey !== 'string') return false;
    } else return false;
  }
  return true;
}

export function readPopupWindow(windowId: string): PopupWindowRecord | null {
  if (!windowId) return null;
  try {
    const raw = localStorage.getItem(storageKey(windowId));
    if (!raw) return null;
    const parsed: unknown = JSON.parse(raw);
    return validPopupWindowRecord(parsed) && parsed.windowId === windowId ? parsed : null;
  } catch {
    return null;
  }
}

export function listPopupWindows(): PopupWindowRecord[] {
  const result: PopupWindowRecord[] = [];
  try {
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (!key?.startsWith(PREFIX)) continue;
      const record = readPopupWindow(key.slice(PREFIX.length));
      if (record) result.push(record);
    }
  } catch {
    return [];
  }
  return result.sort((a, b) => a.createdAt - b.createdAt);
}

function changed(): void {
  if (typeof window !== 'undefined') window.dispatchEvent(new Event(CHANGE));
}

function writeRecord(record: PopupWindowRecord): PopupWindowRecord {
  const next: PopupWindowRecord = { ...record, revision: record.revision + 1, updatedAt: Date.now() };
  try {
    localStorage.setItem(storageKey(next.windowId), JSON.stringify(next));
  } catch {
    /* 写不进只影响跨窗同步 */
  }
  changed();
  return next;
}

export function deletePopupWindow(windowId: string): void {
  try {
    localStorage.removeItem(storageKey(windowId));
    localStorage.removeItem(`weave:popup-ready:${windowId}`);
  } catch {
    /* ignore */
  }
  changed();
}

export function subscribePopupWindows(listener: () => void): () => void {
  if (typeof window === 'undefined') return () => {};
  const onStorage = (event: StorageEvent): void => {
    if (event.key === null || event.key.startsWith(PREFIX)) listener();
  };
  window.addEventListener('storage', onStorage);
  window.addEventListener(CHANGE, listener);
  return () => {
    window.removeEventListener('storage', onStorage);
    window.removeEventListener(CHANGE, listener);
  };
}

function snapshot(): string {
  return JSON.stringify(listPopupWindows());
}

export function usePopupWindows(): PopupWindowRecord[] {
  return JSON.parse(useSyncExternalStore(subscribePopupWindows, snapshot)) as PopupWindowRecord[];
}

function layoutForOrder(paneIds: string[], shape: PopupWindowRecord['gridShape'], _capacity: number): LayoutNode | null {
  let node: LayoutNode | null = null;
  for (const paneId of paneIds) node = appendPane(node, paneId, shape, paneIds.length);
  return node;
}

export interface CreatePopupWindowOptions {
  windowId?: string;
  state?: PopupWindowRecord['state'];
  viewport?: PopupViewport;
  handoff?: PopupWindowRecord['handoff'];
}

export function createPopupWindow(
  kind: PopupKind,
  pane: PopupPane,
  opts: CreatePopupWindowOptions = {},
): PopupWindowRecord {
  const viewport = opts.viewport ?? (typeof window !== 'undefined' ? viewportOf() : { w: 900, h: 720 });
  const gridShape = gridShapeFor(kind, viewport);
  const capacity = capacityFor(kind, viewport);
  const now = Date.now();
  const record: PopupWindowRecord = {
    schema: 3,
    windowId: opts.windowId ?? newId('pw-'),
    kind,
    groupKey: groupKeyOf(kind, pane),
    state: opts.state ?? 'opening',
    panes: { [pane.paneId]: pane },
    layout: encodeLayout({ kind: 'pane', paneId: pane.paneId }),
    capacity,
    gridShape,
    ownerToken: null,
    revision: 0,
    createdAt: now,
    updatedAt: now,
    handoff: opts.handoff ?? null,
  };
  return writeRecord(record);
}

export function commitPopupHandoff(windowId: string): PopupWindowRecord | null {
  const record = readPopupWindow(windowId);
  if (!record) return null;
  return writeRecord({ ...record, handoff: null, state: record.state === 'opening' ? 'active' : record.state });
}

export function claimPopupWindow(windowId: string, ownerToken: string): PopupWindowRecord | null {
  const record = readPopupWindow(windowId);
  if (!record || record.state === 'closing') return null;
  if (record.state !== 'minimized' && record.ownerToken && record.ownerToken !== ownerToken) return null;
  return writeRecord({ ...record, state: 'active', ownerToken });
}

export function updatePopupWindowCapacity(windowId: string, viewport: PopupViewport): PopupWindowRecord | null {
  const record = readPopupWindow(windowId);
  if (!record) return null;
  const gridShape = gridShapeFor(record.kind, viewport);
  const capacity = capacityFor(record.kind, viewport);
  if (gridShape.cols === record.gridShape.cols && gridShape.rows === record.gridShape.rows && capacity === record.capacity) return record;
  const order = record.layout ? paneIdsOf(decodeLayout(record.layout) ?? { kind: 'pane', paneId: Object.keys(record.panes)[0] ?? '' }) : Object.keys(record.panes);
  const layout = layoutForOrder(order.filter((id) => record.panes[id]), gridShape, capacity);
  return writeRecord({ ...record, gridShape, capacity, layout: layout ? encodeLayout(layout) : record.layout });
}

export type AttachResult = { ok: true; record: PopupWindowRecord } | { ok: false; reason: 'closed' | 'limit' | 'layout' | 'kind-mismatch' | 'missing' };

export function attachPopupPane(
  windowId: string,
  pane: PopupPane,
  anchorPaneId?: string,
  side?: DropSide,
): AttachResult {
  const record = readPopupWindow(windowId);
  if (!record) return { ok: false, reason: 'missing' };
  if (record.state === 'closing') return { ok: false, reason: 'closed' };
  if (record.kind !== pane.kind) return { ok: false, reason: 'kind-mismatch' };
  if (Object.values(record.panes).some((p) => paneKeyOfRecord(p) === paneKeyOf(pane))) {
    return { ok: true, record };
  }
  if (Object.keys(record.panes).length >= record.capacity) return { ok: false, reason: 'limit' };
  const layout = decodeLayout(record.layout);
  const dropSide = side === 'center' ? undefined : side;
  const nextLayout =
    anchorPaneId == null && dropSide == null
      ? appendPane(layout, pane.paneId, record.gridShape, record.capacity)
      : (() => {
          const base = layout ?? (Object.keys(record.panes)[0] ? { kind: 'pane' as const, paneId: Object.keys(record.panes)[0]! } : null);
          if (!base) return { kind: 'pane' as const, paneId: pane.paneId };
          const anchor = anchorPaneId ?? paneIdsOf(base).at(-1)!;
          return placePane(base, anchor, null, dropSide ?? (record.gridShape.cols <= 1 ? 'bottom' : 'right'), pane.paneId, record.capacity);
        })();
  if (!nextLayout) return { ok: false, reason: 'layout' };
  const next = writeRecord({
    ...record,
    panes: { ...record.panes, [pane.paneId]: pane },
    layout: encodeLayout(nextLayout),
  });
  return { ok: true, record: next };
}

export function updatePopupPane(windowId: string, pane: PopupPane): PopupWindowRecord | null {
  const record = readPopupWindow(windowId);
  if (!record || !record.panes[pane.paneId]) return record;
  return writeRecord({ ...record, panes: { ...record.panes, [pane.paneId]: pane } });
}

export function detachPopupPane(windowId: string, paneId: string): PopupWindowRecord | null {
  const record = readPopupWindow(windowId);
  if (!record || !record.panes[paneId]) return record;
  const panes = { ...record.panes };
  delete panes[paneId];
  if (Object.keys(panes).length === 0) {
    deletePopupWindow(windowId);
    return null;
  }
  const layout = removePane(decodeLayout(record.layout) ?? { kind: 'pane', paneId }, paneId);
  return writeRecord({ ...record, panes, layout: layout ? encodeLayout(layout) : null });
}

export function movePopupPane(windowId: string, paneId: string, targetPaneId: string, side: DropSide): PopupWindowRecord | null {
  if (paneId === targetPaneId) return readPopupWindow(windowId);
  const record = readPopupWindow(windowId);
  if (!record) return null;
  const layout = decodeLayout(record.layout);
  if (!layout) return record;
  const next = placePane(layout, targetPaneId, paneId, side, undefined, record.capacity);
  if (!next) return record;
  return writeRecord({ ...record, layout: encodeLayout(next) });
}

export function adjustPopupWindowWeights(windowId: string, path: number[], index: number, delta: number): PopupWindowRecord | null {
  const record = readPopupWindow(windowId);
  if (!record) return null;
  const layout = decodeLayout(record.layout);
  if (!layout) return record;
  return writeRecord({ ...record, layout: encodeLayout(adjustWeightsTree(layout, path, index, delta)) });
}

export function reclaimPopupPane(windowId: string, paneId: string): PopupPane | null {
  const record = readPopupWindow(windowId);
  const pane = record?.panes[paneId];
  if (!record || !pane) return null;
  try {
    localStorage.setItem(RECLAIM_PREFIX + paneKeyOf(pane), '1');
  } catch {
    /* ignore */
  }
  detachPopupPane(windowId, paneId);
  return pane;
}

export function takePopupReclaim(paneKey: string): boolean {
  try {
    const key = RECLAIM_PREFIX + paneKey;
    if (localStorage.getItem(key) === null) return false;
    localStorage.removeItem(key);
    return true;
  } catch {
    return false;
  }
}

export function minimizePopupWindow(windowId: string): PopupWindowRecord | null {
  const record = readPopupWindow(windowId);
  if (!record || record.state === 'closing') return record;
  return writeRecord({ ...record, state: 'minimized' });
}

export function closePopupWindow(windowId: string): void {
  const record = readPopupWindow(windowId);
  if (!record) return;
  try {
    localStorage.setItem(storageKey(windowId), JSON.stringify({ ...record, state: 'closing', revision: record.revision + 1, updatedAt: Date.now() }));
  } catch {
    /* ignore */
  }
  deletePopupWindow(windowId);
}

export function findPopupWindowContaining(pane: PopupPane): PopupWindowRecord | null {
  return findWindowContaining(listPopupWindows(), pane.kind, paneKeyOf(pane));
}

export function fillCandidates(kind: PopupKind, pane: PopupPane): PopupWindowRecord[] {
  return activeFillCandidates(listPopupWindows(), kind, groupKeyOf(kind, pane));
}

export function popupWindowOrder(record: PopupWindowRecord): string[] {
  return record.layout ? paneIdsOf(decodeLayout(record.layout) ?? { kind: 'pane', paneId: '' }) : Object.keys(record.panes);
}
