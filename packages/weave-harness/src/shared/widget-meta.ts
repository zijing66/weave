import type { WidgetRef } from '../driver.js';

/**
 * MCP Apps `_meta` 的 widget 声明解析（三形态，键形语义对齐 claude 宿主注册期解析）：
 * SEP-1865 canonical `_meta.ui.resourceUri`（必须 ui:// 前缀）→ 旧形
 * `_meta["ui/resourceUri"]` → visibility 由 resourceUri 派生。
 * tools/list 的工具 `_meta` 与转录 `tool_result.mcpMeta._meta` 共用这份解析。
 */

const MAX_UI_META_CHARS = 4096;
const MAX_CARD_TOOLS = 128;
const MAX_TOOL_NAME_CHARS = 200;
const MAX_CONNECT_DOMAINS = 64;
const MAX_DOMAIN_CHARS = 300;

const str = (v: unknown): string | null => (typeof v === 'string' ? v : null);

function cardToolsOf(ui: Record<string, unknown> | null): string[] {
  if (!ui || !Array.isArray(ui.cardTools)) return [];
  const seen = new Set<string>();
  for (const value of ui.cardTools) {
    if (typeof value !== 'string' || !value || value.length > MAX_TOOL_NAME_CHARS) continue;
    seen.add(value);
    if (seen.size >= MAX_CARD_TOOLS) break;
  }
  return [...seen];
}

const CONNECT_DOMAIN_RE = /^(ws|wss|https?):\/\/[^\s"';]+$/i;

/** 资源 `_meta.ui.csp.connectDomains` → 允许进 iframe connect-src 的来源。 */
export function connectDomainsOf(meta: unknown): string[] {
  if (!meta || typeof meta !== 'object') return [];
  const ui = (meta as Record<string, unknown>).ui;
  if (!ui || typeof ui !== 'object') return [];
  const csp = (ui as Record<string, unknown>).csp;
  if (!csp || typeof csp !== 'object') return [];
  const raw = (csp as Record<string, unknown>).connectDomains;
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const value of raw) {
    if (typeof value !== 'string' || value.length > MAX_DOMAIN_CHARS) continue;
    if (!CONNECT_DOMAIN_RE.test(value)) continue;
    out.push(value);
    if (out.length >= MAX_CONNECT_DOMAINS) break;
  }
  return out;
}

/** displayMode 取值无据 → null（宿主缺省 inline）。 */
export function displayModeOf(meta: Record<string, unknown>): 'inline' | 'fullscreen' | null {
  const openai = meta['openai/ui'];
  if (openai && typeof openai === 'object') {
    const mode = (openai as { preferredModelDisplayMode?: unknown }).preferredModelDisplayMode;
    if (mode === 'inline' || mode === 'fullscreen') return mode;
  }
  return null;
}

/** `_meta` 对象（tools/list 的工具 meta 或 tool_result.mcpMeta._meta）→ WidgetRef；无声明/非法 → null。 */
export function widgetMetaOf(toolMeta: unknown): WidgetRef | null {
  if (!toolMeta || typeof toolMeta !== 'object') return null;
  const meta = toolMeta as Record<string, unknown>;
  const ui = meta.ui && typeof meta.ui === 'object' ? (meta.ui as Record<string, unknown>) : null;
  const canonical = ui ? str(ui.resourceUri) : null;
  const legacy = str(meta['ui/resourceUri']);
  const resourceUri = canonical ?? legacy;
  if (!resourceUri || !resourceUri.startsWith('ui://')) return null;
  if (resourceUri.length > MAX_UI_META_CHARS) return null;
  const rawVisibility = ui && Array.isArray(ui.visibility) ? ui.visibility : null;
  const visibility = (rawVisibility ?? ['model', 'app']).filter(
    (v): v is 'model' | 'app' => v === 'model' || v === 'app',
  );
  const cardTools = cardToolsOf(ui);
  return {
    resourceUri,
    visibility: visibility.length > 0 ? visibility : ['model', 'app'],
    displayMode: canonical ? displayModeOf(meta) : null,
    ...(cardTools.length > 0 ? { cardTools } : {}),
  };
}
