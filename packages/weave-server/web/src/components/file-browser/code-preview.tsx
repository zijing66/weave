import { useEffect, useRef, type MutableRefObject } from 'react';
import {
  Compartment,
  EditorState,
  type Extension,
  RangeSet,
  RangeSetBuilder,
  StateEffect,
  StateField,
} from '@codemirror/state';
import { Decoration, EditorView, drawSelection, lineNumbers } from '@codemirror/view';
import { useTheme } from '@/lib/theme';

/** 只读代码视图的样式：底透明，跟着父容器走。色值全取 CSS 变量（`data-theme`
 *  一翻就跟着翻）——写死浅色字在浅色主题下就是一片看不清。`dark` 只决定
 *  CodeMirror 自己的兜底色（光标等），跟着主题走。 */
export const cmTheme = (dark: boolean): Extension =>
  EditorView.theme(
    {
      '&': { height: '100%', fontSize: '0.6875rem', color: 'rgb(var(--w-neutral-300))', backgroundColor: 'transparent' },
      '&.cm-focused': { outline: 'none' },
      '.cm-scroller': {
        fontFamily: "'Weave Mono', ui-monospace, Menlo, Consolas, monospace",
        lineHeight: '1.5',
        overflow: 'auto',
      },
      '.cm-content': { padding: '4px 0' },
      '.cm-gutters': { backgroundColor: 'transparent', border: 'none', color: 'rgb(var(--w-neutral-600))' },
      // 行号是「点我」的：给个手的指针，不然没人知道它能点
      '.cm-lineNumbers .cm-gutterElement': { padding: '0 8px 0 6px', cursor: 'pointer' },
      '.cm-activeLineGutter': { backgroundColor: 'transparent' },
      '.cm-activeLine': { backgroundColor: 'transparent' },
      // 失焦也要看得见选中（点行号之后焦点多半在别处）
      '.cm-selectionBackground, &.cm-focused .cm-selectionBackground, .cm-content ::selection': {
        backgroundColor: 'rgb(var(--w-blue-500) / 0.32)',
      },
      '.cm-searchMatch': { backgroundColor: 'rgb(var(--w-amber-400) / 0.35)' },
      '.cm-searchMatch.cm-searchMatch-selected': { backgroundColor: 'rgb(var(--w-amber-400) / 0.6)' },
    },
    { dark },
  );

/** 主题翻的时候只重配这一格，不重建视图（重建会丢滚动位置与选区）。 */
export const themeConf = new Compartment();
/** 自动换行开关的 compartment：预览工具条上那枚切换按钮改它。 */
const wrapConf = new Compartment();

/** 自绘查找高亮：`@codemirror/search` 的高亮**只在它自己的面板打开时才画**
 *  （源码 `highlight({query, panel})` 开头 `if (!panel …) return Decoration.none`），
 *  而这里查找是程序化的、面板从不开 ⇒ 高亮恒空（活体复现：计数有、跳转有、
 *  看不见）。命中区间由组件层用这个 effect 推进来，扩展只管画。 */
export const setFindRanges = StateEffect.define<{ from: number; to: number }[] | null>();

const findHighlighter = StateField.define<RangeSet<Decoration>>({
  create: () => RangeSet.empty,
  update(ranges, tr) {
    for (const e of tr.effects) if (e.is(setFindRanges)) {
      if (!e.value) return RangeSet.empty;
      const builder = new RangeSetBuilder<Decoration>();
      for (const m of [...e.value].sort((a, b) => a.from - b.from)) {
        builder.add(m.from, m.to, Decoration.mark({ class: 'cm-searchMatch' }));
      }
      return builder.finish();
    }
    return tr.docChanged ? RangeSet.empty : ranges;
  },
  provide: (f) => EditorView.decorations.from(f),
});

/** 只读代码视图。`viewRef` 由父组件持有：查找与跳行都要拿它现算。 */
export function CodePreview({
  text,
  lines,
  viewRef,
  onGutterClick,
  wrap = true,
}: {
  text: string;
  lines: { start: number; end: number } | null;
  viewRef: MutableRefObject<EditorView | null>;
  onGutterClick: (line: number) => void;
  /** 自动换行开关：预览工具条上那枚切换按钮改它。 */
  wrap?: boolean;
}) {
  const hostRef = useRef<HTMLDivElement>(null);
  const theme = useTheme();
  /** 回调每次渲染都是新的，扩展只装一次——用 ref 转一手，别让扩展跟着重建。 */
  const clickRef = useRef(onGutterClick);
  clickRef.current = onGutterClick;

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    const view = new EditorView({
      parent: host,
      state: EditorState.create({
        doc: '',
        extensions: [
          lineNumbers({
            domEventHandlers: {
              // 返回 true = 吃掉默认行为：光标位置归我们自己摆（整行选中）。
              // 这里拿到的是块信息（`from` = 该行起点），行号要自己按文档算。
              mousedown: (view: EditorView, block: { from: number }) => {
                clickRef.current(view.state.doc.lineAt(block.from).number);
                return true;
              },
            },
          }),
          drawSelection(),
          // 查找高亮走上面的自绘层（search() 扩展的高亮只在它面板打开时才画）。
          findHighlighter,
          wrapConf.of(wrap ? EditorView.lineWrapping : []),
          EditorView.editable.of(false),
          themeConf.of(cmTheme(theme === 'dark')),
        ],
      }),
    });
    viewRef.current = view;
    return () => {
      view.destroy();
      viewRef.current = null;
    };
    // 挂载那一次按当下主题建；之后换主题走下面那格重配，视图不重建
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [viewRef]);

  useEffect(() => {
    viewRef.current?.dispatch({ effects: themeConf.reconfigure(cmTheme(theme === 'dark')) });
  }, [theme]);

  // 自动换行开关：reconfigure 到 wrapCompartment
  useEffect(() => {
    viewRef.current?.dispatch({ effects: wrapConf.reconfigure(wrap ? EditorView.lineWrapping : []) });
  }, [wrap, viewRef]);

  // 换文件：整篇换掉并回到顶部，上一份的查找高亮随之作废
  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    view.dispatch({
      changes: { from: 0, to: view.state.doc.length, insert: text },
      selection: { anchor: 0 },
      effects: setFindRanges.of(null),
    });
    view.scrollDOM.scrollTop = 0;
  }, [text, viewRef]);

  // 行选区 → 编辑器选区（整行，含行尾），并把视口带过去
  useEffect(() => {
    const view = viewRef.current;
    if (!view || !lines) return;
    const doc = view.state.doc;
    const from = doc.line(Math.min(lines.start, doc.lines)).from;
    const to = doc.line(Math.min(lines.end, doc.lines)).to;
    view.dispatch({ selection: { anchor: from, head: to }, scrollIntoView: true });
  }, [lines, text, viewRef]);

  return <div ref={hostRef} className="min-h-0 flex-1 overflow-hidden" />;
}
