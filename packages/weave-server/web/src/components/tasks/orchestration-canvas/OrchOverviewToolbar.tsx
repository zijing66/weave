import { Panel } from '@xyflow/react';
import { MoveRight, Plus, Waypoints } from 'lucide-react';
import type { OrchestrationRow } from '@/lib/api';
import { useT } from '@/i18n/I18nProvider';
import { cn } from '@/lib/utils';
import { Badge } from '@/components/ui/badge';
import { Combobox } from '@/components/ui/combobox';
import { Input } from '@/components/ui/input';
import { Tooltip } from '@/components/ui/tooltip';
import { RefreshIconButton } from '@/components/RefreshIconButton';
import { asEditing, type Editing, type LiveRun } from '../orchestration-canvas-nodes';
import { blankEditing } from './orch-helpers';

/** 总览画布左上工具条：标题 / 编排切换 / 新建 / 筛选 / LR 模式 / 汇总。 */
export function OrchOverviewToolbar({
  entryPick,
  edgeInfo,
  liveRuns,
  refreshList,
  refreshRuns,
  editing,
  list,
  setEditing,
  projectId,
  orchQuery,
  setOrchQuery,
  projectQuery,
  setProjectQuery,
  sessionQuery,
  setSessionQuery,
  groupProjects,
  lrMode,
  setLrMode,
  overview,
}: {
  entryPick: string | null;
  edgeInfo: string | null;
  liveRuns: ReadonlyMap<number, LiveRun>;
  refreshList: () => Promise<void>;
  refreshRuns: () => Promise<void>;
  editing: Editing | null;
  list: OrchestrationRow[] | null;
  setEditing: (editing: Editing | null) => void;
  projectId: number | null;
  orchQuery: string;
  setOrchQuery: (value: string) => void;
  projectQuery: string;
  setProjectQuery: (value: string) => void;
  sessionQuery: string;
  setSessionQuery: (value: string) => void;
  groupProjects: boolean;
  lrMode: boolean;
  setLrMode: (updater: (value: boolean) => boolean) => void;
  overview: { nodes: unknown[]; edges: unknown[] };
}) {
  const t = useT();
  return (
    <Panel
      position="top-left"
      // 右缘给右上角的家伙们让路（放大钮 / 首节点·连线信息面板）：
      // 面板拉伸到满宽时刷新钮不该压上它们。
      className={cn(
        'nopan space-y-1',
        entryPick != null || edgeInfo != null
          ? 'max-w-[calc(100%-18.5rem)]'
          : 'max-w-[calc(100%-3.5rem)]',
      )}
      onClick={(e) => e.stopPropagation()}
    >
      <div className="flex max-w-full flex-wrap items-center gap-1.5">
        <Waypoints className="h-3.5 w-3.5 text-teal-400" />
        <h3 className="text-sm font-semibold text-neutral-200">{t('orch.title')}</h3>
        {liveRuns.size > 0 && (
          <Badge className="bg-sky-900/50 text-sky-300">{t('orch.statusRunning')}</Badge>
        )}
        <RefreshIconButton
          className="ml-auto"
          title={t('tasks.refresh')}
          onClick={() => {
            void refreshList();
            void refreshRuns();
          }}
        />
      </div>
      <div className="flex max-w-full flex-wrap items-center gap-1.5">
        <Combobox
          value={editing?.id != null ? String(editing.id) : ''}
          onChange={(v) => {
            const row = (list ?? []).find((r) => String(r.id) === v);
            setEditing(row ? asEditing(row) : null);
          }}
          title={t('orch.listLabel')}
          placeholder={list === null ? t('hooks.loading') : t('orch.overviewAll')}
          className="min-w-[10rem] max-w-[16rem] rounded bg-neutral-900 px-1.5 py-1 text-11"
          options={[
            { value: '', label: t('orch.overviewAll') },
            ...(list ?? []).map((row) => ({
              value: String(row.id),
              label: row.name || t('orch.untitled'),
            })),
          ]}
        />
        <button
          type="button"
          onClick={() => setEditing(blankEditing(projectId))}
          className="inline-flex items-center gap-1 rounded-md border border-edge/[0.1] bg-neutral-900/90 px-2 py-1 text-11 text-neutral-300 transition-colors hover:bg-neutral-800"
        >
          <Plus className="h-3 w-3" />
          {t('orch.new')}
        </button>
      </div>
      <div className="flex max-w-full flex-wrap items-center gap-1">
        <Input
          value={orchQuery}
          onChange={(e) => setOrchQuery(e.target.value)}
          placeholder={t('orch.filterOrch')}
          className="w-32 rounded border border-edge/[0.1] bg-neutral-950/90 px-1.5 py-0.5 text-xs text-neutral-100 placeholder:text-neutral-600 focus:border-blue-500/40 focus:outline-none"
        />
        {groupProjects && (
          <Input
            value={projectQuery}
            onChange={(e) => setProjectQuery(e.target.value)}
            placeholder={t('orch.filterProject')}
            className="w-28 rounded border border-edge/[0.1] bg-neutral-950/90 px-1.5 py-0.5 text-xs text-neutral-100 placeholder:text-neutral-600 focus:border-blue-500/40 focus:outline-none"
          />
        )}
        <Input
          value={sessionQuery}
          onChange={(e) => setSessionQuery(e.target.value)}
          placeholder={t('orch.filterSession')}
          className="w-32 rounded border border-edge/[0.1] bg-neutral-950/90 px-1.5 py-0.5 text-xs text-neutral-100 placeholder:text-neutral-600 focus:border-blue-500/40 focus:outline-none"
        />
        <Tooltip label={t(lrMode ? 'orch.lrOff' : 'orch.lrOn')}>
          <button
            type="button"
            aria-pressed={lrMode}
            onClick={() => setLrMode((v) => !v)}
            className={cn(
              'inline-flex items-center gap-1 rounded border px-1.5 py-0.5 text-11 transition-colors',
              lrMode
                ? 'border-teal-400/40 bg-teal-500/10 text-teal-200'
                : 'border-edge/[0.1] text-neutral-300 hover:bg-edge/[0.06]',
            )}
          >
            <MoveRight className="h-3 w-3" />
            {t('orch.lrMode')}
          </button>
        </Tooltip>
        <span className="rounded bg-neutral-950/90 px-1.5 py-0.5 text-11 text-neutral-500">
          {t('orch.summary', {
            nodes: overview.nodes.length,
            edges: overview.edges.length,
          })}
        </span>
      </div>
    </Panel>
  );
}
