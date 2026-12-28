import { isHarness } from '@weavecode/core';
import type { ToolPreview } from '@weavecode/harness';
import type { NormalizedHookPayload } from '../hooks/types.js';
import { toolPreviewSurfaceFor } from '../surfaces.js';

/** 用事件 source 所属 harness 的展示面解析归一化 payload（非工具/无面 → undefined）。 */
export function toolPreviewFor(
  harness: string | null | undefined,
  payload: NormalizedHookPayload | null,
): ToolPreview | undefined {
  if (!harness || !isHarness(harness) || !payload) return undefined;
  const surface = toolPreviewSurfaceFor(harness);
  if (!surface) return undefined;
  try {
    return surface.toolPreviewOf(payload) ?? undefined;
  } catch {
    return undefined;
  }
}

/** 给 hook 事件行挂上抽象工具展示模型（只处理工具事件；坏载荷跳过）。 */
export function withToolPreviews<T extends { source: string; eventType: string; payload: string }>(
  events: readonly T[],
): Array<T & { toolPreview?: ToolPreview }> {
  return events.map((event) => {
    if (!event.eventType.includes('ToolUse') || !isHarness(event.source)) return event;
    try {
      const payload = JSON.parse(event.payload) as NormalizedHookPayload;
      const preview = toolPreviewFor(event.source, payload);
      return preview ? { ...event, toolPreview: preview } : event;
    } catch {
      return event;
    }
  });
}
