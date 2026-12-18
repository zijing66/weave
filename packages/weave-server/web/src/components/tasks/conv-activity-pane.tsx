import type { MutableRefObject, PointerEvent as ReactPointerEvent } from 'react';
import type { SessionActivity } from '@/lib/api';
import { useT } from '@/i18n/I18nProvider';
import { Overlay } from '@/components/ui/overlay';
import { ActivityPanel } from './activity-panel';
import type { ActivityPhase } from './use-session-activity';

/** 活动右列：横向 = 面板自身够宽，右侧（宽 = actW% 可拖，见分界手柄）；
 *  不够宽 = 底部块（高 = actH% 可拖）。移动布局走全屏 modal；平板/桌面走
 *  inline/底部块（交互能力不参与形态判断）。终端开时让位（显隐走
 *  activityShown——activityOpen 不被终端改动，终端关掉列即回来）。 */
export function ConvActivityPane({
  sessionId,
  activity,
  phase,
  shown,
  mobileModal,
  onClose,
  mobileBackRef,
  onActGripDown,
  onActGripMove,
  onActGripUp,
}: {
  sessionId: string;
  activity: SessionActivity | null;
  phase: ActivityPhase;
  shown: boolean;
  mobileModal: boolean;
  onClose: () => void;
  mobileBackRef: MutableRefObject<(() => boolean) | null>;
  onActGripDown: (e: ReactPointerEvent<HTMLDivElement>) => void;
  onActGripMove: (e: ReactPointerEvent<HTMLDivElement>) => void;
  onActGripUp: () => void;
}) {
  const t = useT();
  return (
    <>
      {!mobileModal && shown && phase !== 'unsupported' && (
        <aside
          aria-label={t('tasks.activityTitle')}
          className="conv-activity-aside relative flex shrink-0 flex-col overflow-hidden rounded-lg border border-edge/[0.1] bg-neutral-900/60"
        >
          {/* 方向（横竖手柄显隐）由容器查询类接管——CSS 里定死，首帧无闪。
              panelWide 只剩拖拽轴向判据（RO 同步值，mount 一拍后恒可用）。 */}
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
          <ActivityPanel
            sessionId={sessionId}
            activity={activity}
            phase={phase}
            variant="desktop"
            onClose={onClose}
          />
        </aside>
      )}

      {/* 活动面板（移动布局）：全屏 modal，portal + 蒙层 + useBackPop（返回键先退它）；
          平板/桌面走上方 inline/底部块、不弹 modal。 */}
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
          <ActivityPanel
            sessionId={sessionId}
            activity={activity}
            phase={phase}
            variant="mobile"
            onClose={onClose}
            mobileBackRef={mobileBackRef}
          />
        </div>
      </Overlay>
    </>
  );
}
