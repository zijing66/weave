import { useState, type RefObject } from 'react';
import { Columns3, Link2 } from 'lucide-react';
import type {
  OrchestrationRunRow,
  OrchestrationRunStatus,
  ProjectRow,
} from '@/lib/api';
import { useT } from '@/i18n/I18nProvider';
import { cn } from '@/lib/utils';
import { Badge } from '@/components/ui/badge';
import { Combobox } from '@/components/ui/combobox';
import { Input } from '@/components/ui/input';
import { Tooltip } from '@/components/ui/tooltip';
import { formatStamp } from '@/lib/hook-payload';
import type { ActionFeedback } from '@/lib/action-feedback';
import type { PullLoadHandlers } from '@/lib/pull-load';
import {
  RUN_STATUS_BADGE,
  RUN_STATUS_KEY,
  TRIGGER_KEY,
} from '../orchestration-canvas-nodes';
import { OrchestrationRunBoard } from '../OrchestrationRunBoard';

/** 运行日志（统一视图：全局看全部，项目视图看该项目起的那些）。 */
export function OrchRunLog({
  runs,
  runStatus,
  setRunStatus,
  runText,
  setRunText,
  expandedRunId,
  runDetail,
  runDetailError,
  toggleRun,
  clearRuns,
  cancelRun,
  runsEl,
  pull,
  projects,
  projectName,
  nodeLabel,
  fb,
}: {
  runs: OrchestrationRunRow[] | null;
  runStatus: OrchestrationRunStatus | '';
  setRunStatus: (status: OrchestrationRunStatus | '') => void;
  runText: string;
  setRunText: (text: string) => void;
  expandedRunId: number | null;
  runDetail: Record<number, OrchestrationRunRow>;
  runDetailError: string | null;
  toggleRun: (runId: number) => void;
  clearRuns: (scope: 'finished' | 'all') => void;
  cancelRun: (runId: number) => void;
  runsEl: RefObject<HTMLDivElement | null>;
  pull: PullLoadHandlers & { px: number };
  projects: ProjectRow[];
  projectName: (id: number | null) => string;
  nodeLabel: (nodeId: string) => string;
  fb: ActionFeedback;
}) {
  const t = useT();
  /** 运行日志看板模式（卡片内视图态，不进 URL）：run 卡按状态分列的只读镜子。 */
  const [runBoardMode, setRunBoardMode] = useState(false);
  return (
    <div>
      <div className="flex flex-wrap items-center gap-2 pb-1.5">
        <span className="text-xs font-medium text-neutral-200">{t('orch.runsTitle')}</span>
        <span className="text-11 text-neutral-500">{runs === null ? '' : runs.length}</span>
        <Combobox
          value={runStatus}
          onChange={(v) => setRunStatus(v as OrchestrationRunStatus | '')}
          title={t('orch.runStatusAll')}
          placeholder={t('orch.runStatusAll')}
          className="rounded bg-neutral-900 px-1 py-0.5 text-11"
          options={(Object.keys(RUN_STATUS_KEY) as OrchestrationRunStatus[]).map((s) => ({
            value: s,
            label: t(RUN_STATUS_KEY[s]),
          }))}
        />
        <Input
          value={runText}
          onChange={(e) => setRunText(e.target.value)}
          placeholder={t('orch.runFilterName')}
          className="w-32 rounded border border-edge/[0.1] bg-neutral-950 px-1.5 py-0.5 text-xs text-neutral-100 placeholder:text-neutral-600 focus:border-blue-500/40 focus:outline-none"
        />
        <Tooltip label={t(runBoardMode ? 'orch.boardOff' : 'orch.boardMode')}>
          <button
            type="button"
            aria-pressed={runBoardMode}
            onClick={() => setRunBoardMode((v) => !v)}
            className={cn(
              'inline-flex items-center gap-1 rounded border px-1.5 py-0.5 text-11 transition-colors',
              runBoardMode
                ? 'border-teal-400/40 bg-teal-500/10 text-teal-200'
                : 'border-edge/[0.1] text-neutral-300 hover:bg-edge/[0.06]',
            )}
          >
            <Columns3 className="h-3 w-3" />
            {t('orch.boardMode')}
          </button>
        </Tooltip>
        <div className="ml-auto flex items-center gap-1">
          <button
            type="button"
            disabled={fb.stateOf('orch:clear:finished') === 'loading'}
            onClick={() => clearRuns('finished')}
            className="rounded border border-edge/[0.1] px-1.5 py-0.5 text-11 text-neutral-300 transition-colors hover:bg-edge/[0.06] disabled:opacity-40"
          >
            {t('orch.runsClearFinished')}
          </button>
          <button
            type="button"
            disabled={fb.stateOf('orch:clear:all') === 'loading'}
            onClick={() => clearRuns('all')}
            className="rounded border border-red-500/30 px-1.5 py-0.5 text-11 text-red-300 transition-colors hover:bg-red-950/40 disabled:opacity-40"
          >
            {t('orch.runsClearAll')}
          </button>
        </div>
      </div>
      {runDetailError && (
        <p className="pb-1 text-11 text-red-400/80">
          {t('orch.runDetailFailed', { error: runDetailError })}
        </p>
      )}
      {runBoardMode && runs != null && runs.length > 0 ? (
        <OrchestrationRunBoard
          runs={runs}
          projects={projects}
          projectName={projectName}
          nodeLabel={nodeLabel}
          expandedRunId={expandedRunId}
          runDetail={runDetail}
          onToggleRun={toggleRun}
        />
      ) : runs === null ? (
        <p className="text-xs text-neutral-600">{t('hooks.loading')}</p>
      ) : runs.length === 0 ? (
        <p className="text-xs text-neutral-600">{t('orch.runsEmpty')}</p>
      ) : (
        <div className="relative">
          <div
            ref={runsEl}
            onScroll={pull.syncEdge}
            onWheel={(e) => pull.wheel(e.deltaY, e.deltaMode)}
            onTouchStart={(e) => pull.touchStart(e.touches[0]?.clientY ?? 0)}
            onTouchMove={(e) => pull.touchMove(e.touches[0]?.clientY ?? 0)}
            onTouchEnd={pull.touchEnd}
            onTouchCancel={pull.touchEnd}
            className="max-h-[360px] overflow-y-auto overscroll-contain"
          >
            <ul
              className="space-y-1"
              style={pull.px > 0 ? { transform: `translateY(${-pull.px}px)` } : undefined}
            >
              {runs.map((run) => {
                const expanded = expandedRunId === run.id;
                const detail = runDetail[run.id];
                const row = detail ?? run;
                const pending = Object.values(row.pendingCounts).reduce((sum, n) => sum + n, 0);
                const events = detail?.state?.events ?? [];
                return (
                  <li key={run.id} className="rounded-lg border border-edge/[0.06] bg-edge/[0.015]">
                    <div
                      role="button"
                      tabIndex={0}
                      onClick={() => toggleRun(run.id)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' || e.key === ' ') {
                          e.preventDefault();
                          toggleRun(run.id);
                        }
                      }}
                      className="flex w-full cursor-pointer flex-wrap items-center gap-x-2 gap-y-1 px-2 py-1.5 text-left hover:bg-edge/[0.03]"
                    >
                      <Badge className={cn('shrink-0', RUN_STATUS_BADGE[row.status])}>
                        {t(RUN_STATUS_KEY[row.status])}
                      </Badge>
                      <span className="min-w-0 flex-1 truncate text-xs text-neutral-200">
                        {row.orchestrationName || t('orch.untitled')}
                      </span>
                      <span className="shrink-0 text-11 text-neutral-500">
                        {t(TRIGGER_KEY[row.trigger])}
                      </span>
                      <span className="shrink-0 text-11 text-neutral-500">
                        {t('orch.runDeliveries', { n: row.deliveries })}
                      </span>
                      {pending > 0 && (
                        <span className="shrink-0 text-11 text-amber-400/80">
                          {t('orch.runPending', { n: pending })}
                        </span>
                      )}
                      <Tooltip label={t('orch.runStarted', { time: new Date(row.createdAt).toLocaleString() })}>
                        <span className="shrink-0 text-11 text-neutral-600">
                          {formatStamp(row.createdAt)}
                        </span>
                      </Tooltip>
                      {row.status === 'running' && (
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            cancelRun(run.id);
                          }}
                          disabled={fb.stateOf(`orch:runCancel:${run.id}`) === 'loading'}
                          className="inline-flex shrink-0 items-center gap-1 rounded border border-red-500/30 px-1.5 py-0.5 text-11 text-red-300 transition-colors hover:bg-red-950/40 disabled:opacity-40"
                        >
                          {t('orch.runCancel')}
                        </button>
                      )}
                    </div>
                    {row.error && (
                      <p className="break-words border-t border-edge/[0.04] px-2 py-1 text-11 text-red-400/80">
                        {row.error}
                      </p>
                    )}
                    {expanded && (
                      <div className="space-y-1 border-t border-edge/[0.04] px-2 py-1.5">
                        {row.finishedAt && (
                          <p className="text-11 text-neutral-600">
                            {t('orch.runFinished', {
                              time: new Date(row.finishedAt).toLocaleString(),
                            })}
                          </p>
                        )}
                        {detail == null ? (
                          <p className="text-11 text-neutral-600">{t('hooks.loading')}</p>
                        ) : events.length === 0 ? (
                          <p className="text-11 text-neutral-600">
                            {t('orch.runEventsEmpty')}
                          </p>
                        ) : (
                          <>
                            <p className="text-11 text-neutral-500">
                              {t('orch.runEvents', { n: events.length })}
                            </p>
                            <ul className="space-y-0.5">
                              {events.map((event, i) => (
                                <li
                                  key={i}
                                  className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5"
                                >
                                  <span className="shrink-0 font-mono text-11 text-neutral-600">
                                    {formatStamp(event.at)}
                                  </span>
                                  <span className="shrink-0 text-11 text-neutral-300">
                                    {event.from ? nodeLabel(event.from) : t('orch.triggerManual')}
                                  </span>
                                  <Link2 className="h-2.5 w-2.5 shrink-0 text-neutral-600" />
                                  <span className="shrink-0 text-11 text-neutral-300">
                                    {nodeLabel(event.to)}
                                  </span>
                                  <Badge
                                    className={cn(
                                      'shrink-0',
                                      event.ok
                                        ? event.stage === 'defer'
                                          ? 'bg-neutral-800 text-neutral-400'
                                          : event.stage === 'condition'
                                            ? 'bg-teal-900/40 text-teal-300'
                                            : 'bg-emerald-900/40 text-emerald-300'
                                        : event.stage === 'condition'
                                          ? 'bg-amber-900/40 text-amber-300'
                                          : 'bg-red-900/40 text-red-300',
                                    )}
                                  >
                                    {event.ok
                                      ? event.stage === 'defer'
                                        ? 'deferred'
                                        : event.stage === 'condition'
                                          ? 'judged'
                                          : 'ok'
                                      : event.stage === 'condition'
                                        ? 'skipped'
                                        : 'failed'}
                                  </Badge>
                                  {event.stage === 'condition' && event.source && (
                                    <Badge className="shrink-0 bg-neutral-800 text-10 text-neutral-400">
                                      {event.source === 'decision-model'
                                        ? t('orch.judgeDecision')
                                        : event.source === 'fork'
                                          ? t('orch.judgeFork')
                                          : event.source}
                                    </Badge>
                                  )}
                                  {(event.detail || event.error) && (
                                    <span
                                      className={cn(
                                        'min-w-0 flex-1 break-words text-11',
                                        event.ok
                                          ? 'text-neutral-500'
                                          : event.stage === 'condition'
                                            ? 'text-amber-400/70'
                                            : 'text-red-400/70',
                                      )}
                                    >
                                      {event.ok ? (event.detail ?? '') : (event.error ?? '')}
                                    </span>
                                  )}
                                </li>
                              ))}
                            </ul>
                          </>
                        )}
                      </div>
                    )}
                  </li>
                );
              })}
            </ul>
          </div>
          {pull.px > 0 && (
            <div
              aria-hidden
              className="pointer-events-none absolute bottom-1 left-0 right-0 flex justify-center"
            >
              <span className="rounded bg-neutral-950/90 px-2 py-0.5 text-11 text-neutral-400">
                {t('orch.runsPullHint')}
              </span>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
