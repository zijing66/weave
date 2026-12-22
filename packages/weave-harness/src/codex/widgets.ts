import type { WidgetCallRow, WidgetRef, WidgetsSurface } from '../driver.js';
import type { CodexLine } from './event-source.js';
import { createWidgetScanner, type WidgetScanShapes, type WidgetScanner } from '../shared/widget-scan.js';
import { readIncremental, type IncrementalState } from '../shared/transcript-cursor.js';

/**
 * 会话 widget 面（codex）：rollout `item_completed` 的 McpToolCall item。
 * Paginated rollout 原样持久化 `mcpAppUi`（policy.rs 不截断）→ widget 声明
 * 载体自带，server 侧直接用；legacy rollout 无该 item，如实缺席。
 * serde camelCase（items.rs:486）⇒ 键名 `mcpAppUi.resourceUri` /
 * `preferredModelDisplayMode`；旧形兼容字段 `mcpAppResourceUri`。
 */

const str = (v: unknown): string | null => (typeof v === 'string' ? v : null);

/** `mcpAppUi` → 中立 WidgetRef；旧形 `mcpAppResourceUri` 兜底（displayMode 无据 → null）。 */
function widgetOfItem(item: Record<string, unknown>): WidgetRef | null {
  const ui = item.mcpAppUi;
  if (ui && typeof ui === 'object') {
    const u = ui as { resourceUri?: unknown; preferredModelDisplayMode?: unknown };
    if (typeof u.resourceUri === 'string' && u.resourceUri) {
      const mode = typeof u.preferredModelDisplayMode === 'string'
        ? u.preferredModelDisplayMode.toLowerCase()
        : null;
      return {
        resourceUri: u.resourceUri,
        visibility: ['model', 'app'],
        displayMode: mode === 'fullscreen' ? 'fullscreen' : mode === 'inline' ? 'inline' : null,
      };
    }
  }
  const legacy = item.mcpAppResourceUri;
  if (typeof legacy === 'string' && legacy) {
    return { resourceUri: legacy, visibility: ['model', 'app'], displayMode: null };
  }
  return null;
}

const shapes: WidgetScanShapes = {
  lineProbe: (line) => line.includes('McpToolCall'),
  callOf(line) {
    let parsed: CodexLine;
    try {
      parsed = JSON.parse(line) as CodexLine;
    } catch {
      return null;
    }
    const p = parsed.payload ?? {};
    if (p.type !== 'item_completed') return null;
    const item = p.item as Record<string, unknown> | undefined;
    if (!item || item.type !== 'McpToolCall') return null;
    const id = str(item.id);
    const server = str(item.server);
    const tool = str(item.tool);
    if (!id || !server || !tool) return null;
    const at = str(parsed.timestamp) ?? null;
    const result = item.result ?? null;
    const rawStatus = str(item.status);
    const isErr = result && typeof result === 'object' && (result as { isError?: unknown }).isError === true;
    const status: 'ok' | 'error' | null =
      result != null
        ? isErr ? 'error' : 'ok'
        : rawStatus === 'failed'
          ? 'error'
          : rawStatus === 'completed'
            ? 'ok'
            : null;
    return {
      callId: id,
      at,
      toolKey: `${server}/${tool}`,
      server,
      tool,
      input: item.arguments ?? null,
      status,
      output: result,
      widget: widgetOfItem(item),
    };
  },
};

const widgetStates = new Map<string, IncrementalState<WidgetScanner>>();

export const CODEX_WIDGETS: WidgetsSurface = {
  harness: 'codex',
  async sessionWidgets({ transcriptPath }) {
    const scanner = readIncremental(
      transcriptPath,
      widgetStates,
      () => createWidgetScanner(shapes),
      (s, line) => s.feed(line),
    );
    return scanner ? scanner.rows() : null;
  },
};

export type { WidgetCallRow, WidgetRef };
