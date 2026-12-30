import { useEffect, useRef, type PointerEvent as ReactPointerEvent, type RefObject } from 'react';
import { cssPx } from '@/lib/font-scale';
import { DRAGGABLE_CHIP_SELECTOR, serializeDraft } from './draft-editor';
import { chipPad, cleanupChipSeam } from './draft-chips';

const DRAG_THRESHOLD_PX = 4;

interface DropRect {
  left: number;
  top: number;
  height: number;
}

interface DropTarget {
  range: Range;
  rect: DropRect;
}

type CaretDoc = Document & {
  caretRangeFromPoint?: (x: number, y: number) => Range | null;
  caretPositionFromPoint?: (x: number, y: number) => { offsetNode: Node; offset: number } | null;
};

const chipEdgeRect = (chip: HTMLElement, before: boolean): DropRect => {
  const r = chip.getBoundingClientRect();
  return { left: before ? r.left : r.right, top: r.top, height: r.height };
};

const rangeRectOf = (range: Range): DOMRect | null => {
  const rects = range.getClientRects();
  for (const r of Array.from(rects)) if (r.height > 0) return r;
  const r = range.getBoundingClientRect();
  return r.height > 0 || r.width > 0 ? r : null;
};

const charEdgeRect = (node: Text, offset: number, atEnd: boolean): DropRect | null => {
  const v = node.nodeValue ?? '';
  if (v.length === 0) return null;
  const r = document.createRange();
  if (atEnd) {
    if (offset <= 0) return null;
    r.setStart(node, offset - 1);
    r.setEnd(node, offset);
  } else {
    if (offset >= v.length) return null;
    r.setStart(node, offset);
    r.setEnd(node, offset + 1);
  }
  const rect = r.getClientRects()[0] ?? r.getBoundingClientRect();
  if (!rect || rect.height <= 0) return null;
  return { left: atEnd ? rect.right : rect.left, top: rect.top, height: rect.height };
};

const caretRectOf = (range: Range, fallback: DropRect): DropRect => {
  const c = range.startContainer;
  const off = range.startOffset;
  if (c.nodeType === 3) {
    const t = c as Text;
    const v = t.nodeValue ?? '';
    const rect = off < v.length ? charEdgeRect(t, off, false) : charEdgeRect(t, off, true);
    if (rect) return rect;
  } else if (c.nodeType === 1) {
    const kids = c.childNodes;
    const next = kids[off] ?? null;
    const prev = kids[off - 1] ?? null;
    if (next?.nodeType === 3) {
      const rect = charEdgeRect(next as Text, 0, false);
      if (rect) return rect;
    }
    if (prev?.nodeType === 3) {
      const t = prev as Text;
      const rect = charEdgeRect(t, (t.nodeValue ?? '').length, true);
      if (rect) return rect;
    }
    const el = (next?.nodeType === 1 ? next : prev?.nodeType === 1 ? prev : null) as HTMLElement | null;
    if (el) {
      const r = el.getBoundingClientRect();
      if (r.height > 0) return { left: next ? r.left : r.right, top: r.top, height: r.height };
    }
  }
  const rect = rangeRectOf(range);
  if (rect) return { left: rect.left, top: rect.top, height: rect.height };
  return fallback;
};

const caretAtPoint = (x: number, y: number): Range | null => {
  const doc = document as CaretDoc;
  if (typeof doc.caretRangeFromPoint === 'function') {
    const r = doc.caretRangeFromPoint(x, y);
    if (r) return r;
  }
  if (typeof doc.caretPositionFromPoint === 'function') {
    const p = doc.caretPositionFromPoint(x, y);
    if (p?.offsetNode) {
      const r = document.createRange();
      r.setStart(p.offsetNode, p.offset);
      r.collapse(true);
      return r;
    }
  }
  return null;
};

const fallbackIndicatorRect = (el: HTMLElement, y: number): DropRect => {
  const er = el.getBoundingClientRect();
  const height = 16;
  const top = Math.min(Math.max(y - height / 2, er.top + 2), Math.max(er.top + 2, er.bottom - height - 2));
  return { left: er.left + 8, top, height };
};

const computeDropTarget = (
  el: HTMLDivElement,
  clientX: number,
  clientY: number,
): DropTarget | null => {
  const er = el.getBoundingClientRect();
  if (clientX < er.left || clientX > er.right || clientY < er.top || clientY > er.bottom) return null;
  const hit = document.elementFromPoint(clientX, clientY);
  const hitChip = hit instanceof Element ? hit.closest(DRAGGABLE_CHIP_SELECTOR) : null;
  if (hitChip instanceof HTMLElement && el.contains(hitChip)) {
    const r = hitChip.getBoundingClientRect();
    const before = clientX < r.left + r.width / 2;
    const range = document.createRange();
    if (before) range.setStartBefore(hitChip);
    else range.setStartAfter(hitChip);
    range.collapse(true);
    return { range, rect: chipEdgeRect(hitChip, before) };
  }
  const range = caretAtPoint(clientX, clientY);
  if (!range) {
    const end = document.createRange();
    end.selectNodeContents(el);
    end.collapse(false);
    return { range: end, rect: fallbackIndicatorRect(el, clientY) };
  }
  if (!el.contains(range.startContainer)) return null;
  const nodeEl =
    range.startContainer.nodeType === 1
      ? (range.startContainer as Element)
      : range.startContainer.parentElement;
  const aroundChip = nodeEl?.closest?.(DRAGGABLE_CHIP_SELECTOR) ?? null;
  if (aroundChip instanceof HTMLElement && el.contains(aroundChip)) {
    const r = aroundChip.getBoundingClientRect();
    const before = clientX < r.left + r.width / 2;
    const snap = document.createRange();
    if (before) snap.setStartBefore(aroundChip);
    else snap.setStartAfter(aroundChip);
    snap.collapse(true);
    return { range: snap, rect: chipEdgeRect(aroundChip, before) };
  }
  return { range, rect: caretRectOf(range, fallbackIndicatorRect(el, clientY)) };
};

/** 给定视口坐标求输入框内插入点（拖文件进来时用）；框外返回 null。 */
export const caretRangeAtPoint = (el: HTMLDivElement, x: number, y: number): Range | null =>
  computeDropTarget(el, x, y)?.range ?? null;

const moveChipToRange = (el: HTMLDivElement, chip: HTMLElement, range: Range): boolean => {
  if (!el.contains(chip) || chip.contains(range.startContainer)) return false;
  const marker = document.createComment('weave-chip-drop');
  const dest = range.cloneRange();
  dest.collapse(true);
  dest.insertNode(marker);
  const prev = chip.previousSibling;
  const next = chip.nextSibling;
  chip.remove();
  cleanupChipSeam(prev, next);
  const atMarker = document.createRange();
  atMarker.setStartBefore(marker);
  atMarker.collapse(true);
  const [lead, trail] = chipPad(atMarker);
  const frag = document.createDocumentFragment();
  lead.forEach((n) => frag.appendChild(n));
  frag.appendChild(chip);
  trail.forEach((n) => frag.appendChild(n));
  marker.replaceWith(frag);
  const tail = trail[trail.length - 1] ?? chip;
  const after = document.createRange();
  after.setStartAfter(tail);
  after.collapse(true);
  el.focus({ preventScroll: true });
  const sel = window.getSelection();
  sel?.removeAllRanges();
  sel?.addRange(after);
  return true;
};

/** 胶囊鼠标拖动（五类胶囊 + 上传占位共用）：指针事件委托在输入框容器上，
 *  dragover 时用一条蓝色竖线标出落点；松手按 chipPad 规则补齐两侧空格并收掉
 *  原位置多余空白。触屏不做。 */
export function useChipDrag(deps: {
  draftRef: RefObject<HTMLDivElement | null>;
  setDraft: (text: string) => void;
}) {
  const { draftRef, setDraft } = deps;
  const indicatorRef = useRef<HTMLDivElement>(null);
  const suppressClick = useRef(false);
  const cleanupRef = useRef<(() => void) | null>(null);

  const hideIndicator = (): void => {
    const ind = indicatorRef.current;
    if (ind) ind.style.display = 'none';
  };

  const showIndicator = (target: DropTarget, el: HTMLElement): void => {
    const ind = indicatorRef.current;
    const host = ind?.parentElement;
    if (!ind || !host) return;
    const hr = host.getBoundingClientRect();
    const er = el.getBoundingClientRect();
    const height = Math.max(12, cssPx(target.rect.height) || 16);
    const maxHeight = Math.max(12, cssPx(er.height));
    const h = Math.min(height, maxHeight);
    const left = Math.max(0, Math.min(cssPx(hr.width), cssPx(target.rect.left - hr.left)));
    const top = Math.max(0, Math.min(Math.max(0, cssPx(hr.height) - h), cssPx(target.rect.top - hr.top)));
    ind.style.display = 'block';
    ind.style.left = `${left - 1}px`;
    ind.style.top = `${top}px`;
    ind.style.height = `${h}px`;
  };

  useEffect(() => () => cleanupRef.current?.(), []);

  const onPointerDown = (e: ReactPointerEvent<HTMLDivElement>): void => {
    if (e.button !== 0 || e.pointerType === 'touch') return;
    cleanupRef.current?.();
    const el = draftRef.current;
    if (!el) return;
    const startTarget = e.target as Element | null;
    const chip = startTarget?.closest?.(DRAGGABLE_CHIP_SELECTOR);
    if (!(chip instanceof HTMLElement) || !el.contains(chip)) return;

    const pointerId = e.pointerId;
    const startX = e.clientX;
    const startY = e.clientY;
    let active = false;
    let target: DropTarget | null = null;
    const prevUserSelect = document.body.style.userSelect;
    const prevCursor = document.body.style.cursor;
    let cleaned = false;

    const cleanup = (): void => {
      if (cleaned) return;
      cleaned = true;
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onCancel);
      window.removeEventListener('keydown', onKey, true);
      window.removeEventListener('blur', onCancelWindow);
      cleanupRef.current = null;
      if (active) {
        chip.style.opacity = '';
        chip.style.cursor = '';
        chip.style.pointerEvents = '';
        document.body.style.userSelect = prevUserSelect;
        document.body.style.cursor = prevCursor;
      }
      hideIndicator();
    };

    const onMove = (ev: PointerEvent): void => {
      if (ev.pointerId !== pointerId) return;
      if (!active) {
        if (Math.hypot(ev.clientX - startX, ev.clientY - startY) < DRAG_THRESHOLD_PX) return;
        active = true;
        chip.style.opacity = '0.4';
        chip.style.cursor = 'grabbing';
        chip.style.pointerEvents = 'none';
        document.body.style.userSelect = 'none';
        document.body.style.cursor = 'grabbing';
        window.getSelection()?.removeAllRanges();
      }
      ev.preventDefault();
      target = computeDropTarget(el, ev.clientX, ev.clientY);
      if (target) showIndicator(target, el);
      else hideIndicator();
    };

    const onUp = (ev: PointerEvent): void => {
      if (ev.pointerId !== pointerId) return;
      const finalTarget = target;
      const wasActive = active;
      cleanup();
      if (!wasActive) return;
      suppressClick.current = true;
      window.setTimeout(() => {
        suppressClick.current = false;
      }, 0);
      if (finalTarget && moveChipToRange(el, chip, finalTarget.range)) setDraft(serializeDraft(el));
    };

    const onCancel = (ev: PointerEvent): void => {
      if (ev.pointerId !== pointerId) return;
      cleanup();
    };
    const onCancelWindow = (): void => cleanup();
    const onKey = (ev: KeyboardEvent): void => {
      if (ev.key !== 'Escape') return;
      ev.preventDefault();
      ev.stopPropagation();
      if (active) suppressClick.current = true;
      cleanup();
      window.setTimeout(() => {
        suppressClick.current = false;
      }, 0);
    };

    cleanupRef.current = cleanup;
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onCancel);
    window.addEventListener('keydown', onKey, true);
    window.addEventListener('blur', onCancelWindow);
  };

  const consumeDragClick = (): boolean => {
    if (!suppressClick.current) return false;
    suppressClick.current = false;
    return true;
  };

  return { indicatorRef, onPointerDown, consumeDragClick };
}
