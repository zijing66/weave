import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from 'react';
import { clientOfScreen, hitTestPane, type DropSide, type LayoutGeometry } from './core/pane-layout';
import { popupSync, type RemoteDrag } from './core/sync';
import type { PopupKind } from './core/types';

export interface LocalPaneDrag {
  paneId: string;
  over: { target: string; side: DropSide } | null;
}

export interface PaneDropInfo {
  paneId: string;
  over: { target: string; side: DropSide } | null;
  win: { winId: string; self: boolean } | null;
  screenX: number;
  screenY: number;
}

export function usePaneDrag(opts: {
  geo: LayoutGeometry | null;
  holderRef: RefObject<HTMLDivElement | null>;
  syncKind?: PopupKind;
  onDrop: (info: PaneDropInfo) => void;
}) {
  const { geo, holderRef, syncKind, onDrop } = opts;
  const [drag, setDrag] = useState<LocalPaneDrag | null>(null);
  const dragRef = useRef<LocalPaneDrag | null>(null);
  const [remoteDrag, setRemoteDrag] = useState<RemoteDrag | null>(null);

  useEffect(() => {
    if (!syncKind) return;
    popupSync.start();
    return popupSync.onRemoteDrag((next) => {
      if (next && next.kind !== syncKind) return;
      setRemoteDrag(next);
    });
  }, [syncKind]);

  const hitTest = useCallback(
    (clientX: number, clientY: number): { target: string; side: DropSide } | null => {
      const holder = holderRef.current;
      if (!geo || !holder) return null;
      return hitTestPane(geo, holder.getBoundingClientRect(), clientX, clientY);
    },
    [geo, holderRef],
  );

  const beginDrag = useCallback((paneId: string, e: React.PointerEvent) => {
    if (e.button !== 0) return;
    if ((e.target as HTMLElement).closest('button,input,textarea,select,a,[contenteditable],[role=separator]')) return;
    popupSync.discover();
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    const next: LocalPaneDrag = { paneId, over: null };
    dragRef.current = next;
    setDrag(next);
  }, []);

  const onDragMove = useCallback(
    (paneId: string, e: React.PointerEvent) => {
      const cur = dragRef.current;
      if (!cur || cur.paneId !== paneId) return;
      if (syncKind) popupSync.broadcastDragPoint(e.screenX, e.screenY, syncKind);
      const over = hitTest(e.clientX, e.clientY);
      const next = { paneId, over: over && over.target !== paneId ? over : null };
      dragRef.current = next;
      setDrag(next);
    },
    [hitTest, syncKind],
  );

  const onDragEnd = useCallback(
    (paneId: string, e: React.PointerEvent) => {
      const cur = dragRef.current;
      dragRef.current = null;
      setDrag(null);
      if (syncKind) popupSync.endDrag();
      if (!cur) return;
      const win = popupSync.windowAt(e.screenX, e.screenY);
      onDrop({ paneId, over: cur.over, win, screenX: e.screenX, screenY: e.screenY });
    },
    [onDrop, syncKind],
  );

  const remoteHit = useMemo(() => {
    if (!remoteDrag || !geo || !holderRef.current) return null;
    const c = clientOfScreen(remoteDrag.screenX, remoteDrag.screenY);
    return hitTest(c.x, c.y);
  }, [remoteDrag, geo, holderRef, hitTest]);

  const remoteOver = useMemo(() => {
    if (!remoteDrag || typeof window === 'undefined') return false;
    const b = {
      x: window.screenX + Math.max(0, (window.outerWidth - window.innerWidth) / 2),
      y: window.screenY + (window.outerHeight - window.innerHeight),
    };
    return (
      remoteDrag.screenX >= b.x &&
      remoteDrag.screenX <= b.x + window.innerWidth &&
      remoteDrag.screenY >= b.y &&
      remoteDrag.screenY <= b.y + window.innerHeight
    );
  }, [remoteDrag]);

  return { drag, beginDrag, onDragMove, onDragEnd, hitTest, remoteDrag, remoteHit, remoteOver };
}
