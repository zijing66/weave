import type { MermaidImage } from './mermaid';
import type { Theme } from './theme';

export type ConvRole = 'user' | 'assistant';

/** 消息自身的 tag（与面板 meta 行那几枚一一对应：weave 来源 / 发送方名 / 计划）。 */
export type ConvImageTagKind = 'weave' | 'name' | 'plan';

export interface ConvImageTag {
  kind: ConvImageTagKind;
  text: string;
}

export interface ConvImageEntry {
  role: ConvRole;
  at: string;
  text: string;
  /** 气泡里的 tag（面板上有哪几枚就传哪几枚，顺序即绘制顺序）。 */
  tags?: ConvImageTag[];
  /** weave 投递的（深蓝气泡）；终端里手敲的 = 不带（浅蓝气泡）。 */
  viaWeave?: boolean;
  /** 这一轮以失败收尾（`lifecycle.closeFailed`）：红气泡红字，与面板同色。 */
  failed?: boolean;
  /** 渲染块：正文里的引用行按序对应这里的 fragment 位图（有图就画图，无图回落占位行）。 */
  frags?: MermaidImage[];
  /** markdown 图片原始 src → 位图；缺图时按 alt 文本回落。 */
  mdImages?: Map<string, MermaidImage>;
  /** 随附图片附件（上传件 id → 位图；按文件顺序画在正文后）。 */
  imageAttachments?: { id: string; name: string }[];
  attachmentImages?: MermaidImage[];
}

/** 逻辑像素（画布按 scale 倍率放大）。 */
export const IMG_WIDTH = 880;
export const PAD = 24;
export const BUBBLE_PAD = 10;
export const BUBBLE_GAP = 12;
export const BUBBLE_MAX = Math.round((IMG_WIDTH - PAD * 2) * 0.78);
export const TEXT_MAX = BUBBLE_MAX - BUBBLE_PAD * 2;

/** 行高/间距对齐窗口那套紧凑排版（正文 text-xs + leading-relaxed ≈ 19）。 */
export const BODY_LH = 19;
export const SMALL_LH = 16;
export const H1_LH = 21;
export const PARA_GAP = 4;
export const BLOCK_GAP = 8;
export const ITEM_GAP = 2;
export const INDENT_PX = 16;
export const CODE_PAD = 8;
/** 嵌入块标题栏高度（面板里 ui/block-header 的同一档：py-1 + 10px 字）。 */
export const BLOCK_HEADER_H = 22;
export const QUOTE_PAD = 6;
export const QUOTE_BAR = 2;
export const TABLE_PAD = 6;
export const TABLE_MIN_COL = 44;

/** meta 行在气泡内：10px 文本行 + `mb-0.5`；tag 之间 `gap-x-1.5`。 */
export const META_LH = 14;
export const META_GAP = 2;
export const TAG_GAP = 6;
/** 气泡内容区从 meta 行之后开始（绘制与断言都要这半个偏移）。 */
export const META_ROW_H = META_LH + META_GAP;

/** 画布两个硬顶：iOS Safari 约 1670 万像素；Chromium 单边最大 65535（全选超长
 *  对话高度轻易破十万，2026-11-10 实测 880×104390 → `toBlob` 直接 null）。超了
 *  压倍率出图，不硬失败。 */
export const MAX_CANVAS_PIXELS = 16_000_000;
export const MAX_CANVAS_DIM = 65_535;

export type ConvFont = 'meta' | 'body' | 'small' | 'strong' | 'em' | 'strongEm' | 'h1' | 'h3' | 'mono';

// 与 tailwind.config 的 sans/mono 同源（全界面统一 Weave Mono 后导出图必须跟齐，
// 否则屏幕与图两套字形）。canvas 用文档里已加载的 @font-face，无需另装。
const SANS = `'Weave Mono', 'Microsoft YaHei', 'PingFang SC', 'Noto Sans SC', ui-monospace, monospace`;
const MONO = SANS;

export const FONTS: Record<ConvFont, string> = {
  meta: `10px ${SANS}`,
  body: `12px ${SANS}`,
  small: `11px ${SANS}`,
  strong: `600 12px ${SANS}`,
  em: `italic 12px ${SANS}`,
  strongEm: `600 italic 12px ${SANS}`,
  h1: `600 13px ${SANS}`,
  h3: `500 12px ${SANS}`,
  mono: `11px ${MONO}`,
};

export type Measure = (font: ConvFont, text: string) => number;

export interface ConvImageOpts {
  stamp: (iso: string) => string;
  /** 导出图跟随窗口当下的深浅模式（色值与 `tailwind.config.js` 的令牌表同源）。 */
  theme: Theme;
  scale?: number;
  /** 单选气泡导出：只画气泡正文（无 meta 行、无页面背景），画布贴合气泡。 */
  bare?: boolean;
}

export interface Palette {
  fg: string;
  strong: string;
  code: string;
  codeBg: string;
  codeBorder: string;
  link: string;
  quote: string;
  quoteBar: string;
  tableBorder: string;
  tableHeadBg: string;
  /** 嵌入块（渲染块 / mermaid 图）：与面板里 `ui/block-header` 同源的蓝调描边、渐变与标题字色。 */
  blockBorder: string;
  blockFrameFrom: string;
  blockFrameTo: string;
  blockHeaderFrom: string;
  blockHeaderTo: string;
  blockHeaderText: string;
  blockShadow: string;
}

export type BubbleVariant = 'assistant' | 'user' | 'failed';

/** 底色一律实心（与面板同口径：气泡不半透明，半透明只留给过程输出叠层的下层卡边）。 */
export const BUBBLE_SKIN: Record<Theme, Record<BubbleVariant, { fill: string; stroke: string }>> = {
  dark: {
    // 回复：`bg-neutral-900` + `border-edge/[0.1]`（与输入框、对话区框同档）
    assistant: { fill: '#171717', stroke: 'rgba(255,255,255,0.1)' },
    // 发送：`bg-blue-900` + `border-blue-500/40`（送端不分投递来源，见 variantOf）
    user: { fill: '#1e3a8a', stroke: 'rgba(59,130,246,0.4)' },
    // 失败：`bg-red-950` + `border-red-500/40`
    failed: { fill: '#450a0a', stroke: 'rgba(239,68,68,0.4)' },
  },
  light: {
    assistant: { fill: '#f5f5f5', stroke: 'rgba(0,0,0,0.1)' },
    user: { fill: '#dbeafe', stroke: 'rgba(59,130,246,0.4)' },
    failed: { fill: '#fef2f2', stroke: 'rgba(239,68,68,0.4)' },
  },
};

/** 画布底色 = 面板所在的内容面（`bg-neutral-950` 上叠 `bg-neutral-900/40`）。 */
export const PAGE: Record<Theme, string> = { dark: '#0f0f0f', light: '#f8f8f8' };

/** 正文配色：与 `AssistantMarkdown` 的 class 逐条对齐（两种角色同一个组件 = 同一套字色）。 */
export const TEXT: Record<Theme, Palette> = {
  dark: {
    fg: '#e5e5e5', // neutral-200
    strong: '#f5f5f5', // neutral-100
    code: '#d4d4d4', // neutral-300
    codeBg: 'rgba(10,10,10,0.6)', // neutral-950/60
    codeBorder: 'rgba(255,255,255,0.06)', // edge/[0.06]
    link: '#60a5fa', // blue-400
    quote: '#a3a3a3', // neutral-400
    quoteBar: '#404040', // neutral-700
    tableBorder: 'rgba(255,255,255,0.08)',
    tableHeadBg: 'rgba(10,10,10,0.4)', // neutral-950/40
    blockBorder: 'rgba(96,165,250,0.25)', // blue-400/25
    blockFrameFrom: 'rgba(23,23,23,0.4)', // neutral-900/40
    blockFrameTo: 'rgba(10,10,10,0.6)', // neutral-950/60
    blockHeaderFrom: 'rgba(59,130,246,0.25)', // blue-500/25
    blockHeaderTo: 'rgba(59,130,246,0.10)',
    blockHeaderText: '#bfdbfe', // blue-200
    blockShadow: 'rgba(0,0,0,0.45)',
  },
  light: {
    fg: '#171717',
    strong: '#0a0a0a',
    code: '#262626',
    codeBg: 'rgba(250,250,250,0.6)',
    codeBorder: 'rgba(0,0,0,0.06)',
    link: '#1d4ed8',
    quote: '#404040',
    quoteBar: '#d4d4d4',
    tableBorder: 'rgba(0,0,0,0.08)',
    tableHeadBg: 'rgba(250,250,250,0.4)',
    blockBorder: 'rgba(29,78,216,0.25)', // blue-400 令牌（浅色 = blue-700）
    blockFrameFrom: 'rgba(245,245,245,0.4)',
    blockFrameTo: 'rgba(250,250,250,0.6)',
    blockHeaderFrom: 'rgba(59,130,246,0.25)', // blue-500 浅色不翻转
    blockHeaderTo: 'rgba(59,130,246,0.10)',
    blockHeaderText: '#1e3a8a', // blue-200 令牌（浅色 = blue-900）
    blockShadow: 'rgba(0,0,0,0.14)',
  },
};

/** meta 行：时刻（neutral-600）与三类 tag（weave = 蓝底、名字 = 描边、计划 = 琥珀底）。 */
export const META_INK: Record<
  Theme,
  {
    time: string;
    weaveFg: string;
    weaveBg: string;
    nameFg: string;
    nameBorder: string;
    planFg: string;
    planBg: string;
    failed: string;
  }
> = {
  dark: {
    time: '#525252',
    weaveFg: '#93c5fd',
    weaveBg: 'rgba(59,130,246,0.15)',
    nameFg: '#a3a3a3',
    nameBorder: 'rgba(255,255,255,0.12)',
    planFg: '#fcd34d',
    planBg: 'rgba(245,158,11,0.15)',
    failed: '#fca5a5', // red-300
  },
  light: {
    time: '#666666',
    weaveFg: '#1e40af',
    weaveBg: 'rgba(59,130,246,0.15)',
    nameFg: '#404040',
    nameBorder: 'rgba(0,0,0,0.12)',
    planFg: '#92400e',
    planBg: 'rgba(245,158,11,0.15)',
    failed: '#991b1b',
  },
};

/** 某主题下的正文配色（排版与绘制都从这里取；测试也用它，免得手抄一份 Palette）。 */
export function paletteFor(theme: Theme): Palette {
  return TEXT[theme];
}

export interface ConvImageSpan {
  text: string;
  font: ConvFont;
  fg: string;
  /** 已量好的宽度（绘制不再碰 measure）。 */
  w: number;
  bg?: string;
  border?: string;
  underline?: boolean;
  strike?: boolean;
}

export interface ConvImageLine {
  spans: ConvImageSpan[];
  /** 该行左缩进（列表层级 / 代码块内边距）。 */
  indent: number;
  /** 行首记号（列表项第一行；正文起点 = indent + marker.w）。 */
  marker?: { text: string; font: ConvFont; fg: string; w: number };
  lh: number;
  /** 该行之前额外留的空（列表项之间）。 */
  gap: number;
}

interface BlockBase {
  y: number;
  gap: number;
  h: number;
  w: number;
}

export interface FlowBlock extends BlockBase {
  kind: 'flow';
  lines: ConvImageLine[];
}

export interface BoxBlock extends BlockBase {
  kind: 'box';
  fill?: string;
  border?: string;
  leftBar?: string;
  /** 内容相对块顶的内边距（代码块 = 内衬、引用 = 上下留白的一半）。 */
  pad: number;
  lines: ConvImageLine[];
  /** mermaid 围栏 / 渲染块渲染成的位图（有它就画图、`lines` 为空）。 */
  image?: MermaidImage;
  /** 嵌入块的标题栏（蓝色条 + 标题文字）；有它 = 卡片壳 + 标题栏的画法。 */
  header?: { label: string };
}

export interface TableBlock extends BlockBase {
  kind: 'table';
  colW: number[];
  rows: { head: boolean; h: number; cells: ConvImageLine[][] }[];
}

export interface RuleBlock extends BlockBase {
  kind: 'rule';
}

export type ConvImageBlock = FlowBlock | BoxBlock | TableBlock | RuleBlock;

/** 排版阶段的块：位置与间距由 `add` 统一填。 */
export type BlockDraft = {
  [K in ConvImageBlock['kind']]: Omit<Extract<ConvImageBlock, { kind: K }>, 'y' | 'gap'>;
}[ConvImageBlock['kind']];

/** meta 行：发送侧 tag 靠左、时刻贴右（两侧各一组，宽度已量好）。 */
export interface ConvImageMeta {
  left: ConvImageSpan[];
  right: ConvImageSpan[];
  w: number;
}

export interface ConvImageBubble {
  role: ConvRole;
  variant: BubbleVariant;
  meta: ConvImageMeta;
  /** meta 行占高（bare 导出 = 0）。 */
  metaH: number;
  x: number;
  y: number;
  w: number;
  h: number;
  blocks: ConvImageBlock[];
}

export interface ConvImageLayout {
  width: number;
  height: number;
  scale: number;
  theme: Theme;
  /** 只画气泡正文（无页面背景）。 */
  bare: boolean;
  bubbles: ConvImageBubble[];
}

export interface WrapOpts {
  /** 正文基础字体（标题/表格各换一档）。 */
  base?: ConvFont;
  /** 保留行首空白（代码块要）。 */
  keepSpace?: boolean;
}
