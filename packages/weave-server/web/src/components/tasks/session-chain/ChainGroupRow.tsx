import type { PendingQuestionEntry } from '@/lib/api';
import type { Harness } from '@weavecode/core/harness';
import { useT } from '@/i18n/I18nProvider';
import { Badge } from '@/components/ui/badge';
import { Tooltip } from '@/components/ui/tooltip';
import { FeedbackIcon } from '@/components/FeedbackIcon';
import { LifecycleMindmap } from '@/components/LifecycleMindmap';
import { formatTime } from '@/lib/hook-payload';
import type { ActionState } from '@/lib/action-feedback';
import { Check, ChevronDown, ChevronRight, Copy, Square } from 'lucide-react';
import type { LifecycleGroup } from '../build-lifecycle-groups';
import { isSessionBusy, type SessionStatus } from '../session-status';
import { HarnessIcon } from '../HarnessIcon';

/**
 * 单条折叠组：组头（标题/徽标/待答/复制/停止）与展开后的合体画布（该 prompt
 * 的思维导图即事件链，逐级点开）。
 */
export function ChainGroupRow({
  group: g,
  expanded,
  isLatestGroup,
  status,
  harness,
  entry,
  stoppable,
  copied,
  interruptState,
  sessionId,
  projectId,
  onToggle,
  onCopy,
  onInterrupt,
  onOpenAnswer,
}: {
  group: LifecycleGroup;
  expanded: boolean;
  isLatestGroup: boolean;
  status: SessionStatus;
  harness: Harness | null;
  entry: PendingQuestionEntry | null;
  stoppable: boolean;
  copied: boolean;
  interruptState: ActionState;
  sessionId: string;
  projectId: number;
  onToggle: () => void;
  onCopy: () => void;
  onInterrupt: () => void;
  onOpenAnswer: () => void;
}) {
  const t = useT();
  const title = g.prompt ?? (g.preSession ? null : g.events[0]?.eventType ?? g.id);
  const lastEvent = g.events[g.events.length - 1];
  const timeIso = lastEvent?.createdAt ?? g.dispatches[0]?.startedAt;
  return (
    <div className="shrink-0 rounded-lg border border-edge/[0.06] bg-edge/[0.015]">
      {/* div role=button：内嵌复制按钮（button 嵌套 button 非法）。
          flex-wrap：窄屏一排徽标放不下（手机上加号角标更多），不折行会把
          最右的复制/停止按钮挤出可视区。 */}
      <div
        role="button"
        tabIndex={0}
        onClick={onToggle}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            onToggle();
          }
        }}
        className="flex w-full flex-wrap cursor-pointer items-center gap-2 px-2 py-1.5 text-left hover:bg-edge/[0.03]"
      >
        {expanded ? (
          <ChevronDown className="h-3.5 w-3.5 shrink-0 text-neutral-500" />
        ) : (
          <ChevronRight className="h-3.5 w-3.5 shrink-0 text-neutral-500" />
        )}
        <Tooltip label={title ?? undefined} className="min-w-0 flex-1">
          <span className="block truncate text-xs font-medium text-neutral-200">
            {title ?? ''}
          </span>
        </Tooltip>
        {g.preSession && (
          <Badge className="shrink-0 bg-sky-900/40 text-sky-300">
            {t('tasks.groupPreSession')}
          </Badge>
        )}
        {g.open &&
          (isLatestGroup && isSessionBusy(status) ? (
            <Badge className="shrink-0 bg-emerald-900/40 text-emerald-300">
              {t('tasks.groupRunning')}
            </Badge>
          ) : (
            <Badge className="shrink-0 bg-amber-900/40 text-amber-300">
              {t('tasks.groupOpen')}
            </Badge>
          ))}
        {/* 最新组被挂起（AskUserQuestion/计划/权限确认）：组头亮待答
            tag，点击即远程作答——与画布根节点 tag、会话行图标同开一弹窗。 */}
        {isLatestGroup && entry && (
          <Tooltip label={t('tasks.answerActiveTooltip', {
            // 不含收尾屏：它不是宿主的问题 tab
            n: entry.questions.filter((q) => !q.submit).length,
          })}>
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                onOpenAnswer();
              }}
              className="shrink-0 rounded bg-amber-900/50 px-1 py-px text-10 font-medium leading-tight text-amber-300 transition-colors hover:bg-amber-900/70 hover:text-amber-200"
            >
              {t('tasks.answerPendingTag')}
            </button>
          </Tooltip>
        )}
        {g.questions > 0 && (
          <Badge className="shrink-0 bg-teal-900/40 text-teal-300">
            {t('tasks.groupQuestions', { n: g.questions })}
          </Badge>
        )}
        {g.subagentStops > 0 && (
          <Badge className="shrink-0 bg-purple-900/40 text-purple-300">
            {t('tasks.groupSubagent', { n: g.subagentStops })}
          </Badge>
        )}
        {g.agentsDispatched > 0 && (
          <Badge className="shrink-0 bg-fuchsia-900/40 text-fuchsia-300">
            {t('tasks.groupAgents', { n: g.agentsDispatched })}
          </Badge>
        )}
        {timeIso && (
          <span className="shrink-0 text-10 text-neutral-500">{formatTime(timeIso)}</span>
        )}
        <span className="shrink-0 text-10 text-neutral-500">
          {t('tasks.events', { n: g.events.length })}
        </span>
        <span className="shrink-0 text-10 text-neutral-500">
          {t('tasks.groupDispatches', { n: g.dispatches.length })}
        </span>
        {g.prompt && (
          <Tooltip label={copied ? t('tasks.copied') : t('tasks.copyPrompt')}>
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                onCopy();
              }}
              className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded border border-edge/[0.08] bg-edge/[0.02] text-neutral-500 transition-colors hover:border-edge/[0.16] hover:bg-edge/[0.08] hover:text-neutral-200"
            >
              {copied ? (
                <Check className="h-3 w-3 text-emerald-400" />
              ) : (
                <Copy className="h-3 w-3" />
              )}
            </button>
          </Tooltip>
        )}
        {isLatestGroup && g.open && isSessionBusy(status) && (
          <span className="shrink-0">
            <HarnessIcon harness={harness} running />
          </span>
        )}
        {/* 停止：最新组头（该会话当前那一折）上的会话级动作——回合开着才露。
            判据唯一实现 = canInterrupt。 */}
        {isLatestGroup && stoppable && (
          <Tooltip label={t('tasks.stopTooltip')}>
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                onInterrupt();
              }}
              className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded border border-edge/[0.08] bg-edge/[0.02] text-neutral-500 transition-colors hover:border-edge/[0.16] hover:bg-edge/[0.08] hover:text-red-300"
            >
              <FeedbackIcon
                state={interruptState}
                className="h-3 w-3"
                icon={<Square className="h-3 w-3" />}
              />
            </button>
          </Tooltip>
        )}
      </div>
      {expanded && (
        <div className="h-[52%] min-h-[280px] lg:h-[calc(100%-330px)] lg:min-h-[420px] max-h-[760px] shrink-0 border-t border-edge/[0.06] p-1.5">
          {/* 画布撑满事件区域可用高度（随视口），不再固定 420px；
              合体形态 = 该 prompt 的思维导图即事件链，逐级点开。 */}
          <div className="relative h-full rounded-md border border-edge/[0.04] bg-neutral-950/40">
            <LifecycleMindmap
              key={`${sessionId}:${g.id}`}
              projectId={projectId}
              sessionId={sessionId}
              harness={harness}
              focusGroupId={g.id}
              focusGroup={g}
              running={isLatestGroup && isSessionBusy(status)}
              answerable={isLatestGroup && !!entry}
              onOpenAnswer={onOpenAnswer}
            />
            <p className="pointer-events-none absolute bottom-1 left-2 text-10 text-neutral-600">
              {t('tasks.legendNote')}
            </p>
          </div>
        </div>
      )}
    </div>
  );
}
