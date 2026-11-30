import type { ReactNode } from 'react';
import { PathChip } from '@/components/ui/path-rich-card';

/** mdast 节点形（本插件只摸这几个字段；不引 @types/mdast）。 */
interface MdNode {
  type: string;
  value?: string;
  url?: string;
  children?: MdNode[];
}

/**
 * 气泡正文里的路径识别（纯前端，只改渲染不改文本）：remark 插件在 mdast 文本
 * 节点层把裸路径拆成 link 节点（伪协议 `weave-path:<sessionId>?p=<path>`）。
 * **渲染分两态**（气泡级富预览开关）：关着时 `PathLinkAnchor` 只输出原样文本
 * （不渲染成链接/卡片）；开着才把路径换成行内 chip 按钮块，点击走服务端
 * `/sessions/:id/file` 预览（文件夹直接开资源管理器）。识别面刻意收窄——只认
 * 「看起来就是个路径」的形状，普通散文含 `/` 的词不碰；渲染不查存在性——坏链
 * 点开如实报错，不阻塞渲染。
 *
 * 复制/分享不受影响：它们消费原始 `text`，替换只发生在 markdown 解析树里。
 */

/**
 * 跨平台路径识别的词法与判据（线性实现，**不要改回带嵌套量词的正则**——
 * `SEG+(sep SEG)+` 在长串无分隔符时会 O(n²) 回溯，几十 KB 正文能把页面卡死）：
 *  - 先按「词」切分（单量词 `TOKEN_RE`，线性），词 = 一段非空白/非引号括号/
 *    非中英标点的连续字符；
 *  - 再逐词判是不是路径：
 *    · 强前缀（盘符 `C:\`·`C:/`、`~`、`./`·`../`）——直接认；
 *    · 其余要求有分隔符且**两段以上**，每段只允许 ASCII 路径体字符
 *      （字母数字 `. _ - ~ @ $`）——`和/或者` 这种中文串被段字符闸挡掉；
 *      **两段纯字母**（`and/or`、`foo/bar`）更像散文，要求三段以上或有一段
 *      带数字/点（`src/index.ts`、`a-v2/b`）；单个 `/` 在散文里太常见，一段不认。
 *  行号后缀 `:42` / `:42-60` 由 trimEdge 剥离。
 */
const TOKEN_RE = /[^\s'"`<>()。，、；：！？]+/g;
/** 一段路径体字符（ASCII）：中文等非 ASCII 一律不算段，避免散文误报。 */
const SEG_RE = /^[A-Za-z0-9._~@$-]+$/;
/** 强前缀：盘符 / `~` / `./`·`../`。 */
const STRONG_RE = /^(?:[A-Za-z]:|~|\.{1,2})[\\/]/;

/** 结尾标点裁掉：句子收尾的句号/逗号/括号不是路径的一部分。行号后缀
 *  `:42` / `:42-60` 剥离进 `line`（富预览滚动锚点），只认文件名里有 `.` 的
 *  尾段——`版本号 2.1.287:42` 这类散文串不动。`tail` = 路径后残留的标点
 *  （行号后缀丢弃，只进 url）。 */
function trimEdge(m: string): { path: string; tail: string; line: number | null } {
  let s = m;
  let line: number | null = null;
  const lm = s.match(/:([0-9]{1,5})(?:-([0-9]{1,5}))?$/);
  if (lm && s.slice(0, s.length - lm[0].length).match(/[.\\\/][^.:\\\/]*$/)) {
    line = Number(lm[1]);
    s = s.slice(0, s.length - lm[0].length);
  }
  const trimmed = s.replace(/[.,;:'")\]}>…]+$/, '');
  return { path: trimmed, tail: s.slice(trimmed.length), line };
}

/** 一个词里是否是一个路径（是则返回切好的 path/tail/line）；否则 null。
 *  超长词直接放弃——真实路径不会这么长，也把最坏情况的 trimEdge 成本钉死
 *  （把 O(N) 的边界成本挡在门外，护栏同 linkify-it 的扫描循环常量化思路）。 */
function pathInToken(tok: string): { path: string; tail: string; line: number | null } | null {
  if (tok.length > 1024) return null;
  const t = trimEdge(tok);
  if (!t.path) return null;
  if (STRONG_RE.test(t.path)) return t;
  if (!/[\\/]/.test(t.path)) return null;
  let segments = 0;
  let fileish = false;
  for (const seg of t.path.split(/[\\/]/)) {
    if (seg.length === 0) continue;
    if (!SEG_RE.test(seg)) return null;
    if (/[0-9.]/.test(seg)) fileish = true;
    segments++;
  }
  // 裸路径两段以上才认；且两段纯字母（`and/or`、`foo/bar`）更像散文，要求
  // 三段以上或有一段带数字/点（`src/index.ts`、`a-v2/b`）——压掉英文斜杠短语。
  return segments >= 2 && (segments >= 3 || fileish) ? t : null;
}

/** 伪协议前缀（a 组件据它分流到 openSessionPath）。 */
export const WEAVE_PATH_SCHEME = 'weave-path:';

/** 气泡正文里是否识别得到路径（富预览开关只给带路径的气泡出图标）。 */
export function hasPathLike(text: string): boolean {
  TOKEN_RE.lastIndex = 0;
  for (const m of text.matchAll(TOKEN_RE)) {
    if (pathInToken(m[0]) !== null) return true;
  }
  return false;
}

/** 整串就是一个路径（行内 code 专用）：`packages/a.ts` 认，`const x = 1` 不认。 */
function isWholePathLike(v: string): boolean {
  if (/\s/.test(v)) return false;
  return pathInToken(v) !== null;
}

/** remark 插件工厂：`sessionId` 编进伪协议 url（a 组件点击时取回）。
 *  **返回 attacher**（`() => transformer`）：remarkPlugins 里的元素被 unified
 *  当 attacher 无参调用，直接给 transformer 会拿到 undefined 树而空转
 *  （2026-11-29 实机定位：此前的识别从未生效过）。 */
export function remarkPaths(sessionId: string): () => (tree: unknown) => void {
  const visit = (node: MdNode): void => {
    if (!node || !Array.isArray(node.children)) return;
    const out: MdNode[] = [];
    let changed = false;
    for (const child of node.children) {
      if (child.type === 'text' && typeof child.value === 'string') {
        const value = child.value;
        TOKEN_RE.lastIndex = 0;
        let last = 0;
        let any = false;
        for (const m of value.matchAll(TOKEN_RE)) {
          const hit = pathInToken(m[0]);
          if (!hit) continue;
          const idx = m.index ?? 0;
          if (idx > last) out.push({ type: 'text', value: value.slice(last, idx) });
          out.push({
            type: 'link',
            url: `${WEAVE_PATH_SCHEME}${encodeURIComponent(sessionId)}?p=${encodeURIComponent(hit.path)}${hit.line != null ? `&line=${hit.line}` : ''}`,
            children: [{ type: 'text', value: hit.path }],
          });
          if (hit.tail) out.push({ type: 'text', value: hit.tail });
          last = idx + m[0].length;
          any = true;
        }
        if (any) {
          if (last < value.length) out.push({ type: 'text', value: value.slice(last) });
          changed = true;
          continue;
        }
      }
      // 行内 code **整体就是一个路径**时（模型写路径习惯加反引号）也换 chip；
      // 带空格/不像路径的照旧原样。code 块内部仍不碰。
      if (child.type === 'inlineCode' && typeof child.value === 'string' && isWholePathLike(child.value)) {
        out.push({
          type: 'link',
          url: `${WEAVE_PATH_SCHEME}${encodeURIComponent(sessionId)}?p=${encodeURIComponent(child.value)}`,
          children: [{ type: 'text', value: child.value }],
        });
        changed = true;
        continue;
      }
      // 链接（含 weave-path 自己）与 code 内部不再下钻——链接文字里嵌套没意义
      if (child && child.type !== 'link' && child.type !== 'code' && child.type !== 'inlineCode') {
        visit(child);
      }
      out.push(child);
    }
    if (changed) node.children = out;
  };
  return () => (tree) => visit((tree ?? { type: 'root' }) as MdNode);
}

/** a 组件：weave-path: 伪协议 → 富预览开关**关着时原样文本**（不渲染成链接），
 *  开着时才渲染成行内 chip 按钮块（类型图标+文件名，tooltip 原始路径，点击
 *  modal / 文件夹直开）；普通外链照常新页签。 */
export function PathLinkAnchor(
  props: Record<string, unknown> & { children?: ReactNode; rich?: boolean },
): ReactNode {
  const href = typeof props.href === 'string' ? props.href : '';
  if (!href.startsWith(WEAVE_PATH_SCHEME)) {
    return <a {...props} target="_blank" rel="noreferrer" />;
  }
  const rest = href.slice(WEAVE_PATH_SCHEME.length);
  const q = rest.indexOf('?');
  const sessionId = q >= 0 ? decodeURIComponent(rest.slice(0, q)) : null;
  const query = q >= 0 ? new URLSearchParams(rest.slice(q + 1)) : null;
  const path = query ? (query.get('p') ?? '') : rest;
  const line = query?.get('line') != null ? Number(query.get('line')) : null;
  if (!sessionId || !props.rich) return <span className="break-all">{props.children ?? path}</span>;
  return <PathChip sessionId={sessionId} path={path} line={line} />;
}
