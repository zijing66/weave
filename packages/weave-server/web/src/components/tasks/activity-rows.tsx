import { FolderGit2, Radar, Terminal, Workflow } from 'lucide-react';
import type {
  ActivityAgentRow,
  ActivityBackgroundSessionRow,
  ActivityCronRow,
  ActivityMonitorRow,
  ActivityShellRow,
  ActivityTaskRow,
  ActivityWorkflowRow,
} from '@/lib/api';
import { useT } from '@/i18n/I18nProvider';
import { cn } from '@/lib/utils';
import { Tooltip } from '@/components/ui/tooltip';
import { MarqueeText, ModelBadge } from './conv-widgets';
import {
  ActivityDotView,
  StateTag,
  TaskDotView,
  stampOf,
  type ActivityDot,
} from './activity-atoms';

export function AgentRow({ agent: a, onOpen }: { agent: ActivityAgentRow; onOpen: () => void }) {
  return (
    <button
      type="button"
      onClick={onOpen}
      className="flex w-full items-center gap-2 rounded py-1.5 pr-1.5 text-left text-11 hover:bg-edge/[0.06]"
    >
      <ActivityDotView state={a.status === 'running' ? 'running' : 'done'} />
      <span className="max-w-[6rem] shrink truncate text-neutral-500">{a.agentType ?? 'agent'}</span>
      <MarqueeText text={a.description ?? a.agentId} className="min-w-0 flex-1 text-neutral-300" />
      <ModelBadge model={a.model} className="max-w-[7rem]" />
      {stampOf(a) && <span className="shrink-0 font-mono text-10 tabular-nums text-neutral-600">{stampOf(a)}</span>}
    </button>
  );
}

export function ShellRow({ shell: s, onOpen }: { shell: ActivityShellRow; onOpen: () => void }) {
  return (
    <button
      type="button"
      onClick={onOpen}
      className="flex w-full items-center gap-2 rounded py-1.5 pr-1.5 text-left text-11 hover:bg-edge/[0.06]"
    >
      <ActivityDotView state={s.status === 'running' ? 'running' : 'done'} />
      <Terminal className="h-3 w-3 shrink-0 text-purple-400/80" />
      <MarqueeText text={s.command ?? s.description ?? s.taskId} className="min-w-0 flex-1 font-mono text-neutral-300" />
      {stampOf(s) && <span className="shrink-0 font-mono text-10 tabular-nums text-neutral-600">{stampOf(s)}</span>}
    </button>
  );
}

export function MonitorRow({ monitor: m, onOpen }: { monitor: ActivityMonitorRow; onOpen: () => void }) {
  return (
    <button
      type="button"
      onClick={onOpen}
      className="flex w-full items-center gap-2 rounded py-1.5 pr-1.5 text-left text-11 hover:bg-edge/[0.06]"
    >
      <ActivityDotView state={m.status === 'running' ? 'running' : 'done'} />
      <Radar className="h-3 w-3 shrink-0 text-sky-400/80" />
      <MarqueeText text={m.description ?? m.command ?? m.taskId} className="min-w-0 flex-1 text-neutral-300" />
      {stampOf(m) && <span className="shrink-0 font-mono text-10 tabular-nums text-neutral-600">{stampOf(m)}</span>}
    </button>
  );
}

/** bg 会话五态 → 统一状态点（failed 红 / working·idle 算活跃 / 其余灰）。 */
const bgDot = (s: ActivityBackgroundSessionRow): ActivityDot =>
  s.state === 'failed' ? 'failed' : s.state === 'working' ? 'running' : s.state === 'idle' ? 'waiting' : 'done';

export function BgSessionRow({ session: s }: { session: ActivityBackgroundSessionRow }) {
  return (
    <div className="flex w-full items-center gap-2 rounded py-1.5 pr-1.5 text-left text-11">
      <ActivityDotView state={bgDot(s)} />
      <FolderGit2 className="h-3 w-3 shrink-0 text-neutral-500" />
      <MarqueeText text={s.name ?? s.detail ?? s.jobId} className="min-w-0 flex-1 text-neutral-300" />
      <StateTag
        text={s.state}
        tone={s.state === 'failed' ? 'red' : s.state === 'working' ? 'default' : 'default'}
      />
    </div>
  );
}

export function WorkflowRow({ workflow: w, onOpen }: { workflow: ActivityWorkflowRow; onOpen: () => void }) {
  const clickable = (w.phases?.length ?? 0) > 0;
  return (
    <button
      type="button"
      onClick={clickable ? onOpen : undefined}
      className={cn('flex w-full items-center gap-2 rounded py-1.5 pr-1.5 text-left text-11', clickable && 'hover:bg-edge/[0.06]')}
    >
      <ActivityDotView state={w.status === 'running' ? 'running' : w.status === 'failed' ? 'failed' : 'done'} />
      <Workflow className="h-3 w-3 shrink-0 text-neutral-500" />
      <MarqueeText text={w.name ?? w.description ?? w.runId} className="min-w-0 flex-1 text-neutral-300" />
      <span className="shrink-0 text-10 text-neutral-500">{w.status}</span>
    </button>
  );
}

export function CronRow({ cron: c }: { cron: ActivityCronRow }) {
  return (
    <Tooltip label={c.prompt} className="block py-1 pr-1.5">
      <div className="flex w-full items-center gap-2 text-11">
        <ActivityDotView state="waiting" />
        <span className="shrink-0 font-mono text-neutral-400">{c.schedule}</span>
        <MarqueeText text={c.prompt} className="min-w-0 flex-1 text-neutral-300" />
        {c.source === 'durable' && <StateTag text="durable" tone="purple" />}
      </div>
    </Tooltip>
  );
}

export function TaskRow({ row }: { row: ActivityTaskRow }) {
  const t = useT();
  return (
    <Tooltip label={row.subject} className="block py-1.5 pr-1.5">
      <div className="flex items-center gap-2 text-11">
        <TaskDotView status={row.status} />
        <MarqueeText text={row.activeForm ?? row.subject} className="min-w-0 flex-1 text-neutral-300" />
        {row.status === 'in_progress' && <StateTag text={t('tasks.activityInProgress')} tone="amber" />}
      </div>
    </Tooltip>
  );
}
