import type { GridShape } from './pane-layout';
import type { PopupKind, PopupPane, PopupPolicy, PopupViewport, PopupWindowRecord } from './types';

export const MAX_POPUP_PANES = 6;
export const MOBILE_POPUP_PANES = 2;

const MIN_PANE: Record<PopupKind, { w: number; h: number }> = {
  conversation: { w: 280, h: 240 },
  terminal: { w: 280, h: 240 },
  preview: { w: 320, h: 200 },
};

const CHROME = { header: 40, padding: 8, gap: 8 };

export const POPUP_POLICY: Record<PopupKind, PopupPolicy> = {
  conversation: { kind: 'conversation', maxPanes: MAX_POPUP_PANES, route: 'pane-frame', windowNamePrefix: 'weave-popup:conversation:' },
  terminal: { kind: 'terminal', maxPanes: MAX_POPUP_PANES, route: 'pane-frame', windowNamePrefix: 'weave-popup:terminal:' },
  preview: { kind: 'preview', maxPanes: MAX_POPUP_PANES, route: 'preview-wall', windowNamePrefix: 'weave-popup:preview:' },
};

export function isMobileViewport(): boolean {
  try {
    return (
      window.matchMedia('(hover: none), (pointer: coarse)').matches &&
      window.matchMedia('(max-width: 1023px)').matches
    );
  } catch {
    return false;
  }
}

export function gridShapeFor(kind: PopupKind, viewport: PopupViewport): GridShape {
  if (viewport.mobile ?? isMobileViewport()) return { cols: 1, rows: MOBILE_POPUP_PANES };
  const min = MIN_PANE[kind];
  const cols = Math.max(1, Math.floor((viewport.w - 2 * CHROME.padding + CHROME.gap) / (min.w + CHROME.gap)));
  const rows = Math.max(1, Math.floor((viewport.h - CHROME.header - 2 * CHROME.padding + CHROME.gap) / (min.h + CHROME.gap)));
  return { cols, rows };
}

export function capacityFor(kind: PopupKind, viewport: PopupViewport): number {
  if (viewport.mobile ?? isMobileViewport()) return MOBILE_POPUP_PANES;
  const shape = gridShapeFor(kind, viewport);
  return Math.max(1, Math.min(MAX_POPUP_PANES, shape.cols * shape.rows));
}

export function pickWindowFeatures(kind: PopupKind): string {
  if (kind === 'preview') return 'width=1200,height=800';
  if (kind === 'terminal') return 'width=900,height=620';
  return 'width=900,height=720';
}

export function windowNameOf(kind: PopupKind, windowId: string): string {
  return POPUP_POLICY[kind].windowNamePrefix + windowId;
}

export function parseWindowName(name: string): { kind: PopupKind; windowId: string } | null {
  for (const kind of Object.keys(POPUP_POLICY) as PopupKind[]) {
    const prefix = POPUP_POLICY[kind].windowNamePrefix;
    if (name.startsWith(prefix)) return { kind, windowId: name.slice(prefix.length) };
  }
  return null;
}

export function groupKeyOf(kind: PopupKind, pane: PopupPane): string | null {
  if (kind === 'conversation' && pane.kind === 'conversation') return `project:${pane.projectId}`;
  return null;
}

export function paneKeyOf(pane: PopupPane): string {
  if (pane.kind === 'conversation') return `conversation:${pane.sessionId}`;
  if (pane.kind === 'terminal') return `terminal:${pane.instanceId}`;
  return `preview:${pane.targetKey}`;
}

export function paneKeyOfRecord(pane: PopupPane): string {
  return paneKeyOf(pane);
}

export function findWindowContaining(
  records: PopupWindowRecord[],
  kind: PopupKind,
  paneKey: string,
): PopupWindowRecord | null {
  for (const record of records) {
    if (record.kind !== kind || record.state === 'closing') continue;
    if (Object.values(record.panes).some((pane) => paneKeyOf(pane) === paneKey)) return record;
  }
  return null;
}

export function activeFillCandidates(
  records: PopupWindowRecord[],
  kind: PopupKind,
  groupKey: string | null,
): PopupWindowRecord[] {
  return records
    .filter((record) => {
      if (record.kind !== kind) return false;
      // 刚 window.open 的窗口还没 claim 时也要能接住后续 pane，否则连续弹出会各开一扇。
      if (record.state !== 'active' && !(record.state === 'opening' && !record.handoff)) return false;
      if (kind === 'conversation' && groupKey !== null && record.groupKey !== groupKey) return false;
      return Object.keys(record.panes).length < record.capacity;
    })
    .sort((a, b) => a.createdAt - b.createdAt);
}

export function projectLabelsOf(record: PopupWindowRecord): string[] {
  const labels = new Set<string>();
  for (const pane of Object.values(record.panes)) {
    if (pane.kind === 'conversation') labels.add(pane.projectLabel);
    else if (pane.projectLabel) labels.add(pane.projectLabel);
  }
  return [...labels];
}
