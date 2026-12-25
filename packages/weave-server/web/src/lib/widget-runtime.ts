/**
 * widget materialize：把 MCP App HTML 包成完整文档喂 sandbox iframe。
 * 与渲染块（visualization.ts）同骨架——CSP meta + 主题注入；View 与宿主之间
 * 只走 MCP Apps 标准 JSON-RPC 2.0 桥。
 */

import { THEME_ALIAS_TOKENS_SHARED } from './visualization';
import type { WidgetDisplayMode } from '@/lib/api';

export const MCP_APPS_PROTOCOL_VERSION = '2026-01-26';

/** 宿主实际提供的展示形态：会话气泡内联 + 右栏固定常驻（pip 语义）。 */
export const HOST_DISPLAY_MODES: readonly WidgetDisplayMode[] = ['inline', 'pip'];

/** 内联卡片默认高度 / 钳位范围（View 通过 ui/notifications/size-changed 报内容高度）。 */
export const WIDGET_INLINE_DEFAULT_HEIGHT = 320;
export const WIDGET_INLINE_MIN_HEIGHT = 180;
export const WIDGET_INLINE_MAX_HEIGHT = 640;

/** 内联卡片高度钳位：非法值回默认，上限 min(640, 70vh)、下限 180（宿主自定，非规范硬值）。 */
export function clampWidgetInlineHeight(
  raw: number,
  viewportHeight = typeof window !== 'undefined' ? window.innerHeight : 900,
): number {
  if (!Number.isFinite(raw) || raw <= 0) return WIDGET_INLINE_DEFAULT_HEIGHT;
  const cap = Math.max(
    WIDGET_INLINE_MIN_HEIGHT,
    Math.min(WIDGET_INLINE_MAX_HEIGHT, Math.round(viewportHeight * 0.7)),
  );
  return Math.max(WIDGET_INLINE_MIN_HEIGHT, Math.min(cap, Math.round(raw)));
}

const CONNECT_DOMAIN_RE = /^(ws|wss|https?):\/\/[^\s"';]+$/i;

/** 资源 `_meta.ui.csp.connectDomains` 校验：只放行明确协议来源，防 CSP 串烧。 */
export function widgetConnectDomainsOf(raw: readonly string[] | undefined): string[] {
  if (!raw) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const value of raw) {
    if (typeof value !== 'string' || value.length > 300) continue;
    if (!CONNECT_DOMAIN_RE.test(value) || seen.has(value)) continue;
    seen.add(value);
    out.push(value);
    if (out.length >= 64) break;
  }
  return out;
}

/** 标准 MCP Apps `ui/initialize` 响应。 */
export function mcpAppsInitializeResult(ctx: {
  theme: 'dark' | 'light';
  locale: string;
  displayMode: WidgetDisplayMode | null;
  availableDisplayModes?: readonly WidgetDisplayMode[];
}): Record<string, unknown> {
  const availableDisplayModes = [...(ctx.availableDisplayModes ?? HOST_DISPLAY_MODES)];
  const hostContext = {
    theme: ctx.theme,
    locale: ctx.locale,
    displayMode: ctx.displayMode ?? 'inline',
    availableDisplayModes,
  };
  return {
    protocolVersion: MCP_APPS_PROTOCOL_VERSION,
    hostInfo: { name: 'weave', version: '1.0.0' },
    hostCapabilities: {
      serverTools: {},
      openLinks: {},
      downloadFile: {},
      message: { text: {}, image: {}, resource: {} },
      updateModelContext: { text: {}, resource: {}, structuredContent: {} },
    },
    ...hostContext,
    hostContext,
  };
}

/** MCP CallToolResult 形状；字符串/对象/数组三种来源统一（初始 tool-result 用）。 */
export function mcpToolResultOf(status: 'ok' | 'error' | null, output: unknown): Record<string, unknown> {
  let base: Record<string, unknown>;
  if (Array.isArray(output)) {
    base = { content: output };
  } else if (output && typeof output === 'object') {
    const obj = output as Record<string, unknown>;
    base =
      'content' in obj || 'structuredContent' in obj || 'isError' in obj
        ? { ...obj }
        : { content: [], structuredContent: obj };
  } else if (typeof output === 'string') {
    base = { content: [{ type: 'text', text: output }] };
  } else {
    base = { content: [] };
  }
  if (status === 'error' && base.isError === undefined) base.isError = true;
  return base;
}

/** `ui/notifications/tool-result` 载荷 = 标准 CallToolResult。 */
export function widgetToolResultNotifyParams(
  status: 'ok' | 'error' | null,
  output: unknown,
): Record<string, unknown> {
  return mcpToolResultOf(status, output);
}

const WIDGET_IMAGE_EXT: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
};
const WIDGET_MESSAGE_MAX_IMAGES = 8;
const BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;

export interface WidgetMessageImage {
  name: string;
  mediaType: string;
  data: string;
}

export type WidgetMessageContent =
  | { ok: true; text: string; images: WidgetMessageImage[] }
  | { ok: false; error: string };

/** `ui/message` 的 MCP ContentBlock[] → 宿主消息文本 + 待上传图片。 */
export function widgetMessageContentOf(content: unknown): WidgetMessageContent {
  const blocks = Array.isArray(content) ? content : content && typeof content === 'object' ? [content] : [];
  if (blocks.length === 0) return { ok: false, error: 'content must be a ContentBlock array' };
  const texts: string[] = [];
  const images: WidgetMessageImage[] = [];
  for (const raw of blocks) {
    if (!raw || typeof raw !== 'object') return { ok: false, error: 'Invalid content block' };
    const block = raw as Record<string, unknown>;
    if (block.type === 'text') {
      if (typeof block.text !== 'string') return { ok: false, error: 'Invalid text content block' };
      if (block.text) texts.push(block.text);
      continue;
    }
    if (block.type === 'image') {
      const mediaType = typeof block.mimeType === 'string' ? block.mimeType.toLowerCase() : '';
      const ext = WIDGET_IMAGE_EXT[mediaType];
      if (!ext) return { ok: false, error: `Unsupported image mimeType: ${mediaType || '(missing)'}` };
      if (images.length >= WIDGET_MESSAGE_MAX_IMAGES) {
        return { ok: false, error: `Too many images (max ${WIDGET_MESSAGE_MAX_IMAGES})` };
      }
      const data = typeof block.data === 'string' ? block.data.replace(/^data:[^,]*,/, '').replace(/\s+/g, '') : '';
      if (!data || data.length % 4 !== 0 || !BASE64_RE.test(data)) {
        return { ok: false, error: 'Invalid image base64 data' };
      }
      images.push({ name: `widget-image-${images.length + 1}.${ext}`, mediaType, data });
      continue;
    }
    if (block.type === 'resource') {
      const resource = block.resource as Record<string, unknown> | undefined;
      if (resource && typeof resource.text === 'string') {
        if (resource.text) texts.push(resource.text);
        continue;
      }
      return { ok: false, error: 'Unsupported resource content block' };
    }
    return { ok: false, error: `Unsupported content block type: ${String(block.type ?? '')}` };
  }
  const text = texts.join('\n\n');
  if (!text.trim() && images.length === 0) return { ok: false, error: 'Message is empty' };
  return { ok: true, text, images };
}

function widgetCspMeta(connectDomains: readonly string[] | undefined): string {
  const domains = widgetConnectDomainsOf(connectDomains);
  const connectSrc = ['https://cdnjs.cloudflare.com', 'https://esm.sh', 'https://cdn.jsdelivr.net', 'https://unpkg.com', ...domains].join(' ');
  return (
    '<meta http-equiv="Content-Security-Policy" content="' +
    "default-src 'none'; " +
    "script-src 'unsafe-inline' https://cdnjs.cloudflare.com https://esm.sh https://cdn.jsdelivr.net https://unpkg.com; " +
    "style-src 'unsafe-inline'; " +
    'font-src https://fonts.googleapis.com https://fonts.gstatic.com https://fonts.bunny.net; ' +
    'img-src data: https://cdnjs.cloudflare.com https://cdn.jsdelivr.net https://unpkg.com; ' +
    `connect-src ${connectSrc}">`
  );
}

export interface WidgetMaterializeOptions {
  theme: 'dark' | 'light';
  /** weave 令牌名 → 实际色值（themeVarsOf 的产物）。 */
  vars: Record<string, string>;
  /** 资源 `_meta.ui.csp.connectDomains`（实时卡片 WebSocket 来源）。 */
  connectDomains?: readonly string[];
}

/**
 * widget HTML → 完整文档：只加 CSP 与主题变量；MCP App View 自带标准 JSON-RPC
 * 桥脚本，宿主不注入任何非规范 API。
 */
export function materializeWidget(html: string, options: WidgetMaterializeOptions): string {
  const aliasTokens = THEME_ALIAS_TOKENS_SHARED[options.theme];
  const varLines = Object.entries(aliasTokens)
    .map(([name, token]) => {
      const triple = options.vars[token];
      const value = triple ? `rgb(${triple})` : 'transparent';
      return `${name}: ${value};`;
    })
    .join('\n    ');
  return `<!doctype html>
<html>
<head>
<meta charset="utf-8">
${widgetCspMeta(options.connectDomains)}
<style>
  :root {
    color-scheme: ${options.theme};
    ${varLines}
  }
  html, body { margin: 0; padding: 0; background: transparent; }
  body { color: var(--foreground); }
</style>
</head>
<body>
${html}
</body>
</html>`;
}
