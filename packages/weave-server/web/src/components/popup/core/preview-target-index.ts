import { targetKeyOf, type ScreenTarget } from './screen-target';
import { postLifecycle } from './window';
import { makePaneId } from './open';
import type { PopupPane, PopupWindowRecord } from './types';

export const PREVIEW_WALL_STORAGE_KEY = 'weave:preview-wall-v2';

export function previewTargetKey(target: ScreenTarget): string {
  return targetKeyOf(target);
}

/** 预览目标 → 预览弹窗 pane（弹窗页与画面墙共用同一份键形）。 */
export function previewPaneOf(target: ScreenTarget): PopupPane {
  return {
    paneId: makePaneId('preview'),
    kind: 'preview',
    target,
    targetKey: targetKeyOf(target),
    projectId: target.projectId,
  };
}

export function findPreviewInPopups(
  records: PopupWindowRecord[],
  targetKey: string,
): PopupWindowRecord | null {
  for (const record of records) {
    if (record.kind !== 'preview' || record.state === 'closing') continue;
    if (Object.values(record.panes).some((pane) => pane.kind === 'preview' && pane.targetKey === targetKey)) {
      return record;
    }
  }
  return null;
}

export function findPreviewInWall(
  wallPanes: Record<string, ScreenTarget>,
  targetKey: string,
): string | null {
  for (const [paneId, target] of Object.entries(wallPanes)) {
    if (targetKeyOf(target) === targetKey) return paneId;
  }
  return null;
}

let wallPanes: Record<string, ScreenTarget> = {};
let wallFocus: (() => void) | null = null;

export function setWallPreviewTargets(panes: Record<string, ScreenTarget>): void {
  wallPanes = panes;
}

export function registerWallFocus(fn: () => void): void {
  wallFocus = fn;
}

export function focusPreviewWallSurface(): boolean {
  if (wallFocus) {
    wallFocus();
    return true;
  }
  postLifecycle({ type: 'focus-wall' });
  return true;
}

export function findPreviewInWallGlobal(targetKey: string): string | null {
  if (wallFocus) return findPreviewInWall(wallPanes, targetKey);
  try {
    const raw = localStorage.getItem(PREVIEW_WALL_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as { panes?: Record<string, ScreenTarget> };
    return findPreviewInWall(parsed.panes ?? {}, targetKey);
  } catch {
    return null;
  }
}
