import type { Dispatch, SetStateAction } from 'react';
import { Panel } from '@xyflow/react';
import {
  BookMarked,
  Globe,
  Plus,
  Save,
  Trash2,
  Waypoints,
  Zap,
} from 'lucide-react';
import type {
  OrchestrationNode,
  OrchestrationRow,
  ProjectRow,
} from '@/lib/api';
import { useT } from '@/i18n/I18nProvider';
import { cn } from '@/lib/utils';
import { Badge } from '@/components/ui/badge';
import { Combobox } from '@/components/ui/combobox';
import { Input } from '@/components/ui/input';
import { Tooltip } from '@/components/ui/tooltip';
import { FeedbackIcon } from '@/components/FeedbackIcon';
import { RefreshIconButton } from '@/components/RefreshIconButton';
import type { ActionFeedback } from '@/lib/action-feedback';
import {
  ORCH_MAX_NODES,
  addMemoryNode,
  addTriggerNode,
  addWebhookNode,
  type OrchDraft,
} from '../orchestration-graph';
import {
  asEditing,
  type Editing,
  type LiveRun,
} from '../orchestration-canvas-nodes';
import { blankEditing } from './orch-helpers';

/** 编辑画布左上工具条：编排切换 / 保存删除 / 筛选 / 加节点 / 触发设置。 */
export function OrchEditToolbar({
  editing,
  draft,
  list,
  projects,
  projectId,
  dirty,
  check,
  canSave,
  fb,
  save,
  remove,
  needsProject,
  setEditing,
  patch,
  inspectorOpen,
  groupProjects,
  projectQuery,
  setProjectQuery,
  sessionQuery,
  setSessionQuery,
  setPickerOpen,
  manualEntryChoices,
  triggerEntries,
  setTriggerEntries,
  nodeLabel,
  triggerText,
  setTriggerText,
  trigger,
  current,
  setCronOpen,
  live,
  livePending,
  refreshList,
  refreshRuns,
  visible,
  onToggleEnabled,
}: {
  editing: Editing;
  draft: OrchDraft;
  list: OrchestrationRow[] | null;
  projects: ProjectRow[];
  projectId: number | null;
  dirty: boolean;
  check: { ok: boolean; error?: string } | null;
  canSave: boolean;
  fb: ActionFeedback;
  save: () => void;
  remove: () => void;
  needsProject: boolean;
  setEditing: Dispatch<SetStateAction<Editing | null>>;
  patch: (fn: (d: OrchDraft) => OrchDraft) => void;
  inspectorOpen: boolean;
  groupProjects: boolean;
  projectQuery: string;
  setProjectQuery: (value: string) => void;
  sessionQuery: string;
  setSessionQuery: (value: string) => void;
  setPickerOpen: (open: boolean) => void;
  manualEntryChoices: OrchestrationNode[];
  triggerEntries: string[] | null;
  setTriggerEntries: Dispatch<SetStateAction<string[] | null>>;
  nodeLabel: (nodeId: string) => string;
  triggerText: string;
  setTriggerText: (value: string) => void;
  trigger: () => void;
  current: OrchestrationRow | null;
  setCronOpen: (open: boolean) => void;
  live: LiveRun | null;
  livePending: number;
  refreshList: () => Promise<void>;
  refreshRuns: () => Promise<void>;
  visible: { nodes: unknown[] } | null;
  onToggleEnabled: (id: number, enabled: boolean) => void;
}) {
  const t = useT();
  return (
    <Panel
      position="top-left"
      // 右缘给右上角的家伙们让路（放大钮 / 贴屏检查器）：
      // 面板拉伸到满宽时刷新钮不该压上它们。
      className={cn(
        'nopan space-y-1',
        inspectorOpen ? 'max-w-[calc(100%-22rem)]' : 'max-w-[calc(100%-3.5rem)]',
      )}
      onClick={(e) => e.stopPropagation()}
    >
      <div className="flex max-w-full flex-wrap items-center gap-1.5">
        <Waypoints className="h-3.5 w-3.5 text-teal-400" />
        <h3 className="text-sm font-semibold text-neutral-200">{t('orch.title')}</h3>
        {live && live.status === 'running' && (
          <Badge className="bg-sky-900/50 text-sky-300">
            {t('orch.statusRunning')} · {t('orch.runDeliveries', { n: live.deliveries })}
            {livePending > 0 && ` · ${t('orch.runPending', { n: livePending })}`}
          </Badge>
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
          value={editing.id != null ? String(editing.id) : ''}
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
        {editing && draft && (
          <>
            <Input
              value={draft.name}
              onChange={(e) => patch((d) => ({ ...d, name: e.target.value }))}
              placeholder={t('orch.namePlaceholder')}
              className="min-w-[10rem] flex-1 rounded border border-edge/[0.1] bg-neutral-950 px-2 py-1 text-xs text-neutral-100 placeholder:text-neutral-600 focus:border-blue-500/40 focus:outline-none"
            />
            {dirty && <span className="text-11 text-amber-400/80">{t('orch.unsaved')}</span>}
            <Tooltip
              label={check && !check.ok ? check.error : undefined}
              className="shrink-0"
            >
              <button
                type="button"
                disabled={!canSave}
                onClick={save}
                className="inline-flex items-center gap-1 rounded-md border border-edge/[0.1] bg-neutral-900/90 px-2 py-1 text-11 text-neutral-200 transition-colors hover:bg-neutral-800 disabled:opacity-40"
              >
                <FeedbackIcon
                  state={fb.stateOf('orch:save')}
                  className="h-3 w-3"
                  icon={<Save className="h-3 w-3" />}
                />
                {t('orch.save')}
              </button>
            </Tooltip>
            <Tooltip label={t('orch.deleteOrch')}>
              <button
                type="button"
                disabled={fb.stateOf('orch:delete') === 'loading'}
                onClick={remove}
                className="inline-flex items-center gap-1 rounded-md border border-red-500/30 px-2 py-1 text-11 text-red-300 transition-colors hover:bg-red-950/40 disabled:opacity-40"
              >
                <Trash2 className="h-3 w-3" />
              </button>
            </Tooltip>
            {needsProject && (
              <Combobox
                value={editing.projectId != null ? String(editing.projectId) : ''}
                onChange={(v) =>
                  setEditing((prev) =>
                    prev
                      ? { ...prev, projectId: v === '' ? null : Number(v) }
                      : prev,
                  )
                }
                title={t('orch.projectLabel')}
                placeholder={t('orch.projectRequired')}
                className="min-w-[10rem] rounded bg-neutral-900 px-1.5 py-1 text-11"
                options={projects.map((p) => ({
                  value: String(p.id),
                  label: p.name,
                }))}
              />
            )}
          </>
        )}
      </div>
      <div className="flex max-w-full flex-wrap items-center gap-1">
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
        <button
          type="button"
          disabled={draft.nodes.length >= ORCH_MAX_NODES}
          onClick={() => setPickerOpen(true)}
          className="inline-flex items-center gap-1 rounded border border-edge/[0.1] bg-neutral-950/90 px-1.5 py-0.5 text-11 text-neutral-300 transition-colors hover:bg-edge/[0.06] disabled:opacity-40"
        >
          <Plus className="h-3 w-3" />
          {t('orch.addNode')}
        </button>
        <button
          type="button"
          disabled={draft.nodes.length >= ORCH_MAX_NODES}
          onClick={() => patch(addWebhookNode)}
          className="inline-flex items-center gap-1 rounded border border-edge/[0.1] bg-neutral-950/90 px-1.5 py-0.5 text-11 text-neutral-300 transition-colors hover:bg-edge/[0.06] disabled:opacity-40"
        >
          <Globe className="h-3 w-3" />
          {t('orch.addWebhook')}
        </button>
        <button
          type="button"
          disabled={draft.nodes.length >= ORCH_MAX_NODES}
          onClick={() => patch(addTriggerNode)}
          className="inline-flex items-center gap-1 rounded border border-edge/[0.1] bg-neutral-950/90 px-1.5 py-0.5 text-11 text-neutral-300 transition-colors hover:bg-edge/[0.06] disabled:opacity-40"
        >
          <Zap className="h-3 w-3" />
          {t('orch.addTrigger')}
        </button>
        <button
          type="button"
          disabled={draft.nodes.length >= ORCH_MAX_NODES}
          onClick={() => patch(addMemoryNode)}
          className="inline-flex items-center gap-1 rounded border border-edge/[0.1] bg-neutral-950/90 px-1.5 py-0.5 text-11 text-neutral-300 transition-colors hover:bg-edge/[0.06] disabled:opacity-40"
        >
          <BookMarked className="h-3 w-3" />
          {t('orch.addMemory')}
        </button>
        <span className="rounded bg-neutral-950/90 px-1.5 py-0.5 text-11 text-neutral-500">
          {t('orch.summary', { nodes: draft.nodes.length, edges: draft.edges.length })}
        </span>
        {visible != null && visible.nodes.length === 0 && (
          <span className="rounded bg-neutral-950/90 px-1.5 py-0.5 text-11 text-neutral-500">
            {t('orch.noMatch')}
          </span>
        )}
      </div>
      {/* 触发行：起始消息 / 手动触发设置（入口子集 + 一次性正文）/ 定时与启用 / 触发一次。 */}
      {editing && (
        <div className="flex max-w-full flex-wrap items-center gap-1.5">
          <Input
            value={draft.startText}
            onChange={(e) => patch((d) => ({ ...d, startText: e.target.value }))}
            placeholder={t('orch.startTextHint')}
            title={t('orch.startTextLabel')}
            className="min-w-[12rem] flex-1 rounded border border-edge/[0.1] bg-neutral-950 px-2 py-1 text-xs text-neutral-100 placeholder:text-neutral-600 focus:border-blue-500/40 focus:outline-none"
          />
          {manualEntryChoices.length > 1 && (
            <div className="flex flex-wrap items-center gap-1">
              {manualEntryChoices.map((entry) => {
                const checked = triggerEntries?.includes(entry.id) ?? false;
                return (
                  <button
                    key={entry.id}
                    type="button"
                    onClick={() =>
                      setTriggerEntries((prev) => {
                        const base = prev ?? manualEntryChoices.map((n) => n.id);
                        return base.includes(entry.id)
                          ? base.filter((x) => x !== entry.id)
                          : [...base, entry.id];
                      })
                    }
                    className={cn(
                      'inline-flex max-w-[12rem] items-center gap-1 rounded border px-1.5 py-0.5 text-11 transition-colors',
                      checked
                        ? 'border-teal-400/40 bg-teal-500/10 text-teal-200'
                        : 'border-edge/[0.1] text-neutral-400 hover:bg-edge/[0.06]',
                    )}
                  >
                    {entry.kind === 'webhook' ? <Globe className="h-2.5 w-2.5" /> : null}
                    {entry.kind === 'trigger' ? <Zap className="h-2.5 w-2.5" /> : null}
                    <span className="min-w-0 truncate">{nodeLabel(entry.id)}</span>
                  </button>
                );
              })}
            </div>
          )}
          <Input
            value={triggerText}
            onChange={(e) => setTriggerText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault();
                trigger();
              }
            }}
            placeholder={t('orch.triggerTextTitle')}
            className="min-w-[10rem] flex-1 rounded border border-edge/[0.1] bg-neutral-950 px-2 py-1 text-xs text-neutral-100 placeholder:text-neutral-600 focus:border-blue-500/40 focus:outline-none"
          />
          <button
            type="button"
            onClick={() => setCronOpen(true)}
            className={cn(
              'shrink-0 rounded-md border px-2 py-1 text-11 transition-colors',
              draft.cron
                ? 'border-violet-400/40 bg-violet-500/10 text-violet-200'
                : 'border-edge/[0.1] text-neutral-300 hover:bg-edge/[0.06]',
            )}
          >
            {draft.cron ? t('orch.cronBadge', { expr: draft.cron }) : t('orch.cronSet')}
          </button>
          {editing.id != null && current && (
            <button
              type="button"
              disabled={fb.stateOf('orch:enabled') === 'loading'}
              onClick={() => onToggleEnabled(editing.id!, current.enabled)}
              className={cn(
                'shrink-0 rounded-md border px-2 py-1 text-11 transition-colors',
                current.enabled
                  ? 'border-emerald-400/40 bg-emerald-500/10 text-emerald-200'
                  : 'border-edge/[0.1] text-neutral-400 hover:bg-edge/[0.06]',
              )}
            >
              {t(current.enabled ? 'orch.enabledOn' : 'orch.enabledOff')}
            </button>
          )}
          <button
            type="button"
            disabled={editing.id == null || fb.stateOf('orch:trigger') === 'loading'}
            onClick={trigger}
            className="inline-flex items-center gap-1 rounded bg-teal-700/80 px-2.5 py-1 text-11 font-medium text-white transition-colors hover:bg-teal-600 disabled:opacity-40"
          >
            <FeedbackIcon
              state={fb.stateOf('orch:trigger')}
              className="h-3 w-3"
              icon={<Zap className="h-3 w-3" />}
            />
            {t('orch.triggerOnce')}
          </button>
        </div>
      )}
    </Panel>
  );
}
