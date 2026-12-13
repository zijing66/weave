import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { Check, X } from 'lucide-react';
import type { NotifyChannelRow, NotifyTargets, SessionWatchRow, WatchOn } from '@/lib/api';
import { useT } from '@/i18n/I18nProvider';
import { cn } from '@/lib/utils';
import { useBackPop } from '@/lib/back-pop';
import { NumberStepper } from '@/components/ui/number-stepper';
import { Tooltip } from '@/components/ui/tooltip';
import { NotifyChannelSelect } from './notify-channel-select';

/** 可选触发类型（顺序即展示序）；标签/说明全走 i18n 表。 */
const KINDS: WatchOn[] = ['idle', 'turnEnd', 'messageFailed'];
const KIND_LABEL: Record<WatchOn, 'tasks.watchKindIdle' | 'tasks.watchKindTurnEnd' | 'tasks.watchKindMessageFailed'> = {
  idle: 'tasks.watchKindIdle',
  turnEnd: 'tasks.watchKindTurnEnd',
  messageFailed: 'tasks.watchKindMessageFailed',
};
const KIND_HINT: Record<
  WatchOn,
  'tasks.watchKindIdleHint' | 'tasks.watchKindTurnEndHint' | 'tasks.watchKindMessageFailedHint'
> = {
  idle: 'tasks.watchKindIdleHint',
  turnEnd: 'tasks.watchKindTurnEndHint',
  messageFailed: 'tasks.watchKindMessageFailedHint',
};

/**
 * 会话提醒订阅弹窗：选触发类型集 → 订阅**下一条**命中的消息（one-shot，
 * 命中即提醒并失效）。触发后 dashboard 侧出 toast + 浏览器通知（切走标签页
 * 也看得见）；已订阅时同一弹窗可取消。
 */
export function WatchPicker({
  label,
  current,
  busy,
  onSubscribe,
  onUnwatch,
  onClose,
  channels,
  channelIds,
  channelTargets,
  onSaveChannels,
  channelSaveDisabled,
}: {
  /** 会话显示名（标题回退 id 短前缀）。 */
  label: string;
  /** 已订阅的行；null = 未订阅。 */
  current: SessionWatchRow | null;
  /** 提交在途：禁二次点击。 */
  busy?: boolean;
  /** times：次数（null = 持久化，不自动失效）。 */
  onSubscribe: (on: WatchOn[], times: number | null) => void;
  onUnwatch: () => void;
  onClose: () => void;
  /** 外发通知通道选择：给了 onSaveChannels 才渲染该节（项目级在项目右键）。 */
  channels?: NotifyChannelRow[] | null;
  channelIds?: string[] | null;
  /** 应用通道目标群覆盖（缺键 = 继承项目）。 */
  channelTargets?: NotifyTargets;
  onSaveChannels?: (ids: string[] | null, targets: NotifyTargets) => void;
  channelSaveDisabled?: boolean;
}) {
  const t = useT();
  // 无既有订阅 → 默认全选（用户少点两下）；已订阅 → 展示订阅现状。
  const [selected, setSelected] = useState<Set<WatchOn>>(
    () => new Set(current?.onEvents.length ? current.onEvents : KINDS),
  );
  const [times, setTimes] = useState<number>(() => current?.remaining ?? 1);
  const [persistent, setPersistent] = useState<boolean>(
    () => current != null && current.remaining === null,
  );

  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  // 移动端返回键/侧滑 = 关闭弹窗
  useBackPop(true, () => {
    onClose();
    return true;
  });

  const toggle = (kind: WatchOn): void => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(kind)) next.delete(kind);
      else next.add(kind);
      return next;
    });
  };

  return createPortal(
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4"
      onClick={onClose}
    >
      <div
        className="w-full max-w-sm rounded-xl border border-edge/[0.08] bg-neutral-900 p-3 shadow-mac"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between gap-2 pb-2">
          <p className="min-w-0 truncate text-xs font-medium text-neutral-200">
            {t('tasks.watchPickerTitle')} · {label}
          </p>
          <Tooltip label={t('tasks.messagesClose')}>
            <button
              type="button"
              aria-label={t('tasks.messagesClose')}
              onClick={onClose}
              className="rounded p-0.5 text-neutral-500 hover:text-neutral-200"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </Tooltip>
        </div>
        <p className="pb-2 text-11 leading-relaxed text-neutral-500">
          {t('tasks.watchPickerHint')}
        </p>
        <ul className="space-y-1">
          {KINDS.map((kind) => {
            const on = selected.has(kind);
            return (
              <li key={kind}>
                <button
                  type="button"
                  onClick={() => toggle(kind)}
                  className={cn(
                    'flex w-full items-start gap-2 rounded-lg border px-2.5 py-2 text-left transition-colors',
                    on
                      ? 'border-amber-400/40 bg-amber-500/10'
                      : 'border-edge/[0.06] bg-edge/[0.02] hover:border-edge/[0.16] hover:bg-edge/[0.06]',
                  )}
                >
                  <span
                    className={cn(
                      'mt-0.5 flex h-3.5 w-3.5 shrink-0 items-center justify-center rounded border',
                      on ? 'border-amber-400 bg-amber-500 text-black' : 'border-edge/20',
                    )}
                  >
                    {on && <Check className="h-2.5 w-2.5" />}
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="block text-xs text-neutral-200">{t(KIND_LABEL[kind])}</span>
                    <span className="mt-0.5 block text-10 text-neutral-500">
                      {t(KIND_HINT[kind])}
                    </span>
                  </span>
                </button>
              </li>
            );
          })}
        </ul>
        {/* 提醒次数：数字 = 命中该次数后失效（所有已选类型共用一个计数）；
            勾了「持久化」= 不自动失效。 */}
        <div className="mt-3 flex items-center gap-2 border-t border-edge/[0.06] pt-2.5">
          <span className="text-11 text-neutral-400">
            {t(current ? 'tasks.watchTimesLeft' : 'tasks.watchTimes')}
          </span>
          <NumberStepper
            value={times}
            min={1}
            max={100}
            disabled={persistent}
            onChange={setTimes}
            title={t(current ? 'tasks.watchTimesLeft' : 'tasks.watchTimes')}
          />
          <label className="flex cursor-pointer items-center gap-1 text-11 text-neutral-300">
            <input
              type="checkbox"
              checked={persistent}
              onChange={(e) => setPersistent(e.target.checked)}
              className="h-3 w-3 accent-blue-500"
            />
            {t('tasks.watchPersistent')}
          </label>
        </div>
        <div className="mt-2 flex gap-1.5">
          <button
            type="button"
            disabled={busy || selected.size === 0}
            onClick={() =>
              onSubscribe(
                KINDS.filter((k) => selected.has(k)),
                persistent ? null : times,
              )
            }
            className="flex-1 rounded bg-blue-600/80 px-2.5 py-1 text-11 font-medium text-white transition-colors hover:bg-blue-500 disabled:opacity-40"
          >
            {t(current ? 'tasks.watchUpdate' : 'tasks.watchSubscribe')}
          </button>
          {current && (
            <button
              type="button"
              disabled={busy}
              onClick={onUnwatch}
              className="rounded border border-edge/[0.08] px-2.5 py-1 text-11 text-neutral-300 transition-colors hover:border-red-400/40 hover:text-red-300 disabled:opacity-40"
            >
              {t('tasks.watchUnwatch')}
            </button>
          )}
        </div>
        {onSaveChannels && (
          <div className="mt-3 space-y-1.5 border-t border-edge/[0.06] pt-2.5">
            <p className="text-11 font-medium text-neutral-300">{t('tasks.notifyChannelsSection')}</p>
            <p className="text-10 leading-relaxed text-neutral-500">{t('tasks.notifyChannelsSectionHint')}</p>
            <NotifyChannelSelect
              channels={channels ?? null}
              value={channelIds ?? null}
              onChange={(ids) => onSaveChannels(ids, channelTargets ?? null)}
              targets={channelTargets ?? null}
              onTargetsChange={(targets) => onSaveChannels(channelIds ?? null, targets)}
              allowInherit
              disabled={channelSaveDisabled}
            />
          </div>
        )}
      </div>
    </div>,
    document.body,
  );
}
