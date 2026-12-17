import type { HookEventRow } from '@/lib/api';
import { collapseDiff, diffLines } from '@/lib/text-diff';
import { DiffRows } from '@/components/ui/diff-rows';
import { EVENT_TYPE_STYLES, formatTime, parseDetail, summarizeEvent } from '@/lib/hook-payload';
import { cn } from '@/lib/utils';

/** tool_input 里抓 diff 对：Edit/MultiEdit 的 old_string/new_string、Write 的
 *  旧内容（toolResponse.prepend）与新 content。抓得到才出 diff 块。 */
function diffPairOf(e: HookEventRow): { before: string; after: string } | null {
  const d = parseDetail(e.payload);
  const input = (d.toolInput ?? {}) as Record<string, unknown>;
  const response = (d.toolResponse ?? {}) as Record<string, unknown>;
  const s = (v: unknown): string | null => (typeof v === 'string' ? v : null);
  if (d.toolName === 'Edit' || d.toolName === 'MultiEdit') {
    const before = s(input.old_string);
    const after = s(input.new_string);
    if (before != null || after != null) return { before: before ?? '', after: after ?? '' };
  }
  if (d.toolName === 'Write') {
    const after = s(input.content);
    if (after != null) return { before: s(response.prepend) ?? '', after };
  }
  return null;
}

/** 展开面里的一条事件：类型徽标 + 时刻 + 具体内容。tool 事件摆命令/文件路径/
 *  工具参数；Edit/Write 摆 diff（增行绿、删行红）；无正文的给类型名。 */
export function LiveEventItem({ event: e }: { event: HookEventRow }) {
  const d = parseDetail(e.payload);
  const diff = diffPairOf(e);
  const arg =
    d.toolName != null
      ? ((): string | null => {
          const input = (d.toolInput ?? {}) as Record<string, unknown>;
          const s = (v: unknown): string | null => (typeof v === 'string' ? v : null);
          return (
            s(input.file_path) ??
            s(input.path) ??
            s(input.notebook_path) ??
            s(input.command) ??
            s(input.pattern) ??
            s(input.url) ??
            null
          );
        })()
      : null;
  return (
    <li className="min-w-0 px-3 py-1.5 text-11">
      <div className="flex flex-wrap items-center gap-2">
        <span
          className={cn(
            'shrink-0 rounded px-1 py-0.5 text-10',
            EVENT_TYPE_STYLES[e.eventType] ?? 'bg-neutral-800 text-neutral-400',
          )}
        >
          {d.toolName ?? e.eventType}
        </span>
        <span className="shrink-0 text-10 text-neutral-600">{formatTime(e.createdAt)}</span>
        {arg && (
          <span className="min-w-0 truncate text-neutral-400" title={arg}>
            {arg}
          </span>
        )}
      </div>
      {/* 具体内容：diff 对（Edit/Write）整块摆出；其余给 prompt/通知/结束消息等正文 */}
      {diff ? (
        <div className="mt-1 overflow-hidden rounded border border-edge/[0.08] font-mono text-10">
          <DiffRows rows={collapseDiff(diffLines(diff.before, diff.after), 2)} />
        </div>
      ) : (
        (() => {
          const text = summarizeEvent(e).trim();
          if (!text) return null;
          return <p className="mt-0.5 whitespace-pre-wrap break-words text-neutral-300">{text}</p>;
        })()
      )}
    </li>
  );
}
