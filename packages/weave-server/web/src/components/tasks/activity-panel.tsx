import { useCallback, useEffect, useMemo, useRef, useState, type MutableRefObject } from 'react';
import { ChevronLeft, RefreshCw } from 'lucide-react';
import {
  api,
  type ActivityAgentRow,
  type ActivityMonitorRow,
  type ActivityShellRow,
  type ActivityTranscriptSeg,
  type ActivityWorkflowRow,
  type SessionActivity,
} from '@/lib/api';
import { useT } from '@/i18n/I18nProvider';
import { cn } from '@/lib/utils';
import { copyText } from '@/lib/clipboard';
import { ModelBadge } from './conv-widgets';
import type { ActivityPhase } from './use-session-activity';
import { useArrivalTracker, type Detail, type GroupKey } from './activity-atoms';
import { ActivityGroups } from './activity-groups';
import { AgentDetail, ShellDetail, WorkflowDetail } from './activity-detail';

/**
 * 活动面板（Agent Activity Inspector）：七组 collapse 分组侧栏——子 agent / 任务 /
 * Shell / 定时任务 / 后台会话 / Workflow / 跨会话消息。桌面 = 对话区右侧同屏 flex 列，
 * 移动 = 近全屏 modal（两种宿主共用同一份 JSX，`variant` 分流）。
 * 状态语义（spec §5）：活动实体蓝脉动（running）/灰（finished/stopped）/琥珀（waiting）/
 * 红（failed）；任务独立三态（完成绿/进行中蓝/待办灰）——不要混用。
 */

export interface ActivityPanelProps {
  sessionId: string;
  activity: SessionActivity | null;
  phase: ActivityPhase;
  /** 桌面同屏列 / 移动近全屏 modal（互斥渲染，JSX 共用）。 */
  variant: 'desktop' | 'mobile';
  /** 嵌在右列一级 tab 内：列表态不自带头（标题/关闭由外层 tab 条出），
   *  下钻详情保留返回键与标题。 */
  tabbed?: boolean;
  onClose: () => void;
  /**
   * 移动端返回层级登记（spec §2.3）：详情态面板把「退回列表」函数填进 ref（返回 true =
   * 本层消费了返回）；列表态清空 ref → 宿主返回键走关面板。
   */
  mobileBackRef?: MutableRefObject<(() => boolean) | null>;
}

export function ActivityPanel({ sessionId, activity, phase, tabbed, onClose, mobileBackRef }: ActivityPanelProps) {
  const t = useT();
  const [detail, setDetail] = useState<Detail | null>(null);
  const [openGroups, setOpenGroups] = useState<Record<GroupKey, boolean>>({
    agents: true,
    tasks: true,
    shells: true,
    monitors: true,
    crons: true,
    backgroundSessions: true,
    workflows: true,
    messages: true,
  });
  /** 列表滚动位置（下钻返回保留——spec §7.1）。 */
  const listScrollRef = useRef<HTMLDivElement | null>(null);
  /** 「已停止/已完成」组内收纳（默认折叠）。 */
  const [showStopped, setShowStopped] = useState({
    agents: false,
    tasks: false,
    shells: false,
    monitors: false,
    backgroundSessions: false,
    workflows: false,
  });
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
  const monitors = activity?.monitors ?? [];
  const taskRows = activity?.tasks ?? [];
  const crons = activity?.crons ?? [];
  const bgSessions = activity?.backgroundSessions ?? [];
  const workflows = activity?.workflows ?? [];
  const messageThreads = activity?.messageThreads ?? [];
  const messages = useMemo(() => messageThreads.flatMap((th) => th.rows), [messageThreads]);
  /** 本 harness 声明支持的活动类：未声明的组不渲染（无对应概念，不摆空组）。
   *  kinds 缺席（旧 daemon）= 全组照旧（向后兼容）。 */
  const declared = new Set(
    activity?.kinds ?? ['agents', 'tasks', 'shells', 'monitors', 'crons', 'backgroundSessions', 'workflows', 'messages'],
  );

  const running = {
    agents: agents.filter((a) => a.status === 'running').length,
    tasks: taskRows.filter((r) => r.status === 'in_progress').length,
    shells: shells.filter((s) => s.status === 'running').length,
    monitors: monitors.filter((m) => m.status === 'running').length,
    bgs: bgSessions.filter((s) => s.state === 'working' || s.state === 'idle').length,
    workflows: workflows.filter((w) => w.status === 'running').length,
  };

  // 消息新行 diff（发出/收到方向动画）。
  const freshMessages = useArrivalTracker(
    messages.map((m, i) => `${m.at}:${m.direction}:${m.peer}:${i}`),
    messages.length > 0,
  );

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

  const openMonitor = (monitor: ActivityMonitorRow): void => {
    setDetail({ kind: 'monitor', monitor });
    setShellText(null);
    api.shellOutput(sessionId, monitor.taskId).then(setShellText).catch(() => setShellText(null));
  };

  const refreshShell = (): void => {
    if (detail?.kind !== 'shell' && detail?.kind !== 'monitor') return;
    const taskId = detail.kind === 'shell' ? detail.shell.taskId : detail.monitor.taskId;
    api.shellOutput(sessionId, taskId).then(setShellText).catch(() => setShellText(null));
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

  const openWorkflow = (workflow: ActivityWorkflowRow): void => {
    enterDetail();
    setWfPhase(0);
    setDetail({ kind: 'workflow', workflow });
  };

  const detailTitle = !detail
    ? undefined
    : detail.kind === 'workflow'
      ? (detail.workflow.name ?? detail.workflow.description ?? detail.workflow.runId)
      : detail.kind === 'agent'
        ? `${detail.agent.agentType ?? 'agent'} · ${detail.agent.description ?? detail.agent.agentId}`
        : detail.kind === 'monitor'
          ? (detail.monitor.description ?? detail.monitor.command ?? detail.monitor.taskId)
          : (detail.shell.command ?? detail.shell.description ?? detail.shell.taskId);

  return (
    <div className="flex h-full min-h-0 flex-col">
      {/* Header（固定 ~44px）：返回键（仅详情）· 标题 + 范围提示 · 刷新（仅 shell 详情）· 关闭 */}
      {(!tabbed || detail) && (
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
          title={detailTitle}
        >
          {detailTitle ?? t('tasks.activityTitle')}
        </span>
        {detail?.kind === 'agent' && detail.agent.model && (
          <ModelBadge model={detail.agent.model} />
        )}
        {!detail && !tabbed && <span className="shrink-0 text-10 text-neutral-600">{t('tasks.activityScope')}</span>}
        {(detail?.kind === 'shell' || detail?.kind === 'monitor') && (
          <button
            type="button"
            aria-label={t('tasks.activityRefresh')}
            onClick={refreshShell}
            className="ml-auto rounded p-0.5 text-neutral-500 hover:bg-edge/[0.08] hover:text-neutral-200"
          >
            <RefreshCw className="h-3.5 w-3.5" />
          </button>
        )}
        {!tabbed && (
          <button
            type="button"
            aria-label={t('tasks.activityClose')}
            onClick={onClose}
            className={cn(
              'rounded p-0.5 text-neutral-500 hover:bg-edge/[0.08] hover:text-neutral-200',
              detail?.kind !== 'shell' && detail?.kind !== 'monitor' ? 'ml-auto' : '',
            )}
          >
            <span className="text-12 leading-none">✕</span>
          </button>
        )}
      </div>
      )}
      {phase === 'ready' && detail ? (
        detail.kind === 'workflow' ? (
          <WorkflowDetail workflow={detail.workflow} selected={wfPhase} onSelect={setWfPhase} />
        ) : detail.kind === 'agent' ? (
          <AgentDetail
            segs={agentSegs}
            loading={agentLoading}
            done={agentDone}
            copied={copied}
            onMore={moreAgent}
            onCopy={copyDetail}
          />
        ) : (
          <ShellDetail text={shellText} copied={copied} onCopy={copyDetail} />
        )
      ) : (
        <ActivityGroups
          listScrollRef={listScrollRef}
          phase={phase}
          agents={agents}
          taskRows={taskRows}
          shells={shells}
          monitors={monitors}
          crons={crons}
          bgSessions={bgSessions}
          workflows={workflows}
          messages={messages}
          declared={declared}
          running={running}
          openGroups={openGroups}
          setOpenGroups={setOpenGroups}
          showStopped={showStopped}
          setShowStopped={setShowStopped}
          freshMessages={freshMessages}
          messageThreads={messageThreads}
          openMsgSections={openMsgSections}
          setOpenMsgSections={setOpenMsgSections}
          msgHistoryOpen={msgHistoryOpen}
          setMsgHistoryOpen={setMsgHistoryOpen}
          openThreads={openThreads}
          setOpenThreads={setOpenThreads}
          onOpenAgent={(agent) => {
            enterDetail();
            openAgent(agent);
          }}
          onOpenShell={(shell) => {
            enterDetail();
            openShell(shell);
          }}
          onOpenMonitor={(monitor) => {
            enterDetail();
            openMonitor(monitor);
          }}
          onOpenWorkflow={openWorkflow}
        />
      )}
    </div>
  );
}
