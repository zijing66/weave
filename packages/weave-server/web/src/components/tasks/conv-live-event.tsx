import type { HookEventRow } from '@/lib/api';
import { collapseDiff, diffLines } from '@/lib/text-diff';
import { DiffRows } from '@/components/ui/diff-rows';
import { diffPairOf, EVENT_TYPE_STYLES, formatTime, parseDetail, summarizeEvent } from '@/lib/hook-payload';
import { ConvToolPreview } from './conv-tool-preview';
import { cn } from '@/lib/utils';

/** 展开面里的一条事件：类型徽标 + 时刻 + 具体内容。tool 事件摆命令/文件路径/
 *  工具参数；Edit/Write 摆 diff（增行绿、删行红）；无正文的给类型名。 */
export function LiveEventItem({ event: e }: { event: HookEventRow }) {
  const d = parseDetail(e.payload);
  const diff = diffPairOf(e);
  const tool = e.toolPreview ?? null;
  return (
    <li className="min-w-0 px-3 py-1.5 text-11">
      <div className="flex flex-wrap items-center gap-2">
        <span
          className={cn(
            'shrink-0 rounded px-1 py-0.5 text-10',
            EVENT_TYPE_STYLES[e.eventType] ?? 'bg-neutral-800 text-neutral-400',
          )}
        >
          {tool?.name ?? d.toolName ?? e.eventType}
        </span>
        <span className="shrink-0 text-10 text-neutral-600">{formatTime(e.createdAt)}</span>
      </div>
      {/* 具体内容：diff 对（Edit/Write）整块摆出；工具事件摆结构化关键信息；
          其余给 prompt/通知/结束消息等正文 */}
      {diff ? (
        <>
          {tool?.primary && (
            <div className="mt-0.5 break-all font-mono text-10 text-neutral-400">{tool.primary}</div>
          )}
          <div className="mt-1 overflow-hidden rounded border border-edge/[0.08] font-mono text-10">
            <DiffRows rows={collapseDiff(diffLines(diff.before, diff.after), 2)} />
          </div>
        </>
      ) : tool ? (
        <div className="mt-1">
          <ConvToolPreview tool={tool} failed={e.eventType === 'PostToolUseFailure'} showName={false} />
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
