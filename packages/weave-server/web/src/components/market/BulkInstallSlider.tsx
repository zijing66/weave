import { useState } from 'react';
import type { AssetAgent, AssetScope, ProjectRow } from '@/lib/api';
import { useHarnessCatalog } from '@/lib/harness-catalog';
import { cn } from '@/lib/utils';
import { useT } from '@/i18n/I18nProvider';
import { Combobox } from '@/components/ui/combobox';
import { ConfirmDialog } from '@/components/ConfirmDialog';

/** 多选批操作滑条：选中若干资源后统一选落点（全局/每项目）装过去，二次确认。 */
export function BulkInstallSlider({
  names,
  harnesses,
  projects,
  onApply,
  loading,
}: {
  names: string[];
  harnesses: AssetAgent[];
  projects: ProjectRow[];
  onApply: (scope: AssetScope, projectId: number | null, agent: AssetAgent | undefined) => void;
  loading: boolean;
}) {
  const t = useT();
  const catalog = useHarnessCatalog();
  const [target, setTarget] = useState<string>('__global__');
  const [agent, setAgent] = useState<AssetAgent | undefined>(harnesses[0]);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const p = projects.find((x) => String(x.id) === target) ?? null;
  const activeAgent = agent && harnesses.includes(agent) ? agent : harnesses[0];

  return (
    <div className="flex min-w-0 flex-wrap items-center gap-2">
      {harnesses.length > 1 && (
        <div className="flex shrink-0 items-center rounded bg-neutral-900 p-0.5">
          {harnesses.map((h) => (
            <button
              key={h}
              type="button"
              onClick={() => setAgent(h)}
              className={cn(
                'rounded px-2 py-0.5 text-11',
                activeAgent === h ? 'bg-neutral-700 text-neutral-100' : 'text-neutral-500 hover:text-neutral-300',
              )}
            >
              {catalog.labelOf(h)}
            </button>
          ))}
        </div>
      )}
      <Combobox
        className="min-w-40 rounded border border-edge/[0.1] bg-neutral-900 px-2 py-0.5 text-11"
        value={target}
        options={[
          { value: '__global__', label: t('market.destGlobal') },
          ...projects.map((x) => ({ value: String(x.id), label: x.name })),
        ]}
        onChange={setTarget}
      />
      <button
        type="button"
        disabled={loading}
        onClick={() => setConfirmOpen(true)}
        className="shrink-0 rounded bg-blue-900/40 px-2 py-0.5 text-11 text-blue-200 hover:bg-blue-900/60 disabled:opacity-40"
      >
        {loading ? t('library.installing') : t('market.batchApply')}
      </button>
      <ConfirmDialog
        open={confirmOpen}
        title={t('market.confirmInstallTitle')}
        message={t('market.batchConfirmMsg', {
          n: names.length,
          dest: p ? t('market.destProject', { name: p.name }) : t('market.destGlobal'),
        })}
        confirmLabel={t('market.batchApply')}
        onConfirm={() =>
          p ? onApply('project', p.id, activeAgent) : onApply('user', null, activeAgent)
        }
        onClose={() => setConfirmOpen(false)}
      />
    </div>
  );
}
