import type { Harness } from '@weavecode/core/harness';
import { useHarnessCatalog } from '@/lib/harness-catalog';
import { cn } from '@/lib/utils';
import { Tooltip } from '@/components/ui/tooltip';
import { useT } from '@/i18n/I18nProvider';
import { AgentBadge } from '@/components/AgentBadge';
import { Code2 } from 'lucide-react';
import { VIEWS, type ResourceView, type RuntimeTab } from './category-types';

export function RuntimeTabs({
  runtimeTab,
  onSelect,
}: {
  runtimeTab: RuntimeTab;
  onSelect: (tab: RuntimeTab) => void;
}) {
  const t = useT();
  const catalog = useHarnessCatalog();
  const tabs: RuntimeTab[] = [...catalog.order, 'all'];
  return (
    <div className="flex items-center gap-1 rounded-lg bg-neutral-900/60 border border-edge/[0.06] p-0.5 w-fit">
      {tabs.map((tab) => (
        <Tooltip
          key={tab}
          label={
            tab === 'all'
              ? t('category.tabAllTip')
              : t('category.tabToolTip', { tool: catalog.tooltipOf(tab) })
          }
        >
          <button
            onClick={() => onSelect(tab)}
            className={cn(
              'rounded-md px-2.5 py-1 text-xs font-medium transition-colors duration-150',
              runtimeTab === tab
                ? 'bg-neutral-800 text-neutral-100 shadow-mac-sm'
                : 'text-neutral-500 hover:text-neutral-300',
            )}
          >
            {tab === 'all' ? t('category.tabAll') : catalog.labelOf(tab)}
          </button>
        </Tooltip>
      ))}
    </div>
  );
}

export function ResourceViewTabs({
  resourceView,
  onChange,
}: {
  resourceView: ResourceView;
  onChange: (view: ResourceView) => void;
}) {
  const t = useT();
  return (
    <div className="flex items-center gap-1 rounded-lg bg-neutral-900/60 border border-edge/[0.06] p-0.5 w-fit">
      {VIEWS.map((view) => (
        <button
          key={view.key}
          onClick={() => onChange(view.key)}
          className={cn(
            'rounded-md px-2.5 py-1 text-xs font-medium transition-colors duration-150',
            resourceView === view.key
              ? 'bg-neutral-800 text-neutral-100 shadow-mac-sm'
              : 'text-neutral-500 hover:text-neutral-300',
          )}
        >
          {t(view.label)}
        </button>
      ))}
    </div>
  );
}

/** Shown for a non-claude harness tab in categories whose data source is Claude-only. */
export function RuntimePlaceholder({ harness, text }: { harness: Harness; text: string }) {
  return (
    <div className="rounded-xl border border-dashed border-edge/[0.1] bg-neutral-900/40 p-8 flex flex-col items-center justify-center text-center gap-3">
      <Code2 className="h-8 w-8 text-neutral-600" />
      <AgentBadge agent={harness} />
      <p className="text-xs text-neutral-500 max-w-xs">{text}</p>
    </div>
  );
}
