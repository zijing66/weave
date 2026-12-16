import type { GridShape } from './pane-layout';
import type { ScreenTarget } from './screen-target';

export type PopupKind = 'conversation' | 'terminal' | 'preview';

export type PopupWindowState = 'opening' | 'active' | 'minimized' | 'closing';

export type PopupPane =
  | {
      paneId: string;
      kind: 'conversation';
      sessionId: string;
      label: string;
      projectId: number;
      projectLabel: string;
      internalTerminal?: { instanceId: string };
    }
  | {
      paneId: string;
      kind: 'terminal';
      instanceId: string;
      sessionId?: string;
      label: string;
      projectId?: number;
      projectLabel?: string;
    }
  | {
      paneId: string;
      kind: 'preview';
      target: ScreenTarget;
      targetKey: string;
      projectId?: number;
      projectLabel?: string;
    };

export interface PopupWindowRecord {
  schema: 3;
  windowId: string;
  kind: PopupKind;
  groupKey: string | null;
  state: PopupWindowState;
  panes: Record<string, PopupPane>;
  layout: string | null;
  capacity: number;
  gridShape: GridShape;
  ownerToken: string | null;
  revision: number;
  createdAt: number;
  updatedAt: number;
  handoff?: 'main-wall' | null;
}

export interface PopupViewport {
  w: number;
  h: number;
  mobile?: boolean;
}

export interface PopupPolicy {
  kind: PopupKind;
  maxPanes: number;
  route: 'pane-frame' | 'preview-wall';
  windowNamePrefix: string;
}

export interface PopupWindowSummary {
  windowId: string;
  kind: PopupKind;
  state: PopupWindowState;
  groupKey: string | null;
  paneCount: number;
  projectLabels: string[];
  createdAt: number;
}
