/**
 * 渲染块引用行（weave 渲染块协议）。行级解析的唯一实现在 core
 * `parseVisualizationRef`——web 运行时不能 import core 值（import type 纪律，
 * lifecycle.ts 同款说辞），此处是它的**声明式镜像**（常量 + 解析骨架逐行对应；
 * 改 core 侧判据须同步这里）：U+E200 + `visualize` + U+E202 + JSON + 可选
 * U+E201，独立成行出现在 assistant 最终回复里，指向 HTML fragment 绝对路径。
 */
const VIZ_REF_PREFIX = '\u{e200}visualize\u{e202}';
const VIZ_REF_SUFFIX = '\u{e201}';
/**
 * 同义写法（镜像自 core 的 `referencePrefixAliases` / `referenceSuffixAliases`）：
 * 模型实测会把三枚私有区字符整组写成 LANGUAGE TAG 区（U+E200→U+E0000、
 * U+E202→U+E0001、U+E201→U+E0002）——屏上全不可见、语义一致，认不出整块就
 * 静默退化成普通文本（2026-10-30 转录实测，9/9 行如此）。
 */
const VIZ_REF_PREFIXES = [
  VIZ_REF_PREFIX,
  '\u{e0000}visualize\u{e0001}',
  'U+E200visualizeU+E202',
  'visualize',
] as const;
/**
 * 带协议标记（PUA / LANGUAGE TAG）的那两种前缀：出现即「这是一条引用行」，
 * 坏行也照此认出（渲染成不可用占位，别让用户只看到一串乱码）。
 * 裸 `visualize` 不算标记——正文里提到语法的情形太多，须 JSON 合法才成立。
 */
const VIZ_MARKED_PREFIXES = [VIZ_REF_PREFIX, '\u{e0000}visualize\u{e0001}', 'U+E200visualizeU+E202'] as const;
const VIZ_REF_SUFFIXES = [VIZ_REF_SUFFIX, '\u{e0002}', 'U+E201'] as const;

/** 渲染块引用（引用行解析产物）：fragment 文件绝对路径 + 可选标题/宽幅。 */
export interface VisualizeRef {
  path: string;
  title?: string;
  mode?: 'wide';
}

/** 对话正文切段的一节：文本段、渲染块，或「认出了引用行但用不了」（坏 JSON / 缺 path）。 */
export type VizSeg =
  | { kind: 'text'; text: string }
  | { kind: 'viz'; ref: VisualizeRef }
  | { kind: 'vizUnavailable' };

/** 引用行 → ref；认不出（JSON 坏 / 缺 path / path 非字符串）返回 null，调用方当普通文本。 */
function visualizeRefOf(line: string): VisualizeRef | null {
  const prefix = VIZ_REF_PREFIXES.find((p) => line.startsWith(p));
  if (!prefix) return null;
  return refFromBody(line.slice(prefix.length));
}

/**
 * 行内含字面转义形前缀 → 从那里截到行尾解析（前缀是可见 ASCII，模型实测会把
 * 引用行接在正文后面：「……顺序为 ①–⑨，U+E200visualizeU+E202{…}」——整行
 * startsWith 落空就退化成普通文本，2026-11-17 实测）。只对字面转义形做行内
 * 提取：真 PUA 形是隐形字符，正文里粘贴示例的概率高，不放宽。
 */
function visualizeInlineRefOf(line: string): VisualizeRef | null {
  const marked = ['U+E200visualizeU+E202', VIZ_REF_PREFIX, '\u{e0000}visualize\u{e0001}'] as const;
  const prefix = marked.find((p) => line.includes(p));
  if (!prefix) return null;
  return refFromBody(line.slice(line.indexOf(prefix) + prefix.length));
}

function refFromBody(body: string): VisualizeRef | null {
  const suffix = VIZ_REF_SUFFIXES.find((s) => body.endsWith(s));
  if (suffix) body = body.slice(0, -suffix.length);
  try {
    const parsed = JSON.parse(body) as { path?: unknown; title?: unknown; mode?: unknown };
    if (typeof parsed.path !== 'string' || !parsed.path) return null;
    return {
      path: parsed.path,
      ...(typeof parsed.title === 'string' && parsed.title ? { title: parsed.title } : {}),
      ...(parsed.mode === 'wide' ? { mode: 'wide' as const } : {}),
    };
  } catch {
    return null;
  }
}

/**
 * markdown 代码围栏内的行（含围栏行本身）：那里的引用行是**字面示例**（文档、
 * 教学、贴代码），不触发渲染。开围栏认 ``` / ~~~（可带语言标识），闭合须同字符
 * 且长度不短于开围栏、且整行只有围栏字符——与 CommonMark 同口径的近似。
 */
function codeFenceMask(lines: readonly string[]): boolean[] {
  const mask: boolean[] = [];
  let open: { ch: string; len: number } | null = null;
  for (const line of lines) {
    const t = line.trim();
    const m = /^(`{3,}|~{3,})/.exec(t);
    if (!open && m) {
      open = { ch: m[1]![0]!, len: m[1]!.length };
      mask.push(true);
      continue;
    }
    if (open && m && m[1]![0] === open.ch && m[1]!.length >= open.len && t === m[1]) {
      open = null;
      mask.push(true);
      continue;
    }
    mask.push(open != null);
  }
  return mask;
}

/**
 * assistant 正文按渲染块引用行切段：引用行整行替换成 viz 段（气泡里渲染成
 * sandbox iframe），其余是文本段。**带协议标记（PUA / LANGUAGE TAG）的坏行**
 * （JSON 认不出 / 缺 path）渲染成不可用占位——用户能区分「协议行没被识别」与
 * 「识别了但用不了」；裸 `visualize` 形识别不到就还是普通文本（正文里提到语法
 * 太常见）。代码围栏内一律不认。**只对 assistant 条目用**（引用行只出现在最终回复）。
 */
export function visualizeSegments(text: string): VizSeg[] {
  const lines = text.split('\n');
  const inFence = codeFenceMask(lines);
  const out: VizSeg[] = [];
  let buf: string[] = [];
  const flush = (): void => {
    if (buf.length) {
      out.push({ kind: 'text', text: buf.join('\n') });
      buf = [];
    }
  };
  for (let i = 0; i < lines.length; i++) {
    const t = lines[i]!.trim();
    if (!inFence[i]) {
      const ref = visualizeRefOf(t) ?? visualizeInlineRefOf(t);
      if (ref) {
        flush();
        out.push({ kind: 'viz', ref });
        continue;
      }
      if (VIZ_MARKED_PREFIXES.some((p) => t.startsWith(p))) {
        flush();
        out.push({ kind: 'vizUnavailable' });
        continue;
      }
    }
    buf.push(lines[i]!);
  }
  flush();
  return out;
}

/** 正文里有没有渲染块引用行（渲染层零开销短路用）。 */
export function hasVisualizeRef(text: string): boolean {
  const lines = text.split('\n');
  const inFence = codeFenceMask(lines);
  return lines.some((line, i) => {
    if (inFence[i]) return false;
    const t = line.trim();
    return (
      VIZ_MARKED_PREFIXES.some((p) => t.startsWith(p)) ||
      // 字面转义形是可见 ASCII：行中（前面带正文）也认
      t.includes('U+E200visualizeU+E202') ||
      // 裸 `visualize` 太常见，只认「单独一行且紧跟 `{`」——成立与否在分段的 JSON 校验里
      /^visualize\{/.test(t)
    );
  });
}

/** 剥掉全部渲染块引用行（HTML 导出与分享图片用——私有区字符在那两种载体里是乱码）。
 *  带标记的坏行也剥（同样有乱码），代码围栏内的原样保留。 */
export function stripVisualizeRefs(text: string): string {
  const lines = text.split('\n');
  const inFence = codeFenceMask(lines);
  return lines
    .filter((line, i) => {
      if (inFence[i]) return true;
      const t = line.trim();
      return !(
        visualizeRefOf(t) ||
        visualizeInlineRefOf(t) ||
        VIZ_MARKED_PREFIXES.some((p) => t.startsWith(p))
      );
    })
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}
