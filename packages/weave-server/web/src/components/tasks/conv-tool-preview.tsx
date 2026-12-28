import type { ToolPreview } from '@weavecode/harness';
import { cn } from '@/lib/utils';

/** 工具调用气泡的结构化关键信息：主参数、补充说明、多行正文、附加字段与结果。 */
export function ConvToolPreview({
  tool,
  failed,
  showName = true,
}: {
  tool: ToolPreview;
  failed?: boolean;
  showName?: boolean;
}) {
  return (
    <div className={cn('flex min-w-0 flex-col gap-1 text-11 leading-4', failed && 'text-red-200')}>
      <div className="flex min-w-0 flex-wrap items-baseline gap-x-1.5 gap-y-0.5">
        {showName && (
          <span className="shrink-0 font-mono text-10 font-semibold text-neutral-200">
            {tool.name}
          </span>
        )}
        {tool.primary && (
          <span className="min-w-0 break-all font-mono text-11 text-neutral-100">
            {tool.primary}
          </span>
        )}
      </div>
      {tool.secondary && (
        <div className="whitespace-pre-wrap break-words text-11 text-neutral-300">
          {tool.secondary}
        </div>
      )}
      {tool.fields && tool.fields.length > 0 && (
        <div className="flex flex-wrap gap-x-3 gap-y-0.5 text-10">
          {tool.fields.map((field, i) => (
            <span key={`${field.label}-${i}`} className="min-w-0 max-w-full">
              <span className="text-neutral-500">{field.label}</span>{' '}
              <span className="break-all font-mono text-neutral-300">{field.value}</span>
            </span>
          ))}
        </div>
      )}
      {tool.body && (
        <pre className="max-w-full overflow-x-auto whitespace-pre-wrap break-all rounded border border-edge/[0.08] px-1.5 py-1 font-mono text-10 leading-4 text-neutral-300">
          {tool.body}
        </pre>
      )}
      {tool.result && (
        <pre
          className={cn(
            'max-w-full overflow-x-auto whitespace-pre-wrap break-all rounded border px-1.5 py-1 font-mono text-10 leading-4',
            failed
              ? 'border-red-500/20 text-red-200'
              : 'border-edge/[0.08] text-neutral-400',
          )}
        >
          {tool.result}
        </pre>
      )}
    </div>
  );
}
