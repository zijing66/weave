import { requestPopupChoice } from './chooser';
import { attachPopupPane, fillCandidates, findPopupWindowContaining, newId } from './records';
import { paneKeyOf, windowNameOf, pickWindowFeatures } from './policy';
import { popupSync } from './sync';
import type { PopupKind, PopupPane, PopupWindowRecord } from './types';
import { focusPopupWindow, openPopupWindow, postLifecycle } from './window';
import { routeToPath } from '@/lib/route';

export type OpenPopupPaneResult =
  | { ok: true; windowId: string; record: PopupWindowRecord; action: 'focus' | 'attached' | 'created' }
  | { ok: false; reason: 'blocked' | 'limit' | 'kind-mismatch' | 'cancelled' | 'closed' };

export function makePaneId(kind: PopupKind): string {
  return newId(`${kind === 'conversation' ? 'c' : kind === 'terminal' ? 't' : 'p'}-`);
}

export function reopenPopupWindow(record: PopupWindowRecord): boolean {
  const route = record.kind === 'preview' ? ({ kind: 'preview-wall' } as const) : ({ kind: 'pane-frame' } as const);
  let win: Window | null = null;
  try {
    win = window.open(routeToPath(route), windowNameOf(record.kind, record.windowId), pickWindowFeatures(record.kind));
  } catch {
    win = null;
  }
  if (!win) return false;
  try {
    win.focus();
  } catch {
    /* ignore */
  }
  return true;
}

export function focusPopupRecord(record: PopupWindowRecord, paneKey?: string): boolean {
  if (record.state === 'minimized') {
    if (!reopenPopupWindow(record)) return false;
  } else {
    focusPopupWindow(record.windowId);
  }
  if (paneKey) popupSync.flashPane(paneKey);
  return true;
}

export interface OpenPopupPaneOptions {
  viewport?: { w: number; h: number; mobile?: boolean };
  handoff?: PopupWindowRecord['handoff'];
  choose?: (candidates: PopupWindowRecord[]) => Promise<PopupWindowRecord | 'new' | null>;
  /** 不参与自动填充（例如主墙 handoff 的 opening 记录）。 */
  skipFill?: boolean;
}

export async function openPopupPane(
  kind: PopupKind,
  pane: PopupPane,
  opts: OpenPopupPaneOptions = {},
): Promise<OpenPopupPaneResult> {
  const key = paneKeyOf(pane);
  const existing = findPopupWindowContaining(pane);
  if (existing) {
    if (!focusPopupRecord(existing, key)) return { ok: false, reason: 'blocked' };
    return { ok: true, windowId: existing.windowId, record: existing, action: 'focus' };
  }

  if (!opts.skipFill) {
    const candidates = fillCandidates(kind, pane);
    if (candidates.length > 0) {
      let chosen: PopupWindowRecord | 'new' | null;
      if (candidates.length === 1) {
        chosen = candidates[0]!;
      } else if (opts.choose) {
        chosen = await opts.choose(candidates);
      } else {
        chosen = await requestPopupChoice(kind, candidates);
      }
      if (chosen === null) return { ok: false, reason: 'cancelled' };
      if (chosen !== 'new') {
        const res = attachPopupPane(chosen.windowId, pane);
        if (res.ok) {
          if (!focusPopupRecord(res.record, key)) return { ok: false, reason: 'blocked' };
          return { ok: true, windowId: res.record.windowId, record: res.record, action: 'attached' };
        }
        if (res.reason === 'kind-mismatch') return { ok: false, reason: 'kind-mismatch' };
      }
    }
  }

  const opened = openPopupWindow(kind, pane, { viewport: opts.viewport, handoff: opts.handoff });
  if (!opened.ok || !opened.record) return { ok: false, reason: 'blocked' };
  return { ok: true, windowId: opened.windowId, record: opened.record, action: 'created' };
}

export function notifyPopupMinimized(windowId: string): void {
  postLifecycle({ type: 'minimized', windowId });
}
