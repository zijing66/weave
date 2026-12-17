import { normalizeHookRuleSource, type HookRule } from '@/lib/api';
import { Badge } from '@/components/ui/badge';
import { Tooltip } from '@/components/ui/tooltip';
import { cn } from '@/lib/utils';
import { useT } from '@/i18n/I18nProvider';
import { FileText, GitBranch, Pencil, Trash2, Wrench } from 'lucide-react';
import { HANDLER_ICONS, HANDLER_LABEL_KEYS } from './hooks-model';

/** 规则行（插件块内与「本地规则」块共用同一份渲染）。 */
export function RuleRow({
  rule,
  projectById,
  confirming,
  onEdit,
  onDelete,
}: {
  rule: HookRule;
  projectById: Map<number, string>;
  confirming: boolean;
  onEdit: (rule: HookRule) => void;
  onDelete: (id: string) => void;
}) {
  const t = useT();
  const tools = rule.filter.toolNames ?? [];
  const globs = rule.filter.pathGlobs ?? [];
  const src = normalizeHookRuleSource(rule.source);
  const eventLabel = src.kind === 'webhook' ? src.routeId : src.event;
  const HandlerIcon = HANDLER_ICONS[rule.handler.type];
  return (
    <div
      className={cn(
        'rounded-lg border px-3 py-2 transition-colors',
        rule.enabled
          ? 'border-edge/[0.08] bg-neutral-900/40'
          : 'border-edge/[0.05] bg-neutral-900/20 opacity-70',
      )}
    >
      <div className="flex items-center gap-2">
        <span className="min-w-0 flex-1 truncate text-xs font-medium text-neutral-100">
          {rule.name}
        </span>
        <Badge variant="helper">{eventLabel}</Badge>
        {rule.handler.type !== 'classify' && (
          <Tooltip label={t('hooks.edit')}>
            <button
              type="button"
              onClick={() => onEdit(rule)}
              className="rounded p-1 text-neutral-500 transition-colors hover:text-neutral-200"
            >
              <Pencil className="h-3.5 w-3.5" />
            </button>
          </Tooltip>
        )}
        <Tooltip
          label={confirming ? t('hooks.confirmDelete') : t('hooks.delete')}
        >
          <button
            type="button"
            onClick={() => onDelete(rule.id)}
            className={cn(
              'rounded px-1.5 py-1 text-11 font-medium transition-colors',
              confirming
                ? 'bg-red-900/60 text-red-300'
                : 'text-neutral-500 hover:text-red-300',
            )}
          >
            {confirming ? (
              t('hooks.confirmDelete')
            ) : (
              <Trash2 className="h-3.5 w-3.5" />
            )}
          </button>
        </Tooltip>
      </div>
      <div className="mt-1.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-10 text-neutral-500">
        <Badge variant="command" className="gap-1">
          <HandlerIcon className="h-3 w-3" />
          {t(HANDLER_LABEL_KEYS[rule.handler.type])}
        </Badge>
        <Badge variant="default">
          {rule.projectId === null
            ? t('hooks.scopeGlobal')
            : projectById.has(rule.projectId)
              ? t('hooks.scopeProjectName', { name: projectById.get(rule.projectId)! })
              : t('hooks.scopeProjectId', { id: rule.projectId })}
        </Badge>
        {tools.length > 0 && (
          <Tooltip label={t('hooks.filterToolTip', { names: tools.join(', ') })}>
            <span className="inline-flex items-center gap-0.5">
              <Wrench className="h-3 w-3" />
              {tools.length}
            </span>
          </Tooltip>
        )}
        {globs.length > 0 && (
          <Tooltip label={t('hooks.filterPathTip', { paths: globs.join(', ') })}>
            <span className="inline-flex items-center gap-0.5">
              <FileText className="h-3 w-3" />
              {globs.length}
            </span>
          </Tooltip>
        )}
        {rule.filter.crossProjectOnly && (
          <Tooltip label={t('hooks.filterCrossTip')}>
            <span className="inline-flex items-center gap-0.5">
              <GitBranch className="h-3 w-3" />
            </span>
          </Tooltip>
        )}
        {tools.length === 0 && globs.length === 0 && !rule.filter.crossProjectOnly && (
          <span>{t('hooks.filterNone')}</span>
        )}
      </div>
    </div>
  );
}
