import type { MutableRefObject, PointerEvent as ReactPointerEvent } from 'react';
import { Minus } from 'lucide-react';
import type { SessionActivity } from '@/lib/api';
import { useT } from '@/i18n/I18nProvider';
import { Overlay } from '@/components/ui/overlay';
import { Tooltip } from '@/components/ui/tooltip';
import { cn } from '@/lib/utils';
import { ActivityPanel } from './activity-panel';
import { activityCountsOf, runningCountsOf } from './activity-strip';
import { ConvWidgetPane } from './conv-widget-pane';
import type { WidgetCard } from './conv-model';
import type { ActivityPhase } from './use-session-activity';

export type SidePaneTab = 'activity' | 'widgets';

/** 右侧固定面板：浏览器式一级 tab（会话活动 / 实时卡片）+ 实时卡片内二级卡片 tab。 */
export function ConvActivityPane({
  sessionId,
  harness,
  projectId,
  activity,
  phase,
  shown,
  mobileModal,
  tab,
  onTabChange,
  widgetCards,
  activeWidgetKey,
  onSelectWidget,
  onCloseWidget,
  onClose,
  mobileBackRef,
  onActGripDown,
  onActGripMove,
  onActGripUp,
}: {
  sessionId: string;
  harness: string;
  projectId: number;
  activity: SessionActivity | null;
  phase: ActivityPhase;
  shown: boolean;
  mobileModal: boolean;
  tab: SidePaneTab;
  onTabChange: (tab: SidePaneTab) => void;
  widgetCards: readonly WidgetCard[];
  activeWidgetKey: string | null;
  onSelectWidget: (key: string) => void;
  onCloseWidget: (key: string) => void;
  onClose: () => void;
  mobileBackRef: MutableRefObject<(() => boolean) | null>;
  onActGripDown: (e: ReactPointerEvent<HTMLDivElement>) => void;
  onActGripMove: (e: ReactPointerEvent<HTMLDivElement>) => void;
  onActGripUp: () => void;
}) {
  const t = useT();
  const counts = activityCountsOf(activity);
  const running = runningCountsOf(activity);
  const runningTotal = running.agents + running.tasks + running.shells + running.workflows;
  const activityCount = runningTotal > 0 ? runningTotal : counts.total;
  const activityTitle = activityCount > 0 ? `${t('tasks.activityTitle')} ${activityCount}` : t('tasks.activityTitle');
  const widgetTitle =
    widgetCards.length > 0 ? `${t('tasks.convWidget')} ${widgetCards.length}` : t('tasks.convWidget');

  const tabClass = (selected: boolean): string =>
    cn(
      'flex min-w-0 max-w-[220px] shrink-0 items-center gap-1 truncate rounded-t-md border border-b-0 px-2.5 py-1 text-11 transition-colors',
      selected
        ? 'border-edge/[0.12] bg-neutral-900 text-neutral-100'
        : 'border-transparent text-neutral-500 hover:text-neutral-300',
    );

  const pane = (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex h-10 shrink-0 items-end gap-1 border-b border-edge/[0.08] bg-neutral-950/40 px-2 pt-1.5">
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'activity'}
          onClick={() => onTabChange('activity')}
          className={tabClass(tab === 'activity')}
        >
          <span className="truncate">{activityTitle}</span>
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'widgets'}
          onClick={() => onTabChange('widgets')}
          className={tabClass(tab === 'widgets')}
        >
          <span className="truncate">{widgetTitle}</span>
        </button>
        <Tooltip label={t('tasks.activityClose')}>
          <button
            type="button"
            aria-label={t('tasks.activityClose')}
            onClick={onClose}
            className="mb-1 ml-auto shrink-0 rounded p-0.5 text-neutral-500 hover:bg-edge/[0.08] hover:text-neutral-200"
          >
            <Minus className="h-3.5 w-3.5" />
          </button>
        </Tooltip>
      </div>
      {tab === 'activity' ? (
        <ActivityPanel
          sessionId={sessionId}
          activity={activity}
          phase={phase}
          variant={mobileModal ? 'mobile' : 'desktop'}
          tabbed
          onClose={onClose}
          mobileBackRef={mobileModal ? mobileBackRef : undefined}
        />
      ) : (
        <ConvWidgetPane
          cards={widgetCards}
          activeKey={activeWidgetKey}
          onSelect={onSelectWidget}
          onClose={onCloseWidget}
          sessionId={sessionId}
          harness={harness}
          projectId={projectId}
        />
      )}
    </div>
  );

  return (
    <>
      {!mobileModal && shown && (
        <aside
          aria-label={t('tasks.activityTitle')}
          className={cn(
            'conv-activity-aside relative flex shrink-0 flex-col overflow-hidden rounded-lg border border-edge/[0.1] bg-neutral-900/60',
            tab === 'widgets' && 'conv-widget-aside',
          )}
        >
          <div
            role="separator"
            aria-label={t('tasks.activityResize')}
            onPointerDown={onActGripDown}
            onPointerMove={onActGripMove}
            onPointerUp={onActGripUp}
            onPointerCancel={onActGripUp}
            className="conv-activity-grip-v group absolute inset-y-0 left-0 z-10 hidden w-1.5 cursor-ew-resize touch-none items-center justify-center"
          >
            <span className="h-8 w-0.5 rounded-full bg-edge/[0.12] transition-colors group-hover:bg-blue-500/50" />
          </div>
          <div
            role="separator"
            aria-label={t('tasks.activityResize')}
            onPointerDown={onActGripDown}
            onPointerMove={onActGripMove}
            onPointerUp={onActGripUp}
            onPointerCancel={onActGripUp}
            className="conv-activity-grip-h group absolute inset-x-0 top-0 z-10 hidden h-1.5 cursor-ns-resize touch-none items-center justify-center"
          >
            <span className="h-0.5 w-8 rounded-full bg-edge/[0.12] transition-colors group-hover:bg-blue-500/50" />
          </div>
          {pane}
        </aside>
      )}

      <Overlay
        open={mobileModal && shown}
        onClose={onClose}
        dismissible={false}
        closeOnBackdrop
        zIndex={56}
        containerClassName="inset-0 z-[56] flex flex-col"
        backdrop="bg-black/60"
        className="contents"
      >
        <div className="relative m-2 flex min-h-0 flex-1 flex-col overflow-hidden rounded-xl border border-edge/[0.08] bg-neutral-900 shadow-mac">
          {pane}
        </div>
      </Overlay>
    </>
  );
}
