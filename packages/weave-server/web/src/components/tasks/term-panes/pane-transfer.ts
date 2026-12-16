import {
  detachPopupPane,
  listPopupWindows,
  readPopupWindow,
  reclaimPopupPane,
  subscribePopupWindows,
  updatePopupPane,
  usePopupWindows,
} from '@/components/popup/core/records';
import { paneKeyOf } from '@/components/popup/core/policy';
import type { PopupPane, PopupWindowRecord } from '@/components/popup/core/types';

const CLOSED_PREFIX = 'weave:popup-closed:';

export { subscribePopupWindows, usePopupWindows };

export function findTerminalPopupWindow(instanceId: string): PopupWindowRecord | null {
  for (const record of listPopupWindows()) {
    if (record.kind !== 'terminal' || record.state === 'closing') continue;
    if (Object.values(record.panes).some((pane) => pane.kind === 'terminal' && pane.instanceId === instanceId)) {
      return record;
    }
  }
  return null;
}

export function findConversationPopupWindow(sessionId: string): PopupWindowRecord | null {
  for (const record of listPopupWindows()) {
    if (record.kind !== 'conversation' || record.state === 'closing') continue;
    if (Object.values(record.panes).some((pane) => pane.kind === 'conversation' && pane.sessionId === sessionId)) {
      return record;
    }
  }
  return null;
}

export function findPopupWindowByPaneKey(kind: PopupPane['kind'], paneKey: string): PopupWindowRecord | null {
  for (const record of listPopupWindows()) {
    if (record.kind !== kind || record.state === 'closing') continue;
    if (Object.values(record.panes).some((pane) => paneKeyOf(pane) === paneKey)) return record;
  }
  return null;
}

export function rekeyTerminalPopupInstance(oldInstanceId: string, newInstanceId: string): void {
  for (const record of listPopupWindows()) {
    if (record.kind !== 'terminal' || record.state === 'closing') continue;
    const hit = Object.values(record.panes).find(
      (pane): pane is Extract<PopupPane, { kind: 'terminal' }> =>
        pane.kind === 'terminal' && pane.instanceId === oldInstanceId,
    );
    if (!hit) continue;
    updatePopupPane(record.windowId, { ...hit, instanceId: newInstanceId });
  }
}

export function markTerminalClosed(instanceId: string): void {
  try {
    localStorage.setItem(CLOSED_PREFIX + instanceId, '1');
  } catch {
    /* ignore */
  }
}

export function takeClosedFrameView(instanceId: string): boolean {
  try {
    const key = CLOSED_PREFIX + instanceId;
    if (localStorage.getItem(key) === null) return false;
    localStorage.removeItem(key);
    return true;
  } catch {
    return false;
  }
}

export function closeTerminalPopupPane(windowId: string, paneId: string): void {
  const record = readPopupWindow(windowId);
  const pane = record?.panes[paneId];
  if (pane?.kind === 'terminal') markTerminalClosed(pane.instanceId);
  detachPopupPane(windowId, paneId);
}

export function reclaimTerminalPopupPane(windowId: string, paneId: string): PopupPane | null {
  const record = readPopupWindow(windowId);
  const pane = record?.panes[paneId];
  if (!record || !pane) return null;
  detachPopupPane(windowId, paneId);
  return pane;
}

export function reclaimConversationPopupPane(windowId: string, paneId: string): PopupPane | null {
  return reclaimPopupPane(windowId, paneId);
}
