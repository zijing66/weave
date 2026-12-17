import type { Dispatch, SetStateAction } from 'react';
import { AlertTriangle, Ban, ChevronUp, HelpCircle, Loader2 } from 'lucide-react';
import type { HookEventRow } from '@/lib/api';
import type { ConvEntry } from './conv-model';
import { useT } from '@/i18n/I18nProvider';
import { cn } from '@/lib/utils';
import { EventTicker } from './conv-widgets';
import { LiveEventItem } from './conv-live-event';

/** 生成中/中断/待答状态条：悬浮在气泡区底部。absolute 挂在**外层 relative
 *  壳**（threadRef 是滚动容器，absolute 放它内部会随内容滚走——bottom-0
 *  相对整个内容高度，内容一长就出视口）——贴底恒可见、不被内容滚动带走
 *  （2026-11-24 用户裁决：就悬浮在气泡区域贴底）。 */
export function ConvStatusStrip({
  answerPending,
  generating,
  interrupted,
  failed,
  compacting,
  liveText,
  liveEvent,
  liveOpen,
  setLiveOpen,
  embedded,
  onOpenAnswer,
}: {
  answerPending: boolean;
  generating: boolean;
  interrupted: boolean;
  failed: ConvEntry | null;
  compacting: boolean;
  liveText: string | null;
  liveEvent: HookEventRow | null;
  liveOpen: boolean;
  setLiveOpen: Dispatch<SetStateAction<boolean>>;
  embedded?: boolean;
  onOpenAnswer: () => void;
}) {
  const t = useT();
  if (!(answerPending || generating || interrupted)) return null;
  return (
    <div className={cn(
      // absolute 自身就是展开面（bottom-full）的定位基准：从状态条顶边向上长出
      'absolute inset-x-0 bottom-0 z-20 flex flex-wrap items-center justify-start gap-1.5 bg-gradient-to-t from-neutral-950/85 via-neutral-950/60 to-transparent pb-1.5 pt-3',
      // 边框与气泡框区域对齐：嵌入右栏时滚动区自身描边（rounded border），
      // 状态条贴着它的底边线——左右同进退（inset 由外层 px 决定）；非嵌入
      // 不描边，状态条也不描。
      embedded ? 'px-1' : 'px-0.5',
    )}>
      {answerPending && (
        <button
          type="button"
          onClick={onOpenAnswer}
          className="flex items-center gap-1.5 rounded-lg border border-amber-400/40 bg-amber-500/10 px-2 py-1.5 text-10 font-medium text-amber-300 shadow-sm transition-colors hover:border-amber-400/60 hover:text-amber-200"
        >
          <HelpCircle className="h-3 w-3" />
          {t('tasks.convAnswer')}
        </button>
      )}
      {(generating || interrupted || failed) && (
        <div
          data-live-panel
          role={liveText ? 'button' : undefined}
          tabIndex={liveText ? 0 : undefined}
          onClick={liveText ? () => setLiveOpen((v) => !v) : undefined}
          onKeyDown={
            liveText
              ? (e) => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault();
                    setLiveOpen((v) => !v);
                  }
                }
              : undefined
          }
          className={cn(
            // 边框/圆角随气泡框区域：嵌入态气泡区有描边圆角，状态条同款对齐
            // relative = 展开面（bottom-full）的定位基准：贴着胶囊顶边向上长
            'relative flex min-w-0 grow basis-48 items-center gap-1.5 rounded-lg px-2 py-1.5 text-10 shadow-sm',
            liveText && 'cursor-pointer hover:text-neutral-300',
            failed
              ? 'border border-red-500/30 bg-red-950/30 text-red-300'
              : embedded
                ? 'border border-edge/[0.1] bg-neutral-900/90 text-neutral-500'
                : 'bg-neutral-900/90 text-neutral-500',
          )}
        >
          {interrupted ? (
            <Ban className="h-3 w-3 shrink-0" />
          ) : failed ? (
            <AlertTriangle className="h-3 w-3 shrink-0" />
          ) : (
            <Loader2 className="h-3 w-3 shrink-0 animate-spin" />
          )}
          {interrupted ? (
            t('tasks.msgInterrupted')
          ) : failed ? (
            <span className="min-w-0 truncate" title={failed.text}>
              {failed.text}
            </span>
          ) : compacting ? (
            t('tasks.msgCompacting')
          ) : liveText ? (
            <>
              <EventTicker text={liveText} />
              <ChevronUp
                className={cn('h-3 w-3 shrink-0 text-neutral-600', liveOpen && 'rotate-180')}
              />
            </>
          ) : (
            t('tasks.msgGenerating')
          )}
          {/* 展开面：状态条胶囊原位向上长出（定位基准 = 胶囊自身）——**只摆
              状态条当前那条 hook 事件的明细**（与滚动带同一句内容，展开看
              命令/文件路径/Edit·Write 的 diff 等具体内容）。底边与胶囊零
              间隙（inset-x-0 bottom-full 无 margin），限高走像素上限（vh
              在根 zoom 下被二次放大，全站口径不用；px 随 zoom 等比、视觉
              一致），内容区可滚；再点状态条即收；回合收尾自动关（见
              liveOpen 的 effect）。点面板内部不冒泡关面。 */}
          {liveOpen && liveEvent && (
            <div
              data-live-panel
              className="absolute inset-x-0 bottom-full z-30 flex max-h-[420px] max-lg:max-h-[320px] flex-col overflow-hidden rounded-lg border border-edge/[0.12] bg-neutral-900/95 shadow-mac"
              onClick={(e) => e.stopPropagation()}
            >
              <div className="min-h-0 flex-1 overflow-y-auto py-1">
                <LiveEventItem event={liveEvent} />
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
