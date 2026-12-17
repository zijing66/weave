import type { RefObject } from 'react';
import type { PendingQuestionEntry } from '@/lib/api';
import type { Harness } from '@weavecode/core/harness';
import { useT } from '@/i18n/I18nProvider';
import type { usePullLoad } from '@/lib/pull-load';
import type { ActionState } from '@/lib/action-feedback';
import type { LifecycleGroup } from '../build-lifecycle-groups';
import type { SessionStatus } from '../session-status';
import { ChainGroupRow } from './ChainGroupRow';

/**
 * 事件链滚动列表：倒序组头（最新在顶）、拉动加载手势与底部渐变遮罩
 * （遮罩 absolute 固定在事件区域底边，不随滚动流）。
 */
export function ChainGroupList({
  sessionId,
  projectId,
  shownGroups,
  latestGroupId,
  activeGroupId,
  status,
  harness,
  entry,
  stoppable,
  copiedGroupId,
  interruptState,
  onToggle,
  onCopy,
  onInterrupt,
  onOpenAnswer,
  listRef,
  pull,
  hasOlder,
  olderRemaining,
  loadOlderGroups,
  loadAll,
}: {
  sessionId: string;
  projectId: number;
  shownGroups: readonly LifecycleGroup[];
  latestGroupId: string | null;
  activeGroupId: string | null;
  status: SessionStatus;
  harness: Harness | null;
  entry: PendingQuestionEntry | null;
  stoppable: boolean;
  copiedGroupId: string | null;
  interruptState: ActionState;
  onToggle: (groupId: string) => void;
  onCopy: (group: LifecycleGroup) => void;
  onInterrupt: () => void;
  onOpenAnswer: () => void;
  listRef: RefObject<HTMLDivElement | null>;
  pull: ReturnType<typeof usePullLoad>;
  hasOlder: boolean;
  olderRemaining: number;
  loadOlderGroups: () => Promise<void>;
  loadAll: () => void;
}) {
  const t = useT();
  return (
    /* 事件区域：relative 外壳——遮罩 absolute 固定在区域底边（不随滚动流），
        内层滚动列表 flex-1 撑满可用高度 */
    <div className="relative flex min-h-0 flex-1 flex-col">
      <div
        ref={listRef}
        className="flex min-h-0 flex-1 flex-col overflow-y-auto overscroll-contain pr-1"
        onScroll={pull.syncEdge}
        onWheel={(e) => pull.wheel(e.deltaY, e.deltaMode)}
        onTouchStart={(e) => pull.touchStart(e.touches[0]?.clientY ?? 0)}
        onTouchMove={(e) => pull.touchMove(e.touches[0]?.clientY ?? 0)}
        onTouchEnd={pull.touchEnd}
        onTouchCancel={pull.touchEnd}
      >
        {/* 拉动位移：正文整体往上让位（transform 不进布局） */}
        <div
          className="flex shrink-0 flex-col gap-1"
          style={pull.px > 0 ? { transform: `translateY(-${pull.px}px)` } : undefined}
        >
          {shownGroups.map((g) => {
            const expanded = activeGroupId === g.id;
            // 进行中 = **只有最新组**且未 Stop（g.open）且会话活跃——历史组
            // 无论 open 与否都不再亮（旧组 open 是中断，不是进行中）。
            const isLatestGroup = latestGroupId !== null && g.id === latestGroupId;
            return (
              <ChainGroupRow
                key={g.id}
                group={g}
                expanded={expanded}
                isLatestGroup={isLatestGroup}
                status={status}
                harness={harness}
                entry={entry}
                stoppable={stoppable}
                copied={copiedGroupId === g.id}
                interruptState={interruptState}
                sessionId={sessionId}
                projectId={projectId}
                onToggle={() => onToggle(expanded ? '' : g.id)}
                onCopy={() => onCopy(g)}
                onInterrupt={onInterrupt}
                onOpenAnswer={onOpenAnswer}
              />
            );
          })}
        </div>
      </div>
      {/* 底部渐变遮罩：absolute 固定在事件区域底边（不占滚动流）——
          倒序列表（最新在顶），更早 prompt 向底部滚触底自动加载 */}
      {hasOlder && (
        <div className="pointer-events-none absolute inset-x-0 bottom-0 z-10 bg-gradient-to-t from-neutral-950/95 via-neutral-950/70 to-transparent px-1 pb-1 pt-6 text-center">
          <p className="text-10 text-neutral-500">
            {pull.px > 0 ? t('tasks.pullMoreEvents') : t('tasks.olderHint')}
          </p>
          <span className="pointer-events-auto mt-1 inline-flex gap-2">
            <button
              type="button"
              onClick={() => void loadOlderGroups()}
              className="rounded-md border border-edge/[0.1] bg-neutral-900/90 px-2 py-0.5 text-11 text-neutral-200 transition-colors hover:bg-neutral-800"
            >
              {olderRemaining > 0
                ? t('tasks.loadOlder', { n: Math.min(10, olderRemaining) })
                : t('tasks.loadOlderEvents')}
            </button>
            <button
              type="button"
              onClick={loadAll}
              className="rounded-md border border-edge/[0.1] bg-neutral-900/90 px-2 py-0.5 text-11 text-neutral-400 transition-colors hover:bg-neutral-800 hover:text-neutral-200"
            >
              {t('tasks.loadAll')}
            </button>
          </span>
        </div>
      )}
    </div>
  );
}
