import { useEffect, useState, type MutableRefObject, type PointerEvent as ReactPointerEvent } from 'react';
import { Minus } from 'lucide-react';
import type { SessionActivity } from '@/lib/api';
import { useT } from '@/i18n/I18nProvider';
import { Overlay } from '@/components/ui/overlay';
import { Tooltip } from '@/components/ui/tooltip';
import { cn } from '@/lib/utils';
import { ActivityPanel } from './activity-panel';
import { activityTagState, CountTag } from './activity-strip';
import { ConvWidgetPane } from './conv-widget-pane';
import { OutputsPanel } from './outputs-panel';
import { useSessionArtifacts } from './use-session-artifacts';
import { SessionPreviewPane } from '@/components/preview/SessionPreviewPane';
import { useSessionPreviewActive, useSessionPreviewTarget } from '@/components/preview/session-preview-store';
import type { WidgetToolTab } from './conv-model';
import type { ActivityPhase } from './use-session-activity';

export type SidePaneTab = 'activity' | 'outputs' | 'widgets' | 'preview';

/** 右侧固定面板：浏览器式一级 tab（会话活动 / 输出产物 / 实时卡片 / 实时画面）+ 实时卡片内二级卡片 tab。 */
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
  widgetTabs,
  activeWidgetKey,
  activeWidgetCallId,
  onSelectWidget,
  onSelectWidgetCall,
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
  widgetTabs: readonly WidgetToolTab[];
  activeWidgetKey: string | null;
  activeWidgetCallId: string | null;
  onSelectWidget: (key: string) => void;
  onSelectWidgetCall: (callId: string) => void;
  onCloseWidget: (key: string) => void;
  onClose: () => void;
  mobileBackRef: MutableRefObject<(() => boolean) | null>;
  onActGripDown: (e: ReactPointerEvent<HTMLDivElement>) => void;
  onActGripMove: (e: ReactPointerEvent<HTMLDivElement>) => void;
  onActGripUp: () => void;
}) {
  const t = useT();
  const { count: activityCount, active: activityActive } = activityTagState(activity);
  const widgetCount = widgetTabs.length;
  const artifactsQuery = useSessionArtifacts(sessionId);
  const outputCount = artifactsQuery.data?.items.length ?? 0;
  const previewTarget = useSessionPreviewTarget(sessionId);
  const previewCount = previewTarget ? 1 : 0;
  const previewActive = useSessionPreviewActive(sessionId);
  const [widgetPaneVisited, setWidgetPaneVisited] = useState(tab === 'widgets');
  useEffect(() => {
    if (tab === 'widgets') setWidgetPaneVisited(true);
  }, [tab]);

  const tabClass = (selected: boolean): string =>
    cn(
      'flex min-w-0 max-w-[220px] shrink items-center gap-1 truncate rounded-t-md border border-b-0 px-2.5 py-1 text-11 transition-colors',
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
          <span className="truncate">{t('tasks.activityTitle')}</span>
          {activityCount > 0 && <CountTag kind="activity" active={activityActive} count={activityCount} />}
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'outputs'}
          onClick={() => onTabChange('outputs')}
          className={tabClass(tab === 'outputs')}
        >
          <span className="truncate">{t('tasks.outputsTab')}</span>
          <CountTag kind="output" active={outputCount > 0} count={outputCount} />
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'widgets'}
          onClick={() => onTabChange('widgets')}
          className={tabClass(tab === 'widgets')}
        >
          <span className="truncate">{t('tasks.convWidget')}</span>
          <CountTag kind="widget" active={widgetCount > 0} count={widgetCount} />
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'preview'}
          onClick={() => onTabChange('preview')}
          className={tabClass(tab === 'preview')}
        >
          <span className="truncate">{t('preview.open')}</span>
          <CountTag kind="preview" active={previewActive || previewCount > 0} count={previewCount} />
        </button>
        <Tooltip label={t('tasks.activityClose')} className="mb-1 ml-auto shrink-0">
          <button
            type="button"
            aria-label={t('tasks.activityClose')}
            onClick={onClose}
            className="shrink-0 rounded p-0.5 text-neutral-500 hover:bg-edge/[0.08] hover:text-neutral-200"
          >
            <Minus className="h-3.5 w-3.5" />
          </button>
        </Tooltip>
      </div>
      <div className={cn('flex min-h-0 flex-1 flex-col', tab !== 'activity' && 'hidden')}>
        <ActivityPanel
          sessionId={sessionId}
          activity={activity}
          phase={phase}
          variant={mobileModal ? 'mobile' : 'desktop'}
          tabbed
          onClose={onClose}
          mobileBackRef={mobileModal ? mobileBackRef : undefined}
        />
      </div>
      <div className={cn('flex min-h-0 flex-1 flex-col', tab !== 'outputs' && 'hidden')}>
        {tab === 'outputs' && <OutputsPanel sessionId={sessionId} mobileBackRef={mobileModal ? mobileBackRef : undefined} />}
      </div>
      <div className={cn('flex min-h-0 flex-1 flex-col', tab !== 'widgets' && 'hidden')}>
        {(widgetPaneVisited || tab === 'widgets') && (
          <ConvWidgetPane
            tabs={widgetTabs}
            activeKey={activeWidgetKey}
            activeCallId={activeWidgetCallId}
            onSelect={onSelectWidget}
            onSelectCall={onSelectWidgetCall}
            onClose={onCloseWidget}
            sessionId={sessionId}
            harness={harness}
            projectId={projectId}
          />
        )}
      </div>
      <div className={cn('flex min-h-0 flex-1 flex-col', tab !== 'preview' && 'hidden')}>
        {tab === 'preview' && <SessionPreviewPane sessionId={sessionId} />}
      </div>
    </div>
  );

  return (
    <>
      {!mobileModal && shown && (
        <aside
          aria-label={t('tasks.activityTitle')}
          className="conv-activity-aside relative flex shrink-0 flex-col overflow-hidden rounded-lg border border-edge/[0.1] bg-neutral-900/60"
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
