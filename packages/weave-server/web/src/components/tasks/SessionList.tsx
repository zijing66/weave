import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Archive, ChevronDown, Eye, EyeOff, Loader2, SquareTerminal } from 'lucide-react';
import {
  api,
  type AnswerPick,
  type MessagingCapability,
  type NotifyChannelRow,
  type NotifySelection,
  type NotifyTargets,
  type PendingQuestionEntry,
  type SessionRow,
  type SessionTerminal,
  type SessionWatchRow,
  type WatchOn,
} from '@/lib/api';
import type { Harness } from '@weavecode/core/harness';
import { cn } from '@/lib/utils';
import { sessionLabel } from '@/lib/hook-payload';
import { useT } from '@/i18n/I18nProvider';
import { Tooltip } from '@/components/ui/tooltip';
import { useToast } from '@/components/Toast';
import type { ActionState } from '@/lib/feedback-core';
import { errorText } from '@/lib/action-feedback';
import { copyText } from '@/lib/clipboard';
import { useSessionStatus } from './session-status-store';
import { usePopupWindows } from '@/components/popup/core/records';
import { ShareDialog } from './ShareDialog';
import { WatchPicker } from './WatchPicker';
import { QuestionAnswer } from './QuestionAnswer';
import type { SessionStatus } from './session-status';
import { byActivity, groupByTerminal, lastSeenLabel, remainingLabel, remainingMsOf } from './session-list-model';
import {
  useActivityOrder,
  useDraftSessionIds,
  useFlipRows,
  useUnreadCounts,
} from './session-list-hooks';
import { SessionRowCard } from './session-row';

export {
  RESORT_INTERVAL_MS,
  byActivity,
  filterSessionsByName,
  groupByTerminal,
  lastSeenLabel,
  mergeMessageSignal,
  mergeNewRows,
  messageSignalOf,
  messageSignalTooltip,
  remainingLabel,
  remainingMsOf,
} from './session-list-model';
export type { MessageSignal, MessageSignalKind, SessionListEntry, TerminalBlock } from './session-list-model';
export { useActivityOrder, useFlipRows } from './session-list-hooks';

/**
 * 任务视图左栏：会话列表。行内元素 = 名称（title 回退 sessionId 前 8 位，
 * hover 出完整值可复制）+ 状态图标（运行中动效 / 打开静态）+ 事件计数 +
 * pendingTitle 徽标 + 幽灵会话自动清理倒计时 + 行内改名 + 指令拖拽落点。
 * 顺序 = 活动序（byActivity）：数据随事件流实时刷新，但顺序只在
 * RESORT_INTERVAL_MS 周期统一落（落位带 FLIP 滑动动画）——成员增删只做
 * 增行/删行（新行即时置顶），既有行不随会话更新重排。
 */
export function SessionList({
  sessions,
  statuses,
  selectedId,
  highlightId,
  onSelect,
  onRename,
  onDropDispatch,
  onOpenTerminal,
  openTerminalStateOf,
  onClosePane,
  closePaneStateOf,
  capabilities,
  inflightOf,
  failedOf,
  questionOf,
  onAnswer,
  answerStateOf,
  answerFor,
  onSetAnswerFor,
  watchOf,
  watchStateOf,
  onSubscribeWatch,
  onUnwatch,
  onDelete,
  deleteStateOf,
  archivedIds,
  archivedCount,
  onLoadArchived,
  webMode = false,
  superagent = false,
}: {
  sessions: SessionRow[];
  statuses: Map<string, SessionStatus>;
  selectedId: string | null;
  /** 全局总览跳转定位：该行高亮边框 3s 后移除（selected 之外的临时指位）。 */
  highlightId?: string | null;
  onSelect: (sessionId: string) => void;
  onRename: (sessionId: string, title: string) => void;
  onDropDispatch: (dispatchId: number, sessionId: string) => void;
  onOpenTerminal: (sessionId: string) => void;
  /** 打开会话终端按钮的反馈态（loading → ✅ → 还原，防连点重复 spawn）。 */
  openTerminalStateOf?: (sessionId: string) => ActionState;
  /** 关掉会话所在的 pane（退出会话）——宿主随 pane 一起退出，会话行与对话保留。 */
  onClosePane: (sessionId: string) => void;
  /** 关 pane 按钮的反馈态（loading → ✅ → 还原）。 */
  closePaneStateOf?: (sessionId: string) => ActionState;
  /** 消息能力矩阵（服务端 MessagingSurface 派生，完整表不过滤；null = 未载）。 */
  capabilities: ReadonlyMap<Harness, MessagingCapability> | null;
  /** 该会话在途消息条数（服务端 SSE push 快照）——有则行首挂 amber 角标。 */
  inflightOf: (sessionId: string) => number;
  /** 该会话常驻失败投递行条数（同帧 failed 快照）——failed 优先于在途展示（错误色）。 */
  failedOf: (sessionId: string) => number;
  /** 该会话的待答阻塞问题（无 = 不挂起）。 */
  questionOf?: (sessionId: string) => PendingQuestionEntry | undefined;
  /** 远程作答（整 call 一次提交：问题键 + 选项下标 + 自定义输入文本；键序由
   *  服务端 harness 规格拼装）。 */
  onAnswer?: (sessionId: string, answers: AnswerPick[]) => void;
  /** 作答按钮的反馈态（loading → ✅ → 还原，防重复键序）。 */
  answerStateOf?: (sessionId: string) => ActionState;
  /** 待答弹窗目标（null = 关；entry 消失 = 全部答完/解除，弹窗随之自关）。
   *  受控：会话行图标与事件链（组头 tag / 画布卡片）共用同一份——单一弹窗
   *  实例，不叠开。 */
  answerFor: string | null;
  onSetAnswerFor: (sessionId: string | null) => void;
  /** 该会话当前的 pending 订阅行（无 = 未订阅）。 */
  watchOf?: (sessionId: string) => SessionWatchRow | undefined;
  /** 订阅按钮的反馈态（loading → ✅ → 还原）。 */
  watchStateOf?: (sessionId: string) => ActionState;
  /** 订阅（类型集 + 次数在弹窗里选；times null = 持久化）。 */
  onSubscribeWatch: (sessionId: string, on: WatchOn[], times: number | null) => void;
  /** 取消订阅。 */
  onUnwatch: (sessionId: string) => void;
  /** 删除该会话（含事件与派发；调用方负责确认与报错）。 */
  onDelete: (sessionId: string) => void;
  /** 删除按钮的反馈态（loading → ✅ → 还原）。 */
  deleteStateOf?: (sessionId: string) => ActionState;
  /** 「已收纳」分区成员（服务端判据；`?archive=only` 拉回来的那批）：列表据此把行
   *  折进底部收纳区——默认查询不含这批行，收起时它们根本不在账上。 */
  archivedIds: ReadonlySet<string>;
  /** 已收纳会话数（服务端按项目计数）：折叠头显示它（未展开时行不在账上）。 */
  archivedCount: number;
  /** 拉已收纳区（折叠头点开时调；每次展开都重拉）。 */
  onLoadArchived: () => Promise<void>;
  /** 终端预设 = Web 终端：按钮语义换成「进右栏 Web 终端」——有活实例就恒可点
   *  （再点是回到终端视图，不是再 spawn 一个），没实例置灰并说明。 */
  webMode?: boolean;
  superagent?: boolean;
}) {
  const t = useT();
  const { show } = useToast();
  const queryClient = useQueryClient();
  /** 窗口可见性（全局总线 terminalTopology 帧随推）+ 本地切换在途的目标：块头
   *  「眼睛」与网格背景同源读它——切换打完 API 后由下一帧对账回来（30s 内的
   *  在途态用 visBusy 摆）。 */
  const { terminalVisibility, modelCatalog, archivedOpen, setArchivedOpen } = useSessionStatus();
  const [visBusy, setVisBusy] = useState<string[]>([]);
  /** 切换落定覆盖：**回包才写**（loading 期间斜纹/图标保持原态——切换的感知 =
   *  「点下去 → 转圈 → 落定一拍翻」，不提前变）；全局帧追上同值后由 effect 让位。 */
  const [visOverride, setVisOverride] = useState<Map<string, 'visible' | 'hidden'>>(new Map());
  useEffect(() => {
    setVisOverride((prev) => {
      let changed = false;
      const next = new Map<string, 'visible' | 'hidden'>();
      for (const [k, v] of prev) {
        if (terminalVisibility.get(k) === v) changed = true;
        else next.set(k, v);
      }
      return changed ? next : prev;
    });
  }, [terminalVisibility]);
  const blockVisibilityOf = (projectId: number, targetId: string): 'visible' | 'hidden' =>
    visOverride.get(`${projectId}|${targetId}`) ?? terminalVisibility.get(`${projectId}|${targetId}`) ?? 'visible';
  const toggleBlockVisibility = (projectId: number, targetId: string, cur: 'visible' | 'hidden'): void => {
    if (visBusy.includes(targetId)) return;
    const key = `${projectId}|${targetId}`;
    setVisBusy((prev) => [...prev, targetId]);
    api
      .setProjectTerminalVisibility(projectId, targetId, cur === 'hidden' ? 'show' : 'hide')
      .then((r) => {
        setVisOverride((prev) => new Map(prev).set(key, r.visibility));
        setVisBusy((prev) => prev.filter((x) => x !== targetId));
      })
      .catch((e: unknown) => {
        setVisBusy((prev) => prev.filter((x) => x !== targetId));
        show('error', t('errors.terminalVisibilityFailed', { error: errorText(e) }));
      });
  };
  /** 块头文案：多实例时标实例号（双实例下两个「终端 0」分不清）；同窗口多个
   *  tab 时才标 Tab 号（单 tab 窗口标了只是噪音）。 */
  const blockTitle = (terminal: SessionTerminal): string => {
    if (terminal.id.startsWith('web:')) return t('tasks.webTerminalBlock');
    const inst = terminal.instance ? ` · ${terminal.instance}` : '';
    return terminal.tabsInWindow > 1
      ? t('tasks.terminalBlockTab', { w: `${terminal.windowId}${inst}`, t: terminal.tabId })
      : t('tasks.terminalBlock', { w: `${terminal.windowId}${inst}` });
  };
  /** 提醒订阅弹窗目标（null = 关）。 */
  const [watchPickerFor, setWatchPickerFor] = useState<string | null>(null);
  // 弹窗里的外发通道一节：通道清单与当前选择走查询缓存（弹窗开着才拉）。
  const notifyChannelsQuery = useQuery({
    queryKey: ['notify-channels'],
    queryFn: () => api.listNotifyChannels(),
    enabled: watchPickerFor != null,
    staleTime: 0,
  });
  const sessionNotifyQuery = useQuery({
    queryKey: ['session-notify-channels', watchPickerFor],
    queryFn: () => api.getSessionNotifyChannels(watchPickerFor!),
    enabled: watchPickerFor != null,
    staleTime: 0,
  });
  const pickerChannels: NotifyChannelRow[] | null = !watchPickerFor
    ? null
    : notifyChannelsQuery.isFetching
      ? null
      : notifyChannelsQuery.data
        ? notifyChannelsQuery.data.channels.filter((c) => c.enabled)
        : notifyChannelsQuery.isError
          ? []
          : null;
  const pickerChannelIds: string[] | null | undefined = !watchPickerFor
    ? undefined
    : sessionNotifyQuery.isFetching
      ? undefined
      : sessionNotifyQuery.data
        ? sessionNotifyQuery.data.channelIds
        : sessionNotifyQuery.isError
          ? null
          : undefined;
  const pickerChannelTargets: NotifyTargets = sessionNotifyQuery.data?.targets ?? null;
  const [pickerChannelSaving, setPickerChannelSaving] = useState(false);
  const savePickerChannels = async (ids: string[] | null, targets: NotifyTargets): Promise<void> => {
    if (!watchPickerFor) return;
    const key = ['session-notify-channels', watchPickerFor] as const;
    const prev = queryClient.getQueryData<NotifySelection>(key);
    queryClient.setQueryData<NotifySelection>(key, { channelIds: ids, targets });
    setPickerChannelSaving(true);
    try {
      await api.putSessionNotifyChannels(watchPickerFor, { channelIds: ids, targets });
    } catch (err) {
      if (prev) queryClient.setQueryData(key, prev);
      else queryClient.removeQueries({ queryKey: key, exact: true });
      show('error', t('tasks.notifyChannelSaveFailed', { error: errorText(err) }));
    } finally {
      setPickerChannelSaving(false);
    }
  };
  const [editingId, setEditingId] = useState<string | null>(null);
  const [draft, setDraft] = useState('');
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [droppingId, setDroppingId] = useState<string | null>(null);
  /** 分享徽标小菜单展开的会话（null = 收起）；管理弹窗目标同源。 */
  const [shareMenuId, setShareMenuId] = useState<string | null>(null);
  const [manageShareId, setManageShareId] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  /** 有未发送草稿的会话（输入框里还有字没发出去 → 行首蓝色消息图标）。 */
  const draftIds = useDraftSessionIds();
  const unreadCounts = useUnreadCounts(sessions, statuses);

  // ---- 顺序门控：sortedIds 随事件流实时算，落地序只在「成员变化」或周期 tick
  // 时取快照（见 useActivityOrder）——两次快照之间顺序冻结（不随事件实时跳动），
  // 行内容（计数/状态/角标）仍实时刷新。
  const sortedIds = useMemo(
    () => sessions.slice().sort((a, b) => byActivity(a, b, statuses)).map((s) => s.sessionId),
    [sessions, statuses],
  );
  const appliedIds = useActivityOrder(sortedIds);

  /** 渲染顺序 = 冻结序，行数据取最新（冻结序落后于 sessions 的一帧里，未见的
   *  新行按新在前兜底置顶，commit 后即归位）。 */
  const rows = useMemo(() => {
    const byId = new Map(sessions.map((s) => [s.sessionId, s] as const));
    const ordered: SessionRow[] = [];
    for (const id of appliedIds) {
      const s = byId.get(id);
      if (s) ordered.push(s);
    }
    const seen = new Set(ordered.map((s) => s.sessionId));
    const unseen = sessions.filter((s) => !seen.has(s.sessionId));
    return [...unseen, ...ordered];
  }, [sessions, appliedIds]);

  // ---- 收纳分区：服务端判出的「已收纳」行沉到列表底部（默认收起，展开态走全局
  // 会话总线的 archivedOpen，与 `#` 引用选择器共用）。**数据也是懒的**：默认查询
  // 不含这批行（老会话的标题反查/转录探测不该每拍白算），点开展开才经
  // onLoadArchived 拉——收起时连 DOM 带数据都没有。
  /** 展开拉取的进行态（折叠头转圈）：只在展开时可能为真。 */
  const [archivedLoading, setArchivedLoading] = useState(false);
  const loadArchived = useCallback((): void => {
    setArchivedLoading(true);
    void onLoadArchived().finally(() => setArchivedLoading(false));
  }, [onLoadArchived]);
  // 记忆里是展开态（上次展开后没收起）：挂载就拉一拍——否则「已收纳」是空的。
  useEffect(() => {
    if (archivedOpen) loadArchived();
    // 只认挂载那拍（记忆态）；之后的展开由折叠头点击触发
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const rowEls = useRef(new Map<string, HTMLLIElement>());
  useFlipRows(rowEls);

  // 剩余存活倒计时走针：有到期行才起 30s 本地计时（纯展示刷新，不拉数据；
  // 事件流驱动的重渲染本身也在刷新读数，计时器只兜住完全静默的页面）。
  const [now, setNow] = useState(() => Date.now());
  const hasDeadline = sessions.some((s) => s.autoDeleteAt != null);
  useEffect(() => {
    if (!hasDeadline) return;
    const timer = window.setInterval(() => setNow(Date.now()), 30_000);
    return () => window.clearInterval(timer);
  }, [hasDeadline]);

  // 分区按服务端下发的成员表（archivedIds）：账上只有已拉回来的收纳行，
  // 未展开时这个集合为空、账上也没有那批行。
  const { activeRows, archivedRows } = useMemo(() => {
    const active: SessionRow[] = [];
    const archived: SessionRow[] = [];
    for (const s of rows) {
      (archivedIds.has(s.sessionId) ? archived : active).push(s);
    }
    return { activeRows: active, archivedRows: archived };
  }, [rows, archivedIds]);

  useEffect(() => {
    if (editingId) inputRef.current?.focus();
  }, [editingId]);

  const startRename = (s: SessionRow): void => {
    setEditingId(s.sessionId);
    setDraft(s.title ?? '');
  };

  const commitRename = (): void => {
    if (editingId && draft.trim()) onRename(editingId, draft.trim());
    setEditingId(null);
  };

  const copyId = (sessionId: string): void => {
    void copyText(sessionId).then((ok) => {
      if (!ok) {
        show('error', t('common.copyFailed'));
        return;
      }
      setCopiedId(sessionId);
      window.setTimeout(() => setCopiedId(null), 1500);
    });
  };

  /** 行元素登记（FLIP 按 id 量位移，散行与块内同一个口径）。 */
  const registerRow = (sessionId: string) => (el: HTMLLIElement | null) => {
    if (el) rowEls.current.set(sessionId, el);
    else rowEls.current.delete(sessionId);
  };

  /** 行内回调走最新引用：SessionRowCard 按语义 props memo，未变行跳过重渲染；
   *  闭包即使来自旧渲染也调得到最新 handler/状态，不吃旧值。 */
  const latestRef = useRef({
    onSelect,
    onRename,
    onDropDispatch,
    onOpenTerminal,
    onClosePane,
    onSetAnswerFor,
    onDelete,
    startRename,
    commitRename,
    copyId,
  });
  latestRef.current = {
    onSelect,
    onRename,
    onDropDispatch,
    onOpenTerminal,
    onClosePane,
    onSetAnswerFor,
    onDelete,
    startRename,
    commitRename,
    copyId,
  };

  const renderRow = (s: SessionRow, archived = false) => (
    <SessionRowCard
      row={s}
      status={s.placeholder === true ? 'placeholder' : (statuses.get(s.sessionId) ?? 'open')}
      selected={s.sessionId === selectedId}
      archived={archived}
      highlight={highlightId === s.sessionId}
      dropping={droppingId === s.sessionId}
      editing={editingId === s.sessionId}
      draft={draft}
      copied={copiedId === s.sessionId}
      capability={s.harness != null ? capabilities?.get(s.harness) : undefined}
      watch={watchOf?.(s.sessionId)}
      inflight={inflightOf(s.sessionId)}
      failedDeliveries={failedOf(s.sessionId)}
      unread={unreadCounts.get(s.sessionId) ?? 0}
      openTermState={openTerminalStateOf?.(s.sessionId) ?? 'idle'}
      closePaneState={closePaneStateOf?.(s.sessionId) ?? 'idle'}
      watchState={watchStateOf?.(s.sessionId) ?? 'idle'}
      deleteState={deleteStateOf?.(s.sessionId) ?? 'idle'}
      question={questionOf?.(s.sessionId)}
      draftUnsent={draftIds.has(s.sessionId)}
      lastSeenText={lastSeenLabel(t, s.lastSeenAt, now)}
      remainingText={s.autoDeleteAt ? remainingLabel(t, remainingMsOf(s, now)) : null}
      webMode={webMode}
      superagent={superagent}
      modelCatalog={modelCatalog}
      inputRef={inputRef}
      shareMenuOpen={shareMenuId === s.sessionId}
      onSelect={() => latestRef.current.onSelect(s.sessionId)}
      onRenameStart={() => latestRef.current.startRename(s)}
      onRenameDraftChange={setDraft}
      onRenameCommit={() => latestRef.current.commitRename()}
      onRenameCancel={() => setEditingId(null)}
      onCopyId={() => latestRef.current.copyId(s.sessionId)}
      onDropHover={(active) => {
        if (active) setDroppingId(s.sessionId);
        else setDroppingId((prev) => (prev === s.sessionId ? null : prev));
      }}
      onDropDispatch={(dispatchId) => latestRef.current.onDropDispatch(dispatchId, s.sessionId)}
      onOpenTerminal={() => latestRef.current.onOpenTerminal(s.sessionId)}
      onClosePane={() => latestRef.current.onClosePane(s.sessionId)}
      onAnswerOpen={() => latestRef.current.onSetAnswerFor(s.sessionId)}
      onWatchOpen={() => setWatchPickerFor(s.sessionId)}
      onDelete={() => latestRef.current.onDelete(s.sessionId)}
      onShareMenuToggle={() => setShareMenuId((cur) => (cur === s.sessionId ? null : s.sessionId))}
      onShareManage={() => {
        setShareMenuId(null);
        setManageShareId(s.sessionId);
      }}
      onShareCleared={() => setShareMenuId(null)}
    />
  );

  /** 分块后的渲染项：同屏会话聚块，散行原位（见 groupByTerminal）——只对主体区
   *  做；收纳区平铺（旧会话不再按终端聚块，块头反而碍事）。Web 终端合成组只认
   *  已弹出框架页的会话（active 态记录里的全部视图），主窗/未弹出的不算「有屏」。 */
  const popupWindows = usePopupWindows();
  const poppedSessionIds = useMemo(() => {
    const ids = new Set<string>();
    for (const record of popupWindows) {
      if (record.state === 'closing') continue;
      for (const pane of Object.values(record.panes)) {
        if (pane.kind === 'conversation') ids.add(pane.sessionId);
        else if (pane.kind === 'terminal' && pane.sessionId) ids.add(pane.sessionId);
      }
    }
    return ids;
  }, [popupWindows]);
  const entries = useMemo(() => groupByTerminal(activeRows, poppedSessionIds), [activeRows, poppedSessionIds]);

  return (
    <ul className="space-y-1.5">
      {entries.map((entry) =>
        entry.kind === 'row' ? (
          <li key={entry.row.sessionId} ref={registerRow(entry.row.sessionId)}>
            {renderRow(entry.row)}
          </li>
        ) : (
          // 块头：这一块可见屏幕的标识 + 会话数——同屏会话靠它分成一组。
          (() => {
            const projectId = entry.rows[0]?.projectId;
            const vis =
              projectId != null
                ? blockVisibilityOf(projectId, entry.terminal.id)
                : 'visible';
            const hidden = vis === 'hidden';
            return (
          <li
            key={`terminal:${entry.terminal.id}`}
            className={cn(
              'rounded-xl border border-edge/[0.06] p-2',
              // 隐藏窗 = 网格透明背景（形态差异不靠色深——「藏起来」的隐喻同形）
              hidden ? 'terminal-block-hidden bg-edge/[0.02]' : 'bg-edge/[0.02]',
            )}
          >
            <div className="mb-1.5 flex items-center gap-1.5 text-10 text-neutral-400">
              <SquareTerminal className="h-3 w-3 shrink-0 text-neutral-500" />
              <span className="font-medium">{blockTitle(entry.terminal)}</span>
              <span className="text-neutral-500">
                {t('tasks.terminalBlockSessions', { n: entry.rows.length })}
              </span>
              {!entry.terminal.id.startsWith('web:') && projectId != null && (() => {
                const busy = visBusy.includes(entry.terminal.id);
                return (
                  <Tooltip label={t(hidden ? 'tasks.terminalTargetShow' : 'tasks.terminalTargetHide')} side="top">
                    <button
                      type="button"
                      aria-label={t(hidden ? 'tasks.terminalTargetShow' : 'tasks.terminalTargetHide')}
                      disabled={busy}
                      onClick={() => toggleBlockVisibility(projectId, entry.terminal.id, vis)}
                      className="ml-auto rounded p-0.5 text-neutral-500 transition-colors hover:bg-edge/[0.08] hover:text-neutral-200 disabled:opacity-50"
                    >
                      {busy ? (
                        <Loader2 className="h-3 w-3 animate-spin" />
                      ) : hidden ? (
                        <Eye className="h-3 w-3" />
                      ) : (
                        <EyeOff className="h-3 w-3" />
                      )}
                    </button>
                  </Tooltip>
                );
              })()}
            </div>
            <ul className="space-y-1.5">
              {entry.rows.map((s) => (
                <li key={s.sessionId} ref={registerRow(s.sessionId)}>
                  {renderRow(s)}
                </li>
              ))}
            </ul>
          </li>
            );
          })()
        ),
      )}
      {/* 已收纳区：服务端判出的旧会话沉底（运行中/待答/进程在等状态永不收纳）——
          计数走服务端下发的 archivedCount（未展开时这批行根本不在账上、也不查询），
          点开展开才拉一拍。收起时连行 DOM 一起没有。行样式淡化、hover 恢复。 */}
      {(archivedCount > 0 || archivedRows.length > 0) && (
        <li>
          <button
            type="button"
            aria-expanded={archivedOpen}
            onClick={() => {
              const next = !archivedOpen;
              setArchivedOpen(next);
              if (next) loadArchived();
            }}
            className="flex w-full items-center gap-2 py-1 text-10 text-neutral-500 transition-colors hover:text-neutral-300"
          >
            <span className="h-px flex-1 border-t border-dashed border-edge/[0.12]" />
            {archivedLoading ? (
              <Loader2 className="h-3 w-3 shrink-0 animate-spin" />
            ) : (
              <Archive className="h-3 w-3 shrink-0" />
            )}
            <span className="shrink-0">
              {t('tasks.archivedCount', {
                n: archivedOpen && !archivedLoading ? archivedRows.length : archivedCount,
              })}
            </span>
            <ChevronDown className={cn('h-3 w-3 shrink-0 transition-transform', !archivedOpen && '-rotate-90')} />
            <span className="h-px flex-1 border-t border-dashed border-edge/[0.12]" />
          </button>
          {archivedOpen && (
            <ul className="mt-1.5 space-y-1.5">
              {archivedRows.map((s) => (
                <li key={s.sessionId} ref={registerRow(s.sessionId)}>
                  {renderRow(s, true)}
                </li>
              ))}
            </ul>
          )}
        </li>
      )}
      {answerFor &&
        (() => {
          // 弹窗开着但待答面没了（答完/解除/会话删除）→ 随之自关
          const entry = questionOf?.(answerFor);
          if (!entry || entry.questions.length === 0) return null;
          return (
            <QuestionAnswer
              label={sessionLabel(
                sessions.find((s) => s.sessionId === answerFor)?.title ?? null,
                answerFor,
              )}
              entry={entry}
              busy={answerStateOf?.(answerFor) === 'loading'}
              onAnswer={(answers) => onAnswer?.(answerFor, answers)}
              onClose={() => onSetAnswerFor(null)}
            />
          );
        })()}
      {watchPickerFor && (
        <WatchPicker
          label={
            sessionLabel(
              sessions.find((s) => s.sessionId === watchPickerFor)?.title ?? null,
              watchPickerFor,
            )
          }
          current={watchOf?.(watchPickerFor) ?? null}
          busy={watchStateOf?.(watchPickerFor) === 'loading'}
          onSubscribe={(on, times) => {
            setWatchPickerFor(null);
            onSubscribeWatch(watchPickerFor, on, times);
          }}
          onUnwatch={() => {
            setWatchPickerFor(null);
            onUnwatch(watchPickerFor);
          }}
          onClose={() => setWatchPickerFor(null)}
          channels={pickerChannels}
          channelIds={pickerChannelIds}
          channelTargets={pickerChannelTargets}
          onSaveChannels={(ids, targets) => void savePickerChannels(ids, targets)}
          channelSaveDisabled={pickerChannelSaving}
        />
      )}
      {manageShareId && <ShareDialog sessionId={manageShareId} onClose={() => setManageShareId(null)} />}
    </ul>
  );
}
