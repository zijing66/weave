import { type ReactNode, type RefObject, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { cssRect } from '@/lib/font-scale';
import { Input } from '../ui/input';
import { type SessionRow, type SessionTerminal, type SessionWatchRow, type MessagingCapability, type AnswerPick, type PendingQuestionEntry, type WatchOn, type NotifyChannelRow, type NotifyTargets } from '@/lib/api';
import type { Harness } from '@weavecode/core/harness';
import { cn } from '@/lib/utils';
import { getDispatchDrag } from '@/lib/dnd';
import { sessionLabel } from '@/lib/hook-payload';
import { useT, type TFunc } from '@/i18n/I18nProvider';
import { Badge } from '@/components/ui/badge';
import { Tooltip } from '@/components/ui/tooltip';
import { AgentBadge } from '@/components/AgentBadge';
import { AlertTriangle, Archive, Bell, BellRing, Check, ChevronDown, Copy, Cpu, Eye, EyeOff, FileWarning, HardDrive, HelpCircle, Loader2, MemoryStick, MessageSquareText, Pencil, Power, Share2, SquareTerminal, Trash2 } from 'lucide-react';
import { useQuery } from '@tanstack/react-query';
import { FeedbackIcon } from '@/components/FeedbackIcon';
import { useToast } from '@/components/Toast';
import { api } from '@/lib/api';
import { ConfirmDialog } from '@/components/ConfirmDialog';
import { ShareDialog } from './ShareDialog';
import { useSessionStatus } from './session-status-store';
import { usePopupWindows } from '@/components/popup/core/records';
import { copyText } from '@/lib/clipboard';
import type { ActionState } from '@/lib/feedback-core';
import { errorText } from '@/lib/action-feedback';
import { STATUS_BADGE, STATUS_KEY, isClosedSessionStatus, type SessionStatus } from './session-status';
import { hasUpdateOf, prefetchConvCache, webTerminalAvailabilityOf } from './conv-model';
import { WatchPicker } from './WatchPicker';
import { QuestionAnswer } from './QuestionAnswer';
import { SessionStatusIcon } from './SessionStatusIcon';
import { draftSessionIds, subscribeDraftChanges } from './draft-editor';
import { useMetrics } from '@/hooks/use-metrics';

/** 行内动作按钮（常显示、20×20 正方形描边——与项目卡按钮同款视觉）。 */
const ACTION_BTN =
  'inline-flex h-5 w-5 shrink-0 items-center justify-center rounded border border-edge/[0.08] bg-edge/[0.02] text-neutral-500 transition-colors hover:border-edge/[0.16] hover:bg-edge/[0.08] hover:text-neutral-200';

/** 活动序重排落地周期（1 分钟）：事件流实时刷新行数据与成员增删，但既有行的
 *  重排只由这个定时器统一落地——活跃会话多在动时，更短的周期就是一直在滑。 */
export const RESORT_INTERVAL_MS = 60_000;
/** FLIP 位移动画时长：周期重排时卡片从旧位滑到新位。 */
const FLIP_DURATION_MS = 450;

/** 剩余存活（ms）：期限 − 现在。now 会落后于刚写入的 lastSeenAt（30s tick、时钟差），
 *  直接相减就把整窗算多一截（90 天显示成 91、1 小时显示成 2 小时）⇒ 封顶到本行自己的窗。 */
export function remainingMsOf(
  row: Pick<SessionRow, 'autoDeleteAt' | 'lastSeenAt'>,
  now: number,
): number {
  if (row.autoDeleteAt == null) return 0;
  return Date.parse(row.autoDeleteAt) - Math.max(now, Date.parse(row.lastSeenAt));
}

/** 有未发送草稿的会话（真源恒是 sessionStorage——草稿只在浏览器本地，服务端一无所知）。 */
function useDraftSessionIds(): Set<string> {
  const [ids, setIds] = useState<Set<string>>(() => draftSessionIds());
  useEffect(() => {
    const sync = () =>
      setIds((prev) => {
        const next = draftSessionIds();
        // 成员没变就还回旧引用：写盘抖动不该带着整张列表重渲染
        return prev.size === next.size && [...next].every((id) => prev.has(id)) ? prev : next;
      });
    sync();
    return subscribeDraftChanges(sync);
  }, []);
  return ids;
}

/** 有更新会话的未读消息数（服务端按已读位置之后数对话消息；角标最多 99+）。 */
function useUnreadCounts(
  sessions: readonly SessionRow[],
  selectedId: string | null,
  statuses: Map<string, SessionStatus>,
): Map<string, number> {
  const wanted = useMemo(() => {
    const out: Array<[string, number]> = [];
    for (const s of sessions) {
      if (s.sessionId === selectedId) continue;
      if (isClosedSessionStatus(statuses.get(s.sessionId) ?? 'open')) continue;
      if (hasUpdateOf(s.lastReadEventId, s.lastMessageEventId)) {
        out.push([s.sessionId, s.lastMessageEventId!]);
      }
    }
    return out.sort(([a], [b]) => (a < b ? -1 : 1));
  }, [sessions, selectedId, statuses]);
  const key = JSON.stringify(wanted);
  const query = useQuery({
    queryKey: ['sessions', 'unread-counts', key],
    queryFn: () => api.unreadCounts(wanted.map(([sid]) => sid)),
    enabled: wanted.length > 0,
    staleTime: 0,
    retry: false,
  });
  return useMemo(() => new Map(Object.entries(query.data ?? {})), [query.data]);
}

/** 会话行的最后更新时刻：跨天要认得出是哪天——当天只给时刻、昨天标「昨天」、更早
 *  补日期（往年带年份）。 */
export function lastSeenLabel(t: TFunc, iso: string, now: number): string {
  const d = new Date(iso);
  const today = new Date(now);
  if (d.toDateString() === today.toDateString()) return d.toLocaleTimeString();
  const yesterday = new Date(now);
  yesterday.setDate(yesterday.getDate() - 1);
  if (d.toDateString() === yesterday.toDateString()) return t('tasks.yesterday');
  return d.getFullYear() === today.getFullYear()
    ? `${d.getMonth() + 1}/${d.getDate()}`
    : `${d.getFullYear()}/${d.getMonth() + 1}/${d.getDate()}`;
}

/** 剩余存活倒计时文案：天/时/分三档（ceil）。档位看**取整后**的量（小时不超 23、
 *  分钟不超 59）——阈值卡原始毫秒会让同量在档边换单位说（1 小时跳「60 分钟」）。 */
export function remainingLabel(t: TFunc, remainingMs: number): string {
  const ms = Math.max(0, remainingMs);
  if (ms < 60_000) {
    return t('tasks.autoDeleteSoon');
  }
  const hours = Math.ceil(ms / 3_600_000);
  if (hours >= 24) {
    return t('tasks.autoDeleteInDays', { n: Math.ceil(ms / 86_400_000) });
  }
  const minutes = Math.ceil(ms / 60_000);
  if (minutes >= 60) {
    return t('tasks.autoDeleteInHours', { n: hours });
  }
  return t('tasks.autoDeleteInMinutes', { n: minutes });
}

/**
 * 会话排序口径（活动序）：lastSeenAt（最后一条 hook 事件时刻）倒序、createdAt
 * 决胜——活跃会话上浮、新会话落地即置顶、静默的沉底；对完全静默的列表等价于
 * 创建时间倒序（服务端列表恒 created_at 倒序，活动序是前端层的事）。
 * 给了 `statuses` 时，已关闭类（closed/terminated/gone——会话已不活）整体沉到
 * 活着的后面，层内仍按活动序：旧列表里一条已关闭的高 lastSeenAt 会压住刚打开的。
 */
export function byActivity(a: SessionRow, b: SessionRow, statuses?: ReadonlyMap<string, SessionStatus>): number {
  if (statuses) {
    const closedOf = (id: string): 0 | 1 => {
      const s = statuses.get(id);
      return s === 'closed' || s === 'terminated' || s === 'gone' ? 1 : 0;
    };
    const byClosed = closedOf(a.sessionId) - closedOf(b.sessionId);
    if (byClosed !== 0) return byClosed;
  }
  return (
    Date.parse(b.lastSeenAt) - Date.parse(a.lastSeenAt) ||
    Date.parse(b.createdAt) - Date.parse(a.createdAt)
  );
}

/** 名称过滤：按列表显示名（sessionLabel）大小写不敏感子串匹配；空查询原样返回。 */
export function filterSessionsByName<T extends Pick<SessionRow, 'title' | 'sessionId'>>(
  sessions: readonly T[],
  query: string,
): T[] {
  const q = query.trim().toLowerCase();
  if (!q) return sessions.slice();
  return sessions.filter((s) => sessionLabel(s.title, s.sessionId).toLowerCase().includes(q));
}

/** 一个终端块：块头（终端标识）+ 成员行（块内保持活动序）。 */
export interface TerminalBlock {
  kind: 'block';
  terminal: SessionTerminal;
  rows: SessionRow[];
}

/** 渲染项：终端块 或 未分组的散行。 */
export type SessionListEntry = TerminalBlock | { kind: 'row'; row: SessionRow };

/**
 * 终端分块（窗口管理）：**同一块可见屏幕**上的会话聚成一块，块的位置 = 首成员
 * 在活动序里的位置，块内保持活动序。没有屏幕信息的行（没装 hooks / 终端不支持
 * 反查 / pane 已关）不分组、原位留在块外——不猜它属于哪个终端。块里只有一个
 * 会话也照样立块头：块头答的是「这块屏在哪」，与会话数无关。
 * `poppedSessionIds`（可选）= 已弹出为独立框架页的会话 id：只作用于 `web:` 合成
 * 组——服务端只知道实例活着，不知道浏览器窗口在不在显示；主窗右栏/未弹出的
 * Web 终端会话不算「有屏」，按散行处理。外部终端组不受影响。
 */
export function groupByTerminal(
  rows: readonly SessionRow[],
  poppedSessionIds?: ReadonlySet<string>,
): SessionListEntry[] {
  const out: SessionListEntry[] = [];
  const blocks = new Map<string, TerminalBlock>();
  for (const row of rows) {
    const terminal = row.terminal;
    if (!terminal || (terminal.id.startsWith('web:') && poppedSessionIds && !poppedSessionIds.has(row.sessionId))) {
      out.push({ kind: 'row', row });
      continue;
    }
    let block = blocks.get(terminal.id);
    if (!block) {
      block = { kind: 'block', terminal, rows: [] };
      blocks.set(terminal.id, block);
      out.push(block);
    }
    block.rows.push(row);
  }
  return out;
}

/**
 * 顺序快照合并（成员增删路径）：既有行的相对序**冻结**——会话更新不重排它们；
 * 只做两件即时的事：新行**按活动序插位**、消失行移除。真正的活动序重排交给
 * 周期 tick。`sorted` 提供成员集与新行先后（已按活动序排好）。
 *
 * 新行插到「sorted 里在它前面的最后一枚既有行」之后——真实新会话 lastSeenAt
 * 最新、居 sorted 首位、前面无既有行 ⇒ 照样即时置顶（行为不变）；但「新成员 =
 * 刚创建」对启动条目不成立：它可能派生自一枚跑了几天仍未绑会话的旧实例，无脑
 * 置顶会让它压住一排活跃会话直到下一个重排 tick（2026-12-09 实测）。倒序插入
 * 保证多枚新行之间保持 sorted 先后。
 */
export function mergeNewRows(prev: readonly string[], sorted: readonly string[]): string[] {
  const live = new Set(sorted);
  const kept = prev.filter((id) => live.has(id));
  const known = new Set(kept);
  const fresh = sorted.filter((id) => !known.has(id));
  if (fresh.length === 0) return kept;
  const posOf = new Map(sorted.map((id, i) => [id, i] as const));
  const keptPos = new Map(kept.map((id, i) => [id, i] as const));
  const out = [...kept];
  for (let f = fresh.length - 1; f >= 0; f--) {
    const id = fresh[f]!;
    let after = -1;
    for (let i = (posOf.get(id) ?? 0) - 1; i >= 0; i--) {
      const p = keptPos.get(sorted[i]!);
      if (p !== undefined) {
        after = p;
        break;
      }
    }
    out.splice(after + 1, 0, id);
  }
  return out;
}

/** 逐位相等（顺序快照比较；同一引用直接相等）。 */
function sameIds(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((id, i) => id === b[i]);
}

/**
 * 活动序门控（会话列表与全局总览共用）：ids 随事件流实时算，落地序只在
 * 「成员变化」或 RESORT_INTERVAL_MS 周期 tick 时取快照——两次快照之间顺序
 * 冻结（不随事件实时跳动），行内容仍实时刷新。resetKey 变化 = 换了一批成员
 * （过滤条件变了），立即采用新序，不做增量合并。入参 ids 需已按活动序排好。
 */
export function useActivityOrder(ids: readonly string[], resetKey?: string): readonly string[] {
  const idsRef = useRef(ids);
  idsRef.current = ids;
  const [applied, setApplied] = useState<readonly string[]>(ids);
  const keyRef = useRef(resetKey);

  // 成员增删（首载/新增/删除）→ 只增量落位：新行即时置顶、消失行即时移除，
  // 既有行保持相对序不动（不随会话更新重排）；活动序重排等周期 tick。
  useLayoutEffect(() => {
    if (keyRef.current !== resetKey) {
      keyRef.current = resetKey;
      setApplied(ids);
      return;
    }
    setApplied((prev) => {
      const next = mergeNewRows(prev, ids);
      return sameIds(prev, next) ? prev : next;
    });
  }, [ids, resetKey]);

  // 周期 tick：把攒下的活动变化统一落地；顺序没变就保持引用，不空转重渲染。
  useEffect(() => {
    const timer = window.setInterval(() => {
      setApplied((prev) => (sameIds(prev, idsRef.current) ? prev : idsRef.current));
    }, RESORT_INTERVAL_MS);
    return () => window.clearInterval(timer);
  }, []);

  return applied;
}

/**
 * 行位移动画（FLIP）：重排时行从旧位平滑滑到新位。每次 commit 量一遍各行的
 * offsetTop 存快照（布局位，不受进行中 transform 影响）；下一拍位移了的行先
 * 瞬时摆回旧位，再过渡回新位。行元素以 id 为键登记进 rowEls。
 */
export function useFlipRows<T extends HTMLElement>(rowEls: RefObject<Map<string, T>>): void {
  const rowTops = useRef(new Map<string, number>());
  useLayoutEffect(() => {
    const els = rowEls.current;
    if (els.size === 0) {
      rowTops.current = new Map();
      return;
    }
    const prev = rowTops.current;
    const tops = new Map<string, number>();
    const moved: Array<[T, number]> = [];
    for (const [id, el] of els) {
      const top = el.offsetTop;
      tops.set(id, top);
      const old = prev.get(id);
      if (old !== undefined && Math.abs(old - top) >= 1) moved.push([el, old - top]);
    }
    rowTops.current = tops;
    if (moved.length === 0) return;
    for (const [el] of moved) el.style.transition = 'none';
    for (const [el, delta] of moved) el.style.transform = `translateY(${delta}px)`;
    void moved[0]![0].offsetHeight; // 回流固化起始位，再开过渡
    for (const [el] of moved) {
      el.style.transition = `transform ${FLIP_DURATION_MS}ms cubic-bezier(0.2, 0, 0, 1)`;
      el.style.transform = '';
    }
  });
}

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
}) {
  const t = useT();
  const { show } = useToast();
  /** 窗口可见性（全局总线 terminalTopology 帧随推）+ 本地切换在途的目标：块头
   *  「眼睛」与网格背景同源读它——切换打完 API 后由下一帧对账回来（30s 内的
   *  在途态用 visBusy 摆）。 */
  const { terminalVisibility } = useSessionStatus();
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
  // 弹窗里的外发通道一节：通道清单懒载 + 本会话当前选择（undefined = 未载）。
  const [pickerChannels, setPickerChannels] = useState<NotifyChannelRow[] | null>(null);
  const [pickerChannelIds, setPickerChannelIds] = useState<string[] | null | undefined>(undefined);
  const [pickerChannelTargets, setPickerChannelTargets] = useState<NotifyTargets>(null);
  const [pickerChannelSaving, setPickerChannelSaving] = useState(false);
  const { show: showToast } = useToast();
  useEffect(() => {
    if (!watchPickerFor) return;
    setPickerChannels(null);
    setPickerChannelIds(undefined);
    setPickerChannelTargets(null);
    api
      .listNotifyChannels()
      .then((r) => setPickerChannels(r.channels.filter((c) => c.enabled)))
      .catch(() => setPickerChannels([]));
    api
      .getSessionNotifyChannels(watchPickerFor)
      .then((r) => {
        setPickerChannelIds(r.channelIds);
        setPickerChannelTargets(r.targets ?? null);
      })
      .catch(() => setPickerChannelIds(null));
  }, [watchPickerFor]);
  const savePickerChannels = async (ids: string[] | null, targets: NotifyTargets): Promise<void> => {
    if (!watchPickerFor) return;
    const prevIds = pickerChannelIds ?? null;
    const prevTargets = pickerChannelTargets;
    setPickerChannelIds(ids);
    setPickerChannelTargets(targets);
    setPickerChannelSaving(true);
    try {
      await api.putSessionNotifyChannels(watchPickerFor, { channelIds: ids, targets });
    } catch (err) {
      setPickerChannelIds(prevIds);
      setPickerChannelTargets(prevTargets);
      showToast('error', t('tasks.notifyChannelSaveFailed', { error: errorText(err) }));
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
  const unreadCounts = useUnreadCounts(sessions, selectedId, statuses);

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

  // ---- 收纳分区：服务端判出的「已收纳」行沉到列表底部（默认收起，展开状态记忆
  // 在 sessionStorage）。**数据也是懒的**：默认查询不含这批行（老会话的标题反查/
  // 转录探测不该每拍白算），点开展开才经 onLoadArchived 拉——收起时连 DOM 带数据
  // 都没有。
  const [archivedOpen, setArchivedOpen] = useState<boolean>(() => {
    try {
      return sessionStorage.getItem('weave:sessions-archived-open') === '1';
    } catch {
      return false;
    }
  });
  useEffect(() => {
    try {
      sessionStorage.setItem('weave:sessions-archived-open', archivedOpen ? '1' : '0');
    } catch {
      /* 隐私模式：内存态即可 */
    }
  }, [archivedOpen]);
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

  /** 一行会话卡：分块内与散行共用同一份 JSX，位次容器由外层决定。
   *  `archived` = 已收纳区的行：整体灰色调（还在，但不常看）。 */
  const renderRow = (s: SessionRow, archived = false): ReactNode => {
    // 启动条目（未建档实例——卡片要等首条消息的 harness 新建后的卡片）不在状态总线的
    // 账上：恒为「启动中」，等首条消息。它还没有会话身份，改名/订阅/删会话不摆。
    const starting = s.placeholder === true;
    const status = starting ? 'placeholder' : (statuses.get(s.sessionId) ?? 'open');
    const selected = s.sessionId === selectedId;
    const cap = s.harness != null ? capabilities?.get(s.harness) : undefined;
    const watch = watchOf?.(s.sessionId);
    const inflight = inflightOf(s.sessionId);
    // 最新回合报错并入 failed 档（消息图标同一格、同一红框样式——2026-12-13 用户裁决）
    const failed = failedOf(s.sessionId) + (s.lastTurnFailed === true ? 1 : 0);
    // 「有更新」：服务端已读位置早于最新助手回复；正打开着的会话（右栏对话）与
    // 已关闭的会话（进程已不在）不提示
    const hasUpdate =
      !selected &&
      !isClosedSessionStatus(status) &&
      hasUpdateOf(s.lastReadEventId, s.lastMessageEventId);
    const unread = unreadCounts.get(s.sessionId) ?? 0;
    const openTermState = openTerminalStateOf?.(s.sessionId) ?? 'idle';
    const closePaneState = closePaneStateOf?.(s.sessionId) ?? 'idle';
    // 待答问题数不含收尾屏（那不是宿主的问题 tab，是整 call 的落定动作）
    const pendingCount = (questionOf?.(s.sessionId)?.questions ?? []).filter(
      (q) => !q.submit,
    ).length;
    // 转录没了 = `--resume` 接不回来（服务端判；行内提示 + 打开禁用）
    const noTranscript = s.transcriptPresent === false;
    // 确知离线（pidAlive === false；null = 查不到不猜）：虚线框，一眼挑出没在跑的
    const offline = s.pidAlive === false;
    // 卡片钉满行宽：Tooltip 包装是 inline-flex、按内容收缩——内容窄的卡（启动条目）
    // 会缩成内容宽，与其余卡片不齐（移动端全宽列表下明显）。
    return (
      <Tooltip
        className="w-full"
        label={droppingId === s.sessionId ? t('tasks.dropTip') : undefined}
      >
        <div
          role="button"
          tabIndex={0}
          // 按下即预取 IndexedDB 对话缓存：点击装配对话时缓存已在飞，冷启动少一拍
          onPointerDown={() => void prefetchConvCache(s.sessionId)}
          onClick={() => onSelect(s.sessionId)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' || e.key === ' ') {
              e.preventDefault();
              onSelect(s.sessionId);
            }
          }}
          onDoubleClick={(e) => {
            // tooltip 承诺「双击改名」——行上直接双击即进编辑（铅笔为 hover 备选）
            e.stopPropagation();
            if (!starting && editingId !== s.sessionId) startRename(s);
          }}
          onDragOver={(e) => {
            e.preventDefault();
            setDroppingId(s.sessionId);
          }}
          onDragLeave={() => setDroppingId((prev) => (prev === s.sessionId ? null : prev))}
          onDrop={(e) => {
            e.preventDefault();
            setDroppingId(null);
            const id = getDispatchDrag(e.dataTransfer);
            if (id !== null) onDropDispatch(id, s.sessionId);
          }}
          className={cn(
            'group flex w-full min-w-0 flex-wrap cursor-pointer items-center gap-x-2 gap-y-1 rounded-xl border p-2 transition-colors',
            // 最新回合报错（尾气泡红框）→ 行红框，优先级最高（2026-12-11 裁决）——
            // 盖过选中蓝边与离线虚线，一眼挑出要处理的会话；「有更新」次之（青色呼吸边框）。
            status === 'failed'
              ? 'border-red-500/50 bg-red-500/[0.06] weave-question-breath weave-breath-red'
              : hasUpdate
                ? 'border-cyan-400/40 hover:border-cyan-400/50 weave-question-breath weave-breath-cyan'
                : selected
                  ? 'border-blue-500/50 bg-blue-500/10'
                  : archived
                    ? 'border-edge/[0.06] bg-neutral-950/70 opacity-60 transition-opacity hover:opacity-100'
                    : offline
                      ? 'border-dashed border-edge/30 bg-neutral-900/60 hover:border-edge/40 hover:bg-edge/[0.04]'
                      : 'border-edge/20 bg-neutral-900/50 hover:border-edge/30 hover:bg-edge/[0.04]',
            highlightId === s.sessionId && 'border-rose-400/70',
            droppingId === s.sessionId && 'border-dashed border-blue-400/70 bg-blue-500/10',
          )}
        >
        {editingId === s.sessionId ? (
          <>
            <SessionStatusIcon status={status} harness={s.harness} />
            <Input
              ref={inputRef}
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              onBlur={commitRename}
              onKeyDown={(e) => {
                if (e.key === 'Enter') commitRename();
                if (e.key === 'Escape') setEditingId(null);
              }}
              onClick={(e) => e.stopPropagation()}
              placeholder={t('tasks.renamePlaceholder')}
              className="min-w-0 flex-1 rounded border border-blue-500/40 bg-neutral-950 px-1.5 py-0.5 text-xs text-neutral-100 focus:outline-none"
            />
          </>
        ) : (
          <>
            {/* 第 1 行：状态图标 + 名称（同一行不折行，名称过长省略号，tooltip 跟标题
                且可选中复制）+ 悬停操作（basis-full 徽标组强制换到第 2 行）。名称按
                文字撑开（不 flex-1 吃整行）、16rem 封顶截断——所有卡片的截断点一致；
                卡片窄到摆不下时按钮组整组折到下一行右对齐（ml-auto），折行跟卡片
                实际宽度走，与视口断点无关。 */}
            <div className="flex min-w-0 items-center gap-2">
              {/* 状态图标：运行中 = harness 跑马灯动效（claude 星芒旋 /
                  codex 六边形脉动），打开/失败 = 同形静态（失败走红框+消息图标，
                  不换状态点），关闭/终止 = 状态点 */}
              <SessionStatusIcon status={status} harness={s.harness} />
              <Tooltip
                label={sessionLabel(s.title, s.sessionId)}
                interactive
                className="min-w-0"
              >
                <span className="min-w-0 max-w-[16rem] truncate text-xs font-medium text-neutral-200">
                  {sessionLabel(s.title, s.sessionId)}
                </span>
              </Tooltip>
            </div>
            <span className="ml-auto flex shrink-0 items-center gap-1 [&_svg]:pointer-events-none">
              {/* 双开告警：同一会话有多个活实例（Web 终端 PTY + 外部终端 resume），
                  两份进程写同一份转录——纯指示，处置走卡片/对话头部的「关闭」。 */}
              {(s.liveInstances ?? 0) > 1 && (
                <Tooltip label={t('tasks.duplicateInstances', { n: s.liveInstances ?? 0 })}>
                  <span className="inline-flex items-center gap-0.5 rounded border border-red-400/40 bg-red-500/10 px-1 py-0.5 text-10 font-semibold leading-none text-red-300">
                    <AlertTriangle className="h-3 w-3" />
                    {s.liveInstances}
                  </span>
                </Tooltip>
              )}
              {/* 只读分享：有分享亮链接徽标（数 = 分享数）；正被观看时旁观眼睛
                  替代——观看比「存在分享」更值得注意，一格一个信号。点击弹小
                  菜单：管理分享 / 全部取消（二次确认后清该会话所有分享）。 */}
              {(s.shareViewers ?? 0) > 0 ? (
                <Tooltip label={t('share.viewing', { n: s.shareViewers ?? 0 })}>
                  <button
                    type="button"
                    data-share-badge-anchor
                    aria-label={t('share.sharedBadge', { n: s.shareCount ?? 0 })}
                    onClick={(e) => {
                      e.stopPropagation();
                      setShareMenuId((cur) => (cur === s.sessionId ? null : s.sessionId));
                    }}
                    className="inline-flex items-center gap-0.5 rounded border border-sky-400/40 bg-sky-500/10 px-1 py-0.5 text-10 font-semibold leading-none text-sky-300"
                  >
                    <Eye className="h-3 w-3" />
                    {s.shareViewers}
                  </button>
                </Tooltip>
              ) : (s.shareCount ?? 0) > 0 ? (
                <Tooltip label={t('share.sharedBadge', { n: s.shareCount ?? 0 })}>
                  <button
                    type="button"
                    data-share-badge-anchor
                    aria-label={t('share.sharedBadge', { n: s.shareCount ?? 0 })}
                    onClick={(e) => {
                      e.stopPropagation();
                      setShareMenuId((cur) => (cur === s.sessionId ? null : s.sessionId));
                    }}
                    className="inline-flex items-center gap-0.5 rounded border border-edge/[0.12] bg-edge/[0.04] px-1 py-0.5 text-10 font-semibold leading-none text-neutral-400"
                  >
                    <Share2 className="h-3 w-3" />
                  </button>
                </Tooltip>
              ) : null}
              {/* 菜单挂按钮组尾：锚定查询按「父行内最近锚」找——每行自己的徽标 */}
              {shareMenuId === s.sessionId && (
                <ShareBadgeMenu
                  sessionId={s.sessionId}
                  shareCount={s.shareCount ?? 0}
                  onManage={() => {
                    setShareMenuId(null);
                    setManageShareId(s.sessionId);
                  }}
                  onCleared={() => setShareMenuId(null)}
                />
              )}
              {/* 消息信号同一格（与动作按钮同行、贴在按钮组左侧）：同一枚消息图标
                  三态换色，一次只亮一个——失败红 > 在途 amber > 草稿 blue（状态机
                  从后往前：failed 是更靠后的态；草稿在 composer，最靠前）。
                  纯指示、不可点：对话入口就是行本身。 */}
              {(failed > 0 || inflight > 0 || draftIds.has(s.sessionId)) && (
                <Tooltip
                  label={
                    failed > 0
                      ? s.lastTurnFailed === true && failedOf(s.sessionId) === 0
                        ? t('tasks.turnFailed')
                        : t('tasks.messageFailed', { n: failed })
                      : inflight > 0
                        ? t('tasks.messageInflight', { n: inflight })
                        : t('tasks.draftUnsent')
                  }
                >
                  <span
                    className={cn(
                      'inline-flex shrink-0 items-center gap-0.5 rounded border px-1 py-0.5 text-10 font-semibold leading-none',
                      failed > 0
                        ? 'border-red-400/40 bg-red-500/10 text-red-300'
                        : inflight > 0
                          ? 'border-amber-400/40 bg-amber-500/10 text-amber-300'
                          : 'border-blue-400/40 bg-blue-500/10 text-blue-300',
                    )}
                  >
                    <MessageSquareText className="h-3 w-3" />
                    {(failed > 0 ? failed : inflight) > 9 ? '9+' : failed > 0 ? failed : inflight || ''}
                  </span>
                </Tooltip>
              )}
              {/* 能力位由服务端派生（canOpenTerminal = harness 的 resume 槽有
                  openArgs），这里只渲染它——不自带 harness 白名单；路由侧仍做
                  同样的 501 校验。该会话的宿主进程活着（pidAlive）→ 终端图标
                  转绿：与项目卡同款「有终端在跑」信号。绿即「已开」，按钮一并
                  禁用——再点只会又 spawn 一个宿主进程抢同一会话。loading 的挂法
                  见 TasksPanel（一直挂到转绿），期间同样禁用。 */}
              {s.canOpenTerminal && (() => {
                const avail = webMode ? webTerminalAvailabilityOf(s) : null;
                const webReady = avail === 'live' || avail === 'resume';
                const disabled = webMode
                  ? !webReady || openTermState === 'loading'
                  : noTranscript || !!s.pidAlive || openTermState === 'loading';
                const tip = webMode
                  ? avail === 'busy'
                    ? t('tasks.webTerminalBusy')
                    : avail === 'gone'
                      ? t('tasks.webTerminalGone')
                      : t('tasks.openWebTerminal')
                  : t('tasks.openSessionTerminal');
                return (
                <Tooltip label={tip}>
                <button
                  type="button"
                  disabled={disabled}
                  onClick={(e) => {
                    e.stopPropagation();
                    onOpenTerminal(s.sessionId);
                  }}
                  className={cn(
                    ACTION_BTN,
                    // 已打开 / 开启中 / 转录已丢：不吃 hover 反馈（否则看着还能点）
                    disabled &&
                      'disabled:cursor-not-allowed hover:border-edge/[0.08] hover:bg-edge/[0.02] hover:text-neutral-500',
                  )}
                >
                  <FeedbackIcon
                    state={openTermState}
                    className="h-3 w-3"
                    icon={
                      <SquareTerminal
                        className={cn('h-3 w-3', (webMode ? avail === 'live' : s.pidAlive) && 'text-emerald-400')}
                      />
                    }
                  />
                </button>
                </Tooltip>
                );
              })()}
              {/* 关 pane / 退出会话：会话进程活着才出现（没得关就不占位）——
                  关掉 = 宿主随 pane 一起退出，会话行与它的对话照常保留，之后仍
                  可 --resume 接回。判活判不动的（codex / 新鲜会话 pidAlive=null）
                  一律不露，宁可少一个按钮也不给一条恒 409 的路。红色常显 +
                  二次确认（见 TasksPanel 的 closePaneTarget）：杀宿主的键。 */}
              {!!s.pidAlive && (
                <Tooltip label={t('tasks.closePaneTooltip')}>
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      onClosePane(s.sessionId);
                    }}
                    className={cn(ACTION_BTN, 'text-red-400 hover:border-red-500/30 hover:bg-red-500/10 hover:text-red-300')}
                  >
                    <FeedbackIcon
                      state={closePaneState}
                      className="h-3 w-3"
                      icon={<Power className="h-3 w-3" />}
                    />
                  </button>
                </Tooltip>
              )}
              {/* 阻塞问答入口：该会话被 AskUserQuestion / 计划 / 权限确认
                  挂起时才出现（无待答不占位）——amber + 问题数角标，点开
                  远程作答弹窗。 */}
              {questionOf?.(s.sessionId) && (
                <Tooltip label={t('tasks.answerActiveTooltip', { n: pendingCount })}>
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      onSetAnswerFor(s.sessionId);
                    }}
                    className={cn(
                      ACTION_BTN,
                      'relative',
                      'border-amber-400/40 bg-amber-500/10 text-amber-300 hover:border-amber-400/60 hover:text-amber-200',
                    )}
                  >
                    <HelpCircle className="h-3 w-3 text-amber-300" />
                    <span
                      aria-hidden
                      className="absolute -right-1 -top-1 flex h-3 min-w-3 items-center justify-center rounded-full bg-amber-500 px-0.5 text-8 font-semibold leading-none text-black"
                    >
                      {pendingCount}
                    </span>
                  </button>
                </Tooltip>
              )}
              {/* 对话入口不在这儿：点行本体就把它摆进右栏（`onSelect` 同一实现），
                  这枚按钮曾与行点击重复，已移除；只剩在途消息的角标（行首）。 */}
              {/* 会话提醒订阅：点开选触发类型 + 次数 → 订阅下一条命中的消息。
                  已有订阅 = 铃铛亮起（amber）+ 角标显示**剩余次数**（持久化显
                  ∞）——每 fire 一次刷新即减一，不是初始配置的次数；
                  次数用尽订阅消失、铃铛自然回空。 */}
              {cap?.watch && !starting && (
                <Tooltip
                  label={
                    hasUpdate
                      ? `${t('tasks.hasUpdate')} · ${
                          watch
                            ? t('tasks.watchActiveTooltip', {
                                n: watch.remaining === null ? '∞' : String(watch.remaining),
                              })
                            : t('tasks.watchTooltip')
                        }`
                      : watch
                        ? t('tasks.watchActiveTooltip', {
                            n: watch.remaining === null ? '∞' : String(watch.remaining),
                          })
                        : t('tasks.watchTooltip')
                  }
                >
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      setWatchPickerFor(s.sessionId);
                    }}
                    className={cn(
                      ACTION_BTN,
                      'relative',
                      hasUpdate &&
                        'border-cyan-400/40 bg-cyan-500/10 text-cyan-300 weave-question-breath weave-breath-cyan hover:border-cyan-400/60 hover:bg-cyan-500/20 hover:text-cyan-200',
                    )}
                  >
                  <FeedbackIcon
                    state={watchStateOf?.(s.sessionId) ?? 'idle'}
                    className="h-3 w-3"
                    icon={
                      watch ? (
                        <BellRing
                          className={cn('h-3 w-3', hasUpdate ? 'text-cyan-300' : 'text-amber-300')}
                        />
                      ) : (
                        <Bell className="h-3 w-3" />
                      )
                    }
                  />
                  {hasUpdate && unread > 0 ? (
                    <span
                      aria-hidden
                      className="absolute -right-1.5 -top-1 flex h-3 min-w-3 items-center justify-center rounded-full bg-cyan-500 px-0.5 text-8 font-semibold leading-none text-black"
                    >
                      {unread > 99 ? '99+' : unread}
                    </span>
                  ) : watch ? (
                    <span
                      aria-hidden
                      className="absolute -right-1.5 -top-1 flex h-3 min-w-3 items-center justify-center rounded-full bg-amber-500 px-0.5 text-8 font-semibold leading-none text-black"
                    >
                      {watch.remaining === null ? '∞' : watch.remaining}
                    </span>
                  ) : null}
                  </button>
                </Tooltip>
              )}
              {!starting && (
                <>
                  <Tooltip label={t('tasks.renameTip')}>
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        startRename(s);
                      }}
                      className={ACTION_BTN}
                    >
                      <Pencil className="h-3 w-3" />
                    </button>
                  </Tooltip>
                  <Tooltip label={copiedId === s.sessionId ? t('tasks.copied') : t('tasks.copySessionId')}>
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        copyId(s.sessionId);
                      }}
                      className={ACTION_BTN}
                    >
                      {copiedId === s.sessionId ? (
                        <Check className="h-3 w-3 text-emerald-400" />
                      ) : (
                        <Copy className="h-3 w-3" />
                      )}
                    </button>
                  </Tooltip>
                  <Tooltip label={t('tasks.deleteTooltip')}>
                    <button
                      type="button"
                      aria-label={t('tasks.deleteSession')}
                      onClick={(e) => {
                        e.stopPropagation();
                        onDelete(s.sessionId);
                      }}
                      className={cn(ACTION_BTN, 'hover:text-red-400')}
                    >
                      <FeedbackIcon
                        state={deleteStateOf?.(s.sessionId) ?? 'idle'}
                        className="h-3 w-3"
                        icon={<Trash2 className="h-3 w-3" />}
                      />
                    </button>
                  </Tooltip>
                </>
              )}
            </span>
            {/* 第 2 行：徽标组（basis-full 恒换行，状态 Badge 固定第 2 行） */}
            <div className="flex flex-wrap items-center gap-x-2 gap-y-1 basis-full">
              {s.pendingTitle && (
                <Tooltip label={t('tasks.renamePendingTip')}>
                  <Badge className="shrink-0 bg-amber-900/40 text-amber-300">
                    {t('tasks.pendingTitle')}
                  </Badge>
                </Tooltip>
              )}
              {/* 转录没了：会话行还在（采集出来的），但 `--resume` 接不回来——
                  说在行上，别让人点了才知道（悬停给「怎么补救」）。 */}
              {noTranscript && (
                <Tooltip label={t('tasks.transcriptMissingTip')}>
                  <Badge className="shrink-0 gap-1 bg-rose-900/40 text-rose-300">
                    <FileWarning className="h-3 w-3" />
                    {t('tasks.transcriptMissing')}
                  </Badge>
                </Tooltip>
              )}
              {s.harness && (
                <AgentBadge agent={s.harness} className="shrink-0 px-1 text-10" />
              )}
              <Badge className={cn('shrink-0', STATUS_BADGE[status])}>
                {t(STATUS_KEY[status])}
              </Badge>
              {/* 剩余存活倒计时：服务端 autoDeleteAt 派生（两档——无 prompt 的
                  新会话 1 小时、收到过 prompt 的 n 天），SessionSweeper 过期即清
                  ——按剩余量级走天/时/分三档，到点前给用户留个明白账。 */}
              {s.autoDeleteAt && (
                <Badge className="shrink-0 bg-neutral-800/80 text-neutral-400">
                  {remainingLabel(t, remainingMsOf(s, now))}
                </Badge>
              )}
            </div>
            {/* 第 3 行：事件数 + 最后更新时刻（头）与资源 CPU·MEM·IO（尾）一头一尾；挤了换行不溢出 */}
            <div className="flex flex-wrap basis-full items-center justify-between gap-x-2 gap-y-1">
              <span className="flex min-w-0 items-center gap-2">
                <span className="truncate text-10 text-neutral-500">
                  {t('tasks.events', { n: s.eventCount ?? 0 })}
                </span>
                {/* 最后更新时刻（lastSeenAt = 最后一条 hook 事件），口径同全局总览会话行 */}
                <span className="truncate text-10 text-neutral-500">
                  {lastSeenLabel(t, s.lastSeenAt, now)}
                </span>
              </span>
              <SessionResourceChip sessionId={s.sessionId} />
            </div>
          </>
        )}
        </div>
      </Tooltip>
    );
  };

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

/** 分享徽标小菜单：管理分享（开 ShareDialog）/ 取消全部（二次确认后清该会话
 *  所有分享）。**portal + fixed 贴锚**（锚 = 触发按钮矩形，右缘对齐、下侧偏移）
 *  ——徽标在 overflow/滚动容器里，文档流 absolute 会被裁、坐标不随根 zoom 校正
 *  （与 Tooltip 同一套两步定位：渲染后量实际尺寸，越界夹回视口）。点外面收起。 */
function ShareBadgeMenu({
  sessionId,
  shareCount,
  onManage,
  onCleared,
}: {
  sessionId: string;
  shareCount: number;
  onManage: () => void;
  onCleared: () => void;
}) {
  const t = useT();
  const { show } = useToast();
  const ref = useRef<HTMLDivElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  // 锚 = 触发它的按钮（菜单挂进按钮相邻位置，向前找兄弟拿不到就退回父行）
  const anchorRect = (): DOMRect | null => {
    const el = ref.current?.parentElement?.querySelector<HTMLElement>('[data-share-badge-anchor]');
    return el?.getBoundingClientRect() ?? null;
  };
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null);
  useLayoutEffect(() => {
    const rect = anchorRect();
    if (!rect) return;
    // 全程 CSS 域（量纲纪律见 lib/font-scale.ts）。
    const r = cssRect(rect);
    const w = 160;
    const h = 76; // 两行菜单的毛估；越界夹回已按视口算
    const left = Math.min(Math.max(r.right - w, 8), window.innerWidth - w - 8);
    const top = r.bottom + 6 + h <= window.innerHeight - 8 ? r.bottom + 6 : r.top - 6 - h;
    setPos({ left, top });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  // 点外面收起（弹确认框期间不收——ConfirmDialog 在 portal，会误判在外面）。
  // contains 必须连 **portal 菜单本体**一起判：它挂在 document.body，不在 ref
  // 的子树里——只查 ref 的话点菜单第一下就被当「点外面」收起，按钮永远点不到。
  useEffect(() => {
    if (confirming) return;
    const onDown = (e: MouseEvent): void => {
      const target = e.target as Node;
      const inMenu = menuRef.current?.contains(target) ?? false;
      const inAnchor = ref.current?.parentElement?.contains(target) ?? false;
      if (!inMenu && !inAnchor) onCleared();
    };
    window.addEventListener('mousedown', onDown);
    return () => window.removeEventListener('mousedown', onDown);
  }, [confirming, onCleared]);
  const revokeAll = async (): Promise<void> => {
    setBusy(true);
    try {
      const r = await api.revokeSessionShares(sessionId);
      show('success', t('share.clearedAll', { n: r.removed }));
      onCleared();
    } catch (e) {
      show('error', errorText(e));
    }
    setBusy(false);
  };
  return (
    <>
      <div ref={ref} />
      {createPortal(
          <div
            ref={menuRef}
            style={{ position: 'fixed', left: pos?.left ?? -9999, top: pos?.top ?? -9999, width: 160 }}
            className="z-30 overflow-hidden rounded-lg border border-edge/[0.1] bg-neutral-900 shadow-mac"
          >
            <button
              type="button"
              onClick={onManage}
              className="flex w-full items-center gap-1.5 px-2.5 py-1.5 text-left text-xs text-neutral-200 transition-colors hover:bg-edge/[0.06]"
            >
              <Share2 className="h-3 w-3 text-neutral-400" />
              {t('share.manage')}
            </button>
            <button
              type="button"
              disabled={busy || shareCount === 0}
              onClick={() => setConfirming(true)}
              className="flex w-full items-center gap-1.5 border-t border-edge/[0.06] px-2.5 py-1.5 text-left text-xs text-red-300 transition-colors hover:bg-red-500/10 disabled:cursor-not-allowed disabled:opacity-40"
            >
              <Trash2 className="h-3 w-3" />
              {t('share.revokeAll')}
            </button>
          </div>,
          document.body,
        )}
      {confirming && (
        <ConfirmDialog
          open
          title={t('share.revokeAllTitle')}
          message={t('share.revokeAllMessage', { n: shareCount })}
          confirmLabel={t('share.revokeAll')}
          onConfirm={() => void revokeAll()}
          onClose={() => setConfirming(false)}
        />
      )}
    </>
  );
}

/** 会话卡资源芯片：该会话 Agent 进程的 CPU / 内存 / 磁盘 IO 速率（同一份 metrics
 *  帧切出，60s 粒度；Web 终端实例才带进程口径——没采到不摆空壳）。 */
function SessionResourceChip({ sessionId }: { sessionId: string }) {
  const metrics = useMetrics();
  const agent = metrics?.agents.find((a) => a.harnessSessionId === sessionId);
  if (!agent || (agent.cpuPercent === undefined && agent.memRssBytes === undefined)) return null;
  const io = agent.diskBytesPerSec;
  const mem = agent.memRssBytes ?? 0;
  return (
    <span className="ml-auto inline-flex max-w-full min-w-0 items-center gap-2 rounded-full border border-edge/[0.06] bg-edge/[0.04] px-2 py-1 text-10 leading-none tabular-nums">
      <span className="inline-flex items-center gap-1 text-neutral-500">
        <Cpu className="h-3 w-3" aria-hidden="true" />
        {agent.cpuPercent === undefined ? '—' : `${agent.cpuPercent}%`}
      </span>
      {mem > 0 && (
        <span className="inline-flex items-center gap-1 text-emerald-400">
          <MemoryStick className="h-3 w-3" aria-hidden="true" />
          {mem < 1024 * 1024 ? `${(mem / 1024).toFixed(1)} KB` : mem < 1024 * 1024 * 1024 ? `${(mem / 1024 / 1024).toFixed(0)} MB` : `${(mem / 1024 / 1024 / 1024).toFixed(1)} GB`}
        </span>
      )}
      <span className="inline-flex items-center gap-1 text-violet-300">
        <HardDrive className="h-3 w-3" aria-hidden="true" />
        {io === undefined ? '—' : fmtIo(io)}
      </span>
    </span>
  );
}

function fmtIo(bytesPerSec: number): string {
  if (bytesPerSec < 1024) return `${bytesPerSec} B/s`;
  if (bytesPerSec < 1024 * 1024) return `${(bytesPerSec / 1024).toFixed(1)} KB/s`;
  return `${(bytesPerSec / 1024 / 1024).toFixed(1)} MB/s`;
}
