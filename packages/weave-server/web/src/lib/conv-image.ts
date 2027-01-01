/**
 * 对话导出成图片：canvas 卡片（零依赖）。排版与配色**照抄对话面板**——同一套气泡色
 * （回复中性灰、发送深蓝、终端手敲浅蓝、失败红）、同一套字色（正文/粗体/行内码/
 * 链接/引用全取 `AssistantMarkdown` 的 class），meta 行也在气泡内（时刻 + 消息 tag）。
 * 面板上的页面外壳（标题、项目名、分隔线）不是对话内容，不进图。
 *
 * 正文解析归 `conv-markdown.ts`；这里按功能域分四块，本文件只做公开入口：
 * - `conv-image-types.ts`：条目/布局类型、尺寸常量、主题配色表；
 * - `conv-image-layout.ts`：折行与块排版（纯函数，量宽由调用方注入）；
 * - `conv-image-draw.ts`：按布局落笔绘制；
 * - `conv-image-render.ts`：mermaid/渲染块预渲染、canvas 出图与文件落盘。
 */

export type {
  BoxBlock,
  BubbleVariant,
  ConvFont,
  ConvImageBlock,
  ConvImageBubble,
  ConvImageEntry,
  ConvImageLayout,
  ConvImageLine,
  ConvImageMeta,
  ConvImageOpts,
  ConvImageSpan,
  ConvImageTag,
  ConvImageTagKind,
  ConvRole,
  FlowBlock,
  Measure,
  Palette,
  RuleBlock,
  TableBlock,
  WrapOpts,
} from './conv-image-types';
export { IMG_WIDTH, META_ROW_H, paletteFor } from './conv-image-types';
export { layoutConversation, pickScale, variantOf, wrapSpans } from './conv-image-layout';
export { drawConversation } from './conv-image-draw';
export {
  imageFileName,
  prepareAttachmentImages,
  prepareDiagrams,
  prepareFrags,
  prepareMarkdownImages,
  renderConversationImage,
  renderFragmentPng,
} from './conv-image-render';
