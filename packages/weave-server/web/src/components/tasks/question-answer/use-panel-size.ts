import { useEffect, useRef, useState } from 'react';
import { clampSize, loadSize, saveSize, type PanelSize } from './core';

export function usePanelSize(mode: 'plain' | 'preview') {
  const [size, setSize] = useState<PanelSize>(() => loadSize(mode));
  useEffect(() => setSize(loadSize(mode)), [mode]);
  const panelRef = useRef<HTMLDivElement | null>(null);
  const grip = useRef<{ x: number; y: number; w: number; h: number } | null>(null);

  const onGripDown = (e: React.PointerEvent<HTMLDivElement>): void => {
    const box = panelRef.current?.getBoundingClientRect();
    grip.current = { x: e.clientX, y: e.clientY, w: size.w, h: size.h || Math.round(box?.height ?? 0) };
    e.currentTarget.setPointerCapture(e.pointerId);
  };
  const onGripMove = (e: React.PointerEvent<HTMLDivElement>): void => {
    const g = grip.current;
    if (!g) return;
    setSize(clampSize(g.w + (e.clientX - g.x), g.h + (e.clientY - g.y)));
  };
  const onGripUp = (): void => {
    if (!grip.current) return;
    grip.current = null;
    setSize((s) => {
      saveSize(mode, s);
      return s;
    });
  };

  return { panelRef, size, onGripDown, onGripMove, onGripUp };
}
