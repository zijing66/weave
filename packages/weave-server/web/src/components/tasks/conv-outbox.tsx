import type { Dispatch, ReactNode, SetStateAction } from 'react';
import { AlertTriangle, Paperclip } from 'lucide-react';
import type { SessionMessageRow } from '@/lib/api';
import { formatStamp, stripPromptMarkup } from '@/lib/hook-payload';
import { useT } from '@/i18n/I18nProvider';
import { cn } from '@/lib/utils';
import { Badge } from '@/components/ui/badge';
import { BASH_ECHO_CLASS } from './draft-editor';
import { STATUS_BADGE, countdownLabel, queueStatusKey } from './conv-model';
import type { RewindUnit, StackUnit } from './conv-stack';

/** 未认领投递行在气泡流里的插入项（连续投递行仍合成一个队列气泡）。 */
export type ConvTimelineItem =
  | { kind: 'unit'; unit: StackUnit | RewindUnit; unitIndex: number }
  | { kind: 'outbox'; key: string; rows: SessionMessageRow[] };

/** 把投递行按时刻插回气泡顺序：已发出 / 在飞的行也有自己的发送时刻，系统输出
 *  先到时不能一律压到尾巴；连续几行仍同框，回退分隔跟随后一条单元。 */
export function interleaveOutbox(
  units: ReadonlyArray<StackUnit | RewindUnit>,
  outbox: readonly SessionMessageRow[],
  selecting = false,
): ConvTimelineItem[] {
  if (outbox.length === 0 || selecting) return units.map((unit, unitIndex) => ({ kind: 'unit' as const, unit, unitIndex }));
  const unitTimes = units.map((u) => {
    if (u.kind === 'entry') return Date.parse(u.entry.at);
    if (u.kind === 'group') return Date.parse(u.group.at);
    return Number.NaN;
  });
  let next = Number.POSITIVE_INFINITY;
  for (let i = unitTimes.length - 1; i >= 0; i -= 1) {
    if (Number.isFinite(unitTimes[i]!)) next = unitTimes[i]!;
    else unitTimes[i] = next;
  }
  let prev = Number.NEGATIVE_INFINITY;
  for (let i = 0; i < unitTimes.length; i += 1) {
    if (Number.isFinite(unitTimes[i]!)) prev = unitTimes[i]!;
    else unitTimes[i] = prev;
  }
  const rows = outbox
    .map((m) => ({ m, at: Date.parse(m.at) }))
    .sort((a, b) => (Number.isFinite(a.at) && Number.isFinite(b.at) ? a.at - b.at : Number.isFinite(a.at) ? -1 : Number.isFinite(b.at) ? 1 : 0));
  const merged: ConvTimelineItem[] = [];
  let ui = 0;
  let ri = 0;
  while (ui < units.length || ri < rows.length) {
    const uAt = ui < units.length ? unitTimes[ui]! : Number.POSITIVE_INFINITY;
    const rAt = ri < rows.length ? (Number.isFinite(rows[ri]!.at) ? rows[ri]!.at : Number.POSITIVE_INFINITY) : Number.POSITIVE_INFINITY;
    if (ri < rows.length && rAt <= uAt) {
      const m = rows[ri]!.m;
      const prevItem = merged[merged.length - 1];
      if (prevItem?.kind === 'outbox') {
        merged[merged.length - 1] = { kind: 'outbox', key: prevItem.key, rows: [...prevItem.rows, m] };
      } else {
        merged.push({ kind: 'outbox', key: `q:${m.id}`, rows: [m] });
      }
      ri += 1;
    } else {
      merged.push({ kind: 'unit', unit: units[ui]!, unitIndex: ui });
      ui += 1;
    }
  }
  return merged;
}

/** 发送队列：还没落进事件流 / 已发出未回执 / 失败 / 被闸住的行。多条收进同一个
 *  气泡、每行一句（点开看全文），操作纯图标常显在右。虚线边框标「还没落定」——
 *  认领即退场，真气泡接手时位置不变。 */
export function ConvOutbox({
  outbox,
  answerPending,
  bashQueueIds,
  openQueued,
  setOpenQueued,
  now,
  queueActions,
}: {
  outbox: readonly SessionMessageRow[];
  answerPending: boolean;
  bashQueueIds: ReadonlySet<string>;
  openQueued: string | null;
  setOpenQueued: Dispatch<SetStateAction<string | null>>;
  now: number;
  queueActions: (m: SessionMessageRow) => ReactNode;
}) {
  const t = useT();
  if (outbox.length === 0) return null;
  return (
    <div className="flex flex-col items-end gap-1">
      {/* 模态框在场时层② 不盲注：这些行只能等作答完成（服务端判据同上）。 */}
      {answerPending && (
        <p className="max-w-[95%] text-right text-10 text-amber-300">
          {t('tasks.outboxBlockedByQuestion')}
        </p>
      )}
      <div
        className={cn(
          'min-w-0 max-w-[95%] overflow-x-auto rounded-lg border border-dashed px-2 py-1.5',
          // bash 命令行（`!`）：品红——与输入框的 bash 形态同色（落定后的
          // 回显气泡同款），发出那一刻就能看出这条是命令、不是普通 prompt
          // 底色与落定后的发送气泡同档（blue-900）：它在队列里等、落定后
          // 原地上位，深浅跟着变会像「换了一条消息」；虚线已足够标「未落定」
          outbox.some((m) => bashQueueIds.has(m.id))
            ? BASH_ECHO_CLASS.queue
            : 'border-blue-500/40 bg-blue-900',
        )}
      >
        {outbox.map((m, i) => {
          const open = outbox.length === 1 || openQueued === m.id;
          const toggle = (): void => {
            if (outbox.length > 1) setOpenQueued((id) => (id === m.id ? null : m.id));
          };
          return (
            <div
              key={`q:${m.id}`}
              className={cn(
                'flex gap-1.5',
                open ? 'items-start' : 'items-center',
                i > 0 &&
                  (bashQueueIds.has(m.id)
                    ? BASH_ECHO_CLASS.divider
                    : 'mt-1 border-t border-blue-500/10 pt-1'),
              )}
            >
              <div className="min-w-0 flex-1">
                {open ? (
                  <div
                    onClick={toggle}
                    className={cn(
                      'mb-0.5 flex flex-wrap items-center gap-x-1.5 gap-y-0.5',
                      outbox.length > 1 && 'cursor-pointer',
                    )}
                  >
                    <Badge className={cn('shrink-0', STATUS_BADGE[m.status])}>
                      {t(queueStatusKey(m))}
                    </Badge>
                    {m.stalled === true && (
                      <span className="shrink-0 text-10 text-amber-400">
                        {t('tasks.msgStalled')}
                      </span>
                    )}
                    {m.stale === true && m.stalled !== true && (
                      <span className="shrink-0 text-10 text-amber-400">
                        {t('tasks.msgStale')}
                      </span>
                    )}
                    {/* 闸会自己放掉这条（服务端时刻），倒计时是给人看清还剩多久的 */}
                    {m.stalled === true && m.releaseAt != null && (
                      <span className="shrink-0 text-10 text-neutral-500">
                        {t('tasks.msgClearIn', {
                          left: countdownLabel(m.releaseAt, now),
                        })}
                      </span>
                    )}
                    {m.attachments?.length ? (
                      <Paperclip className="h-3 w-3 shrink-0 text-neutral-500" />
                    ) : null}
                    <span className="ml-auto shrink-0 text-10 text-neutral-400">
                      {formatStamp(m.at)}
                    </span>
                  </div>
                ) : (
                  <button
                    type="button"
                    onClick={toggle}
                    className="flex w-full min-w-0 items-center gap-1.5 text-left"
                  >
                    <Badge className={cn('shrink-0', STATUS_BADGE[m.status])}>
                      {t(queueStatusKey(m))}
                    </Badge>
                    {m.stalled === true && (
                      <AlertTriangle className="h-3 w-3 shrink-0 text-amber-400" />
                    )}
                    {m.attachments?.length ? (
                      <Paperclip className="h-3 w-3 shrink-0 text-neutral-500" />
                    ) : null}
                    <span className="min-w-0 flex-1 truncate text-12 text-neutral-200">
                      {stripPromptMarkup(m.text) || m.attachments?.[0]?.name}
                    </span>
                    <span className="shrink-0 text-10 text-neutral-400">
                      {formatStamp(m.at)}
                    </span>
                  </button>
                )}
                {open && (
                  <>
                    <div className="whitespace-pre-wrap break-words text-12 text-neutral-200">
                      {stripPromptMarkup(m.text) || m.attachments?.[0]?.name}
                    </div>
                    {m.attachments?.length ? (
                      <div className="mt-1 flex flex-wrap gap-1">
                        {m.attachments.map((a) => (
                          <span
                            key={a.id}
                            className="inline-flex max-w-full items-center gap-1 rounded border border-edge/[0.12] px-1 py-0.5 text-10 text-neutral-400"
                          >
                            <Paperclip className="h-2.5 w-2.5 shrink-0" />
                            <span className="min-w-0 truncate">{a.name}</span>
                          </span>
                        ))}
                      </div>
                    ) : null}
                    {/* 判死落定（会话进程不在）：说人话，别把英文技术串端上来 */}
                    {m.reason === 'offline' ? (
                      <p className="mt-1 break-words text-11 text-amber-400">
                        {t('tasks.msgOffline')}
                      </p>
                    ) : m.error ? (
                      <p className="mt-1 break-words text-11 text-red-400">
                        {m.error}
                      </p>
                    ) : null}
                  </>
                )}
              </div>
              <div className={cn('flex shrink-0 items-center gap-1', open && 'pt-0.5')}>
                {queueActions(m)}
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}
