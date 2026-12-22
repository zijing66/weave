import type { WidgetCallRow, WidgetRef, WidgetsSurface } from '../driver.js';
import { createWidgetScanner, type WidgetScanShapes, type WidgetScanner } from '../shared/widget-scan.js';
import { capFields } from '../shared/json-cap.js';
import { widgetMetaOf } from '../shared/widget-meta.js';
import { readIncremental, type IncrementalState } from '../shared/transcript-cursor.js';

/**
 * 会话 widget 面（claude）：转录 tool_use / tool_result part 里 `mcp__` 形的
 * 工具调用。是否触发 MCP App 渲染以结果行顶层 `mcpMeta._meta.ui.resourceUri`
 * 为准（2.1.337/旧版实测在 widget 结果的 tool_result 行上）；没有该声明的调用
 * 视为未触发 App（widget null）。工具名切分对齐宿主 so()：第一个 `__` 处切开，
 * server = 前段（不含 `__`，可含 `:`），tool = 余下全部。
 */

const str = (v: unknown): string | null => (typeof v === 'string' ? v : null);
const obj = (v: unknown): Record<string, unknown> =>
  v && typeof v === 'object' ? (v as Record<string, unknown>) : {};

/** tool_result 行顶层 `mcpMeta._meta` → WidgetRef；无 UI 声明 → null。 */
export function widgetOfMcpMeta(mcpMeta: unknown): WidgetRef | null {
  if (!mcpMeta || typeof mcpMeta !== 'object') return null;
  return widgetMetaOf((mcpMeta as { _meta?: unknown })._meta);
}

const MCP_PREFIX = 'mcp__';

/** `mcp__<server>__<tool>` → { server, tool }；非 mcp 形 → null。 */
export function splitMcpToolName(name: string): { server: string; tool: string } | null {
  if (!name.startsWith(MCP_PREFIX)) return null;
  const rest = name.slice(MCP_PREFIX.length);
  const cut = rest.indexOf('__');
  if (cut <= 0) return null;
  return { server: rest.slice(0, cut), tool: rest.slice(cut + 2) };
}

const shapes: WidgetScanShapes = {
  lineProbe: (line) => line.includes('"tool_use"') || line.includes('"tool_result"'),
  callOf(line) {
    let entry: { message?: { content?: unknown }; timestamp?: unknown };
    try {
      entry = JSON.parse(line) as typeof entry;
    } catch {
      return null;
    }
    const content = entry.message?.content;
    if (!Array.isArray(content)) return null;
    for (const raw of content) {
      const part = obj(raw);
      if (part.type !== 'tool_use') continue;
      const name = str(part.name);
      const parsed = name ? splitMcpToolName(name) : null;
      if (!name || !parsed) continue;
      const id = str(part.id);
      if (!id) continue;
      return {
        callId: id,
        at: str(entry.timestamp),
        toolKey: name,
        server: parsed.server,
        tool: parsed.tool,
        input: obj(part.input),
        widget: null,
      };
    }
    return null;
  },
  resultOf(line, calls) {
    let entry: { message?: { content?: unknown }; mcpMeta?: unknown };
    try {
      entry = JSON.parse(line) as typeof entry;
    } catch {
      return;
    }
    const content = entry.message?.content;
    if (!Array.isArray(content)) return;
    const widget = widgetOfMcpMeta(entry.mcpMeta);
    for (const raw of content) {
      const part = obj(raw);
      if (part.type !== 'tool_result') continue;
      const id = str(part.tool_use_id);
      const target = id ? calls.get(id) : undefined;
      if (!target) continue;
      target.status = part.is_error === true ? 'error' : 'ok';
      target.output = part.content === undefined ? null : capFields(part.content);
      target.widget = widget;
    }
  },
};

const widgetStates = new Map<string, IncrementalState<WidgetScanner>>();

export const CLAUDE_WIDGETS: WidgetsSurface = {
  harness: 'claude',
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
