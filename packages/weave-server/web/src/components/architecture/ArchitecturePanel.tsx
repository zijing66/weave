import { useState, type KeyboardEvent } from 'react';
import type { Harness } from '@weavecode/core/harness';
import { useQueryClient } from '@tanstack/react-query';
import { api } from '@/lib/api';
import { useT } from '@/i18n/I18nProvider';
import { useToast } from '@/components/Toast';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { ARCHITECTURE_TABS, type ArchitectureTab } from './architecture-model';
import {
  useArchitectureOverview,
  useArchitectureStatus,
} from './use-architecture-queries';
import { OverviewView } from './OverviewView';
import { CompositionView } from './composition/CompositionView';
import { KnowledgeReviewView } from './review/KnowledgeReviewView';
import { WorkspacesView } from './workspaces/WorkspacesView';
import { ArchitectureMapView } from './map/ArchitectureMapView';
import { clearGraphCache } from './map/graph/graph-cache';
import {
  ArchitectureErrorState,
  ArchitectureGlobalEmpty,
  ArchitectureLoading,
} from './states/ArchitectureStates';

export function ArchitecturePanel({
  projectId,
  mode,
  onOpenFile,
  mcpHarnesses = [],
}: {
  projectId: number;
  mode: 'project' | 'global';
  onOpenFile?: (relPath: string) => void;
  mcpHarnesses?: Harness[];
}) {
  const t = useT();
  const { show } = useToast();
  const queryClient = useQueryClient();
  const [tab, setTab] = useState<ArchitectureTab>('overview');
  const [reindexing, setReindexing] = useState(false);
  const [selectedNodeId, setSelectedNodeId] = useState<string | null>(null);
  const isGlobal = mode === 'global';
  const overview = useArchitectureOverview(projectId, { enabled: !isGlobal });
  const status = useArchitectureStatus(projectId, { enabled: !isGlobal });

  if (isGlobal) return <ArchitectureGlobalEmpty />;
  if (overview.isLoading && !overview.data) return <ArchitectureLoading />;
  if (overview.error && !overview.data) {
    return <ArchitectureErrorState message={String(overview.error)} onRetry={() => void overview.refetch()} />;
  }
  if (!overview.data) return <ArchitectureLoading />;

  const reindex = async (reindexMode: 'incremental' | 'full') => {
    setReindexing(true);
    try {
      await api.reindexArchitecture(projectId, reindexMode);
      await clearGraphCache();
      void queryClient.invalidateQueries({ queryKey: ['architecture'] });
    } catch (err) {
      show('error', err instanceof Error ? err.message : String(err));
    } finally {
      setReindexing(false);
    }
  };

  const currentIndexState = status.data?.index.state ?? overview.data.state;
  const currentPercent = status.data?.index.progress?.percent ?? overview.data.progress?.percent ?? null;
  const pendingProposals = overview.data.health?.pendingProposals ?? overview.data.counts.proposals ?? 0;

  const onTabKeyDown = (e: KeyboardEvent<HTMLButtonElement>, index: number) => {
    if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft' && e.key !== 'Home' && e.key !== 'End') return;
    e.preventDefault();
    const next =
      e.key === 'ArrowRight'
        ? (index + 1) % ARCHITECTURE_TABS.length
        : e.key === 'ArrowLeft'
          ? (index + ARCHITECTURE_TABS.length - 1) % ARCHITECTURE_TABS.length
          : e.key === 'Home'
            ? 0
            : ARCHITECTURE_TABS.length - 1;
    setTab(ARCHITECTURE_TABS[next]!);
    const tabs = e.currentTarget.parentElement?.querySelectorAll<HTMLButtonElement>('[role="tab"]');
    tabs?.[next]?.focus();
  };

  return (
    <div className="flex h-full min-h-0 flex-col gap-3">
      <div className="flex shrink-0 flex-wrap items-center gap-2">
        <h2 className="text-sm font-semibold text-neutral-100">{t('arch.title')}</h2>
        <Badge variant={currentIndexState === 'ready' ? 'skill' : currentIndexState === 'partial' || currentIndexState === 'failed' ? 'warning' : 'default'}>
          {t(`arch.status.${(currentIndexState as 'ready' | 'partial' | 'failed' | 'indexing' | 'empty') ?? 'empty'}`)}
          {currentIndexState === 'indexing' && currentPercent !== null ? ` ${currentPercent}%` : ''}
        </Badge>
        {status.data?.index.stale && <Badge variant="warning">{t('arch.stale')}</Badge>}
        <div className="ml-auto flex flex-wrap gap-1" role="tablist" aria-label={t('arch.title')}>
          {ARCHITECTURE_TABS.map((key, idx) => (
            <Button
              key={key}
              size="sm"
              role="tab"
              aria-selected={tab === key}
              aria-controls="arch-panel-content"
              tabIndex={tab === key ? 0 : -1}
              variant={tab === key ? 'default' : 'outline'}
              onClick={() => setTab(key)}
              onKeyDown={(e) => onTabKeyDown(e, idx)}
            >
              {t(`arch.tab.${key}`)}
              {key === 'review' && pendingProposals > 0 ? ` (${pendingProposals})` : ''}
            </Button>
          ))}
        </div>
      </div>

      <div id="arch-panel-content" role="tabpanel" className="flex min-h-0 flex-1 flex-col">
        {tab === 'overview' && (
          <OverviewView
            projectId={projectId}
            overview={overview.data}
            status={status.data}
            reindexing={reindexing || status.data?.index.state === 'indexing'}
            onReindex={(m) => void reindex(m)}
            mcpHarnesses={mcpHarnesses}
          />
        )}
        {tab === 'composition' && (
          <CompositionView
            projectId={projectId}
            onOpenMap={() => setTab('map')}
            selectedId={selectedNodeId}
            onSelect={setSelectedNodeId}
          />
        )}
        {tab === 'map' && (
          <ArchitectureMapView
            projectId={projectId}
            onOpenComposition={() => setTab('composition')}
            onOpenFile={onOpenFile}
            selectedId={selectedNodeId}
            onSelect={setSelectedNodeId}
          />
        )}
        {tab === 'workspaces' && <WorkspacesView projectId={projectId} />}
        {tab === 'review' && <KnowledgeReviewView projectId={projectId} onOpenFile={onOpenFile} />}
      </div>
    </div>
  );
}
