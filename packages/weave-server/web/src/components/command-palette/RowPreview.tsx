import { useQuery } from '@tanstack/react-query';
import { Loader2 } from 'lucide-react';
import { api } from '@/lib/api';
import { cn } from '@/lib/utils';
import type { TFunc } from './query';
import type { PaletteRow } from './types';

export function RowPreview({
  row,
  q,
  t,
  touch,
  onOpenSession,
  onCollapse,
}: {
  row: PaletteRow;
  q: string;
  t: TFunc;
  touch: boolean;
  onOpenSession: (row: PaletteRow) => void;
  onCollapse: () => void;
}) {
  const sessionId = row.sessionId;
  const ctx = useQuery({
    queryKey: ['search-context', row.projectId, sessionId, q],
    queryFn: ({ signal }) =>
      api.messageContext({ projectId: row.projectId, sessionId: sessionId!, q }, signal),
    enabled: !!sessionId && q !== '',
    staleTime: 0,
    gcTime: 0,
    retry: false,
  });

  const btn = cn(
    'rounded-md px-2 py-0.5 text-11',
    touch && 'min-h-11 px-3',
  );

  if (!sessionId || q === '') {
    return (
      <div className="mb-1 ml-6 border-l-2 border-blue-500/40 pl-2.5 pr-1">
        <p className="py-1.5 text-11 text-neutral-500 [overflow-wrap:anywhere] line-clamp-6">
          {row.detail ?? row.label}
        </p>
        <p className="pb-1 text-10 text-neutral-600">{t('search.previewMiss')}</p>
        <div className="flex items-center gap-2 pb-1">
          <button type="button" onClick={() => onOpenSession(row)} className={cn(btn, 'bg-neutral-800 text-neutral-200 hover:bg-neutral-700')}>
            {t('search.openSession')}
          </button>
          <button type="button" onClick={onCollapse} className={cn(btn, 'text-neutral-500 hover:text-neutral-300')}>
            {t('search.collapse')}
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="mb-1 ml-6 border-l-2 border-blue-500/40 pl-2.5 pr-1">
      {ctx.isLoading ? (
        <p className="flex items-center gap-1.5 py-2 text-11 text-neutral-500">
          <Loader2 className="h-3 w-3 animate-spin" />
          {t('search.previewLoading')}
        </p>
      ) : ctx.isError ? (
        <>
          <p className="py-1.5 text-11 text-red-400">
            {t('search.previewFailed')}
            {ctx.error instanceof Error && ctx.error.message ? `：${ctx.error.message}` : ''}
          </p>
          <div className="flex items-center gap-2 pb-1">
            <button
              type="button"
              onClick={() => void ctx.refetch()}
              className={cn(btn, 'bg-neutral-800 text-neutral-200 hover:bg-neutral-700')}
            >
              {t('search.retry')}
            </button>
            <button type="button" onClick={onCollapse} className={cn(btn, 'text-neutral-500 hover:text-neutral-300')}>
              {t('search.collapse')}
            </button>
          </div>
        </>
      ) : ctx.data && ctx.data.anchored && ctx.data.messages.length > 0 ? (
        <>
          <ul className="space-y-1 py-1">
            {ctx.data.messages.map((m) => (
              <li
                key={m.id}
                className={cn(
                  'rounded px-1.5 py-1 text-11 leading-relaxed',
                  m.hit ? 'bg-blue-500/10 text-neutral-100' : 'text-neutral-400',
                )}
              >
                <span
                  className={cn(
                    'mr-1.5 font-medium',
                    m.role === 'user' ? 'text-mac-accent' : 'text-neutral-500',
                  )}
                >
                  {m.role === 'user' ? t('search.roleUser') : t('search.roleAssistant')}
                </span>
                <span className="[overflow-wrap:anywhere] line-clamp-6">{m.text}</span>
              </li>
            ))}
          </ul>
          <div className="flex items-center gap-2 py-1">
            <button type="button" onClick={() => onOpenSession(row)} className={cn(btn, 'bg-neutral-800 text-neutral-200 hover:bg-neutral-700')}>
              {t('search.openSession')}
            </button>
            <button type="button" onClick={onCollapse} className={cn(btn, 'text-neutral-500 hover:text-neutral-300')}>
              {t('search.collapse')}
            </button>
          </div>
        </>
      ) : (
        <>
          <p className="py-1.5 text-11 text-neutral-500 [overflow-wrap:anywhere] line-clamp-6">
            {row.detail ?? row.label}
          </p>
          <p className="pb-1 text-10 text-neutral-600">{t('search.previewMiss')}</p>
          <div className="flex items-center gap-2 pb-1">
            <button type="button" onClick={() => onOpenSession(row)} className={cn(btn, 'bg-neutral-800 text-neutral-200 hover:bg-neutral-700')}>
              {t('search.openSession')}
            </button>
            <button type="button" onClick={onCollapse} className={cn(btn, 'text-neutral-500 hover:text-neutral-300')}>
              {t('search.collapse')}
            </button>
          </div>
        </>
      )}
    </div>
  );
}
