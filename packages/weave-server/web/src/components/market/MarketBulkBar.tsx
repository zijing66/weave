import type { AssetAgent, AssetScope, ProjectRow } from '@/lib/api';
import { cn } from '@/lib/utils';
import { useT } from '@/i18n/I18nProvider';
import { BulkInstallSlider } from './BulkInstallSlider';

/** 多选批操作条：勾选若干资源 → 统一滑条一次装到同一落点。 */
export function MarketBulkBar({
  bulkMode,
  onToggleMode,
  selectedCount,
  names,
  harnesses,
  projects,
  onApply,
  loading,
}: {
  bulkMode: boolean;
  onToggleMode: () => void;
  selectedCount: number;
  names: string[];
  harnesses: AssetAgent[];
  projects: ProjectRow[];
  onApply: (scope: AssetScope, projectId: number | null, agent: AssetAgent | undefined) => void;
  loading: boolean;
}) {
  const t = useT();
  return (
    <div className="mb-2 flex flex-wrap items-center gap-2 rounded bg-neutral-950/60 p-2">
      <button
        type="button"
        onClick={onToggleMode}
        className={cn(
          'shrink-0 rounded px-2 py-0.5 text-11',
          bulkMode ? 'bg-blue-900/40 text-blue-200' : 'bg-neutral-800 text-neutral-300 hover:bg-neutral-700',
        )}
      >
        {t('market.multiSelect')}
        {selectedCount > 0 && ` · ${t('market.batchSelected', { n: selectedCount })}`}
      </button>
      {bulkMode && selectedCount > 0 && (
        <BulkInstallSlider
          names={names}
          harnesses={harnesses}
          projects={projects}
          onApply={onApply}
          loading={loading}
        />
      )}
    </div>
  );
}
