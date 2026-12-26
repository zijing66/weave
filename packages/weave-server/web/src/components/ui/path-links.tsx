import type { ReactNode } from 'react';
import { unified } from 'unified';
import remarkParse from 'remark-parse';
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

/** 路径命中：`path` 进伪协议 url，`tail` 是路径后残留的原文（保证渲染不改字），
 *  `lead` 是路径前的宿主引用符（`@`——渲染时在 link 之前原位输出，进了 tail
 *  就会跑到路径后面去），`line` 是行号后缀（chip 显示 `:行`，富预览滚到该行）。 */
export interface PathHit {
  path: string;
  tail: string;
  lead: string;
  line: number | null;
}

/**
 * 跨平台路径识别的词法与判据（线性实现，**不要改回带嵌套量词的正则**——
 * `SEG+(sep SEG)+` 在长串无分隔符时会 O(n²) 回溯，几十 KB 正文能把页面卡死；
 * linkify-it 的 GHSA-22p9-wv53-3rq4 就是同一类事故）。
 * 两段式：单遍按「词」切（`TOKEN_RE` 单量词，线性），再逐词做常数级判据。
 * 判据按 2026-11-30 的 11 月语料（8 626 条渲染正文 / 450 万字）校准：
 *  - 词内非法字符处右截（`D:\…\auth.json）拉取` 只取到路径本身）；
 *  - 剥尾部标点、行号后缀（`:42` / `:42-60` / `:1181,1198` / `:545/626`）、
 *    残余冒号（`file.c:19:31` 取到 `file.c`）；
 *  - 段字符：ASCII 路径体 + 中日韩文字；首段不许中英混排（`需要改.git` 是粘连）；
 *  - 非强前缀：不认已知 TLD 的域名/IP（`github.com/…`）、不认 `..` 段
 *    （`origin/main..HEAD`）、中间段是已知扩展名文件的不认（`CLAUDE.md/AGENTS.md`）、
 *    中文段要求「带扩展名或目录结尾」（压 `凭据不进库/日志/UI` 这类散文）、
 *    必须含 ASCII 字母（压 `7/7`、`2026/11/30`、`~10/720`）；
 *  - 单段只认「非前导、以 `/` 收尾且词到此为止」的目录（`.claude/`、`scripts/`）。
 */
const TOKEN_RE = /[^\s'"`<>()（）【】《》「」『』。，、；：！？]+/g;
/** 一段路径体字符：ASCII 路径体 + 中日韩文字。 */
const SEG_RE = /^(?:[A-Za-z0-9._~@$%-]|[\u3400-\u9fff\u3040-\u30ff\uac00-\ud7af])+$/;
/** 强前缀：盘符 / `~` / `./`·`../` / 环境变量 `$VAR`·`%VAR%`。 */
const STRONG_RE = /^(?:[A-Za-z]:|~|\.{1,2}|\$[A-Za-z_]\w*|%[A-Za-z_]\w*%)[\\/]/;
const CJK_RE = /[\u3400-\u9fff\u3040-\u30ff\uac00-\ud7af]/;
/** 扫描时允许的字符（比 SEG_RE 多 `:`，行号后缀与盘符要活到 trimEdge）。 */
const SEG_CHAR_RE = /[A-Za-z0-9._~@$%\-:\u3400-\u9fff\u3040-\u30ff\uac00-\ud7af]/;
const PUNCT_RE = /[.,;:'")\]}>…。，、；：！？）】《》「」『』”’·]+$/;
const LINENO_RE = /(?::([0-9]{1,5})(?:[-–][0-9]{1,5})?)((?:[,/][0-9]{1,5}(?:[-–][0-9]{1,5})?)*)$/;
/** 「像文件」的段：`name.ext`（ext ≤6，配合 KNOWN_EXT 才判死）。 */
const FILE_SEG_RE = /^[A-Za-z0-9_-]+\.[A-Za-z0-9]{1,6}$/;
const KNOWN_EXT = new Set(
  'md txt ts tsx js jsx mjs cjs json jsonl py h hpp hxx cpp cxx cc c cs java go rs rb php sh bat ps1 cmd xml xsd html htm css scss vue svelte toml yaml yml ini conf cfg lock log zip gz tar rar 7z exe dll so dylib png jpg jpeg gif webp svg ico pdf doc docx xls xlsx ppt pptx db sqlite vbs map wasm mts cts s ld'.split(' '),
);
const TLDS = new Set(
  'com org net io ai cn dev app co me edu gov info xyz tech cloud gg tv so sh ly to us uk de jp fr cc site online top vip club work link run page'.split(' '),
);

/** 词内第一个非法字符的位置（盘符 `C:` 的冒号放行）。 */
function sanitizeCut(tok: string): number {
  for (let i = 0; i < tok.length; i++) {
    const ch = tok[i]!;
    if (i === 1 && /[A-Za-z]/.test(tok[0]!) && ch === ':' && (tok[2] === '\\' || tok[2] === '/')) continue;
    if (!SEG_CHAR_RE.test(ch) && ch !== '/' && ch !== '\\') return i;
  }
  return tok.length;
}

/** 首段是不是 URL 的域名/IP（`github.com/…`、`open.feishu.cn/…`、`127.0.0.1`）。 */
function isUrlShaped(seg: string): boolean {
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(seg)) return true;
  const m = /^(?:[A-Za-z0-9-]+\.)+([A-Za-z]{2,})$/.exec(seg);
  return m != null && TLDS.has(m[1]!.toLowerCase());
}

/** 剥尾部标点 → 剥行号后缀 → 截掉残余冒号（非盘符）。`tail` 不含行号后缀
 *  （chip 自己显示 `:行`），其余原文一字不丢（由调用方补上被右截的部分）。 */
function trimEdge(s: string): Omit<PathHit, 'lead'> {
  const stripped = s.replace(PUNCT_RE, '');
  let body = stripped;
  let line: number | null = null;
  const lm = body.match(LINENO_RE);
  if (lm && /[.\\/][^.:\\/]*$/.test(body.slice(0, body.length - lm[0].length))) {
    line = Number(lm[1]);
    body = body.slice(0, body.length - lm[0].length);
  }
  let cutAt = -1;
  for (let i = 0; i < body.length; i++) {
    if (body[i] !== ':') continue;
    if (i === 1 && /[A-Za-z]/.test(body[0]!)) continue;
    cutAt = i;
    break;
  }
  const path = cutAt >= 0 ? body.slice(0, cutAt) : body;
  const tail = (cutAt >= 0 ? body.slice(cutAt) : '') + s.slice(stripped.length);
  return { path, tail, line };
}

/** 一个词里是否是一个路径（是则返回切好的 path/tail/line）；否则 null。
 *  超长词直接放弃——真实路径不会这么长，也把最坏情况的 trimEdge 成本钉死
 *  （把 O(N) 的边界成本挡在门外，护栏同 linkify-it 的扫描循环常量化思路）。 */
export function pathInToken(tok: string): PathHit | null {
  if (tok.length > 1024) return null;
  const cut = sanitizeCut(tok);
  const t = trimEdge(tok.slice(0, cut));
  let p = t.path;
  const tail = t.tail + tok.slice(cut);
  // `@路径` 是宿主的路径引用表达式，chip 只认路径本体；`@` 是**前缀**残留，
  // 回 lead 原位输出（进 tail 会跑到路径后面——`@a/b` 渲染成 `a/b@`）
  let lead = '';
  if (p.startsWith('@') && p.length > 1) {
    lead = '@';
    p = p.slice(1);
  }
  if (!p) return null;
  const strong = STRONG_RE.test(p);
  const segs = p.split(/[\\/]/).filter((s) => s.length > 0);
  if (segs.length === 0) return null;
  for (let i = 0; i < segs.length; i++) {
    const seg = segs[i]!;
    if (i === 0 && /^[A-Za-z]:$/.test(seg)) continue;
    if (!SEG_RE.test(seg)) return null;
    if (!strong && seg.includes('..')) return null;
  }
  if (!strong && isUrlShaped(segs[0]!)) return null;
  if (!strong && CJK_RE.test(segs[0]!) && /[A-Za-z]/.test(segs[0]!)) return null;
  if (!strong && segs.slice(0, -1).some((s) => FILE_SEG_RE.test(s) && KNOWN_EXT.has(s.slice(s.lastIndexOf('.') + 1).toLowerCase()))) {
    return null;
  }
  if (!strong && segs.some((s) => s === '.' || s === '..')) return null;
  if (!strong && CJK_RE.test(p) && !p.includes('.') && !/[\\/]$/.test(p)) return null;
  if (!/[A-Za-z]/.test(p)) return null;
  // 末段像名字不像数字（`alpha.40/41`、`release/0.1.1`、`HTTP/1.1` 都是版本/编号）
  if (!strong && !/[\\/]$/.test(p) && !/[A-Za-z]/.test(segs[segs.length - 1]!)) return null;
  if (cut < tok.length) {
    const last = segs[segs.length - 1]!;
    if (last.length < 2 && !/[\\/]$/.test(p)) return null;
  }
  const hit = { path: p, tail, lead, line: t.line };
  if (strong && segs.length === 1) return hit;
  if (segs.length === 1) {
    // 单段目录（`.claude/`）：非前导、以 `/` 收尾、词到此为止
    return !/^[\\/]/.test(p) && /\/$/.test(p) && tok.slice(cut) === '' ? hit : null;
  }
  if (strong) return hit;
  const fileish = segs.some((s) => /[0-9.]/.test(s));
  // 裸路径两段以上才认；两段纯字母更像散文（`foo/bar`），要求三段以上或一段带数字/点
  return segs.length >= 3 || fileish ? hit : null;
}

/** 伪协议前缀（a 组件据它分流到 openSessionPath）。 */
export const WEAVE_PATH_SCHEME = 'weave-path:';

function weavePathUrl(sessionId: string, path: string, line: number | null): string {
  return `${WEAVE_PATH_SCHEME}${encodeURIComponent(sessionId)}?p=${encodeURIComponent(path)}${line != null ? `&line=${line}` : ''}`;
}

/** markdown 链接 / wiki 目标 → 路径（外链、锚点、普通链接文字返回 null）。
 *  相对路径、绝对路径、`file://`、`%20` 编码与 `#L10` 行号都收；明确写在链接
 *  里的单段文件名（`README.md`）也认。 */
export function linkPathOf(raw: string): { path: string; line: number | null } | null {
  let value = raw.trim();
  if (!value || value.startsWith('#')) return null;
  let hashLine: number | null = null;
  if (/^file:\/\//i.test(value)) {
    try {
      const u = new URL(value);
      value = decodeURIComponent(u.pathname);
      if (/^\/[A-Za-z]:\//.test(value)) value = value.slice(1);
      else if (u.host) value = `//${u.host}${value}`;
      const m = /^#L?(\d+)(?:[-–]L?\d+)?(?:C\d+)?$/i.exec(u.hash);
      if (m) hashLine = Number(m[1]);
    } catch {
      return null;
    }
  } else {
    if (/^[A-Za-z][A-Za-z0-9+.-]*:/.test(value) && !/^[A-Za-z]:[\\/]/.test(value)) return null;
    const hashAt = value.indexOf('#');
    if (hashAt >= 0) {
      const hash = value.slice(hashAt + 1);
      value = value.slice(0, hashAt);
      const m = /^L?(\d+)(?:[-–]L?\d+)?(?:C\d+)?$/i.exec(hash);
      if (m) hashLine = Number(m[1]);
    }
    const queryAt = value.indexOf('?');
    if (queryAt >= 0) value = value.slice(0, queryAt);
    try {
      value = decodeURIComponent(value);
    } catch {
      // 非法百分号序列按原文判
    }
  }
  value = value.trim();
  if (!value || /[\t\r\n]/.test(value)) return null;
  // 解码后带空格的路径（`MCP%20UI...`）：先按占位符走同一形状判据（pathInToken
  // 遇空格会右截成前缀，必须先替换）；长度一一对应，路径本体从原值切片。
  if (value.includes(' ')) {
    const relaxed = pathInToken(value.replace(/ /g, '~'));
    if (relaxed) return { path: value.slice(0, relaxed.path.length), line: relaxed.line ?? hashLine };
    return null;
  }
  const hit = pathInToken(value);
  if (hit) return { path: value.slice(0, hit.path.length), line: hit.line ?? hashLine };
  const segs = value.split(/[\\/]/).filter(Boolean);
  if (segs.length === 1 && !STRONG_RE.test(value) && !isUrlShaped(segs[0]!) && FILE_SEG_RE.test(segs[0]!)) {
    const ext = segs[0]!.slice(segs[0]!.lastIndexOf('.') + 1).toLowerCase();
    if (KNOWN_EXT.has(ext)) return { path: value, line: hashLine };
  }
  return null;
}

/**
 * 气泡正文里是否识别得到路径（富预览开关只给带路径的气泡出图标）。
 * **判据与渲染同一条管线**（remarkPaths 变换后数 weave-path: link）——图标
 * 亮就必须开开关后真有 chip 可出；早期版本对原文直接扫 TOKEN_RE，会把围栏
 * code 内部、含空格行内 code 里的路径也算数（渲染侧不碰 code），出现
 * 「图标亮、开了开关一颗 chip 都没有」的空转。不挂 gfm：表格/删除线等 gfm
 * 构造里的路径在无 gfm 解析下仍是 text 节点，link 计数一致（实测对齐）。
 */
let pathProbe: ((text: string) => number) | null = null;
function pathCountOf(text: string): number {
  if (!pathProbe) {
    // 惰性建管线（模块加载即建会拖 web 首屏一拍）；react-markdown 同款 unified。
    // 变换直接复用 remarkPaths 本体（同一套 text/inlineCode 判据），只是把产出的
    // link 数出来——判定与渲染天然同口径，不会各改各的漂移。
    let n = 0;
    const walk = (node: MdNode): void => {
      if (node.type === 'link' && typeof node.url === 'string' && node.url.startsWith(WEAVE_PATH_SCHEME)) n++;
      for (const c of node.children ?? []) walk(c);
    };
    const proc = unified().use(remarkParse).use(remarkPaths('probe'));
    pathProbe = (text) => {
      n = 0;
      const tree = proc.runSync(proc.parse(text)) as MdNode | void;
      walk((tree ?? { type: 'root' }) as MdNode);
      return n;
    };
  }
  return pathProbe(text);
}

export function hasPathLike(text: string): boolean {
  return pathCountOf(text) > 0;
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
    const pushBare = (value: string): boolean => {
      TOKEN_RE.lastIndex = 0;
      let last = 0;
      let any = false;
      for (const m of value.matchAll(TOKEN_RE)) {
        const hit = pathInToken(m[0]);
        if (!hit) continue;
        const idx = m.index ?? 0;
        if (idx > last) out.push({ type: 'text', value: value.slice(last, idx) });
        if (hit.lead) out.push({ type: 'text', value: hit.lead });
        out.push({
          type: 'link',
          url: weavePathUrl(sessionId, hit.path, hit.line),
          children: [{ type: 'text', value: hit.path }],
        });
        if (hit.tail) out.push({ type: 'text', value: hit.tail });
        last = idx + m[0].length;
        any = true;
      }
      if (any) {
        if (last < value.length) out.push({ type: 'text', value: value.slice(last) });
        return true;
      }
      return false;
    };
    for (const child of node.children) {
      if (child.type === 'text' && typeof child.value === 'string') {
        const value = child.value;
        let last = 0;
        let any = false;
        for (const m of value.matchAll(/\[\[([^\[\]\n]+)\]\]/g)) {
          const idx = m.index ?? 0;
          if (idx > 0 && value[idx - 1] === '!') continue;
          const inner = m[1]!;
          const pipe = inner.indexOf('|');
          const target = (pipe >= 0 ? inner.slice(0, pipe) : inner).trim();
          const ref = linkPathOf(target);
          if (!ref) continue;
          const before = value.slice(last, idx);
          if (before && !pushBare(before)) out.push({ type: 'text', value: before });
          out.push({
            type: 'link',
            url: weavePathUrl(sessionId, ref.path, ref.line),
            children: [{ type: 'text', value: m[0] }],
          });
          last = idx + m[0].length;
          any = true;
        }
        if (any) {
          const rest = value.slice(last);
          if (rest && !pushBare(rest)) out.push({ type: 'text', value: rest });
          changed = true;
          continue;
        }
        if (pushBare(value)) {
          changed = true;
          continue;
        }
      }
      // 标准 markdown 链接指向文件路径时也接入路径管线：md 态保原文，
      // rich 态出 chip；外链 / 锚点 / 非路径文字保持普通链接。
      if (child.type === 'link') {
        const url = typeof child.url === 'string' ? child.url : '';
        if (!url.startsWith(WEAVE_PATH_SCHEME)) {
          const ref = linkPathOf(url);
          if (ref) {
            out.push({
              type: 'link',
              url: weavePathUrl(sessionId, ref.path, ref.line),
              children: child.children?.length ? child.children : [{ type: 'text', value: ref.path }],
            });
            changed = true;
            continue;
          }
        }
        out.push(child);
        continue;
      }
      // 行内 code **整体就是一个路径**时（模型写路径习惯加反引号）也换 chip；
      // 带空格/不像路径的照旧原样。
      if (child.type === 'inlineCode' && typeof child.value === 'string' && isWholePathLike(child.value)) {
        out.push({
          type: 'link',
          url: weavePathUrl(sessionId, child.value, null),
          children: [{ type: 'text', value: child.value }],
        });
        changed = true;
        continue;
      }
      // 围栏 code **整块就是一个纯路径**时整块换 chip（用户 2026-12-07 裁决）：
      // 块里只有路径一个内容，换掉不丢信息（路径原文在 chip 上）。非纯路径的
      // 代码块照旧原样——代码内部不识别。
      if (child.type === 'code' && typeof child.value === 'string' && isWholePathLike(child.value.trim())) {
        const p = child.value.trim();
        out.push({
          type: 'paragraph',
          children: [{
            type: 'link',
            url: weavePathUrl(sessionId, p, null),
            children: [{ type: 'text', value: p }],
          }],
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
