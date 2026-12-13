import { useCallback, useEffect, useMemo, useRef, useState, type MutableRefObject, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import {
  Bot,
  ChevronLeft,
  ChevronsDownUp,
  ChevronsUpDown,
  ChevronRight,
  Clock,
  FolderGit2,
  ListChecks,
  Mail,
  RefreshCw,
  Terminal,
  Workflow,
  type LucideIcon,
} from 'lucide-react';
import {
  api,
  type ActivityAgentRow,
  type ActivityBackgroundSessionRow,
  type ActivityCronRow,
  type ActivityMessageRow,
  type ActivityShellRow,
  type ActivityTaskRow,
  type ActivityTranscriptSeg,
  type ActivityWorkflowPhase,
  type ActivityWorkflowRow,
  type SessionActivity,
} from '@/lib/api';
import { useT } from '@/i18n/I18nProvider';
import { cn } from '@/lib/utils';
import { cssRect } from '@/lib/font-scale';
import { useMediaQuery } from '@/lib/use-media-query';
import { formatStamp } from '@/lib/hook-payload';
import { Tooltip } from '@/components/ui/tooltip';
import { CopyPathButton } from '@/components/ui/copy-button';
import { copyText } from '@/lib/clipboard';
import { Check, Copy } from 'lucide-react';
import { MarqueeText } from './conv-widgets';
import {
  groupMessageThreads,
  recentFirst,
  THREAD_AWAIT_MS,
  timeOf,
  type MessageThread,
} from './activity-strip';
import type { ActivityPhase } from './use-session-activity';

/**
 * 活动面板（Agent Activity Inspector）：七组 collapse 分组侧栏——子 agent / 任务 /
 * Shell / 定时任务 / 后台会话 / Workflow / 跨会话消息。桌面 = 对话区右侧同屏 flex 列，
 * 移动 = 近全屏 modal（两种宿主共用同一份 JSX，`variant` 分流）。
 * 状态语义（spec §5）：活动实体蓝脉动（running）/灰（finished/stopped）/琥珀（waiting）/
 * 红（failed）；任务独立三态（完成绿/进行中蓝/待办灰）——不要混用。
 */

type Detail =
  | { kind: 'agent'; agent: ActivityAgentRow }
  | { kind: 'shell'; shell: ActivityShellRow }
  | { kind: 'workflow'; workflow: ActivityWorkflowRow };

/** 组 key（固定顺序见 spec §3.2；messages 排最后——流水类）。 */
type GroupKey = 'agents' | 'tasks' | 'shells' | 'crons' | 'backgroundSessions' | 'workflows' | 'messages';

/**
 * 活动实体的统一五态（spec §5.1；由各类行数据映射）：
 * running 蓝（脉动）/ finished·stopped 灰 / waiting 琥珀 / failed 红。
 */
type ActivityDot = 'running' | 'done' | 'failed' | 'waiting';

const DOT_CLASS: Record<ActivityDot, string> = {
  running: 'bg-blue-400 activity-dot-run',
  done: 'bg-neutral-600',
  failed: 'bg-red-400',
  waiting: 'bg-amber-400',
};

/** 活动状态点（脉动光环在 index.css：低频 1.8s 一轮；状态转灰走 transition）。 */
function ActivityDotView({ state }: { state: ActivityDot }) {
  return (
    <span
      className={cn(
        'h-1.5 w-1.5 shrink-0 rounded-full transition-colors duration-500',
        DOT_CLASS[state],
      )}
    />
  );
}

/** 任务行三态点（独立语义：完成绿/进行中蓝/待办灰——完成≠活动结束，spec §5.2）。 */
function TaskDotView({ status }: { status: string }) {
  return (
    <span
      className={cn(
        'h-1.5 w-1.5 shrink-0 rounded-full',
        status === 'completed' ? 'bg-green-500' : status === 'in_progress' ? 'bg-blue-400 activity-dot-run' : 'bg-neutral-600',
      )}
    />
  );
}

/** 对端身份色：名字哈希成稳定色相——同一对端在发送/接收/失败/历史四个模块里
 *  恒挂同色小点，跨模块一眼串起同一条对话线（宿主 SendMessage 没有回信关联
 *  id，不猜因果，只认身份）。 */
function peerHueOf(peer: string): number {
  let h = 0;
  for (let i = 0; i < peer.length; i++) h = (h * 31 + peer.charCodeAt(i)) % 360;
  return h;
}

function PeerDot({ peer }: { peer: string }) {
  return (
    <span
      aria-hidden
      className="inline-block h-1.5 w-1.5 shrink-0 rounded-full"
      style={{ backgroundColor: `hsl(${peerHueOf(peer)} 55% 60%)` }}
    />
  );
}

/** 组头右侧徽标：运行中>0 时「运行 n / 总 m」（运行数蓝），否则灰「总 m」；0 不隐藏。 */
function CountBadge({ running, total }: { running: number; total: number }) {
  return (
    <span className="shrink-0 font-mono text-10 tabular-nums text-neutral-600">
      {running > 0 ? (
        <>
          <span className="text-blue-400">{running}</span>/{total}
        </>
      ) : (
        total
      )}
    </span>
  );
}

/** 轻量状态标签（bg 会话五态文字 / workflow 进度 / durable 标记共用）。 */
function StateTag({ text, tone = 'default' }: { text: string; tone?: 'default' | 'amber' | 'red' | 'purple' }) {
  return (
    <span
      className={cn(
        'shrink-0 rounded border px-1 py-px text-9 leading-tight',
        tone === 'default' && 'border-blue-500/30 text-blue-300',
        tone === 'amber' && 'border-amber-500/30 text-amber-300',
        tone === 'red' && 'border-red-500/30 text-red-300',
        tone === 'purple' && 'border-purple-500/30 text-purple-300',
      )}
    >
      {text}
    </span>
  );
}

/** 消息正文弹层（hover/focus 查看完整正文；与 Tooltip 同定位法——portal+fixed+
 *  渲染后量尺寸夹回视口，量纲纪律 cssRect。与 Tooltip 三点不同：pointer-events
 *  开着（弹层内可滚动/可选中/可点复制）；超长内容 max-h+overflow-y-auto 滚动看；
 *  带复制钮。触屏没有 hover ⇒ coarse 指针改点击切换、点外部关闭（窄屏放下方）。 */
const POP_W = 340;
const POP_GAP = 8;
const POP_MARGIN = 8;

function MessageBodyPopup({ body, children }: { body: string; children: ReactNode }) {
  const ref = useRef<HTMLSpanElement>(null);
  const boxRef = useRef<HTMLDivElement>(null);
  /** 弹层渲染后才量尺寸：锚点矩形先存 ref，量完算最终位置落 state。 */
  const anchorRef = useRef<{ left: number; top: number; right: number; bottom: number } | null>(null);
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null);
  /** 收起走 150ms 延迟：触发行 → 弹层隔着 GAP，直接收会在路上断掉——
   *  进弹层（或回到触发行）即取消，真离开才落定。 */
  const hideTimer = useRef<number | null>(null);
  // 触屏没有 hover（tap 合成的 mouseenter 不跟 mouseleave）：coarse 指针走点击。
  const coarse = useMediaQuery('(pointer: coarse)');

  useEffect(
    () => () => {
      if (hideTimer.current) window.clearTimeout(hideTimer.current);
    },
    [],
  );

  const cancelHide = (): void => {
    if (hideTimer.current) {
      window.clearTimeout(hideTimer.current);
      hideTimer.current = null;
    }
  };

  const show = (): void => {
    cancelHide();
    const r = ref.current?.getBoundingClientRect();
    if (!r) return;
    anchorRef.current = cssRect(r);
    setPos(null);
    setOpen(true);
  };
  const hide = (): void => {
    cancelHide();
    hideTimer.current = window.setTimeout(() => setOpen(false), 150);
  };
  const toggle = (): void => {
    if (open) {
      cancelHide();
      setOpen(false);
    } else show();
  };

  // 弹层渲染后量实际尺寸定最终位置（pos 落 state，重渲不打回屏外）：
  // 窄屏（手机）放锚点下方、垂直翻侧夹取；宽屏先右后左翻侧、仍放不下贴右缘。
  // 全程 CSS 域量纲。
  useEffect(() => {
    if (!open || pos || !anchorRef.current) return;
    const el = boxRef.current;
    if (!el) return;
    const a = anchorRef.current;
    const { width, height } = cssRect(el.getBoundingClientRect());
    const W = Math.min(width, window.innerWidth - 2 * POP_MARGIN);
    const H = Math.min(height, window.innerHeight - 2 * POP_MARGIN);
    if (window.innerWidth < 480) {
      const left = Math.min(Math.max(a.left, POP_MARGIN), window.innerWidth - POP_MARGIN - W);
      let top = a.bottom + POP_GAP;
      if (top + H > window.innerHeight - POP_MARGIN) top = a.top - POP_GAP - H;
      setPos({ left, top: Math.max(top, POP_MARGIN) });
      return;
    }
    let left = a.right + POP_GAP;
    if (left + W > window.innerWidth - POP_MARGIN) left = a.left - POP_GAP - W;
    if (left < POP_MARGIN) left = window.innerWidth - POP_MARGIN - W;
    const top = Math.min(Math.max(a.top, POP_MARGIN), window.innerHeight - POP_MARGIN - H);
    setPos({ left, top });
  }, [open, pos]);

  // 滚动/缩放后 fixed 坐标就错了：立即收（不等延迟——坐标已失真）；
  // 弹层内部滚动不算（那是看长正文，滚动容器自身在弹层里）。
  useEffect(() => {
    if (!open) return;
    const onHide = (e: Event): void => {
      if (e.type === 'scroll' && boxRef.current?.contains(e.target as Node)) return;
      cancelHide();
      setOpen(false);
    };
    window.addEventListener('scroll', onHide, true);
    window.addEventListener('resize', onHide);
    return () => {
      window.removeEventListener('scroll', onHide, true);
      window.removeEventListener('resize', onHide);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  // 触屏点外部关闭（弹层与触发行内不算）。
  useEffect(() => {
    if (!open || !coarse) return;
    const onDown = (e: PointerEvent): void => {
      const t = e.target as Node | null;
      if (t && (ref.current?.contains(t) || boxRef.current?.contains(t))) return;
      cancelHide();
      setOpen(false);
    };
    document.addEventListener('pointerdown', onDown, true);
    return () => document.removeEventListener('pointerdown', onDown, true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, coarse]);

  return (
    <>
      <span
        ref={ref}
        onMouseEnter={coarse ? undefined : show}
        onFocus={coarse ? undefined : show}
        onMouseLeave={coarse ? undefined : hide}
        onBlur={coarse ? undefined : hide}
        onClick={coarse ? toggle : undefined}
        className={cn('inline-flex min-w-0', coarse && 'cursor-pointer')}
      >
        {children}
      </span>
      {open &&
        createPortal(
          <div
            ref={boxRef}
            style={{
              position: 'fixed',
              left: pos?.left ?? -9999,
              top: pos?.top ?? -9999,
              width: POP_W,
              maxWidth: `calc(100vw - ${2 * POP_MARGIN}px)`,
            }}
            className="z-[90] rounded-lg border border-edge/[0.12] bg-neutral-900 shadow-mac"
            onMouseEnter={coarse ? undefined : cancelHide}
            onMouseLeave={coarse ? undefined : hide}
          >
            <div className="flex items-center justify-end border-b border-edge/[0.08] px-1.5 py-1">
              <CopyPathButton path={body} label="tasks.activityCopy" />
            </div>
            <div className="max-h-56 overflow-y-auto whitespace-pre-wrap break-words px-2 py-1.5 text-11 leading-relaxed text-neutral-300">
              {body}
            </div>
          </div>,
          document.body,
        )}
    </>
  );
}

/** 入场动画的已见行 id 集（首拍灌满不播；已见集只增不减防 SSE 全量替换重播）。 */
function useArrivalTracker(rows: string[], enabled: boolean): Set<string> {
  const seenRef = useRef<Set<string> | null>(null);
  const [fresh, setFresh] = useState<Set<string>>(() => new Set());
  useEffect(() => {
    if (!enabled) return;
    const seen = seenRef.current;
    if (!seen) {
      seenRef.current = new Set(rows);
      setFresh(new Set());
      return;
    }
    const added = rows.filter((k) => !seen.has(k));
    if (added.length === 0) return;
    for (const k of added) seen.add(k);
    setFresh(new Set(added));
  }, [rows, enabled]);
  return fresh;
}

export interface ActivityPanelProps {
  sessionId: string;
  activity: SessionActivity | null;
  phase: ActivityPhase;
  /** 桌面同屏列 / 移动近全屏 modal（互斥渲染，JSX 共用）。 */
  variant: 'desktop' | 'mobile';
  onClose: () => void;
  /**
   * 移动端返回层级登记（spec §2.3）：详情态面板把「退回列表」函数填进 ref（返回 true =
   * 本层消费了返回）；列表态清空 ref → 宿主返回键走关面板。
   */
  mobileBackRef?: MutableRefObject<(() => boolean) | null>;
}

export function ActivityPanel({ sessionId, activity, phase, onClose, mobileBackRef }: ActivityPanelProps) {
  const t = useT();
  const [detail, setDetail] = useState<Detail | null>(null);
  const [openGroups, setOpenGroups] = useState<Record<GroupKey, boolean>>({
    agents: true,
    tasks: true,
    shells: true,
    crons: true,
    backgroundSessions: true,
    workflows: true,
    messages: true,
  });
  /** 列表滚动位置（下钻返回保留——spec §7.1）。 */
  const listScrollRef = useRef<HTMLDivElement | null>(null);
  /** 「已停止」组内收纳（默认折叠）。 */
  const [showStopped, setShowStopped] = useState({ agents: false, shells: false, backgroundSessions: false });
  const offsetRef = useRef<number | undefined>(undefined);
  const [agentSegs, setAgentSegs] = useState<ActivityTranscriptSeg[]>([]);
  const [agentLoading, setAgentLoading] = useState(false);
  const [agentDone, setAgentDone] = useState(false);
  const [shellText, setShellText] = useState<{ text: string; truncated: boolean } | null>(null);
  /** 复制成功的一闪（✓ 驻留 1.2s）：shell 命令与 agent 正文两个详情共用。 */
  const [copied, setCopied] = useState(false);
  const copyTimer = useRef<number | null>(null);
  const copyDetail = (text: string): void => {
    void copyText(text).then((ok) => {
      if (!ok) return;
      setCopied(true);
      if (copyTimer.current) window.clearTimeout(copyTimer.current);
      copyTimer.current = window.setTimeout(() => setCopied(false), 1200);
    });
  };
  useEffect(
    () => () => {
      if (copyTimer.current) window.clearTimeout(copyTimer.current);
    },
    [],
  );
  /** workflow 下钻的选中阶段（左栏 tab；切 workflow 行时回 0）。 */
  const [wfPhase, setWfPhase] = useState(0);
  /** 首次渲染非详情列表前记住滚动高度（unmount 不丢——ref 存值）。 */
  const savedListScroll = useRef(0);

  const agents = activity?.agents ?? [];
  const shells = activity?.shells ?? [];
  const taskRows = activity?.tasks ?? [];
  const crons = activity?.crons ?? [];
  const bgSessions = activity?.backgroundSessions ?? [];
  const workflows = activity?.workflows ?? [];
  const messages = activity?.messages ?? [];
  /** 本 harness 声明支持的活动类：未声明的组不渲染（无对应概念，不摆空组）。
   *  kinds 缺席（旧 daemon）= 全组照旧（向后兼容）。 */
  const declared = new Set(activity?.kinds ?? ['agents', 'tasks', 'shells', 'crons', 'backgroundSessions', 'workflows', 'messages']);

  const running = {
    agents: agents.filter((a) => a.status === 'running').length,
    tasks: taskRows.filter((r) => r.status === 'in_progress').length,
    shells: shells.filter((s) => s.status === 'running').length,
    bgs: bgSessions.filter((s) => s.state === 'working' || s.state === 'idle').length,
    workflows: workflows.filter((w) => w.status === 'running').length,
  };

  // 消息新行 diff（发出/收到方向动画）。
  const freshMessages = useArrivalTracker(
    messages.map((m, i) => `${m.at}:${m.direction}:${m.peer}:${i}`),
    messages.length > 0,
  );
  /** 轮次驻留/待回应的时钟（30s 一拍——到期判定不需要秒级）。 */
  const [nowTick, setNowTick] = useState(() => Date.now());
  useEffect(() => {
    if (messages.length === 0) return;
    const id = window.setInterval(() => setNowTick(Date.now()), 30_000);
    return () => window.clearInterval(id);
  }, [messages.length]);

  const openAgent = (agent: ActivityAgentRow): void => {
    offsetRef.current = undefined;
    setAgentSegs([]);
    setAgentDone(false);
    setDetail({ kind: 'agent', agent });
    setAgentLoading(true);
    api
      .agentTranscript(sessionId, agent.agentId)
      .then((r) => {
        setAgentSegs(r.segs);
        offsetRef.current = r.nextOffset ?? undefined;
        setAgentDone(r.nextOffset === null);
      })
      .catch(() => setAgentDone(true))
      .finally(() => setAgentLoading(false));
  };

  const moreAgent = (): void => {
    if (detail?.kind !== 'agent' || offsetRef.current === undefined) return;
    setAgentLoading(true);
    api
      .agentTranscript(sessionId, detail.agent.agentId, offsetRef.current)
      .then((r) => {
        setAgentSegs((prev) => [...prev, ...r.segs]);
        offsetRef.current = r.nextOffset ?? undefined;
        setAgentDone(r.nextOffset === null);
      })
      .catch(() => setAgentDone(true))
      .finally(() => setAgentLoading(false));
  };

  const openShell = (shell: ActivityShellRow): void => {
    setDetail({ kind: 'shell', shell });
    setShellText(null);
    api.shellOutput(sessionId, shell.taskId).then(setShellText).catch(() => setShellText(null));
  };

  const refreshShell = (): void => {
    if (detail?.kind !== 'shell') return;
    api.shellOutput(sessionId, detail.shell.taskId).then(setShellText).catch(() => setShellText(null));
  };

  // 下钻时记列表滚动、返回时还原（spec §7.1「返回列表后保留折叠状态与滚动位置」）。
  const enterDetail = (): void => {
    savedListScroll.current = listScrollRef.current?.scrollTop ?? 0;
  };
  const backToList = useCallback(() => {
    setDetail(null);
  }, []);
  // 移动端返回层级登记：详情态 = 返回回列表；列表态 = ref 置空（宿主关面板）。
  useEffect(() => {
    if (!mobileBackRef) return;
    mobileBackRef.current = detail ? () => (setDetail(null), true) : null;
    return () => {
      if (mobileBackRef.current) mobileBackRef.current = null;
    };
  }, [detail, mobileBackRef]);
  useEffect(() => {
    if (!detail && listScrollRef.current && savedListScroll.current > 0) {
      listScrollRef.current.scrollTop = savedListScroll.current;
      savedListScroll.current = 0;
    }
  }, [detail]);

  const agentRow = (a: ActivityAgentRow) => (
    <button
      key={a.agentId}
      type="button"
      onClick={() => {
        enterDetail();
        openAgent(a);
      }}
      className="flex w-full items-center gap-2 rounded px-1.5 py-1.5 text-left text-11 hover:bg-edge/[0.06]"
    >
      <ActivityDotView state={a.status === 'running' ? 'running' : 'done'} />
      <span className="shrink-0 text-neutral-500">{a.agentType ?? 'agent'}</span>
      <MarqueeText text={a.description ?? a.agentId} className="min-w-0 flex-1 text-neutral-300" />
      {stampOf(a) && <span className="shrink-0 font-mono text-10 tabular-nums text-neutral-600">{stampOf(a)}</span>}
    </button>
  );

  const shellRow = (s: ActivityShellRow) => (
    <button
      key={s.taskId}
      type="button"
      onClick={() => {
        enterDetail();
        openShell(s);
      }}
      className="flex w-full items-center gap-2 rounded px-1.5 py-1.5 text-left text-11 hover:bg-edge/[0.06]"
    >
      <ActivityDotView state={s.status === 'running' ? 'running' : 'done'} />
      <Terminal className="h-3 w-3 shrink-0 text-purple-400/80" />
      <MarqueeText text={s.command ?? s.description ?? s.taskId} className="min-w-0 flex-1 font-mono text-neutral-300" />
      {stampOf(s) && <span className="shrink-0 font-mono text-10 tabular-nums text-neutral-600">{stampOf(s)}</span>}
    </button>
  );

  /** bg 会话五态 → 统一状态点（failed 红 / working·idle 算活跃 / 其余灰）。 */
  const bgDot = (s: ActivityBackgroundSessionRow): ActivityDot =>
    s.state === 'failed' ? 'failed' : s.state === 'working' ? 'running' : s.state === 'idle' ? 'waiting' : 'done';

  const bgSessionRow = (s: ActivityBackgroundSessionRow) => (
    <div key={s.jobId} className="flex w-full items-center gap-2 rounded px-1.5 py-1.5 text-left text-11">
      <ActivityDotView state={bgDot(s)} />
      <FolderGit2 className="h-3 w-3 shrink-0 text-neutral-500" />
      <MarqueeText text={s.name ?? s.detail ?? s.jobId} className="min-w-0 flex-1 text-neutral-300" />
      <StateTag
        text={s.state}
        tone={s.state === 'failed' ? 'red' : s.state === 'working' ? 'default' : 'default'}
      />
    </div>
  );

  const workflowRow = (w: ActivityWorkflowRow) => {
    const clickable = (w.phases?.length ?? 0) > 0;
    return (
      <button
        key={w.runId}
        type="button"
        onClick={
          clickable
            ? () => {
                enterDetail();
                setWfPhase(0);
                setDetail({ kind: 'workflow', workflow: w });
              }
            : undefined
        }
        className={cn('flex w-full items-center gap-2 rounded px-1.5 py-1.5 text-left text-11', clickable && 'hover:bg-edge/[0.06]')}
      >
        <ActivityDotView state={w.status === 'running' ? 'running' : w.status === 'failed' ? 'failed' : 'done'} />
        <Workflow className="h-3 w-3 shrink-0 text-neutral-500" />
        <MarqueeText text={w.name ?? w.description ?? w.runId} className="min-w-0 flex-1 text-neutral-300" />
        <span className="shrink-0 text-10 text-neutral-500">{w.status}</span>
      </button>
    );
  };

  const cronRow = (c: ActivityCronRow) => (
    <Tooltip key={`${c.source}:${c.id}`} label={c.prompt} className="block px-1.5 py-1">
      <div className="flex w-full items-center gap-2 text-11">
        <ActivityDotView state="waiting" />
        <span className="shrink-0 font-mono text-neutral-400">{c.schedule}</span>
        <MarqueeText text={c.prompt} className="min-w-0 flex-1 text-neutral-300" />
        {c.source === 'durable' && <StateTag text="durable" tone="purple" />}
      </div>
    </Tooltip>
  );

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

  /** 跨会话消息按轮次分组（发送+回应 / 接收+回复 各算一轮）；三分模块（用户裁决
   *  2026-12-04）：发送（等回信）/ 接收（待回信）/ 失败，各桶内新→旧；已闭环
   *  （replied）且过驻留窗的及时收进「历史」折叠段（懒加载）。 */
  const messageThreads = useMemo(
    () => groupMessageThreads(messages, nowTick),
    [messages, nowTick],
  );
  const sentThreads: typeof messageThreads = [];
  const receivedThreads: typeof messageThreads = [];
  const failedThreads: typeof messageThreads = [];
  const historyThreads: typeof messageThreads = [];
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
  /** 「历史」折叠段（默认收起；懒加载——折叠态不渲染行）。 */
  const [msgHistoryOpen, setMsgHistoryOpen] = useState(false);
  /** 三分模块折叠条（发送/接收/失败）：默认展开——有新消息的桶一眼可见。 */
  const [openMsgSections, setOpenMsgSections] = useState<Record<'msgOut' | 'msgIn' | 'msgFail', boolean>>({
    msgOut: true,
    msgIn: true,
    msgFail: true,
  });
  /** 展开的轮次（key = idx:startedAt:peer——默认收起，点开看往返明细）。 */
  const [openThreads, setOpenThreads] = useState<Set<string>>(new Set());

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

  /** 全部展开/折叠双按钮（父折叠条右侧一对）：展开钮执行全展开、折叠钮执行全
   *  折叠，两钮恒可用；stopPropagation 防触发本条自身的开合。 */
  const bulkToggle = (applyExpand: () => void, applyCollapse: () => void) => (
    <span className="flex shrink-0 items-center">
      <button
        type="button"
        aria-label={t('tasks.activityExpandAll')}
        onClick={(e) => {
          e.stopPropagation();
          applyExpand();
        }}
        className="rounded p-0.5 text-neutral-600 transition-colors hover:bg-edge/[0.08] hover:text-neutral-200"
      >
        <ChevronsUpDown className="h-3 w-3" />
      </button>
      <button
        type="button"
        aria-label={t('tasks.activityCollapseAll')}
        onClick={(e) => {
          e.stopPropagation();
          applyCollapse();
        }}
        className="rounded p-0.5 text-neutral-600 transition-colors hover:bg-edge/[0.08] hover:text-neutral-200"
      >
        <ChevronsDownUp className="h-3 w-3" />
      </button>
    </span>
  );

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
    const open = openMsgSections[key];
    const msgN = threads.reduce((n, th) => n + th.rows.length, 0);
    return (
      <div>
        <div
          role="button"
          tabIndex={0}
          onClick={() => setOpenMsgSections((v) => ({ ...v, [key]: !v[key] }))}
          onKeyDown={(e) => {
            if (e.key === 'Enter' || e.key === ' ') {
              e.preventDefault();
              setOpenMsgSections((v) => ({ ...v, [key]: !v[key] }));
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
          {open && bulkToggle(
            () =>
              setOpenThreads((v) => {
                const next = new Set(v);
                for (let i = 0; i < threads.length; i++) {
                  const th = threads[i]!;
                  next.add(`${baseIdx + i}:${th.startedAt}:${th.peer}`);
                }
                return next;
              }),
            () =>
              setOpenThreads((v) => {
                const next = new Set(v);
                for (let i = 0; i < threads.length; i++) {
                  const th = threads[i]!;
                  next.delete(`${baseIdx + i}:${th.startedAt}:${th.peer}`);
                }
                return next;
              }),
          )}
        </div>
        {open && threads.map((th, i) => threadRow(th, baseIdx + i))}
      </div>
    );
  };

  /** 消息组内容：发送 / 接收 / 失败 三条折叠条（各桶内新→旧），「历史」收纳条
   *  在后（懒加载——折叠态不渲染行）。 */
  const messageThreadsList = (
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
          onClick={() => setMsgHistoryOpen((v) => !v)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' || e.key === ' ') {
              e.preventDefault();
              setMsgHistoryOpen((v) => !v);
            }
          }}
          className="ml-[22px] mt-0.5 flex w-[calc(100%-22px)] cursor-pointer select-none items-center gap-1 rounded px-1.5 py-1 text-left text-10 text-neutral-500 hover:bg-edge/[0.04] hover:text-neutral-300"
        >
          <ChevronRight
            className={cn('h-3 w-3 shrink-0 transition-transform duration-150', msgHistoryOpen && 'rotate-90')}
          />
          <span className="min-w-0 flex-1 truncate">{t('tasks.activityMsgHistory')}</span>
          <span className="shrink-0 font-mono tabular-nums">{historyThreads.length}</span>
          {msgHistoryOpen && bulkToggle(
            () => {
              setMsgHistoryOpen(true);
              setOpenThreads((v) => {
                const next = new Set(v);
                for (let i = 0; i < historyThreads.length; i++) {
                  const th = historyThreads[i]!;
                  next.add(`${i}:${th.startedAt}:${th.peer}`);
                }
                return next;
              });
            },
            () => {
              setMsgHistoryOpen(false);
              setOpenThreads((v) => {
                const next = new Set(v);
                for (let i = 0; i < historyThreads.length; i++) {
                  const th = historyThreads[i]!;
                  next.delete(`${i}:${th.startedAt}:${th.peer}`);
                }
                return next;
              });
            },
          )}
        </div>
      )}
      {msgHistoryOpen &&
        historyThreads.map((th, i) => threadRow(th, i))}
    </>
  );

  const taskRow = (row: ActivityTaskRow) => (
    <Tooltip key={row.id} label={row.subject} className="block px-1.5 py-1.5">
      <div className="flex items-center gap-2 text-11">
        <TaskDotView status={row.status} />
        <MarqueeText text={row.activeForm ?? row.subject} className="min-w-0 flex-1 text-neutral-300" />
        {row.status === 'in_progress' && <StateTag text={t('tasks.activityInProgress')} tone="amber" />}
      </div>
    </Tooltip>
  );

  /** 组头：折叠箭头 + 图标座 + 名称 + 计数徽标。高度 ~32px；sticky——长列表滚动
   *  时组名恒可见（市场侧栏标准做法）。extra = 组头右侧追加槽（如消息组的
   *  全部展开/折叠）。宿主用 div[role=button]——HTML 不许 button 嵌 button，
   *  extra 里的批量展开/折叠是真按钮。 */
  const groupHeader = (key: GroupKey, icon: LucideIcon, label: string, runningN: number, total: number, extra?: ReactNode) => {
    const open = openGroups[key];
    const Icon = icon;
    return (
      <div
        role="button"
        tabIndex={0}
        onClick={() => setOpenGroups((v) => ({ ...v, [key]: !v[key] }))}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            setOpenGroups((v) => ({ ...v, [key]: !v[key] }));
          }
        }}
        className="sticky top-0 z-[1] flex h-8 w-full cursor-pointer select-none items-center gap-2 rounded bg-neutral-900/95 px-1.5 text-left text-11 font-semibold text-neutral-300 backdrop-blur-sm transition-colors hover:bg-edge/[0.04]"
      >
        <ChevronRight
          className={cn('h-3 w-3 shrink-0 text-neutral-600 transition-transform duration-150', open && 'rotate-90')}
        />
        <span className="grid h-[18px] w-[18px] shrink-0 place-items-center rounded bg-edge/[0.08] text-neutral-400">
          <Icon className="h-2.5 w-2.5" />
        </span>
        <span className="min-w-0 flex-1 truncate">{label}</span>
        <CountBadge running={runningN} total={total} />
        {open && extra}
      </div>
    );
  };

  const emptyHint = (text: string) => <p className="px-1.5 pb-1.5 pl-[34px] text-10 text-neutral-600">{text}</p>;

  /** 已停止收纳条（组内二级折叠；bg 停态 = done/failed/stopped——idle 算活跃）。 */
  const stoppedToggle = (key: 'agents' | 'shells' | 'backgroundSessions', n: number) => (
    <button
      type="button"
      onClick={() => setShowStopped((v) => ({ ...v, [key]: !v[key] }))}
      className="flex w-full items-center gap-1 rounded px-1.5 py-1 pl-[34px] text-left text-10 text-neutral-500 hover:bg-edge/[0.04] hover:text-neutral-300"
    >
      <ChevronRight className={cn('h-3 w-3 shrink-0 transition-transform duration-150', showStopped[key] && 'rotate-90')} />
      <span className="min-w-0 flex-1 truncate">{t('tasks.activityStopped')}</span>
      <span className="shrink-0 font-mono tabular-nums">{n}</span>
    </button>
  );

  const runningBgs = bgSessions.filter((s) => s.state === 'working' || s.state === 'idle');
  const stoppedBgs = recentFirst(bgSessions.filter((s) => s.state !== 'working' && s.state !== 'idle'));

  /** 七组列表（恒渲染，空组给占位——spec §3.2/§6）。 */
  const list = (
    <div ref={listScrollRef} className="min-h-0 flex-1 overflow-y-auto px-1.5 py-1">
      {phase === 'loading' && (
        <div className="space-y-2 p-1.5">
          {[0, 1, 2, 3].map((i) => (
            <div key={i} className="h-5 animate-pulse rounded bg-edge/[0.06]" style={{ width: `${88 - i * 9}%` }} />
          ))}
        </div>
      )}
      {phase === 'unsupported' && (
        <p className="p-2 text-11 leading-relaxed text-neutral-500">{t('tasks.activityUnsupported')}</p>
      )}
      {phase === 'ready' && (
        <>
          {declared.has('agents') && (
            <section className="pb-1.5">
              {groupHeader(
                'agents',
                Bot,
                t('tasks.activityAgents'),
                running.agents,
                agents.length,
                bulkToggle(
                  () => setShowStopped((v) => ({ ...v, agents: true })),
                  () => setShowStopped((v) => ({ ...v, agents: false })),
                ),
              )}
              {openGroups.agents && (
                <div>
                  {recentFirst(agents.filter((a) => a.status === 'running')).map(agentRow)}
                  {(() => {
                    const stopped = recentFirst(agents.filter((a) => a.status !== 'running'));
                    return stopped.length > 0 ? (
                      <>
                        {stoppedToggle('agents', stopped.length)}
                        {showStopped.agents && stopped.map(agentRow)}
                      </>
                    ) : null;
                  })()}
                  {agents.length === 0 && emptyHint(t('tasks.activityAgentsEmpty'))}
                </div>
              )}
            </section>
          )}
          {declared.has('tasks') && (
            <section className="pb-1.5">
              {groupHeader('tasks', ListChecks, t('tasks.activityTasks'), running.tasks, taskRows.length)}
              {openGroups.tasks && (
                <div>
                  {taskRows.map(taskRow)}
                  {taskRows.length === 0 && emptyHint(t('tasks.activityTasksEmpty'))}
                </div>
              )}
            </section>
          )}
          {declared.has('shells') && (
            <section className="pb-1.5">
              {groupHeader(
                'shells',
                Terminal,
                t('tasks.activityShells'),
                running.shells,
                shells.length,
                bulkToggle(
                  () => setShowStopped((v) => ({ ...v, shells: true })),
                  () => setShowStopped((v) => ({ ...v, shells: false })),
                ),
              )}
              {openGroups.shells && (
                <div>
                  {recentFirst(shells.filter((s) => s.status === 'running')).map(shellRow)}
                  {(() => {
                    const stopped = recentFirst(shells.filter((s) => s.status !== 'running'));
                    return stopped.length > 0 ? (
                      <>
                        {stoppedToggle('shells', stopped.length)}
                        {showStopped.shells && stopped.map(shellRow)}
                      </>
                    ) : null;
                  })()}
                  {shells.length === 0 && emptyHint(t('tasks.activityShellsEmpty'))}
                </div>
              )}
            </section>
          )}
          {declared.has('crons') && (
            <section className="pb-1.5">
              {groupHeader('crons', Clock, t('tasks.activityCrons'), 0, crons.length)}
              {openGroups.crons && (
                <div>
                  {crons.map(cronRow)}
                  {crons.length === 0 && emptyHint(t('tasks.activityCronsEmpty'))}
                </div>
              )}
            </section>
          )}
          {declared.has('backgroundSessions') && (
            <section className="pb-1.5">
              {groupHeader(
                'backgroundSessions',
                FolderGit2,
                t('tasks.activityBgSessions'),
                running.bgs,
                bgSessions.length,
                bulkToggle(
                  () => setShowStopped((v) => ({ ...v, backgroundSessions: true })),
                  () => setShowStopped((v) => ({ ...v, backgroundSessions: false })),
                ),
              )}
              {openGroups.backgroundSessions && (
                <div>
                  {recentFirst(runningBgs).map(bgSessionRow)}
                  {stoppedBgs.length > 0 && (
                    <>
                      {stoppedToggle('backgroundSessions', stoppedBgs.length)}
                      {showStopped.backgroundSessions && stoppedBgs.map(bgSessionRow)}
                    </>
                  )}
                  {bgSessions.length === 0 && emptyHint(t('tasks.activityBgsEmpty'))}
                </div>
              )}
            </section>
          )}
          {declared.has('workflows') && (
            <section className="pb-1.5">
              {groupHeader('workflows', Workflow, t('tasks.activityWorkflows'), running.workflows, workflows.length)}
              {openGroups.workflows && (
                <div>
                  {workflows.map(workflowRow)}
                  {workflows.length === 0 && emptyHint(t('tasks.activityWorkflowsEmpty'))}
                </div>
              )}
            </section>
          )}
          {declared.has('messages') && (
            <section className="pb-1">
              {groupHeader(
                'messages',
                Mail,
                t('tasks.activityMessages'),
                0,
                messages.length,
                bulkToggle(
                  () => {
                    setOpenMsgSections({ msgOut: true, msgIn: true, msgFail: true });
                    setMsgHistoryOpen(true);
                    setOpenThreads(new Set(messageThreads.map((th, i) => `${i}:${th.startedAt}:${th.peer}`)));
                  },
                  () => {
                    setOpenMsgSections({ msgOut: false, msgIn: false, msgFail: false });
                    setMsgHistoryOpen(false);
                    setOpenThreads(new Set());
                  },
                ),
              )}
              {openGroups.messages && (
                <div>
                  {messageThreadsList}
                  {messages.length === 0 && emptyHint(t('tasks.activityMessagesEmpty'))}
                </div>
              )}
            </section>
          )}
        </>
      )}
    </div>
  );

  return (
    <div className="flex h-full min-h-0 flex-col">
      {/* Header（固定 ~44px）：返回键（仅详情）· 标题 + 范围提示 · 刷新（仅 shell 详情）· 关闭 */}
      <div className="flex h-11 shrink-0 items-center gap-1.5 border-b border-edge/[0.08] px-2">
        {detail && (
          <button
            type="button"
            aria-label={t('tasks.activityBack')}
            onClick={backToList}
            className="rounded p-0.5 text-neutral-500 hover:bg-edge/[0.08] hover:text-neutral-200"
          >
            <ChevronLeft className="h-4 w-4" />
          </button>
        )}
        <span
          className="min-w-0 truncate text-12 font-semibold text-neutral-200"
          title={
            detail
              ? detail.kind === 'workflow'
                ? (detail.workflow.name ?? detail.workflow.description ?? detail.workflow.runId)
                : detail.kind === 'agent'
                  ? `${detail.agent.agentType ?? 'agent'} · ${detail.agent.description ?? detail.agent.agentId}`
                  : (detail.shell.command ?? detail.shell.description ?? detail.shell.taskId)
              : undefined
          }
        >
          {detail
            ? detail.kind === 'workflow'
              ? (detail.workflow.name ?? detail.workflow.description ?? detail.workflow.runId)
              : detail.kind === 'agent'
                ? `${detail.agent.agentType ?? 'agent'} · ${detail.agent.description ?? detail.agent.agentId}`
                : (detail.shell.command ?? detail.shell.description ?? detail.shell.taskId)
            : t('tasks.activityTitle')}
        </span>
        {!detail && <span className="shrink-0 text-10 text-neutral-600">{t('tasks.activityScope')}</span>}
        {detail?.kind === 'shell' && (
          <button
            type="button"
            aria-label={t('tasks.activityRefresh')}
            onClick={refreshShell}
            className="ml-auto rounded p-0.5 text-neutral-500 hover:bg-edge/[0.08] hover:text-neutral-200"
          >
            <RefreshCw className="h-3.5 w-3.5" />
          </button>
        )}
        <button
          type="button"
          aria-label={t('tasks.activityClose')}
          onClick={onClose}
          className={cn('rounded p-0.5 text-neutral-500 hover:bg-edge/[0.08] hover:text-neutral-200', !detail?.kind || detail.kind !== 'shell' ? 'ml-auto' : '')}
        >
          <span className="text-12 leading-none">✕</span>
        </button>
      </div>
      {phase === 'ready' && detail ? (
        detail.kind === 'workflow' ? (
          <WorkflowDetail workflow={detail.workflow} selected={wfPhase} onSelect={setWfPhase} />
        ) : detail.kind === 'agent' ? (
          <div className="min-h-0 flex-1 overflow-y-auto p-2">
            {agentSegs.length > 0 && (
              <div className="mb-1">
                <button
                  type="button"
                  aria-label={t('tasks.activityCopy')}
                  onClick={() => copyDetail(agentSegs.map((s) => s.text).join('\n'))}
                  className="flex items-center gap-1 rounded px-1 py-0.5 text-10 text-neutral-500 transition-colors hover:bg-edge/[0.06] hover:text-neutral-200"
                >
                  {copied ? (
                    <Check className="h-3 w-3 text-emerald-400" />
                  ) : (
                    <Copy className="h-3 w-3" />
                  )}
                  {t('tasks.activityCopy')}
                </button>
              </div>
            )}
            {agentSegs.length === 0 && !agentLoading && (
              <p className="text-11 text-neutral-500">{t('tasks.activityAgentEmpty')}</p>
            )}
            {agentSegs.map((seg, i) => (
              <p key={i} className="whitespace-pre-wrap break-words px-0.5 text-11 leading-relaxed text-neutral-300">
                {seg.text}
              </p>
            ))}
            {!agentDone && (
              <button
                type="button"
                onClick={moreAgent}
                disabled={agentLoading}
                className="mt-1 px-0.5 text-11 text-blue-400 hover:text-blue-300 disabled:text-neutral-600"
              >
                {t('tasks.activityMore')}
              </button>
            )}
          </div>
        ) : (
          <div className="min-h-0 flex-1 overflow-y-auto p-2">
            {shellText?.truncated && (
              <p className="pb-1 text-10 text-neutral-500">{t('tasks.activityShellClamp')}</p>
            )}
            {/* 横向可滚（超长命令不折断，拖底条看全）+ 复制（只有内容才摆）。 */}
            {shellText?.text && (
              <div className="mb-1 flex items-center gap-1">
                <button
                  type="button"
                  aria-label={t('tasks.activityCopy')}
                  onClick={() => copyDetail(shellText.text)}
                  className="flex items-center gap-1 rounded px-1 py-0.5 text-10 text-neutral-500 transition-colors hover:bg-edge/[0.06] hover:text-neutral-200"
                >
                  {copied ? (
                    <Check className="h-3 w-3 text-emerald-400" />
                  ) : (
                    <Copy className="h-3 w-3" />
                  )}
                  {t('tasks.activityCopy')}
                </button>
              </div>
            )}
            <pre className="overflow-x-auto whitespace-pre font-mono text-11 leading-relaxed text-neutral-300">
              {shellText?.text ?? t('tasks.activityShellEmpty')}
            </pre>
          </div>
        )
      ) : (
        list
      )}
    </div>
  );
}

/** 时刻文案（本文件内共用；解析不出就不摆）。 */
function stampOf(row: { startedAt?: string | null; updatedAt?: string | null; lastSeenAt?: string | null }): string | null {
  const iso = timeOf(row);
  return iso && Number.isFinite(Date.parse(iso)) ? formatStamp(iso) : null;
}

/**
 * Workflow 下钻（TUI 式）：左栏阶段 tabs（进行中的阶段底部跑跑马灯光带）+
 * 右栏该阶段的子 agent 列表。子 agent 状态只认 journal 配对证据（running/
 * completed），不进转录详情（workflow 子 agent 的转录在 workflows/ 目录下，
 * 现有 agentTranscript 白名单不含——需要时再扩）。
 */
function WorkflowDetail({
  workflow,
  selected,
  onSelect,
}: {
  workflow: ActivityWorkflowRow;
  selected: number;
  onSelect: (i: number) => void;
}) {
  const t = useT();
  const phases: ActivityWorkflowPhase[] = workflow.phases ?? [];
  const idx = Math.min(selected, phases.length - 1);
  const current = phases[idx];
  const phaseRunning = (p: ActivityWorkflowPhase) => p.agents.filter((a) => a.status === 'running').length;
  // 头部 n/m：全阶段 agent 总数与完成数（journal 配对）。耗时 = updatedAt - startedAt
  //（磁盘 mtime，运行中 = 至今）。
  const total = phases.reduce((n, p) => n + p.agents.length, 0);
  const done = phases.reduce((n, p) => n + p.agents.filter((a) => a.status === 'completed').length, 0);
  const elapsedSec =
    workflow.startedAt && Number.isFinite(Date.parse(workflow.startedAt))
      ? Math.max(
          1,
          Math.round(
            ((workflow.updatedAt ? Date.parse(workflow.updatedAt) : Date.now()) - Date.parse(workflow.startedAt)) / 1000,
          ),
        )
      : null;
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {/* 头部：名 + 描述（TUI 首行）+ n/m agents · 耗时（TUI 右上角） */}
      <div className="shrink-0 border-b border-edge/[0.06] px-2 py-1.5">
        <div className="flex items-baseline gap-2">
          <span className="min-w-0 truncate text-11 font-medium text-neutral-100">
            {workflow.name ?? workflow.runId}
          </span>
          <span className="ml-auto shrink-0 font-mono text-10 tabular-nums text-neutral-500">
            {t('tasks.activityWfAgents', { done, total })}
            {elapsedSec !== null && (
              <span className="text-neutral-600"> · {t('tasks.activityWfElapsed', { sec: elapsedSec })}</span>
            )}
          </span>
        </div>
        {workflow.description && (
          <p className="mt-0.5 line-clamp-2 text-10 leading-snug text-neutral-500" title={workflow.description}>
            {workflow.description}
          </p>
        )}
      </div>
      <div className="flex min-h-0 flex-1">
        <div className="flex w-32 shrink-0 flex-col overflow-y-auto border-r border-edge/[0.06] p-1">
          {phases.map((p, i) => {
            const active = i === idx;
            const running = phaseRunning(p);
            const phaseDone = p.agents.length > 0 && running === 0;
            return (
              <button
                key={p.name}
                type="button"
                onClick={() => onSelect(i)}
                className={cn(
                  'relative rounded px-1.5 py-1.5 text-left text-11 transition-colors',
                  active ? 'bg-edge/[0.08] text-neutral-100' : 'text-neutral-400 hover:bg-edge/[0.04]',
                )}
              >
                {/* TUI 行形：❯ 指针（选中）+ ✓（全完成）+ 编号 + 名 + done/total */}
                <span className="flex items-center gap-1">
                  <span className={cn('w-2 shrink-0 text-10', active ? 'text-neutral-200' : 'text-transparent')}>
                    {active ? '❯' : '·'}
                  </span>
                  <span className={cn('w-3 shrink-0 text-10', phaseDone ? 'text-emerald-400' : 'text-neutral-600')}>
                    {phaseDone ? '✓' : i + 1}
                  </span>
                  <span className="min-w-0 flex-1 truncate">{p.name}</span>
                  <span className="shrink-0 font-mono text-10 tabular-nums text-neutral-600">
                    {p.agents.length - running}/{p.agents.length}
                  </span>
                </span>
                {running > 0 && <span className="activity-phase-bar absolute inset-x-1.5 bottom-0.5 block" />}
              </button>
            );
          })}
        </div>
        {current && (
          <div key={`${workflow.runId}:${idx}`} className="activity-phase-pane min-h-0 flex-1 overflow-y-auto p-1.5">
            {current.agents.map((a) => (
              <div key={a.agentId} className="flex items-center gap-2 rounded px-1 py-1.5 text-11">
                {/* TUI 右栏行形：✓（完成，绿）或 running 点 + label 全文（长 label 换行不截断） */}
                {a.status === 'completed' ? (
                  <Check className="h-3 w-3 shrink-0 text-emerald-400" />
                ) : (
                  <ActivityDotView state="running" />
                )}
                <span className="min-w-0 flex-1 break-words text-neutral-300">{a.label}</span>
                <span className="shrink-0 font-mono text-10 tabular-nums text-neutral-600">{a.agentId.slice(0, 8)}</span>
              </div>
            ))}
            {current.agents.length === 0 && <p className="px-1 py-1.5 text-10 text-neutral-600">{t('tasks.activityWfPhaseEmpty')}</p>}
          </div>
        )}
      </div>
    </div>
  );
}
