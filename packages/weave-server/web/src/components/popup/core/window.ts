import { routeToPath } from '@/lib/route';
import {
  attachPopupPane,
  claimPopupWindow,
  closePopupWindow,
  createPopupWindow,
  deletePopupWindow,
  minimizePopupWindow,
  newId,
  readPopupWindow,
} from './records';
import { pickWindowFeatures, windowNameOf } from './policy';
import type { PopupKind, PopupPane, PopupWindowRecord } from './types';

const CHANNEL = 'weave:popup-lifecycle';
const READY_PREFIX = 'weave:popup-ready:';
const OWNER_KEY = 'weave:popup-owner';

export type LifecycleMessage =
  | { type: 'ready'; windowId: string; ownerToken: string }
  | { type: 'focus'; windowId: string }
  | { type: 'focus-wall' }
  | { type: 'close'; windowId: string }
  | { type: 'minimized'; windowId: string };

let channel: BroadcastChannel | null = null;
const listeners = new Set<(msg: LifecycleMessage) => void>();

function getChannel(): BroadcastChannel | null {
  if (typeof BroadcastChannel === 'undefined') return null;
  if (!channel) {
    channel = new BroadcastChannel(CHANNEL);
    channel.onmessage = (event: MessageEvent<LifecycleMessage>) => {
      for (const listener of listeners) listener(event.data);
    };
  }
  return channel;
}

export function postLifecycle(msg: LifecycleMessage): void {
  try {
    getChannel()?.postMessage(msg);
  } catch {
    /* 通道异常不影响本窗 */
  }
  if (typeof window !== 'undefined') window.dispatchEvent(new CustomEvent('weave:popup-lifecycle', { detail: msg }));
}

export function subscribeLifecycle(listener: (msg: LifecycleMessage) => void): () => void {
  getChannel();
  listeners.add(listener);
  const onLocal = (event: Event): void => listener((event as CustomEvent<LifecycleMessage>).detail);
  window.addEventListener('weave:popup-lifecycle', onLocal);
  return () => {
    listeners.delete(listener);
    window.removeEventListener('weave:popup-lifecycle', onLocal);
  };
}

export function ownerToken(): string {
  try {
    const existing = sessionStorage.getItem(OWNER_KEY);
    if (existing) return existing;
    const next = newId('ot-');
    sessionStorage.setItem(OWNER_KEY, next);
    return next;
  } catch {
    return newId('ot-');
  }
}

export function announceReady(windowId: string, token = ownerToken()): void {
  try {
    localStorage.setItem(READY_PREFIX + windowId, token);
  } catch {
    /* ignore */
  }
  postLifecycle({ type: 'ready', windowId, ownerToken: token });
}

export function waitForPopupReady(windowId: string, timeoutMs = 15_000): Promise<boolean> {
  return new Promise((resolve) => {
    let done = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let off: (() => void) | null = null;
    const finish = (ok: boolean): void => {
      if (done) return;
      done = true;
      if (timer) clearTimeout(timer);
      off?.();
      resolve(ok);
    };
    try {
      if (localStorage.getItem(READY_PREFIX + windowId) !== null) {
        finish(true);
        return;
      }
    } catch {
      /* ignore */
    }
    const onStorage = (event: StorageEvent): void => {
      if (event.key === READY_PREFIX + windowId && event.newValue !== null) finish(true);
    };
    window.addEventListener('storage', onStorage);
    off = (() => {
      const offLifecycle = subscribeLifecycle((msg) => {
        if (msg.type === 'ready' && msg.windowId === windowId) finish(true);
      });
      return () => {
        window.removeEventListener('storage', onStorage);
        offLifecycle();
      };
    })();
    timer = setTimeout(() => finish(false), timeoutMs);
  });
}

export interface OpenPopupResult {
  ok: boolean;
  reason?: 'blocked';
  windowId: string;
  record: PopupWindowRecord | null;
}

export interface OpenPopupOptions {
  viewport?: { w: number; h: number; mobile?: boolean };
  handoff?: PopupWindowRecord['handoff'];
}

export function openPopupWindow(kind: PopupKind, pane: PopupPane, opts: OpenPopupOptions = {}): OpenPopupResult {
  const record = createPopupWindow(kind, pane, { viewport: opts.viewport, handoff: opts.handoff });
  const route = kind === 'preview' ? ({ kind: 'preview-wall' } as const) : ({ kind: 'pane-frame' } as const);
  let win: Window | null = null;
  try {
    win = window.open(routeToPath(route), windowNameOf(kind, record.windowId), pickWindowFeatures(kind));
  } catch {
    win = null;
  }
  if (!win) {
    deletePopupWindow(record.windowId);
    return { ok: false, reason: 'blocked', windowId: record.windowId, record: null };
  }
  try {
    win.focus();
  } catch {
    /* ignore */
  }
  return { ok: true, windowId: record.windowId, record };
}

export function openPopupWindowWithPanes(
  kind: PopupKind,
  panes: PopupPane[],
  opts: OpenPopupOptions = {},
): OpenPopupResult {
  if (panes.length === 0) return { ok: false, reason: 'blocked', windowId: '', record: null };
  const first = panes[0]!;
  const created = createPopupWindow(kind, first, { viewport: opts.viewport, handoff: opts.handoff });
  for (const pane of panes.slice(1)) attachPopupPane(created.windowId, pane);
  const record = readPopupWindow(created.windowId) ?? created;
  const route = kind === 'preview' ? ({ kind: 'preview-wall' } as const) : ({ kind: 'pane-frame' } as const);
  let win: Window | null = null;
  try {
    win = window.open(routeToPath(route), windowNameOf(kind, record.windowId), pickWindowFeatures(kind));
  } catch {
    win = null;
  }
  if (!win) {
    deletePopupWindow(record.windowId);
    return { ok: false, reason: 'blocked', windowId: record.windowId, record: null };
  }
  try {
    win.focus();
  } catch {
    /* ignore */
  }
  return { ok: true, windowId: record.windowId, record };
}

export interface ClaimedPopup {
  record: PopupWindowRecord;
  token: string;
  cleanup: () => void;
}

export function claimPopupForPage(windowId: string): ClaimedPopup | null {
  const token = ownerToken();
  const record = claimPopupWindow(windowId, token);
  if (!record) return null;
  announceReady(windowId, token);
  const onPageHide = (): void => {
    const current = readPopupWindow(windowId);
    if (!current || current.state === 'closing') return;
    minimizePopupWindow(windowId);
    postLifecycle({ type: 'minimized', windowId });
  };
  const onPageShow = (event: PageTransitionEvent): void => {
    if (!event.persisted) return;
    const claimed = claimPopupWindow(windowId, token);
    if (claimed) announceReady(windowId, token);
  };
  window.addEventListener('pagehide', onPageHide);
  window.addEventListener('pageshow', onPageShow);
  const cleanup = (): void => {
    window.removeEventListener('pagehide', onPageHide);
    window.removeEventListener('pageshow', onPageShow);
  };
  return { record, token, cleanup };
}

export function focusPopupWindow(windowId: string): void {
  postLifecycle({ type: 'focus', windowId });
}

export function subscribeFocusRequest(windowId: string, onFocus: () => void): () => void {
  return subscribeLifecycle((msg) => {
    if (msg.type !== 'focus' || msg.windowId !== windowId) return;
    try {
      window.focus();
    } catch {
      /* ignore */
    }
    onFocus();
  });
}

export function closePopupWindowExplicit(windowId: string): void {
  closePopupWindow(windowId);
  postLifecycle({ type: 'close', windowId });
}
