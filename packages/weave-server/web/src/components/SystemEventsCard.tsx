import { useEffect, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { ChevronDown } from 'lucide-react';
import { api, type SystemLogCategory, type SystemLogEntry, type SystemLogLevel, type SystemLogQueryResult, type SystemLogWindow } from '@/lib/api';
import { applySystemLogFrame } from '@/lib/api/system-logs';
import { subscribeHook } from '@/lib/sse';
import { useT, type TFunc } from '@/i18n/I18nProvider';
import { formatStamp } from '@/lib/hook-payload';

const LEVELS: SystemLogLevel[] = ['critical', 'error', 'warn', 'info'];
const WINDOWS: SystemLogWindow[] = ['1h', '6h', '24h'];

const LEVEL_STYLE: Record<SystemLogLevel, string> = {
  critical: 'bg-red-500/25 text-red-200 border-red-500/50',
  error: 'bg-red-500/15 text-red-300 border-red-500/35',
  warn: 'bg-amber-500/15 text-amber-300 border-amber-500/35',
  info: 'bg-sky-500/15 text-sky-300 border-sky-500/30',
};

const LEVEL_BAR: Record<SystemLogLevel, string> = {
  critical: 'bg-red-500',
  error: 'bg-red-400',
  warn: 'bg-amber-400',
  info: 'bg-sky-400/70',
};

const CATEGORY_KEYS: Record<SystemLogCategory, Parameters<TFunc>[0]> = {
  memory: 'dashboard.sysCat.memory',
  session: 'dashboard.sysCat.session',
  host: 'dashboard.sysCat.host',
  daemon: 'dashboard.sysCat.daemon',
  delivery: 'dashboard.sysCat.delivery',
  orchestration: 'dashboard.sysCat.orchestration',
  extension: 'dashboard.sysCat.extension',
  terminal: 'dashboard.sysCat.terminal',
  preview: 'dashboard.sysCat.preview',
  backup: 'dashboard.sysCat.backup',
  notify: 'dashboard.sysCat.notify',
  storage: 'dashboard.sysCat.storage',
  security: 'dashboard.sysCat.security',
  launch: 'dashboard.sysCat.launch',
};

/** 系统关键日志卡：默认近 1h，可切 6h/24h；SSE 新帧就地并入，不轮询。 */
export function SystemEventsCard() {
  const t = useT();
  const [window, setWindow] = useState<SystemLogWindow>('1h');
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const queryClient = useQueryClient();
  const query = useQuery({
    queryKey: ['systemLogs', window],
    queryFn: () => api.listSystemLogs(window),
    refetchOnWindowFocus: false,
    retry: false,
    staleTime: 30_000,
  });
  useEffect(() => {
    return subscribeHook((frame) => {
      if (frame.kind !== 'system.log' || !frame.entry) return;
      const entry = frame.entry;
      queryClient.setQueryData<SystemLogQueryResult>(['systemLogs', window], (prev) =>
        prev ? applySystemLogFrame(prev, entry) : prev,
      );
    }, ['system.log']);
  }, [queryClient, window]);

  const data = query.data;
  const events = data?.events ?? [];
  const maxBucket = Math.max(1, ...(data?.buckets ?? []).map((b) => b.total));

  return (
    <div className="rounded-xl border border-edge/[0.06] bg-neutral-900/40 p-3">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <span className="text-xs font-semibold text-neutral-300">{t('dashboard.sysEventsTitle')}</span>
        <span className="text-10 text-neutral-500">{t('dashboard.sysEventsHint')}</span>
        <span className="ml-auto inline-flex overflow-hidden rounded border border-edge/[0.08]">
          {WINDOWS.map((w) => (
            <button
              key={w}
              type="button"
              onClick={() => {
                setWindow(w);
                setExpandedId(null);
              }}
              className={
                'px-1.5 py-0.5 text-10 tabular-nums transition-colors ' +
                (w === window
                  ? 'bg-blue-500/20 text-blue-300'
                  : 'text-neutral-500 hover:bg-edge/[0.06] hover:text-neutral-300')
              }
            >
              {w}
            </button>
          ))}
        </span>
      </div>

      {data && (
        <div className="mt-2 flex flex-wrap items-center gap-1.5">
          {LEVELS.map((level) => (
            <span
              key={level}
              className={`inline-flex items-center gap-1 rounded-md border px-1.5 py-0.5 text-10 font-medium ${LEVEL_STYLE[level]}`}
            >
              {t(`dashboard.level.${level}`)}
              <span className="tabular-nums">{data.totals[level]}</span>
            </span>
          ))}
        </div>
      )}

      {data && window !== '1h' && data.buckets.length > 0 && (
        <div className="mt-2 flex items-end gap-0.5 rounded-md border border-edge/[0.06] bg-neutral-950/40 p-2">
          {data.buckets.map((b) => (
            <div
              key={b.hour}
              className="flex min-w-0 flex-1 flex-col items-center justify-end gap-0.5"
              title={`${formatStamp(b.hour)} · ${b.total}`}
            >
              <div className="flex w-full flex-col-reverse overflow-hidden rounded-sm" style={{ height: `${Math.max(3, (b.total / maxBucket) * 44)}px` }}>
                {LEVELS.map((level) =>
                  b.byLevel[level] > 0 ? (
                    <div
                      key={level}
                      className={LEVEL_BAR[level]}
                      style={{ height: `${(b.byLevel[level] / Math.max(1, b.total)) * 100}%` }}
                    />
                  ) : null,
                )}
              </div>
              {b.total === 0 && <div className="h-[3px] w-full rounded-sm bg-neutral-800" />}
            </div>
          ))}
        </div>
      )}

      <div className="mt-2 max-h-[320px] space-y-1 overflow-auto pr-0.5">
        {query.isPending && (
          <div className="py-4 text-center text-11 text-neutral-600">{t('dashboard.sysEventsLoading')}</div>
        )}
        {query.isError && (
          <div className="py-4 text-center text-11 text-red-400">{t('dashboard.sysEventsError')}</div>
        )}
        {query.isSuccess && events.length === 0 && (
          <div className="py-4 text-center text-11 text-neutral-600">{t('dashboard.sysEventsEmpty')}</div>
        )}
        {events.map((entry) => (
          <SystemEventRow
            key={entry.id}
            entry={entry}
            expanded={expandedId === entry.id}
            onToggle={() => setExpandedId((cur) => (cur === entry.id ? null : entry.id))}
            t={t}
          />
        ))}
      </div>
    </div>
  );
}

function SystemEventRow({
  entry,
  expanded,
  onToggle,
  t,
}: {
  entry: SystemLogEntry;
  expanded: boolean;
  onToggle: () => void;
  t: ReturnType<typeof useT>;
}) {
  const count = entry.count ?? 1;
  const hasMore = Boolean(entry.detail || entry.meta || entry.sessionTitle || entry.sessionId);
  return (
    <div className="rounded-lg border border-edge/[0.06] bg-neutral-950/30 px-2 py-1.5">
      <div className="flex flex-wrap items-center gap-1.5">
        <span className="shrink-0 text-10 tabular-nums text-neutral-500">{formatStamp(entry.at)}</span>
        <span className={`shrink-0 rounded border px-1 py-px text-10 font-semibold ${LEVEL_STYLE[entry.level]}`}>
          {t(`dashboard.level.${entry.level}`)}
        </span>
        <span className="shrink-0 rounded bg-edge/[0.08] px-1 py-px text-10 text-neutral-400">
          {t(CATEGORY_KEYS[entry.category])}
        </span>
        <span className="min-w-0 break-words text-11 font-medium text-neutral-200">{entry.title}</span>
        {count > 1 && (
          <span className="shrink-0 rounded bg-amber-500/15 px-1 text-10 tabular-nums text-amber-300">
            ×{count}
          </span>
        )}
        {entry.sessionTitle && !entry.title.includes(entry.sessionTitle) && (
          <span className="max-w-[220px] truncate rounded bg-violet-500/15 px-1.5 py-px text-10 text-violet-300">
            {entry.sessionTitle}
          </span>
        )}
        {hasMore && (
          <button
            type="button"
            onClick={onToggle}
            aria-label={t('dashboard.sysEventsToggle')}
            aria-expanded={expanded}
            className="ml-auto rounded p-0.5 text-neutral-500 transition-colors hover:bg-edge/[0.08] hover:text-neutral-300"
          >
            <ChevronDown className={`h-3 w-3 transition-transform ${expanded ? 'rotate-180' : ''}`} />
          </button>
        )}
      </div>
      {!expanded && entry.detail && (
        <div className="mt-1 line-clamp-1 break-words text-10 text-neutral-500">{entry.detail}</div>
      )}
      {expanded && (entry.detail || entry.sessionId || entry.meta) && (
        <div className="mt-1.5 space-y-1 border-t border-edge/[0.06] pt-1.5 text-10 text-neutral-400">
          {entry.detail && <div className="break-words whitespace-pre-wrap">{entry.detail}</div>}
          {(entry.sessionId || entry.projectId != null) && (
            <div className="flex flex-wrap gap-x-3 gap-y-0.5 text-neutral-500">
              {entry.sessionId && <span className="break-all">session: {entry.sessionId}</span>}
              {entry.projectId != null && <span>project: {entry.projectId}</span>}
              <span>code: {entry.code}</span>
            </div>
          )}
          {entry.meta && (
            <pre className="overflow-x-auto whitespace-pre-wrap break-all rounded bg-neutral-950/60 p-1.5 text-10 text-neutral-500">
              {JSON.stringify(entry.meta, null, 2)}
            </pre>
          )}
        </div>
      )}
    </div>
  );
}
