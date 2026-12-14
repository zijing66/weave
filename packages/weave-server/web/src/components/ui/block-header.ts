/**
 * 对话里嵌入块（渲染块 / mermaid / widget）的外观：蓝色调标题栏 + 浮起的卡片壳，
 * 让块在气泡里一眼可辨。质感 = 纵向渐变 + 顶部内高光 + 投影三层叠出前后关系；
 * 颜色全走主题令牌，深浅主题各自取色。
 */
export const BLOCK_FRAME =
  'rounded-lg border border-blue-400/25 bg-gradient-to-b from-neutral-900/40 to-neutral-950/60 shadow-mac-sm';
export const BLOCK_HEADER =
  'border-b border-blue-400/25 bg-gradient-to-b from-blue-500/25 to-blue-500/10 shadow-[inset_0_1px_0_rgba(255,255,255,0.10),0_1px_2px_rgba(0,0,0,0.20)]';
export const BLOCK_HEADER_TITLE = 'text-blue-200';
export const BLOCK_HEADER_BUTTON =
  'rounded border border-blue-400/35 bg-gradient-to-b from-blue-500/25 to-blue-500/5 text-blue-200 shadow-[inset_0_1px_0_rgba(255,255,255,0.12)] enabled:hover:from-blue-500/40 enabled:hover:to-blue-500/15 enabled:hover:text-blue-100 enabled:active:from-blue-500/15 enabled:active:to-blue-500/15 enabled:active:shadow-none';
