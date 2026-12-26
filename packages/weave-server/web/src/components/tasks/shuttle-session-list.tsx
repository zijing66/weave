import { Fragment, type RefObject } from 'react';
import { Archive, Check, ChevronDown, Loader2 } from 'lucide-react';
import type { SessionRow } from '@/lib/api';
import { sessionLabel } from '@/lib/hook-payload';
import { useT } from '@/i18n/I18nProvider';
import { cn } from '@/lib/utils';
import { SessionStatusIcon } from './SessionStatusIcon';
import { STATUS_KEY, type SessionStatus } from './session-status';
import type { FederatedPeerBucket } from './federation-buckets';
import {
  refNameOf,
  shuttleFocusBar,
  shuttleRowClass,
  type ShuttlePickedSession,
} from './session-shuttle-model';

/** 右栏：会话列表（层级模式 = 焦点项目的会话 / 焦点 peer 的对端会话；搜索态 = 平铺结果）。 */
export function ShuttleSessionList({
  listRef,
  rows,
  rightIsPeer,
  peerName,
  flat,
  sessIdx,
  focusCol,
  drilldown,
  screen,
  statuses,
  projectName,
  picked,
  allowMultiPick = true,
  activeCount,
  archivedCount = 0,
  archivedOpen = false,
  archivedLoading = false,
  onToggleArchived,
  onMouseMove,
  onHover,
  onClickRow,
  onPick,
  onTogglePicked,
}: {
  listRef: RefObject<HTMLUListElement | null>;
  rows: ReadonlyArray<SessionRow | FederatedPeerBucket['sessions'][number]>;
  rightIsPeer: boolean;
  peerName: string | null;
  flat: SessionRow[] | null;
  sessIdx: number;
  focusCol: 'projects' | 'sessions';
  drilldown: boolean;
  screen: 'projects' | 'sessions';
  statuses: ReadonlyMap<string, SessionStatus>;
  projectName: ReadonlyMap<number, string>;
  picked: readonly ShuttlePickedSession[];
  allowMultiPick?: boolean;
  activeCount: number;
  archivedCount?: number;
  archivedOpen?: boolean;
  archivedLoading?: boolean;
  onToggleArchived?: () => void;
  onMouseMove: () => void;
  onHover: (i: number) => void;
  onClickRow: (i: number, pick: () => void) => void;
  onPick: (sessionId: string, name: string) => void;
  onTogglePicked: (session: SessionRow | FederatedPeerBucket['sessions'][number], i: number) => void;
}) {
  const t = useT();
  const archivedStart = activeCount;
  const archivedShown = Math.max(0, rows.length - archivedStart);
  const showArchived = onToggleArchived != null && (archivedCount > 0 || archivedShown > 0);
  const archivedToggle = showArchived ? (
    <li>
      <button
        type="button"
        data-archived-toggle=""
        aria-expanded={archivedOpen}
        onClick={onToggleArchived}
        className="flex w-full items-center gap-2 px-2.5 py-1.5 text-10 text-neutral-500 transition-colors hover:text-neutral-300"
      >
        <span className="h-px flex-1 border-t border-dashed border-edge/[0.12]" />
        {archivedLoading ? (
          <Loader2 className="h-3 w-3 shrink-0 animate-spin" />
        ) : (
          <Archive className="h-3 w-3 shrink-0" />
        )}
        <span className="shrink-0">
          {t('tasks.archivedCount', {
            n: archivedOpen && !archivedLoading ? archivedShown : archivedCount,
          })}
        </span>
        <ChevronDown
          className={cn('h-3 w-3 shrink-0 transition-transform', !archivedOpen && '-rotate-90')}
        />
        <span className="h-px flex-1 border-t border-dashed border-edge/[0.12]" />
      </button>
    </li>
  ) : null;
  return (
    <ul
      ref={listRef}
      role="listbox"
      aria-label={t('tasks.sessionPickerTitle')}
      onMouseMove={onMouseMove}
      className={cn(
        'min-h-0 min-w-0 flex-1 overflow-y-auto overscroll-contain py-1',
        // 窄屏项目屏：会话列表让位（一屏一列）
        drilldown && screen === 'projects' && 'hidden',
      )}
    >
      {rows.length === 0 && !showArchived && (
        <li className="px-3 py-6 text-11 text-neutral-500">{t('orch.pickerEmpty')}</li>
      )}
      {rows.map((s, i) => {
        const status = rightIsPeer ? 'open' : (statuses.get(s.sessionId) ?? 'open');
        const pid = (s as SessionRow).projectId ?? null;
        const isPicked = picked.some((p) => p.sessionId === s.sessionId);
        const pickId = rightIsPeer && peerName ? `peer:${peerName}/${s.sessionId}` : s.sessionId;
        const pick = (): void => onPick(pickId, refNameOf(s as SessionRow));
        const archivedRow = i >= archivedStart;
        return (
          <Fragment key={s.sessionId}>
            {showArchived && i === archivedStart && archivedToggle}
            <li className="relative">
            <button
              type="button"
              role="option"
              aria-selected={i === sessIdx}
              onMouseEnter={() => onHover(i)}
              onClick={() => onClickRow(i, pick)}
              onDoubleClick={pick}
              className={cn(
                'flex w-full items-center gap-2 px-2.5 py-1 text-left text-xs transition-colors',
                i === sessIdx
                  ? shuttleRowClass(focusCol === 'sessions', 'session')
                  : 'text-neutral-300 hover:bg-edge/[0.04]',
                isPicked && i !== sessIdx && 'bg-violet-500/10',
                archivedRow && i !== sessIdx && 'opacity-60 hover:opacity-100',
              )}
            >
              {i === sessIdx && focusCol === 'sessions' && (
                <span
                  aria-hidden
                  className={cn('absolute inset-y-0 left-0 w-[3px] rounded-full', shuttleFocusBar('session'))}
                />
              )}
              {rightIsPeer ? (
                <span aria-hidden className="h-2 w-2 shrink-0 rounded-full bg-neutral-600" />
              ) : (
                <SessionStatusIcon status={status} harness={(s as SessionRow).harness ?? null} />
              )}
              <span className="min-w-0 flex-1 truncate">{sessionLabel(s.title, s.sessionId)}</span>
              {/* 搜索态跨项目平铺：所属项目只有它能区分（层级模式左栏就是上下文） */}
              {flat && pid != null && (
                <span className="shrink-0 font-mono text-10 text-neutral-600">
                  {projectName.get(pid) ?? `#${pid}`}
                </span>
              )}
              <span className="shrink-0 text-10 text-neutral-500">
                {rightIsPeer ? t('tasks.sessionPickerRemote') : t(STATUS_KEY[status])}
              </span>
              {/* checkbox 勾选（2026-11-15 用户裁决：与项目行同款——移动端点
                  不到 Space，点 checkbox 即勾/取消；点行其余部分行为不变
                  （触屏单击落定、桌面双击落定），Space/Enter 批量落定照旧。
                  checkbox 即唯一勾选指示（旧 Check 标记退役——两个勾重复）。
                  2026-11-16 用户裁决：状态文案在前、checkbox 恒贴行尾——整齐。 */}
              {allowMultiPick && (
                <span
                  role="checkbox"
                  aria-checked={isPicked}
                  aria-label={t('tasks.sessionPickerCheck')}
                  onClick={(e) => {
                    e.stopPropagation();
                    onTogglePicked(s, i);
                  }}
                  className={cn(
                    'shrink-0 rounded-[3px] border p-px transition-colors',
                    isPicked
                      ? 'border-violet-400 bg-violet-500/80 text-white'
                      : 'border-neutral-600 text-transparent hover:border-violet-400/70',
                  )}
                >
                  <Check className="h-2.5 w-2.5" strokeWidth={3.5} />
                </span>
              )}
            </button>
            </li>
          </Fragment>
        );
      })}
      {showArchived && rows.length === archivedStart && archivedToggle}
    </ul>
  );
}
