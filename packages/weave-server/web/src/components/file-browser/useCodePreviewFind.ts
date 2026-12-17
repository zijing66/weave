import { useCallback, useRef, useState, type Dispatch, type MutableRefObject, type SetStateAction } from 'react';
import { SearchCursor } from '@codemirror/search';
import { EditorView } from '@codemirror/view';
import { setFindRanges } from './code-preview';

export interface PreviewFindController {
  bar: 'find' | 'line' | null;
  setBar: Dispatch<SetStateAction<'find' | 'line' | null>>;
  find: string;
  setFind: Dispatch<SetStateAction<string>>;
  matchCase: boolean;
  setMatchCase: Dispatch<SetStateAction<boolean>>;
  jump: string;
  setJump: Dispatch<SetStateAction<string>>;
  hits: number | null;
  viewRef: MutableRefObject<EditorView | null>;
  runFind: (q: string) => void;
  stepMatch: (step: 1 | -1) => void;
  jumpTo: () => void;
  toggleMatchCase: () => void;
  reset: () => void;
}

/** 预览查找 / 跳行域：小工具条状态与 CodeMirror 选区驱动（文件选择器与浏览器共用）。 */
export function useCodePreviewFind(): PreviewFindController {
  const [bar, setBar] = useState<'find' | 'line' | null>(null);
  const [find, setFind] = useState('');
  /** 查找大小写敏感开关：默认不敏感（Aa 按钮切）。 */
  const [matchCase, setMatchCase] = useState(false);
  const [jump, setJump] = useState('');
  const [hits, setHits] = useState<number | null>(null);
  const viewRef = useRef<EditorView | null>(null);

  /** 全文命中（一次扫描同时供计数与前后跳；预览上限 1MB，够快）。
   *  默认大小写不敏感，bar 上的 Aa 按钮切敏感。 */
  const matchesOf = (view: EditorView, q: string): { from: number; to: number }[] => {
    const out: { from: number; to: number }[] = [];
    for (
      // 敏感 = 恒等 normalize（不折大小写）；缺省 normalize 自带 toLowerCase（不敏感）
      const cur = new SearchCursor(view.state.doc, q, 0, undefined, matchCase ? (s) => s : undefined);
      !cur.next().done;
    ) {
      out.push({ from: cur.value.from, to: cur.value.to });
    }
    return out;
  };

  const selectAt = (view: EditorView, m: { from: number; to: number }): void => {
    view.dispatch({
      selection: { anchor: m.from, head: m.to },
      effects: EditorView.scrollIntoView(m.from, { y: 'center' }),
    });
  };

  /** 打字时只落到「光标之后最近的那处」——跟着每次输入往后跳会跳过前几处。
   *  高亮走自绘层（CodePreview 的 findHighlighter），区间由这里推给它。 */
  const runFind = (q: string): void => {
    const view = viewRef.current;
    if (!view) return;
    if (!q) {
      view.dispatch({ effects: setFindRanges.of(null) });
      setHits(null);
      return;
    }
    const all = matchesOf(view, q);
    view.dispatch({ effects: setFindRanges.of(all) });
    setHits(all.length);
    if (all.length === 0) return;
    const from = view.state.selection.main.from;
    selectAt(view, all.find((m) => m.from >= from) ?? all[0]!);
  };

  const stepMatch = (step: 1 | -1): void => {
    const view = viewRef.current;
    if (!view || !find) return;
    const all = matchesOf(view, find);
    if (all.length === 0) return;
    const main = view.state.selection.main;
    const at = all.findIndex((m) => m.from === main.from && m.to === main.to);
    selectAt(view, all[at < 0 ? 0 : (at + step + all.length) % all.length]!);
  };

  /** 跳到行：选中整行并居中。 */
  const jumpTo = (): void => {
    const view = viewRef.current;
    const n = Number(jump.trim());
    if (!view || !Number.isInteger(n) || n < 1) return;
    const line = view.state.doc.line(Math.min(n, view.state.doc.lines));
    view.dispatch({
      selection: { anchor: line.from, head: line.to },
      effects: EditorView.scrollIntoView(line.from, { y: 'center' }),
    });
  };

  const toggleMatchCase = (): void => {
    const next = !matchCase;
    setMatchCase(next);
    if (find) runFind(find);
  };

  const reset = useCallback((): void => {
    setBar(null);
    setFind('');
    setJump('');
    setHits(null);
  }, []);

  return {
    bar,
    setBar,
    find,
    setFind,
    matchCase,
    setMatchCase,
    jump,
    setJump,
    hits,
    viewRef,
    runFind,
    stepMatch,
    jumpTo,
    toggleMatchCase,
    reset,
  };
}
