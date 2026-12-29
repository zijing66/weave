import { useCallback, useEffect, useRef, useState } from 'react';
import { Bot } from 'lucide-react';
import { api, type ActivityMessageRow, type SessionActivity } from '@/lib/api';
import { useSessionArtifacts } from './use-session-artifacts';
import { useSessionPreviewActive, useSessionPreviewTarget } from '@/components/preview/session-preview-store';
import { registerInvalidator, subscribeHook, type HookFrame } from '@/lib/sse';
import { useT } from '@/i18n/I18nProvider';
import { cn } from '@/lib/utils';
import { Tooltip } from '@/components/ui/tooltip';

/**
 * 会话活动按钮（第 21 能力槽 activity）：输入框工具栏的一枚开关 + 数量徽标。
 * 点开 = 对话区右侧同屏活动列（桌面）或全屏 modal（移动）——渲染在
 * activity-panel.tsx（宿主形态由 SessionMessages 按 isDesktop 分流）。
 * **无活动时 disabled**（不摆空壳）。数据单点来自 useSessionActivity（面板共用）。
 * codex（无 activity 槽）supported=false → 按钮恒 disabled。
 */

/** 按钮与面板的计数判据：`total` = 声明类的全量，`has` = 摆不摆（无活动时按钮 disabled、不摆空壳）。
 *  只数 `kinds` 声明的类（未声明 = 该 harness 无此概念，null 不计）；kinds 缺席（旧 daemon）= 全类照旧。 */
export function activityCountsOf(activity: SessionActivity | null): {
  agents: number;
  shells: number;
  tasksDone: number;
  tasksTotal: number;
  total: number;
  has: boolean;
} {
  const declared = activity?.kinds ? new Set(activity.kinds) : null;
  const count = (kind: string, rows: { length: number } | null | undefined): number =>
    declared && !declared.has(kind) ? 0 : (rows?.length ?? 0);
  // 只数「当前还在的」——server 已按存量过滤（已移除的不下发），状态照实展示。
  const agents = count('agents', activity?.agents);
  const shells = count('shells', activity?.shells);
  const rows = declared && !declared.has('tasks') ? [] : (activity?.tasks ?? []);
  const tasksDone = rows.filter((r) => r.status === 'completed').length;
  // 四类扩展也在「有没有活动」的判据里（只有 workflow / 消息的会话按钮不能置灰）。
  const ext =
    count('crons', activity?.crons) +
    count('backgroundSessions', activity?.backgroundSessions) +
    count('workflows', activity?.workflows) +
    count('messages', activity?.messages);
  const total = agents + shells + rows.length + ext;
  return { agents, shells, tasksDone, tasksTotal: rows.length, total, has: total > 0 };
}

/** 行时刻：子 agent 取最近写入、shell 取最近事件（缺省退回出生时刻）。 */
type Timed = { startedAt?: string | null; updatedAt?: string | null; lastSeenAt?: string | null };

export function timeOf(row: Timed): string | null {
  return row.updatedAt ?? row.lastSeenAt ?? row.startedAt ?? null;
}

/** 正在活动的数量（按钮上按类别分色展示）：agent/shell/workflow = running，任务 = in_progress。 */
export function runningCountsOf(activity: SessionActivity | null): {
  agents: number;
  tasks: number;
  shells: number;
  workflows: number;
} {
  return {
    agents: (activity?.agents ?? []).filter((a) => a.status === 'running').length,
    tasks: (activity?.tasks ?? []).filter((t) => t.status === 'in_progress').length,
    shells: (activity?.shells ?? []).filter((s) => s.status === 'running').length,
    workflows: (activity?.workflows ?? []).filter((w) => w.status === 'running').length,
  };
}

/** 活动 tag 的取值与态：只统计仍在运行的活动。 */
export function activityTagState(activity: SessionActivity | null): { count: number; active: boolean } {
  const running = runningCountsOf(activity);
  const runningTotal = running.agents + running.tasks + running.shells + running.workflows;
  return {
    count: runningTotal,
    active: runningTotal > 0,
  };
}

/** 活动按钮与右栏 tab 共用的数量 tag（蓝=会话活动活跃、青=有实时卡片、绿=输出产物、天蓝=实时画面、灰=无活跃）。 */
export function CountTag({
  kind,
  active,
  count,
}: {
  kind: 'activity' | 'widget' | 'output' | 'preview';
  active: boolean;
  count: number;
}) {
  return (
    <span
      className={cn(
        'rounded px-1 leading-4 text-10 tabular-nums',
        active
          ? kind === 'activity'
            ? 'bg-blue-500/15 text-blue-300'
            : kind === 'output'
              ? 'bg-emerald-500/15 text-emerald-300'
              : kind === 'preview'
                ? 'bg-sky-500/15 text-sky-300'
                : 'bg-cyan-500/15 text-cyan-300'
          : 'bg-neutral-500/15 text-neutral-400',
      )}
    >
      {count}
    </span>
  );
}

/** 有时间的行按时间倒序（任务清单没有时间，秩由宿主管，不参与）。 */
export function recentFirst<T extends Timed>(rows: readonly T[]): T[] {
  const ms = (r: T): number => {
    const at = Date.parse(timeOf(r) ?? '');
    return Number.isFinite(at) ? at : 0;
  };
  return [...rows].sort((a, b) => ms(b) - ms(a));
}

// ---- 跨会话消息的轮次（thread）分组：发送+（收到的）回应算一轮；收到+（本会话
// 随后的）回复也算一轮。市场参照 = 邮件线程 + IM 送达语义：回应成对即闭环、
// 只有发送 = 等回应（超时琥珀）、失败单独标、纯接收自成轮。 ----

/** 消息轮次：一组（方向交替的对话往返）+ 状态（照实，不猜）。 */
export interface MessageThread {
  /** 轮次内消息行（时序）。 */
  rows: ActivityMessageRow[];
  /** 对端（组内第一行的 peer；组内 peer 变化罕见，如实并组不拆）。 */
  peer: string;
  /** replied = 有来有回；sent = 只有发出（等回应）；failed = 发出且明确失败；
   *  received = 只有收到。 */
  state: 'replied' | 'sent' | 'failed' | 'received';
  /** 轮次起止（组内首末行的 at）。 */
  startedAt: string;
  lastAt: string;
  /** 最后一刻起算的驻留截止（组末 + 10 分钟）——UI 据此决定驻留或收历史。 */
  retireAt: number;
}

/** 轮次驻留窗：结束后的轮次在前端展示 10 分钟，过了收进「历史」。 */
export const THREAD_RETIRE_MS = 10 * 60_000;
/** 等回应超时：发出后这么久没有回应，行标「待回应」（琥珀）。 */
export const THREAD_AWAIT_MS = 5 * 60_000;

/** 时序分轮：out 开新轮，同 peer 的 in 并进最近的 open 轮；in 先到自成轮，
 *  随后同 peer 的 out 并进去（接收+回复 = 一轮）。peer 变化即换轮。 */
export function groupMessageThreads(rows: readonly ActivityMessageRow[], now = Date.now()): MessageThread[] {
  const threads: MessageThread[] = [];
  for (const m of rows) {
    const last = threads[threads.length - 1];
    const joinable =
      last !== undefined &&
      // 同 peer 才算同轮（换对端即换轮）。
      last.peer === m.peer &&
      // out 接在纯收轮之后 = 那轮的回复；in 接在含 out 的轮之后 = 那轮的回应。
      (m.direction === 'in' ? last.rows.some((r) => r.direction === 'out') : !last.rows.some((r) => r.direction === 'out'));
    if (joinable && last) {
      last.rows.push(m);
      last.lastAt = m.at;
    } else {
      threads.push({
        rows: [m],
        peer: m.peer,
        state: 'received',
        startedAt: m.at,
        lastAt: m.at,
        retireAt: 0,
      });
    }
  }
  for (const th of threads) {
    const hasOut = th.rows.some((r) => r.direction === 'out');
    const hasIn = th.rows.some((r) => r.direction === 'in');
    const failed = th.rows.some((r) => r.direction === 'out' && r.ok === false);
    th.state = failed ? 'failed' : hasOut && hasIn ? 'replied' : hasOut ? 'sent' : 'received';
    const lastMs = Date.parse(th.lastAt);
    th.retireAt = (Number.isFinite(lastMs) ? lastMs : 0) + THREAD_RETIRE_MS;
    // sent 轮的超时改判（awaiting 由 UI 按 now 对比，这里只给原始状态）。
    void now;
  }
  return threads;
}

/** 数据单点拉取（按钮徽标与活动面板共用一个 hook，防双订阅双请求）。 */
export function useSessionActivity(sessionId: string): SessionActivity | null {
  const [activity, setActivity] = useState<SessionActivity | null>(null);

  const lastLoadRef = useRef(0);
  const load = useCallback(() => {
    lastLoadRef.current = Date.now();
    api
      .sessionActivity(sessionId)
      .then((r) => setActivity(r.supported ? r : null))
      .catch(() => setActivity(null));
  }, [sessionId]);
  /** 子 agent 的工具事件很密：节流 1.5s，够覆盖「出生帧到了、转录文件还没建」的那一拍。 */
  const loadSoon = useCallback(() => {
    if (Date.now() - lastLoadRef.current < 1500) return;
    load();
  }, [load]);

  useEffect(load, [load]);
  useEffect(() => registerInvalidator('sessionActivity', load), [load]);

  // 子 agent 的任何帧（SubagentStart 与它自己的工具事件都带 agentId）——只认收尾帧
  // 的话，运行中的子 agent 要等它停了才会出现在面板上。后台 shell / 消息出生同理。
  useEffect(
    () =>
      subscribeHook(
        (f: HookFrame) => {
          if (f.sessionId !== sessionId) return;
          if (f.agentId || f.spawnAgentId || f.bgShell || f.backgroundTasks || f.sentMessage) loadSoon();
        },
        ['event.ingested'],
      ),
    [sessionId, loadSoon],
  );

  return activity;
}

export function ActivityButton({
  sessionId,
  open,
  onToggle,
  activity,
  widgetCount,
}: {
  sessionId: string;
  /** 右栏开关态（宿主持有——活动列的显隐是 SessionMessages 布局的一部分）。 */
  open: boolean;
  onToggle: () => void;
  /** 共享数据（useSessionActivity 单点拉取，按钮与面板同一份）。 */
  activity: SessionActivity | null;
  /** 实时卡片数量（与「会话活动」并排挂在按钮上）。 */
  widgetCount: number;
}) {
  const t = useT();
  const counts = activityCountsOf(activity);
  const hasActivity = counts.has;
  const running = runningCountsOf(activity);
  const runningTotal =
    running.agents + running.tasks + running.shells + running.workflows;
  const { count: activityCount, active: activityActive } = activityTagState(activity);
  const artifacts = useSessionArtifacts(sessionId);
  const outputCount = artifacts.data?.items.length ?? 0;
  const previewTarget = useSessionPreviewTarget(sessionId);
  const previewCount = previewTarget ? 1 : 0;
  const previewActive = useSessionPreviewActive(sessionId);
  const hasAny = hasActivity || widgetCount > 0 || outputCount > 0 || previewActive || previewCount > 0;
  const previewSummary =
    previewCount > 0
      ? ` · ${t('preview.open')} ${previewCount}`
      : previewActive
        ? ` · ${t('tasks.previewLive')}`
        : '';
  const summaryParts = [
    activityCount > 0 ? `${t('tasks.activityTitle')} ${activityCount}` : '',
    outputCount > 0 ? `${t('tasks.outputsTab')} ${outputCount}` : '',
    widgetCount > 0 ? `${t('tasks.convWidget')} ${widgetCount}` : '',
  ].filter(Boolean);
  const summary = `${summaryParts.length > 0 ? summaryParts.join(' · ') : t('tasks.activityTitle')}${previewSummary}`;

  return (
    <Tooltip
      label={hasAny ? summary : t('tasks.activityNone')}
      className="shrink-0"
    >
      <button
        type="button"
        disabled={!hasAny}
        aria-label={summary}
        aria-expanded={open}
        onClick={onToggle}
        className={cn(
          // 图标与图片/文件那两个同尺寸（12px、gap-1）；宽度恒按内容长（窄屏也
          // 不压成方钮——这枚按钮后面还挂着两类计数 tag）
          'conv-activity-btn inline-flex h-[21px] shrink-0 items-center gap-1 rounded border border-edge/[0.1] px-1.5 py-0 text-11 text-neutral-300 transition-colors hover:border-blue-500/40 hover:text-blue-300 disabled:opacity-40 max-lg:h-6 max-lg:px-1',
          open && 'border-blue-500/40 text-blue-300',
        )}
      >
        {/* 图标随活动态变：有运行中 → 蓝色脉动；有活动但全停 → 高亮静态；
            无活动但挂着实时卡片 → 默认亮；都没有 → 默认灰（按钮 disabled）。 */}
        <Bot
          className={cn(
            'h-3 w-3 shrink-0 transition-colors',
            runningTotal > 0
              ? 'text-blue-400'
              : hasAny
                ? 'text-neutral-100'
                : undefined,
            runningTotal > 0 && 'animate-pulse',
          )}
        />
        <span className="conv-toolbar-label max-lg:hidden">{t('tasks.activityButton')}</span>
        {hasAny && (
          <span className="flex shrink-0 items-center gap-1 tabular-nums">
            {activityCount > 0 && <CountTag kind="activity" active={activityActive} count={activityCount} />}
            {outputCount > 0 && <CountTag kind="output" active={outputCount > 0} count={outputCount} />}
            {widgetCount > 0 && <CountTag kind="widget" active={widgetCount > 0} count={widgetCount} />}
            {previewCount > 0 && <CountTag kind="preview" active={previewActive || previewCount > 0} count={previewCount} />}
          </span>
        )}
      </button>
    </Tooltip>
  );
}
