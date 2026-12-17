import { useT } from '@/i18n/I18nProvider';
import { Tooltip } from '@/components/ui/tooltip';
import type { MessageKey } from '@/i18n/dict';

export function tagCls(base: string): string {
  return `${base} rounded px-1 py-px text-10 leading-tight`;
}

/** 当前使用的 model 显著 tag（会话 SessionStart / 子代理 resolvedModel）。 */
export function ModelTag({ model }: { model: string }) {
  const short = model.replace(/\[.*$/, '');
  return (
    <Tooltip label={model}>
      <span className="rounded border border-indigo-500/40 bg-indigo-500/15 px-1 py-px text-10 font-medium leading-tight text-indigo-200">
        {short}
      </span>
    </Tooltip>
  );
}

const STATUS_LABEL: Record<string, MessageKey> = {
  pending: 'hooks.status.pending',
  injected: 'hooks.status.injected',
  running: 'hooks.status.running',
  succeeded: 'hooks.status.succeeded',
  failed: 'hooks.status.failed',
  timeout: 'hooks.status.timeout',
};

export function StatusDot({ status }: { status: string }) {
  const t = useT();
  const tone =
    status === 'succeeded'
      ? 'bg-emerald-500'
      : status === 'failed' || status === 'timeout'
        ? 'bg-red-400'
        : status === 'running'
          ? 'bg-blue-400 animate-pulse'
          : status === 'injected'
            ? 'bg-cyan-400'
            : 'bg-amber-400';
  const key = STATUS_LABEL[status];
  return (
    <span className="inline-flex items-center gap-1 text-10 text-neutral-500">
      <span className={`h-1.5 w-1.5 rounded-full ${tone}`} />
      {key ? t(key) : status}
    </span>
  );
}
