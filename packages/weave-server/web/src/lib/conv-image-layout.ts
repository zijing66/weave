import { parseMarkdown, type MdSpan, type MdStyle } from './conv-markdown';
import { visualizeSegments, type VizSeg } from '../components/tasks/conv-model';
import type { MermaidImage } from './mermaid';
import type { Theme } from './theme';
import {
  BLOCK_GAP,
  BLOCK_HEADER_H,
  BODY_LH,
  BUBBLE_GAP,
  BUBBLE_MAX,
  BUBBLE_PAD,
  CODE_PAD,
  H1_LH,
  IMG_WIDTH,
  INDENT_PX,
  ITEM_GAP,
  MAX_CANVAS_DIM,
  MAX_CANVAS_PIXELS,
  META_INK,
  META_ROW_H,
  PAD,
  PARA_GAP,
  QUOTE_BAR,
  QUOTE_PAD,
  SMALL_LH,
  TABLE_MIN_COL,
  TABLE_PAD,
  TAG_GAP,
  TEXT,
  TEXT_MAX,
  type BlockDraft,
  type BubbleVariant,
  type ConvFont,
  type ConvImageBlock,
  type ConvImageBubble,
  type ConvImageEntry,
  type ConvImageLayout,
  type ConvImageLine,
  type ConvImageMeta,
  type ConvImageOpts,
  type ConvImageSpan,
  type ConvImageTag,
  type ConvRole,
  type Measure,
  type Palette,
  type WrapOpts,
} from './conv-image-types';

/** 行内样式 → 字体与色（对齐窗口里 `AssistantMarkdown` 的那套 class）。 */
function styleOf(style: MdStyle, pal: Palette, base?: ConvFont): Omit<ConvImageSpan, 'text' | 'w'> {
  switch (style) {
    case 'strong':
      return { font: base ?? 'strong', fg: pal.strong };
    case 'em':
      return { font: base ? base : 'em', fg: pal.fg };
    case 'strongEm':
      return { font: base ?? 'strongEm', fg: pal.strong };
    case 'code':
      return { font: 'mono', fg: pal.code, bg: pal.codeBg };
    case 'link':
      return { font: base ?? 'body', fg: pal.link, underline: true };
    case 'del':
      return { font: base ?? 'body', fg: pal.fg, strike: true };
    default:
      return { font: base ?? 'body', fg: pal.fg };
  }
}

/** 拉丁串整体不折（URL/路径断在半截更难看），中日韩任意处可折。 */
const TOKEN = /[A-Za-z0-9@._/:%+~=?#&$'"-]+|\s+|[\s\S]/g;

function sameStyle(a: ConvImageSpan, b: Omit<ConvImageSpan, 'text' | 'w'>): boolean {
  return (
    a.font === b.font &&
    a.fg === b.fg &&
    a.bg === b.bg &&
    a.border === b.border &&
    a.underline === b.underline &&
    a.strike === b.strike
  );
}

/** 行内 span → 折好的行（同款式片段合并、行尾空白吃掉）。 */
export function wrapSpans(
  measure: Measure,
  spans: readonly MdSpan[],
  pal: Palette,
  maxWidth: number,
  lh: number,
  opts: WrapOpts = {},
): ConvImageLine[] {
  const lines: ConvImageLine[] = [];
  let cur: ConvImageSpan[] = [];
  let curW = 0;
  const emit = (): void => {
    const last = cur[cur.length - 1];
    if (last) {
      const trimmed = last.text.replace(/\s+$/, '');
      if (trimmed === '') cur.pop();
      else if (trimmed !== last.text) {
        last.w -= measure(last.font, last.text.slice(trimmed.length));
        last.text = trimmed;
      }
    }
    lines.push({ spans: cur, indent: 0, lh, gap: 0 });
    cur = [];
    curW = 0;
  };
  const put = (text: string, st: Omit<ConvImageSpan, 'text' | 'w'>, w: number): void => {
    const last = cur[cur.length - 1];
    if (last && sameStyle(last, st)) {
      last.text += text;
      last.w += w;
      return;
    }
    cur.push({ ...st, text, w });
  };
  for (const s of spans) {
    const st = styleOf(s.style, pal, opts.base);
    for (const tk of s.text.match(TOKEN) ?? []) {
      const space = /^\s+$/.test(tk);
      if (space && cur.length === 0 && !opts.keepSpace) continue;
      const w = measure(st.font, tk);
      if (cur.length > 0 && curW + w > maxWidth) {
        emit();
        if (space && !opts.keepSpace) continue;
      }
      if (cur.length === 0 && w > maxWidth) {
        // 没空格的长串（URL）逐字硬断，不让它撑出气泡
        for (const ch of tk) {
          const cw = measure(st.font, ch);
          if (cur.length > 0 && curW + cw > maxWidth) emit();
          put(ch, st, cw);
          curW += cw;
        }
        continue;
      }
      put(tk, st, w);
      curW += w;
    }
  }
  if (cur.length > 0 || lines.length === 0) emit();
  return lines;
}

function lineWidth(line: ConvImageLine): number {
  return line.indent + (line.marker?.w ?? 0) + line.spans.reduce((n, s) => n + s.w, 0);
}

type ImagePart = { kind: 'text'; spans: MdSpan[] } | { kind: 'image'; image: MermaidImage };

function inlineImageParts(spans: readonly MdSpan[], images?: Map<string, MermaidImage>): ImagePart[] {
  const out: ImagePart[] = [];
  let text: MdSpan[] = [];
  const flush = (): void => {
    if (text.length > 0) {
      out.push({ kind: 'text', spans: text });
      text = [];
    }
  };
  for (const span of spans) {
    const image = span.style === 'image' && span.src ? images?.get(span.src) : undefined;
    if (image) {
      flush();
      out.push({ kind: 'image', image });
    } else {
      text.push(span);
    }
  }
  flush();
  return out;
}

function linesHeight(lines: readonly ConvImageLine[]): number {
  return lines.reduce((n, l) => n + l.gap + l.lh, 0);
}

/** 块与块之间：代码块/引用/表格/标题/分隔线松一档，段落与列表紧一档。 */
function gapFor(kind: BlockDraft['kind']): number {
  return kind === 'flow' ? PARA_GAP : BLOCK_GAP;
}

/** meta 行：时刻 + tag（不折行——tag 都是短语，宽度并进气泡的内宽）。 */
function metaRow(
  measure: Measure,
  theme: Theme,
  at: string,
  tags: readonly ConvImageTag[],
  role: ConvRole,
  opts: ConvImageOpts,
): ConvImageMeta {
  const ink = META_INK[theme];
  const stampSpan: ConvImageSpan = {
    text: opts.stamp(at),
    font: 'meta',
    fg: ink.time,
    w: measure('meta', opts.stamp(at)),
  };
  const tagSpans: ConvImageSpan[] = [];
  for (const [i, tag] of tags.entries()) {
    if (i > 0) tagSpans.push({ text: '', font: 'meta', fg: ink.time, w: TAG_GAP });
    const w = measure('meta', tag.text);
    tagSpans.push(
      tag.kind === 'weave'
        ? { text: tag.text, font: 'meta', fg: ink.weaveFg, bg: ink.weaveBg, w }
        : tag.kind === 'plan'
          ? { text: tag.text, font: 'meta', fg: ink.planFg, bg: ink.planBg, w }
          : { text: tag.text, font: 'meta', fg: ink.nameFg, border: ink.nameBorder, w },
    );
  }
  const gapSpan: ConvImageSpan = { text: '', font: 'meta', fg: ink.time, w: TAG_GAP };
  // 发送侧（右）：tag 靠左、时刻贴右（`ml-auto`）；回复侧（左）：时刻在前、tag 随后
  const left =
    role === 'user'
      ? tagSpans
      : [stampSpan, ...(tagSpans.length > 0 ? [gapSpan, ...tagSpans] : [])];
  const right = role === 'user' ? [stampSpan] : [];
  const w =
    left.reduce((n, s) => n + s.w, 0) +
    (right.length ? TAG_GAP + right.reduce((n, s) => n + s.w, 0) : 0);
  return { left, right, w };
}

/** markdown 块 → 带位置的块（y 相对气泡内容区；宽度已按 TEXT_MAX 量过）。
 *  `frags` = 渲染块位图（与正文 viz 段按序对应；缺位 = 占位行）。 */
function layoutBlocks(
  measure: Measure,
  text: string,
  pal: Palette,
  diagrams?: Map<string, MermaidImage>,
  frags?: readonly MermaidImage[],
  images?: Map<string, MermaidImage>,
  extraImages?: readonly MermaidImage[],
): ConvImageBlock[] {
  const out: ConvImageBlock[] = [];
  let y = 0;
  let fragsConsumed = 0;
  const add = (draft: BlockDraft): void => {
    const gap = out.length === 0 ? 0 : gapFor(draft.kind);
    out.push({ ...draft, y, gap });
    y += gap + draft.h;
  };
  const flow = (lines: ConvImageLine[]): BlockDraft => ({
    kind: 'flow',
    h: linesHeight(lines),
    w: Math.max(0, ...lines.map(lineWidth)),
    lines,
  });
  const addImage = (image: MermaidImage): void => {
    add({ kind: 'box', h: image.h, w: image.w, pad: 0, lines: [], image, border: pal.tableBorder });
  };
  const addInline = (
    spans: readonly MdSpan[],
    base: ConvFont | undefined,
    lh: number,
  ): void => {
    for (const part of inlineImageParts(spans, images)) {
      if (part.kind === 'image') {
        addImage(part.image);
      } else if (part.spans.some((s) => s.text !== '')) {
        add(flow(wrapSpans(measure, part.spans, pal, TEXT_MAX, lh, base ? { base } : undefined)));
      }
    }
  };
  // 渲染块引用行把正文切成段：文本段照常排版，viz 段有位图画位图、无位画占位行
  const segs = frags ? visualizeSegments(text) : [{ kind: 'text', text } as VizSeg];
  for (const seg of segs) {
    if (seg.kind === 'viz' || seg.kind === 'vizUnavailable') {
      const frag = seg.kind === 'viz' ? (frags![fragsConsumed] ?? null) : null;
      if (frag) {
        fragsConsumed += 1;
        add({
          kind: 'box',
          h: BLOCK_HEADER_H + frag.h + CODE_PAD * 2,
          w: Math.min(TEXT_MAX, frag.w + CODE_PAD * 2),
          pad: CODE_PAD,
          lines: [],
          image: frag,
          header: { label: seg.kind === 'viz' ? seg.ref.path : '' },
        });
      } else {
        const label =
          seg.kind === 'vizUnavailable' ? '[visualization unavailable]' : `[visualization] ${seg.ref.path}`;
        const lines = wrapSpans(
          measure,
          [{ text: label, style: 'plain' }],
          { ...pal, fg: pal.quote },
          TEXT_MAX,
          SMALL_LH,
          { base: 'mono' },
        );
        add(flow(lines));
      }
      continue;
    }
    for (const b of parseMarkdown(seg.text)) {
    switch (b.kind) {
      case 'hr':
        add({ kind: 'rule', h: 1, w: TEXT_MAX });
        break;
      case 'h': {
        const base: ConvFont = b.level === 1 ? 'h1' : b.level === 2 ? 'strong' : 'h3';
        addInline(b.spans, base, base === 'h1' ? H1_LH : BODY_LH);
        break;
      }
      case 'p':
        addInline(b.spans, undefined, BODY_LH);
        break;
      case 'list': {
        const lines: ConvImageLine[] = [];
        const pendingImages: MermaidImage[] = [];
        for (const item of b.items) {
          const parts = inlineImageParts(item.spans, images);
          const textSpans = parts.flatMap((p) => (p.kind === 'text' ? p.spans : []));
          for (const p of parts) if (p.kind === 'image') pendingImages.push(p.image);
          if (textSpans.length === 0) continue;
          const marker = `${item.marker} `;
          const markerW = measure('body', marker);
          const left = item.level * INDENT_PX;
          const wrapped = wrapSpans(measure, textSpans, pal, TEXT_MAX - left - markerW, BODY_LH);
          wrapped.forEach((l, i) => {
            l.indent = i === 0 ? left : left + markerW;
            l.gap = i === 0 && lines.length > 0 ? ITEM_GAP : 0;
            if (i === 0) l.marker = { text: marker, font: 'body', fg: pal.fg, w: markerW };
            lines.push(l);
          });
        }
        if (lines.length > 0) add(flow(lines));
        for (const image of pendingImages) addImage(image);
        break;
      }
      case 'quote': {
        const qpal: Palette = { ...pal, fg: pal.quote, strong: pal.quote };
        const lines: ConvImageLine[] = [];
        const pendingImages: MermaidImage[] = [];
        for (const [i, spans] of b.lines.entries()) {
          const parts = inlineImageParts(spans, images);
          const textSpans = parts.flatMap((p) => (p.kind === 'text' ? p.spans : []));
          for (const p of parts) if (p.kind === 'image') pendingImages.push(p.image);
          const wrapped = wrapSpans(measure, textSpans, qpal, TEXT_MAX - QUOTE_PAD - QUOTE_BAR, BODY_LH);
          wrapped.forEach((l, j) => {
            l.indent = QUOTE_PAD + QUOTE_BAR;
            l.gap = i > 0 && j === 0 ? ITEM_GAP : 0;
            lines.push(l);
          });
        }
        add({
          kind: 'box',
          h: linesHeight(lines) + QUOTE_PAD,
          w: Math.max(0, ...lines.map(lineWidth)),
          leftBar: pal.quoteBar,
          pad: QUOTE_PAD / 2,
          lines,
        });
        for (const image of pendingImages) addImage(image);
        break;
      }
      case 'code': {
        // mermaid 围栏：预渲染好的位图直接占位（渲染失败时表里没有它，回落成代码块）
        const diagram = b.lang === 'mermaid' ? diagrams?.get(b.lines.join('\n')) : undefined;
        if (diagram) {
          add({
            kind: 'box',
            h: BLOCK_HEADER_H + diagram.h + CODE_PAD * 2,
            w: diagram.w + CODE_PAD * 2,
            pad: CODE_PAD,
            lines: [],
            image: diagram,
            header: { label: 'mermaid' },
          });
          break;
        }
        const cpal: Palette = { ...pal, fg: pal.code };
        const lines: ConvImageLine[] = [];
        for (const line of b.lines.length > 0 ? b.lines : ['']) {
          const wrapped = wrapSpans(
            measure,
            [{ text: line, style: 'plain' }],
            cpal,
            TEXT_MAX - CODE_PAD * 2,
            SMALL_LH,
            { base: 'mono', keepSpace: true },
          );
          for (const l of wrapped) {
            l.indent = CODE_PAD;
            lines.push(l);
          }
        }
        add({
          kind: 'box',
          h: linesHeight(lines) + CODE_PAD * 2,
          w: Math.max(0, ...lines.map((l) => l.spans.reduce((n, s) => n + s.w, 0))) + CODE_PAD * 2,
          fill: pal.codeBg,
          border: pal.codeBorder,
          pad: CODE_PAD,
          lines,
        });
        break;
      }
      case 'table': {
        const rows = b.rows;
        if (rows.length === 0) break;
        const pendingImages: MermaidImage[] = [];
        const cellRows = rows.map((row) =>
          row.map((cell) => {
            for (const span of cell) {
              const image = span.style === 'image' && span.src ? images?.get(span.src) : undefined;
              if (image) pendingImages.push(image);
            }
            return cell;
          }),
        );
        const cols = Math.max(...cellRows.map((r) => r.length));
        const natural = Array.from({ length: cols }, (_, c) => {
          let w = 0;
          for (const row of cellRows) {
            const cell = row[c];
            if (!cell) continue;
            const one = wrapSpans(measure, cell, pal, Number.MAX_SAFE_INTEGER, SMALL_LH, {
              base: 'small',
            })[0];
            w = Math.max(w, one ? one.spans.reduce((n, s) => n + s.w, 0) : 0);
          }
          return w + TABLE_PAD * 2;
        });
        const total = natural.reduce((n, w) => n + w, 0);
        const shrink = total > TEXT_MAX ? TEXT_MAX / total : 1;
        const colW = natural.map((w) => Math.max(TABLE_MIN_COL, w * shrink));
        const cells = cellRows.map((row, ri) => {
          const cellLines = colW.map((w, c) =>
            wrapSpans(measure, row[c] ?? [], pal, Math.max(10, w - TABLE_PAD * 2), SMALL_LH, {
              base: 'small',
            }),
          );
          const h = Math.max(...cellLines.map((c) => c.length)) * SMALL_LH + TABLE_PAD * 2;
          return { head: ri === 0, h, cells: cellLines };
        });
        add({
          kind: 'table',
          h: cells.reduce((n, r) => n + r.h, 0),
          w: colW.reduce((n, w) => n + w, 0),
          colW,
          rows: cells,
        });
        for (const image of pendingImages) addImage(image);
        break;
      }
    }
    }
  }
  for (const image of extraImages ?? []) addImage(image);
  return out;
}

/** 倍率：默认 2 倍（高分屏清晰），画布顶到任一硬顶就降 1 倍；1 倍仍超（超长
 *  对话）按更紧的那个顶继续压——再小也出一图（糊点总比「生成失败」诚实）。 */
export function pickScale(width: number, height: number, preferred = 2): number {
  for (const s of [preferred, 1]) {
    if (width * s * height * s <= MAX_CANVAS_PIXELS) return s;
  }
  const byPixels = Math.sqrt(MAX_CANVAS_PIXELS / (width * height));
  const byDim = MAX_CANVAS_DIM / Math.max(width, height);
  return Math.max(0.1, Math.min(1, byPixels, byDim));
}

export function variantOf(e: ConvImageEntry): BubbleVariant {
  if (e.failed === true) return 'failed';
  if (e.role === 'assistant') return 'assistant';
  // 送端不分投递来源：递送行送达即删，事后分不出 weave 发还是终端手敲（面板同口径）
  return 'user';
}

export function layoutConversation(
  measure: Measure,
  entries: readonly ConvImageEntry[],
  opts: ConvImageOpts,
  diagrams?: Map<string, MermaidImage>,
): ConvImageLayout {
  const pal = TEXT[opts.theme];
  const bare = opts.bare === true && entries.length === 1;
  let y = PAD;
  const bubbles: ConvImageBubble[] = [];
  for (const e of entries) {
    const blocks = layoutBlocks(measure, e.text, pal, diagrams, e.frags, e.mdImages, e.attachmentImages);
    const meta = bare ? { left: [], right: [], w: 0 } : metaRow(measure, opts.theme, e.at, e.tags ?? [], e.role, opts);
    const metaH = bare ? 0 : META_ROW_H;
    const contentW = Math.max(meta.w, 0, ...blocks.map((b) => b.w));
    const contentH = blocks.reduce((n, b) => n + b.gap + b.h, 0);
    const w = Math.min(BUBBLE_MAX, contentW + BUBBLE_PAD * 2);
    const h = metaH + contentH + BUBBLE_PAD * 2;
    bubbles.push({
      role: e.role,
      variant: variantOf(e),
      meta,
      metaH,
      x: bare ? 0 : e.role === 'user' ? IMG_WIDTH - PAD - w : PAD,
      y: bare ? 0 : y,
      w,
      h,
      blocks,
    });
    y += h + BUBBLE_GAP;
  }
  const width = bare ? (bubbles[0]?.w ?? 0) : IMG_WIDTH;
  const height = bare ? (bubbles[0]?.h ?? 0) : Math.round(entries.length > 0 ? y - BUBBLE_GAP + PAD : y);
  return {
    width,
    height,
    scale: pickScale(width, height, opts.scale),
    theme: opts.theme,
    bare,
    bubbles,
  };
}
