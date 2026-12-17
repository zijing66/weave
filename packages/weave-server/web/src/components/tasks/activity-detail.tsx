import { Check, Copy } from 'lucide-react';
import type {
  ActivityTranscriptSeg,
  ActivityWorkflowPhase,
  ActivityWorkflowRow,
} from '@/lib/api';
import { useT } from '@/i18n/I18nProvider';
import { cn } from '@/lib/utils';
import { ActivityDotView } from './activity-atoms';

/**
 * Workflow 下钻（TUI 式）：左栏阶段 tabs（进行中的阶段底部跑跑马灯光带）+
 * 右栏该阶段的子 agent 列表。子 agent 状态只认 journal 配对证据（running/
 * completed），不进转录详情（workflow 子 agent 的转录在 workflows/ 目录下，
 * 现有 agentTranscript 白名单不含——需要时再扩）。
 */
export function WorkflowDetail({
  workflow,
  selected,
  onSelect,
}: {
  workflow: ActivityWorkflowRow;
  selected: number;
  onSelect: (i: number) => void;
}) {
  const t = useT();
  const phases: ActivityWorkflowPhase[] = workflow.phases ?? [];
  const idx = Math.min(selected, phases.length - 1);
  const current = phases[idx];
  const phaseRunning = (p: ActivityWorkflowPhase) => p.agents.filter((a) => a.status === 'running').length;
  // 头部 n/m：全阶段 agent 总数与完成数（journal 配对）。耗时 = updatedAt - startedAt
  //（磁盘 mtime，运行中 = 至今）。
  const total = phases.reduce((n, p) => n + p.agents.length, 0);
  const done = phases.reduce((n, p) => n + p.agents.filter((a) => a.status === 'completed').length, 0);
  const elapsedSec =
    workflow.startedAt && Number.isFinite(Date.parse(workflow.startedAt))
      ? Math.max(
          1,
          Math.round(
            ((workflow.updatedAt ? Date.parse(workflow.updatedAt) : Date.now()) - Date.parse(workflow.startedAt)) / 1000,
          ),
        )
      : null;
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {/* 头部：名 + 描述（TUI 首行）+ n/m agents · 耗时（TUI 右上角） */}
      <div className="shrink-0 border-b border-edge/[0.06] px-2 py-1.5">
        <div className="flex items-baseline gap-2">
          <span className="min-w-0 truncate text-11 font-medium text-neutral-100">
            {workflow.name ?? workflow.runId}
          </span>
          <span className="ml-auto shrink-0 font-mono text-10 tabular-nums text-neutral-500">
            {t('tasks.activityWfAgents', { done, total })}
            {elapsedSec !== null && (
              <span className="text-neutral-600"> · {t('tasks.activityWfElapsed', { sec: elapsedSec })}</span>
            )}
          </span>
        </div>
        {workflow.description && (
          <p className="mt-0.5 line-clamp-2 text-10 leading-snug text-neutral-500" title={workflow.description}>
            {workflow.description}
          </p>
        )}
      </div>
      <div className="flex min-h-0 flex-1">
        <div className="flex w-32 shrink-0 flex-col overflow-y-auto border-r border-edge/[0.06] p-1">
          {phases.map((p, i) => {
            const active = i === idx;
            const running = phaseRunning(p);
            const phaseDone = p.agents.length > 0 && running === 0;
            return (
              <button
                key={p.name}
                type="button"
                onClick={() => onSelect(i)}
                className={cn(
                  'relative rounded px-1.5 py-1.5 text-left text-11 transition-colors',
                  active ? 'bg-edge/[0.08] text-neutral-100' : 'text-neutral-400 hover:bg-edge/[0.04]',
                )}
              >
                {/* TUI 行形：❯ 指针（选中）+ ✓（全完成）+ 编号 + 名 + done/total */}
                <span className="flex items-center gap-1">
                  <span className={cn('w-2 shrink-0 text-10', active ? 'text-neutral-200' : 'text-transparent')}>
                    {active ? '❯' : '·'}
                  </span>
                  <span className={cn('w-3 shrink-0 text-10', phaseDone ? 'text-emerald-400' : 'text-neutral-600')}>
                    {phaseDone ? '✓' : i + 1}
                  </span>
                  <span className="min-w-0 flex-1 truncate">{p.name}</span>
                  <span className="shrink-0 font-mono text-10 tabular-nums text-neutral-600">
                    {p.agents.length - running}/{p.agents.length}
                  </span>
                </span>
                {running > 0 && <span className="activity-phase-bar absolute inset-x-1.5 bottom-0.5 block" />}
              </button>
            );
          })}
        </div>
        {current && (
          <div key={`${workflow.runId}:${idx}`} className="activity-phase-pane min-h-0 flex-1 overflow-y-auto p-1.5">
            {current.agents.map((a) => (
              <div key={a.agentId} className="flex items-center gap-2 rounded px-1 py-1.5 text-11">
                {/* TUI 右栏行形：✓（完成，绿）或 running 点 + label 全文（长 label 换行不截断） */}
                {a.status === 'completed' ? (
                  <Check className="h-3 w-3 shrink-0 text-emerald-400" />
                ) : (
                  <ActivityDotView state="running" />
                )}
                <span className="min-w-0 flex-1 break-words text-neutral-300">{a.label}</span>
                <span className="shrink-0 font-mono text-10 tabular-nums text-neutral-600">{a.agentId.slice(0, 8)}</span>
              </div>
            ))}
            {current.agents.length === 0 && <p className="px-1 py-1.5 text-10 text-neutral-600">{t('tasks.activityWfPhaseEmpty')}</p>}
          </div>
        )}
      </div>
    </div>
  );
}

/** 子 agent 转录详情：分段正文 + 复制 + 加载更早。 */
export function AgentDetail({
  segs,
  loading,
  done,
  copied,
  onMore,
  onCopy,
}: {
  segs: readonly ActivityTranscriptSeg[];
  loading: boolean;
  done: boolean;
  copied: boolean;
  onMore: () => void;
  onCopy: (text: string) => void;
}) {
  const t = useT();
  return (
    <div className="min-h-0 flex-1 overflow-y-auto p-2">
      {segs.length > 0 && (
        <div className="mb-1">
          <button
            type="button"
            aria-label={t('tasks.activityCopy')}
            onClick={() => onCopy(segs.map((s) => s.text).join('\n'))}
            className="flex items-center gap-1 rounded px-1 py-0.5 text-10 text-neutral-500 transition-colors hover:bg-edge/[0.06] hover:text-neutral-200"
          >
            {copied ? (
              <Check className="h-3 w-3 text-emerald-400" />
            ) : (
              <Copy className="h-3 w-3" />
            )}
            {t('tasks.activityCopy')}
          </button>
        </div>
      )}
      {segs.length === 0 && !loading && (
        <p className="text-11 text-neutral-500">{t('tasks.activityAgentEmpty')}</p>
      )}
      {segs.map((seg, i) => (
        <p key={i} className="whitespace-pre-wrap break-words px-0.5 text-11 leading-relaxed text-neutral-300">
          {seg.text}
        </p>
      ))}
      {!done && (
        <button
          type="button"
          onClick={onMore}
          disabled={loading}
          className="mt-1 px-0.5 text-11 text-blue-400 hover:text-blue-300 disabled:text-neutral-600"
        >
          {t('tasks.activityMore')}
        </button>
      )}
    </div>
  );
}

/** 后台 shell 输出详情：截断提示 + 复制 + 横向可滚原文。 */
export function ShellDetail({
  text,
  copied,
  onCopy,
}: {
  text: { text: string; truncated: boolean } | null;
  copied: boolean;
  onCopy: (text: string) => void;
}) {
  const t = useT();
  return (
    <div className="min-h-0 flex-1 overflow-y-auto p-2">
      {text?.truncated && (
        <p className="pb-1 text-10 text-neutral-500">{t('tasks.activityShellClamp')}</p>
      )}
      {/* 横向可滚（超长命令不折断，拖底条看全）+ 复制（只有内容才摆）。 */}
      {text?.text && (
        <div className="mb-1 flex items-center gap-1">
          <button
            type="button"
            aria-label={t('tasks.activityCopy')}
            onClick={() => onCopy(text.text)}
            className="flex items-center gap-1 rounded px-1 py-0.5 text-10 text-neutral-500 transition-colors hover:bg-edge/[0.06] hover:text-neutral-200"
          >
            {copied ? (
              <Check className="h-3 w-3 text-emerald-400" />
            ) : (
              <Copy className="h-3 w-3" />
            )}
            {t('tasks.activityCopy')}
          </button>
        </div>
      )}
      <pre className="overflow-x-auto whitespace-pre font-mono text-11 leading-relaxed text-neutral-300">
        {text?.text ?? t('tasks.activityShellEmpty')}
      </pre>
    </div>
  );
}
