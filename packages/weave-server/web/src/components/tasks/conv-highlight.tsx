import { createContext, useContext, useEffect, useRef, type ReactNode, type RefObject } from 'react';

const HIGHLIGHT_NAME = 'weave-conv-find';

const ConvHighlightContext = createContext('');

let sharedHighlight: Highlight | null | undefined;

function getSharedHighlight(): Highlight | null {
  if (sharedHighlight !== undefined) return sharedHighlight;
  if (typeof CSS === 'undefined' || typeof Highlight === 'undefined' || !CSS.highlights) {
    sharedHighlight = null;
    return null;
  }
  const hl = new Highlight();
  CSS.highlights.set(HIGHLIGHT_NAME, hl);
  sharedHighlight = hl;
  return hl;
}

/** 大小写不敏感的子串命中区间（[start, end)）。 */
export function matchRangesInText(text: string, query: string): Array<[number, number]> {
  const q = query.trim().toLowerCase();
  if (!q) return [];
  const hay = text.toLowerCase();
  const out: Array<[number, number]> = [];
  let at = 0;
  for (;;) {
    const i = hay.indexOf(q, at);
    if (i < 0) break;
    out.push([i, i + q.length]);
    at = i + q.length;
  }
  return out;
}

function useConvSearchHighlight(ref: RefObject<HTMLElement | null>, query: string): void {
  const q = query.trim();
  useEffect(() => {
    const root = ref.current;
    if (!root || !q) return;
    const hl = getSharedHighlight();
    if (!hl) return;
    let ranges: Range[] = [];
    let raf = 0;
    const apply = (): void => {
      for (const r of ranges) hl.delete(r);
      ranges = [];
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        const text = node.textContent ?? '';
        for (const [start, end] of matchRangesInText(text, q)) {
          const range = document.createRange();
          range.setStart(node, start);
          range.setEnd(node, end);
          hl.add(range);
          ranges.push(range);
        }
      }
    };
    apply();
    const mo = new MutationObserver(() => {
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(apply);
    });
    mo.observe(root, { childList: true, subtree: true, characterData: true });
    return () => {
      mo.disconnect();
      cancelAnimationFrame(raf);
      for (const r of ranges) hl.delete(r);
    };
  }, [ref, q]);
}

export function ConvSearchHighlightProvider({
  query,
  children,
}: {
  query: string;
  children: ReactNode;
}) {
  return <ConvHighlightContext.Provider value={query}>{children}</ConvHighlightContext.Provider>;
}

/** 包住气泡正文区域：筛选词命中处用 CSS Custom Highlight API 上黄底（不改 DOM）。 */
export function HighlightArea({
  className,
  children,
}: {
  className?: string;
  children: ReactNode;
}) {
  const query = useContext(ConvHighlightContext);
  const ref = useRef<HTMLDivElement | null>(null);
  useConvSearchHighlight(ref, query);
  return (
    <div ref={ref} className={className}>
      {children}
    </div>
  );
}
