import type { Dispatch, SetStateAction } from 'react';
import { ChevronRight, Mail } from 'lucide-react';
import type { ActivityMessageRow } from '@/lib/api';
import { formatStamp } from '@/lib/hook-payload';
import { useT } from '@/i18n/I18nProvider';
import { cn } from '@/lib/utils';
import { MarqueeText } from './conv-widgets';
import { THREAD_AWAIT_MS, type MessageThread } from './activity-strip';
import { ActivityDotView, BulkToggle, PeerDot, StateTag, type ActivityDot } from './activity-atoms';
import { MessageBodyPopup } from './activity-message-popup';

/** 跨会话消息组：发送 / 接收 / 失败三条折叠条 + 历史收纳条（懒加载）。 */
export function ActivityMessages({
  messageThreads,
  nowTick,
  freshMessages,
  openSections,
  setOpenSections,
  historyOpen,
  setHistoryOpen,
  openThreads,
  setOpenThreads,
}: {
  messageThreads: readonly MessageThread[];
  nowTick: number;
  freshMessages: ReadonlySet<string>;
  openSections: Record<'msgOut' | 'msgIn' | 'msgFail', boolean>;
  setOpenSections: Dispatch<SetStateAction<Record<'msgOut' | 'msgIn' | 'msgFail', boolean>>>;
  historyOpen: boolean;
  setHistoryOpen: Dispatch<SetStateAction<boolean>>;
  openThreads: ReadonlySet<string>;
  setOpenThreads: Dispatch<SetStateAction<Set<string>>>;
}) {
  const t = useT();
  const sentThreads: MessageThread[] = [];
  const receivedThreads: MessageThread[] = [];
  const failedThreads: MessageThread[] = [];
  const historyThreads: MessageThread[] = [];
  for (const th of messageThreads) {
    // 已完成（replied/failed 闭环）的过驻留窗即收纳；sent/received 还在等回信，
    // 驻留窗不收纳（等回信的状态本身就是活跃信息）。
    // 归档 = 收进「历史」折叠段（懒加载可展开看），不是消失：全部轮次过驻留窗
    // 即收纳——sent 也不例外（「还没回」在历史段里照样可见）。
    if (th.retireAt <= nowTick) {
      historyThreads.push(th);
    } else if (th.state === 'failed') failedThreads.push(th);
    else if (th.state === 'received') receivedThreads.push(th);
    else sentThreads.push(th); // sent 与 replied 都算「发送」桶（replied = 已收到回信的发送轮）
  }

  /** 消息行：方向 + 对端 + 时刻；对端名挂正文弹层（hover/focus 查看完整正文，
   *  超长滚动 + 复制——账上有 body 才挂，正文气泡里仍是最直接的看处）。
   *  方向 = Mail 信封 + 出/入小箭头（发出的向右上、收到的向左下），新行播一次
   *  方向滑入（index.css activity-msg-out/in）。 */
  const messageRow = (m: ActivityMessageRow, i: number) => {
    const key = `${m.at}:${m.direction}:${m.peer}:${i}`;
    const fresh = freshMessages.has(key);
    const peerEl = <MarqueeText text={m.peer} className="min-w-0 flex-1 text-neutral-300" />;
    return (
      <div
        key={key}
        data-arrive={fresh ? (m.direction === 'out' ? 'out' : 'in') : undefined}
        className="flex w-full items-center gap-2 rounded px-1.5 py-1.5 text-11"
      >
        <span className="relative grid h-3 w-3 shrink-0 place-items-center">
          <Mail
            className={cn(
              'h-3 w-3',
              m.direction === 'out' ? 'text-blue-400' : 'text-emerald-400',
            )}
          />
          <span
            aria-hidden
            className={cn(
              'absolute -bottom-0.5 -right-0.5 font-mono text-[8px] leading-none',
              m.direction === 'out' ? 'text-blue-400' : 'text-emerald-400',
            )}
          >
            {m.direction === 'out' ? '↗' : '↙'}
          </span>
        </span>
        {m.body ? (
          <MessageBodyPopup body={m.body}>
            <span className="inline-flex min-w-0 flex-1 items-center gap-1.5">
              <PeerDot peer={m.peer} />
              {peerEl}
            </span>
          </MessageBodyPopup>
        ) : (
          <span className="inline-flex min-w-0 flex-1 items-center gap-1.5">
            <PeerDot peer={m.peer} />
            {peerEl}
          </span>
        )}
        {m.ok === false && <StateTag text="✕" tone="red" />}
        <span className="shrink-0 font-mono text-10 tabular-nums text-neutral-600">{formatStamp(m.at)}</span>
      </div>
    );
  };

  /** 轮次状态点与文案：replied 绿 / sent 琥珀（超时待回应）/ failed 红 / received 蓝。 */
  const threadDot = (th: MessageThread): ActivityDot =>
    th.state === 'failed' ? 'failed' : th.state === 'sent' ? 'waiting' : th.state === 'replied' ? 'done' : 'waiting';
  const threadTag = (th: MessageThread): { text: string; tone: 'default' | 'amber' | 'red' } | null => {
    if (th.state === 'failed') return { text: t('tasks.activityMsgFailed'), tone: 'red' };
    if (th.state === 'sent' && nowTick - Date.parse(th.lastAt) > THREAD_AWAIT_MS)
      return { text: t('tasks.activityMsgAwaiting'), tone: 'amber' };
    return null;
  };
  /** 跑马灯文字色跟轮次状态走：等回信琥珀、失败红、其余常态。 */
  const threadMarqueeTone = (th: MessageThread): string =>
    th.state === 'failed'
      ? 'text-red-300'
      : th.state === 'sent' && nowTick - Date.parse(th.lastAt) > THREAD_AWAIT_MS
        ? 'text-amber-300'
        : 'text-neutral-300';

  /** 轮次行（折叠条）：头行 = 箭头 + 状态点 + 对端（跑马灯色跟状态走）+ 条数统计
   *  + 状态 tag + 末时刻；展开才渲染消息行。树状展开换多层折叠（用户裁决
   *  2026-12-04）——默认收起，一行一轮一眼扫完。 */
  const threadRow = (th: MessageThread, idx: number) => {
    const tag = threadTag(th);
    const open = openThreads.has(`${idx}:${th.startedAt}:${th.peer}`);
    return (
      <div
        key={`th:${th.startedAt}:${th.peer}:${idx}`}
        className="ml-[38px] overflow-hidden rounded border border-edge/[0.08] bg-edge/[0.03]"
      >
        <button
          type="button"
          onClick={() =>
            setOpenThreads((v) => {
              const k = `${idx}:${th.startedAt}:${th.peer}`;
              const next = new Set(v);
              if (next.has(k)) next.delete(k);
              else next.add(k);
              return next;
            })
          }
          className="flex w-full items-center gap-2 px-1 py-0.5 text-left text-10 transition-colors hover:bg-edge/[0.04]"
        >
          <ChevronRight className={cn('h-3 w-3 shrink-0 text-neutral-600 transition-transform duration-150', open && 'rotate-90')} />
          <ActivityDotView state={threadDot(th)} />
          <PeerDot peer={th.peer} />
          <MarqueeText text={th.peer} grow={false} className={cn('min-w-0 flex-1 font-medium', threadMarqueeTone(th))} />
          <span className="shrink-0 font-mono text-10 tabular-nums text-neutral-600">{th.rows.length}条</span>
          {tag && <StateTag text={tag.text} tone={tag.tone} />}
          <span className="shrink-0 font-mono tabular-nums text-neutral-600">{formatStamp(th.lastAt)}</span>
        </button>
        {open && (
          <div className="ml-[10px] border-l border-edge/[0.08] pl-1">
            {th.rows.map((m, i) => messageRow(m, i))}
          </div>
        )}
      </div>
    );
  };

  /** 三分模块折叠条（发送/接收/失败）：箭头 + 色点 + 名 + 统计（轮数/条数），
   *  与组头同文法、缩进一档；空桶不渲染。 */
  const msgSection = (
    key: 'msgOut' | 'msgIn' | 'msgFail',
    label: string,
    threads: MessageThread[],
    tone: 'default' | 'amber' | 'red',
    baseIdx: number,
  ) => {
    if (threads.length === 0) return null;
    const open = openSections[key];
    const msgN = threads.reduce((n, th) => n + th.rows.length, 0);
    return (
      <div>
        <div
          role="button"
          tabIndex={0}
          onClick={() => setOpenSections((v) => ({ ...v, [key]: !v[key] }))}
          onKeyDown={(e) => {
            if (e.key === 'Enter' || e.key === ' ') {
              e.preventDefault();
              setOpenSections((v) => ({ ...v, [key]: !v[key] }));
            }
          }}
          className="ml-[22px] mt-1 flex w-[calc(100%-22px)] cursor-pointer select-none items-center gap-1.5 rounded px-1 py-1 text-left text-10 font-semibold transition-colors hover:bg-edge/[0.04]"
        >
          <ChevronRight className={cn('h-3 w-3 shrink-0 text-neutral-600 transition-transform duration-150', open && 'rotate-90')} />
          <span
            className={cn(
              'inline-block h-1.5 w-1.5 shrink-0 rounded-full',
              tone === 'red' ? 'bg-red-400' : tone === 'amber' ? 'bg-amber-400' : 'bg-blue-400',
            )}
          />
          <span className={cn('min-w-0 flex-1 truncate', tone === 'red' ? 'text-red-300' : tone === 'amber' ? 'text-amber-300' : 'text-neutral-400')}>
            {label}
          </span>
          <span className="shrink-0 font-mono tabular-nums text-neutral-600">
            {threads.length}轮/{msgN}条
          </span>
          {open && (
            <BulkToggle
              onExpand={() =>
                setOpenThreads((v) => {
                  const next = new Set(v);
                  for (let i = 0; i < threads.length; i++) {
                    const th = threads[i]!;
                    next.add(`${baseIdx + i}:${th.startedAt}:${th.peer}`);
                  }
                  return next;
                })
              }
              onCollapse={() =>
                setOpenThreads((v) => {
                  const next = new Set(v);
                  for (let i = 0; i < threads.length; i++) {
                    const th = threads[i]!;
                    next.delete(`${baseIdx + i}:${th.startedAt}:${th.peer}`);
                  }
                  return next;
                })
              }
            />
          )}
        </div>
        {open && threads.map((th, i) => threadRow(th, baseIdx + i))}
      </div>
    );
  };

  return (
    <>
      {msgSection('msgOut', t('tasks.activityMsgOut'), sentThreads, 'default', 0)}
      {msgSection('msgIn', t('tasks.activityMsgIn'), receivedThreads, 'amber', sentThreads.length)}
      {msgSection('msgFail', t('tasks.activityMsgFailed'), failedThreads, 'red', sentThreads.length + receivedThreads.length)}
      {sentThreads.length + receivedThreads.length + failedThreads.length === 0 && historyThreads.length > 0 && (
        <p className="ml-[22px] px-1 py-0.5 text-10 text-neutral-600">{t('tasks.activityMsgHistory')}</p>
      )}
      {historyThreads.length > 0 && (
        <div
          role="button"
          tabIndex={0}
          onClick={() => setHistoryOpen((v) => !v)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' || e.key === ' ') {
              e.preventDefault();
              setHistoryOpen((v) => !v);
            }
          }}
          className="ml-[22px] mt-0.5 flex w-[calc(100%-22px)] cursor-pointer select-none items-center gap-1 rounded px-1.5 py-1 text-left text-10 text-neutral-500 hover:bg-edge/[0.04] hover:text-neutral-300"
        >
          <ChevronRight
            className={cn('h-3 w-3 shrink-0 transition-transform duration-150', historyOpen && 'rotate-90')}
          />
          <span className="min-w-0 flex-1 truncate">{t('tasks.activityMsgHistory')}</span>
          <span className="shrink-0 font-mono tabular-nums">{historyThreads.length}</span>
          {historyOpen && (
            <BulkToggle
              onExpand={() => {
                setHistoryOpen(true);
                setOpenThreads((v) => {
                  const next = new Set(v);
                  for (let i = 0; i < historyThreads.length; i++) {
                    const th = historyThreads[i]!;
                    next.add(`${i}:${th.startedAt}:${th.peer}`);
                  }
                  return next;
                });
              }}
              onCollapse={() => {
                setHistoryOpen(false);
                setOpenThreads((v) => {
                  const next = new Set(v);
                  for (let i = 0; i < historyThreads.length; i++) {
                    const th = historyThreads[i]!;
                    next.delete(`${i}:${th.startedAt}:${th.peer}`);
                  }
                  return next;
                });
              }}
            />
          )}
        </div>
      )}
      {historyOpen &&
        historyThreads.map((th, i) => threadRow(th, i))}
    </>
  );
}
