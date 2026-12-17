import { useCallback, useEffect, useState, type RefObject } from 'react';
import { quoteIsBlock, quoteWrap } from './conv-widgets';

/**
 * 划选引用域：选区快照（selectionchange 防抖）+ 常驻「引用」按钮 + 空格快捷。
 * 快照在事件里取好（click/keydown 里 selection 可能已被那一击收掉）；多扇同开时
 * 按 anchorNode 归属本扇气泡区，别的扇选的字本扇不接。
 */
export function useConvQuote(deps: {
  selecting: boolean;
  threadRef: RefObject<HTMLDivElement | null>;
  insertText: (text: string) => void;
}) {
  const { selecting, threadRef, insertText } = deps;
  const [quoteSel, setQuoteSel] = useState<string | null>(null);
  useEffect(() => {
    if (selecting) return;
    let timer = 0;
    const read = (): void => {
      const sel = window.getSelection();
      const text = sel?.toString() ?? '';
      const host = threadRef.current;
      if (!sel || sel.isCollapsed || !text.trim() || !host) {
        setQuoteSel(null);
        return;
      }
      const anchor = sel.anchorNode;
      if (!anchor || !host.contains(anchor.nodeType === 1 ? anchor : anchor.parentNode)) {
        setQuoteSel(null);
        return;
      }
      setQuoteSel(text);
    };
    const onChange = (): void => {
      window.clearTimeout(timer);
      timer = window.setTimeout(read, 200);
    };
    document.addEventListener('selectionchange', onChange);
    return () => {
      document.removeEventListener('selectionchange', onChange);
      window.clearTimeout(timer);
    };
  }, [selecting, threadRef]);

  /** 引用快照文本进输入框（智能格式），收快照。常驻按钮与空格快捷共用。 */
  const quoteSelection = useCallback((): void => {
    if (!quoteSel) return;
    insertText(quoteWrap(quoteSel, quoteIsBlock(quoteSel)));
    setQuoteSel(null);
  }, [quoteSel, insertText]);

  // 空格快捷：气泡区有选区时，Space = 引用（输入框内的正常打字不受影响——
  // 那时选区已不在气泡区，快照已清）。
  useEffect(() => {
    if (!quoteSel) return;
    const onKey = (e: KeyboardEvent): void => {
      if (e.key !== ' ' || e.ctrlKey || e.altKey || e.metaKey) return;
      const target = e.target as HTMLElement | null;
      // 焦点在输入控件里时空格归打字（选区在气泡区的判据已保证快照非空，但
      // 焦点可能已经在按钮上——按钮空格是「按下它」，也放行引用）
      if (target && target !== document.body && !(target instanceof HTMLButtonElement)) return;
      e.preventDefault();
      quoteSelection();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [quoteSel, quoteSelection]);

  return { quoteSel, quoteSelection };
}
