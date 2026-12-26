import { memo, useEffect, useMemo, useRef, useState } from 'react';
import { useT } from '@/i18n/I18nProvider';
import { useToast } from '@/components/Toast';
import { Combobox } from '@/components/ui/combobox';
import type { MessageKey } from '@/i18n/dict';
import type { SessionRow } from '@/lib/api';
import { cn } from '@/lib/utils';
import { sessionLabel } from '@/lib/hook-payload';
import { byActivity, lastSeenLabel, useActivityOrder, useFlipRows } from './SessionList';
import { STATUS_BADGE, STATUS_KEY } from './session-status';
import { SessionStatusIcon } from './SessionStatusIcon';
import { useSessionStatus } from './session-status-store';
import { AgentBadge } from '@/components/AgentBadge';
import { Tooltip } from '@/components/ui/tooltip';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { RefreshIconButton } from '@/components/RefreshIconButton';
import { Globe, Loader2 } from 'lucide-react';
import { Input } from '../ui/input';

/** 时间段快捷档（按 lastSeenAt 过滤）；custom = 起止日期双输入。 */
type RangeKey = 'all' | 'today' | '1d' | '3d' | '7d' | '30d' | 'over30' | 'custom';

const RANGE_KEYS: RangeKey[] = ['all', 'today', '1d', '3d', '7d', '30d', 'over30', 'custom'];
const RANGE_LABEL: Record<RangeKey, MessageKey> = {
  all: 'tasks.rangeAll',
  today: 'tasks.rangeToday',
  '1d': 'tasks.range1d',
  '3d': 'tasks.range3d',
  '7d': 'tasks.range7d',
  '30d': 'tasks.range30d',
  over30: 'tasks.rangeOver30',
  custom: 'tasks.rangeCustom',
};

/**
 * 行序：冻结的活动序快照，与会话列表逐行同口径（跨项目混排，不按项目分组）。
 * 冻结序落后于数据的一帧里，未见的新行按「新在前」兜底置顶；冻结序里已消失
 * 的会话即时移除。
 */
export function globalOverviewRows(
  sessions: readonly SessionRow[],
  appliedIds: readonly string[],
): SessionRow[] {
  const byId = new Map(sessions.map((s) => [s.sessionId, s] as const));
  const ordered: SessionRow[] = [];
  for (const id of appliedIds) {
    const s = byId.get(id);
    if (s) ordered.push(s);
  }
  const seen = new Set(ordered.map((s) => s.sessionId));
  return [...sessions.filter((s) => !seen.has(s.sessionId)), ...ordered];
}

/**
 * 全局任务总览（D9 只读跨项目聚合，不新造 API）：会话与状态全部取全局状态
 * 总线（SessionStatusProvider，与项目行徽标/任务视图同一份推导），行内带项目名；
 * 行点击 → App 跳进对应项目任务视图（initialSessionId）。
 * 查询条件：项目下拉 + 时间段（当天/1·3·7·30 天内/大于 30 天/自定义起止），
 * 全部客户端过滤（列表本就是最新窗口，不新造查询 API）。
 * 行序与会话列表同口径：前端活动序（`byActivity` 排、`useActivityOrder` 门控
 * 落地、`useFlipRows` 滑动动画），跨项目混排不分组——服务端列表恒 created_at
 * 倒序，活动序是前端层的事；过滤条件换批则立即采用新序，不做增量合并。
 */
export const GlobalTasksOverview = memo(function GlobalTasksOverview({
  projects,
  onOpenSession,
}: {
  projects: { id: number; path: string; name: string }[];
  onOpenSession: (projectId: number, sessionId: string) => void;
}) {
  const t = useT();
  const { show } = useToast();
  const { sessions, statuses, refresh, loadArchived } = useSessionStatus();
  // 总览是跨项目的历史视图（默认「全部」时间档、含「30 天以上」）：已收纳行不在
  // 默认查询账上（会话列表那边收起时不拉），进页补拉一拍——它们仍按 archivedIds
  // 归收纳分区，不会漏进会话列表的活动区。
  useEffect(() => {
    void loadArchived();
  }, [loadArchived]);
  const [projectFilter, setProjectFilter] = useState<number | 'all'>('all');
  const [range, setRange] = useState<RangeKey>('all');
  const [fromDate, setFromDate] = useState('');
  const [toDate, setToDate] = useState('');

  /** 项目 + 时间段过滤（lastSeenAt 落入区间才保留）。 */
  const filtered = useMemo(() => {
    const list = sessions ?? [];
    const now = Date.now();
    const today0 = new Date();
    today0.setHours(0, 0, 0, 0);
    return list.filter((s) => {
      if (projectFilter !== 'all' && s.projectId !== projectFilter) return false;
      const ts = Date.parse(s.lastSeenAt);
      switch (range) {
        case 'today':
          return ts >= today0.getTime();
        case '1d':
          return ts >= now - 86_400_000;
        case '3d':
          return ts >= now - 3 * 86_400_000;
        case '7d':
          return ts >= now - 7 * 86_400_000;
        case '30d':
          return ts >= now - 30 * 86_400_000;
        case 'over30':
          return ts < now - 30 * 86_400_000;
        case 'custom': {
          if (fromDate) {
            const f = Date.parse(`${fromDate}T00:00:00`);
            if (Number.isFinite(f) && ts < f) return false;
          }
          if (toDate) {
            const u = Date.parse(`${toDate}T23:59:59.999`);
            if (Number.isFinite(u) && ts > u) return false;
          }
          return true;
        }
        default:
          return true;
      }
    });
  }, [sessions, projectFilter, range, fromDate, toDate]);

  // 行序 = 活动序（同会话列表口径）：sortedIds 随事件流实时算，落地序只在成员
  // 变化或周期 tick 时取快照（见 useActivityOrder）；过滤条件换批走 filterKey。
  const filterKey = `${projectFilter}|${range}|${fromDate}|${toDate}`;
  const sortedIds = useMemo(
    () => filtered.slice().sort((a, b) => byActivity(a, b, statuses)).map((s) => s.sessionId),
    [filtered, statuses],
  );
  const appliedIds = useActivityOrder(sortedIds, filterKey);

  const rows = useMemo(() => {
    const nameOf = new Map(projects.map((p) => [p.id, p.name]));
    return globalOverviewRows(filtered, appliedIds).map((session) => ({
      session,
      projectName:
        session.projectId == null
          ? t('tasks.overviewUnknownProject')
          : nameOf.get(session.projectId) ?? t('tasks.overviewUnknownProject'),
    }));
  }, [filtered, appliedIds, projects, t]);

  const rowEls = useRef(new Map<string, HTMLTableRowElement>());
  useFlipRows(rowEls);

  return (
    <div className="space-y-3">
      <div className="flex items-center gap-2">
        <Globe className="h-3.5 w-3.5 text-sky-400" />
        <h3 className="text-sm font-semibold text-neutral-200">{t('tasks.overviewTitle')}</h3>
        <span className="text-11 text-neutral-500">
          {sessions === null
            ? t('hooks.loading')
            : filtered.length === (sessions?.length ?? 0)
              ? String(filtered.length)
              : `${filtered.length} / ${sessions?.length ?? 0}`}
        </span>
        <RefreshIconButton
          className="ml-auto"
          title={t('tasks.refresh')}
          onClick={async () => {
            const err = await refresh();
            show(err ? 'error' : 'success', err ?? t('tasks.refreshed'));
          }}
        />
      </div>

      {/* 查询条件：项目 + 时间段（客户端过滤，不新造 API） */}
      <div className="flex flex-wrap items-center gap-1.5 px-2">
        <Combobox
          className="rounded-md bg-neutral-900 px-2 py-1 text-xs"
          value={projectFilter === 'all' ? '' : String(projectFilter)}
          placeholder={t('tasks.overviewAllProjects')}
          options={projects.map((p) => ({ value: String(p.id), label: p.name }))}
          onChange={(v) => setProjectFilter(v === '' ? 'all' : Number(v))}
        />
        <span className="flex overflow-hidden rounded-md border border-edge/[0.08]">
          {RANGE_KEYS.map((k) => (
            <button
              key={k}
              type="button"
              onClick={() => setRange(k)}
              className={cn(
                'px-2 py-1 text-11 transition-colors',
                range === k
                  ? 'bg-neutral-800 text-neutral-100'
                  : 'text-neutral-500 hover:bg-neutral-800/50',
              )}
            >
              {t(RANGE_LABEL[k])}
            </button>
          ))}
        </span>
        {range === 'custom' && (
          <span className="flex items-center gap-1 text-11 text-neutral-500">
            <Input
              type="date"
              value={fromDate}
              onChange={(e) => setFromDate(e.target.value)}
              aria-label={t('tasks.rangeFrom')}
              className="rounded-md border border-edge/[0.08] bg-neutral-900 px-1.5 py-0.5 text-11 text-neutral-200"
            />
            —
            <Input
              type="date"
              value={toDate}
              onChange={(e) => setToDate(e.target.value)}
              aria-label={t('tasks.rangeTo')}
              className="rounded-md border border-edge/[0.08] bg-neutral-900 px-1.5 py-0.5 text-11 text-neutral-200"
            />
          </span>
        )}
      </div>

      {/* 拉取失败走全局 toast（store 层弹、自动消失），不再常驻红条 */}
      {sessions === null ? (
        <p className="flex items-center gap-1.5 text-xs text-neutral-600">
          <Loader2 className="h-3 w-3 animate-spin" />
          {t('hooks.loading')}
        </p>
      ) : rows.length === 0 ? (
        <p className="text-xs text-neutral-600">{t('tasks.overviewEmpty')}</p>
      ) : (
        <Table>
          <TableHeader>
            <TableRow className="bg-transparent">
              <TableHead className="w-24 lg:w-32">{t('tasks.overviewProject')}</TableHead>
              <TableHead className="w-auto lg:w-64">{t('tasks.overviewSession')}</TableHead>
              <TableHead className="w-32 lg:w-36">{t('tasks.overviewStatus')}</TableHead>
              <TableHead className="hidden w-20 whitespace-nowrap text-right lg:table-cell">
                {t('tasks.overviewEvents')}
              </TableHead>
              <TableHead className="hidden w-16 whitespace-nowrap text-right lg:table-cell">
                {t('tasks.overviewTime')}
              </TableHead>
              {/* 余量吸收列：会话列封顶后，状态/事件/时间紧跟其后，不摊到最右；移动端隐藏把宽度留给会话列 */}
              <TableHead className="hidden lg:table-cell" />
            </TableRow>
          </TableHeader>
          <TableBody>
            {rows.map(({ session: s, projectName }) => {
              const status = statuses.get(s.sessionId) ?? 'open';
              const clickable = s.projectId != null;
              return (
                <TableRow
                  key={s.sessionId}
                  ref={(el) => {
                    if (el) rowEls.current.set(s.sessionId, el);
                    else rowEls.current.delete(s.sessionId);
                  }}
                  role={clickable ? 'button' : undefined}
                  tabIndex={clickable ? 0 : undefined}
                  onClick={
                    clickable
                      ? () => onOpenSession(s.projectId as number, s.sessionId)
                      : undefined
                  }
                  onKeyDown={
                    clickable
                      ? (e) => {
                          if (e.key === 'Enter' || e.key === ' ') {
                            e.preventDefault();
                            onOpenSession(s.projectId as number, s.sessionId);
                          }
                        }
                      : undefined
                  }
                  className={cn(clickable ? 'cursor-pointer hover:bg-edge/[0.04]' : 'opacity-60')}
                >
                  <TableCell>
                    <Tooltip label={projectName} className="w-full">
                      <span className="block w-full truncate rounded bg-neutral-800/80 px-1.5 py-0.5 text-10 text-neutral-300">
                        {projectName}
                      </span>
                    </Tooltip>
                  </TableCell>
                  <TableCell className="min-w-0">
                    <Tooltip
                      label={clickable ? sessionLabel(s.title, s.sessionId) : undefined}
                      className="w-full"
                    >
                      <span className="block w-full truncate text-xs font-medium text-neutral-200">
                        {sessionLabel(s.title, s.sessionId)}
                      </span>
                    </Tooltip>
                    {/* <lg：事件/时间折进本格第二行，数据不丢；窄屏放不下折行不串进邻列 */}
                    <span className="mt-0.5 flex flex-wrap gap-x-3 text-10 text-neutral-500 lg:hidden">
                      <span className="whitespace-nowrap">{t('tasks.events', { n: s.eventCount ?? 0 })}</span>
                      <span className="whitespace-nowrap">{lastSeenLabel(t, s.lastSeenAt, Date.now())}</span>
                    </span>
                  </TableCell>
                  <TableCell className="min-w-0">
                    <span className="flex min-w-0 items-center gap-1.5">
                      {s.harness && (
                        <AgentBadge agent={s.harness} className="shrink-0 px-1 text-10" />
                      )}
                      <SessionStatusIcon status={status} harness={s.harness} />
                      {/* STATUS_BADGE 形如 'bg-x text-y'——取字色段做行内文字色 */}
                      <span className={cn('min-w-0 truncate text-10', STATUS_BADGE[status].split(' ')[1])}>
                        {t(STATUS_KEY[status])}
                      </span>
                    </span>
                  </TableCell>
                  <TableCell className="hidden whitespace-nowrap text-right text-10 text-neutral-500 lg:table-cell">
                    {t('tasks.events', { n: s.eventCount ?? 0 })}
                  </TableCell>
                  <TableCell className="hidden whitespace-nowrap text-right text-10 text-neutral-500 lg:table-cell">
                    {lastSeenLabel(t, s.lastSeenAt, Date.now())}
                  </TableCell>
                  <TableCell className="hidden lg:table-cell" />
                </TableRow>
              );
            })}
          </TableBody>
        </Table>
      )}
    </div>
  );
});
