import { Check, Copy, Folder, Info, Loader2, X } from 'lucide-react';
import type { SessionProjectContextView } from '@/lib/api';
import { useT } from '@/i18n/I18nProvider';
import { formatStamp } from '@/lib/hook-payload';
import { Tooltip } from '@/components/ui/tooltip';

/** 会话跨项目元信息只读展示（悬停卡与触屏底部弹层共用同一内容）。 */
export function SessionContextMeta({
  sessionId,
  title,
  statusLabel,
  harnessLabel,
  view,
  loading,
  error,
  copied,
  onCopyId,
  onClose,
  showHandle = false,
}: {
  sessionId: string;
  title: string;
  statusLabel: string;
  harnessLabel: string;
  view: SessionProjectContextView | undefined;
  loading: boolean;
  error: string | null;
  copied: boolean;
  onCopyId: () => void;
  onClose?: () => void;
  showHandle?: boolean;
}) {
  const t = useT();
  const primary = view?.primary ?? null;
  const projects = view?.projects ?? [];
  return (
    <div className="p-3" data-session-meta-popover>
      {showHandle && (
        <div className="mx-auto mb-2 h-1 w-10 rounded-full bg-edge/20" aria-hidden />
      )}
      <div className="flex items-start gap-2">
        <div className="min-w-0 flex-1">
          <div className="break-words text-xs font-semibold text-neutral-100">{title}</div>
          <div className="mt-0.5 flex flex-wrap items-center gap-1.5 text-10 text-neutral-400">
            <span className="rounded border border-edge/[0.12] bg-edge/[0.04] px-1 py-0.5">
              {statusLabel}
            </span>
            <span className="rounded border border-edge/[0.12] bg-edge/[0.04] px-1 py-0.5">
              {harnessLabel}
            </span>
          </div>
        </div>
        {onClose && (
          <button
            type="button"
            aria-label={t('common.close')}
            onClick={onClose}
            className="rounded p-1 text-neutral-500 hover:bg-edge/[0.06] hover:text-neutral-200"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        )}
      </div>
      <div className="mt-2 flex items-center gap-1 text-10 text-neutral-500">
        <span className="min-w-0 flex-1 break-all font-mono">{sessionId}</span>
        <Tooltip label={t(copied ? 'tasks.copied' : 'tasks.copySessionId')}>
          <button
            type="button"
            aria-label={t('tasks.copySessionId')}
            onClick={(e) => {
              e.stopPropagation();
              onCopyId();
            }}
            className="rounded p-0.5 text-neutral-500 hover:bg-edge/[0.06] hover:text-neutral-200"
          >
            {copied ? <Check className="h-3 w-3 text-emerald-400" /> : <Copy className="h-3 w-3" />}
          </button>
        </Tooltip>
      </div>
      <div className="my-2 border-t border-edge/[0.08]" />
      {loading && !view ? (
        <div className="flex items-center gap-1.5 py-2 text-11 text-neutral-500">
          <Loader2 className="h-3 w-3 animate-spin" />
          {t('common.loading')}
        </div>
      ) : error ? (
        <div className="py-1 text-11 text-red-300">{error}</div>
      ) : view?.state === 'unsupported_version' ? (
        <div className="py-1 text-11 text-amber-300">{t('tasks.contextUnsupportedVersion')}</div>
      ) : (
        <>
          <div>
            <div className="text-10 font-medium text-neutral-400">{t('tasks.contextPrimary')}</div>
            {primary && primary.available ? (
              <div className="mt-1 rounded-lg border border-edge/[0.08] bg-edge/[0.02] p-2">
                <div className="flex items-center gap-1.5 text-xs text-neutral-200">
                  <Folder className="h-3 w-3 shrink-0 text-blue-300/80" />
                  <span className="truncate">{primary.name ?? `#${primary.id}`}</span>
                </div>
                {primary.root && (
                  <div className="mt-0.5 break-all font-mono text-10 text-neutral-500">
                    {primary.root}
                  </div>
                )}
              </div>
            ) : primary ? (
              <div className="mt-1 rounded-lg border border-amber-400/20 bg-amber-500/[0.05] p-2 text-11 text-amber-200">
                <div>{primary.name ?? `#${primary.id}`}</div>
                <div className="mt-0.5 text-10 text-amber-300/70">
                  {unavailableTextOf(t, primary.unavailableReason)}
                </div>
              </div>
            ) : (
              <div className="mt-1 text-11 text-neutral-500">{t('tasks.contextNoPrimary')}</div>
            )}
          </div>
          <div className="mt-2.5">
            <div className="text-10 font-medium text-neutral-400">{t('tasks.contextProjects')}</div>
            {projects.length === 0 ? (
              <div className="mt-1 text-11 text-neutral-500">{t('tasks.contextNoProjects')}</div>
            ) : (
              <ul className="mt-1 max-h-48 space-y-1 overflow-y-auto">
                {projects.map((p) => (
                  <li
                    key={p.id}
                    className="rounded-lg border border-edge/[0.08] bg-edge/[0.02] px-2 py-1.5"
                  >
                    <div className="flex items-center gap-1.5 text-xs text-neutral-200">
                      <Info className="h-3 w-3 shrink-0 text-neutral-500" />
                      <span className="min-w-0 flex-1 truncate">{p.name ?? `#${p.id}`}</span>
                      {!p.available && (
                        <span className="shrink-0 text-10 text-amber-300/80">
                          {unavailableTextOf(t, p.unavailableReason)}
                        </span>
                      )}
                    </div>
                    {p.root && p.available && (
                      <div className="mt-0.5 break-all font-mono text-10 text-neutral-500">
                        {p.root}
                      </div>
                    )}
                  </li>
                ))}
              </ul>
            )}
          </div>
        </>
      )}
      {view && view.state !== 'unsupported_version' && (
        <div className="mt-2.5 border-t border-edge/[0.08] pt-1.5 text-10 text-neutral-500">
          {view.updatedAt
            ? t('tasks.contextUpdatedAt', { at: formatStamp(view.updatedAt), rev: view.revision })
            : t('tasks.contextNotUpdated', { rev: view.revision })}
        </div>
      )}
    </div>
  );
}

function unavailableTextOf(
  t: ReturnType<typeof useT>,
  reason: 'project_missing' | 'project_forbidden' | 'project_archived' | undefined,
): string {
  if (reason === 'project_forbidden') return t('tasks.contextUnavailableForbidden');
  if (reason === 'project_archived') return t('tasks.contextUnavailableArchived');
  return t('tasks.contextUnavailableMissing');
}
