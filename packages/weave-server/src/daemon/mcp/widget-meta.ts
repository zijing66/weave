import type { WidgetRef } from '@weavecode/harness';

/**
 * tools/list `_meta` 的 widget 声明解析（三形态，键形语义对齐 claude 宿主
 * 注册期解析）：SEP-1865 canonical `_meta.ui.resourceUri`（必须 ui:// 前缀）→
 * 旧形 `_meta["ui/resourceUri"]` → visibility 由 resourceUri 派生。
 * claude 转录不落 _meta（实测定案），本解析是 claude 侧绑定的唯一来源。
 */

const MAX_UI_META_CHARS = 4096;

const str = (v: unknown): string | null => (typeof v === 'string' ? v : null);

/** displayMode 取值无据 → null（宿主缺省 inline）。 */
export function displayModeOf(meta: Record<string, unknown>): 'inline' | 'fullscreen' | null {
  const openai = meta['openai/ui'];
  if (openai && typeof openai === 'object') {
    const mode = (openai as { preferredModelDisplayMode?: unknown }).preferredModelDisplayMode;
    if (mode === 'inline' || mode === 'fullscreen') return mode;
  }
  return null;
}

/** tools/list 一条工具的 _meta → WidgetRef；无 ui 声明 / 超限 / 非法 → null。 */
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
  return {
    resourceUri,
    visibility: visibility.length > 0 ? visibility : ['model', 'app'],
    displayMode: canonical ? displayModeOf(meta) : null,
  };
}
