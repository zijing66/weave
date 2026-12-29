import type { Dispatch, ReactNode, RefObject, SetStateAction } from 'react';
import {
  Bot,
  ChevronRight,
  Clock,
  FolderGit2,
  ListChecks,
  Mail,
  Radar,
  Terminal,
  Workflow,
  type LucideIcon,
} from 'lucide-react';
import type {
  ActivityAgentRow,
  ActivityBackgroundSessionRow,
  ActivityCronRow,
  ActivityMessageRow,
  ActivityMonitorRow,
  ActivityShellRow,
  ActivityTaskRow,
  ActivityWorkflowRow,
} from '@/lib/api';
import { useT } from '@/i18n/I18nProvider';
import { cn } from '@/lib/utils';
import { recentFirst, type MessageThread } from './activity-strip';
import type { ActivityPhase } from './use-session-activity';
import { BulkToggle, CountBadge, type GroupKey } from './activity-atoms';
import { ActivityMessages } from './activity-messages';
import {
  AgentRow,
  BgSessionRow,
  CronRow,
  MonitorRow,
  ShellRow,
  TaskRow,
  WorkflowRow,
} from './activity-rows';

/** 七组列表（恒渲染，空组给占位——spec §3.2/§6）。 */
export function ActivityGroups({
  listScrollRef,
  phase,
  agents,
  taskRows,
  shells,
  monitors,
  crons,
  bgSessions,
  workflows,
  messages,
  declared,
  running,
  openGroups,
  setOpenGroups,
  showStopped,
  setShowStopped,
  freshMessages,
  messageThreads,
  openMsgSections,
  setOpenMsgSections,
  msgHistoryOpen,
  setMsgHistoryOpen,
  openThreads,
  setOpenThreads,
  onOpenAgent,
  onOpenShell,
  onOpenMonitor,
  onOpenWorkflow,
}: {
  listScrollRef: RefObject<HTMLDivElement | null>;
  phase: ActivityPhase;
  agents: readonly ActivityAgentRow[];
  taskRows: readonly ActivityTaskRow[];
  shells: readonly ActivityShellRow[];
  monitors: readonly ActivityMonitorRow[];
  crons: readonly ActivityCronRow[];
  bgSessions: readonly ActivityBackgroundSessionRow[];
  workflows: readonly ActivityWorkflowRow[];
  messages: readonly ActivityMessageRow[];
  declared: ReadonlySet<string>;
  running: {
    agents: number;
    tasks: number;
    shells: number;
    monitors: number;
    bgs: number;
    workflows: number;
  };
  openGroups: Record<GroupKey, boolean>;
  setOpenGroups: Dispatch<SetStateAction<Record<GroupKey, boolean>>>;
  showStopped: {
    agents: boolean;
    tasks: boolean;
    shells: boolean;
    monitors: boolean;
    backgroundSessions: boolean;
    workflows: boolean;
  };
  setShowStopped: Dispatch<
    SetStateAction<{
      agents: boolean;
      tasks: boolean;
      shells: boolean;
      monitors: boolean;
      backgroundSessions: boolean;
      workflows: boolean;
    }>
  >;
  freshMessages: ReadonlySet<string>;
  messageThreads: readonly MessageThread[];
  openMsgSections: Record<'msgOut' | 'msgIn' | 'msgFail', boolean>;
  setOpenMsgSections: Dispatch<SetStateAction<Record<'msgOut' | 'msgIn' | 'msgFail', boolean>>>;
  msgHistoryOpen: boolean;
  setMsgHistoryOpen: Dispatch<SetStateAction<boolean>>;
  openThreads: ReadonlySet<string>;
  setOpenThreads: Dispatch<SetStateAction<Set<string>>>;
  onOpenAgent: (agent: ActivityAgentRow) => void;
  onOpenShell: (shell: ActivityShellRow) => void;
  onOpenMonitor: (monitor: ActivityMonitorRow) => void;
  onOpenWorkflow: (workflow: ActivityWorkflowRow) => void;
}) {
  const t = useT();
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

  const emptyHint = (text: string) => <p className="px-1 pb-1.5 text-10 text-neutral-600">{text}</p>;

  /** 已停止/已完成收纳条（组内二级折叠；bg 停态 = done/failed/stopped——idle 算活跃）。 */
  const stoppedToggle = (
    key: 'agents' | 'tasks' | 'shells' | 'monitors' | 'backgroundSessions' | 'workflows',
    n: number,
  ) => (
    <button
      type="button"
      onClick={() => setShowStopped((v) => ({ ...v, [key]: !v[key] }))}
      className="flex w-full items-center gap-1 rounded px-1.5 py-1 text-left text-10 text-neutral-500 hover:bg-edge/[0.04] hover:text-neutral-300"
    >
      <ChevronRight className={cn('h-3 w-3 shrink-0 transition-transform duration-150', showStopped[key] && 'rotate-90')} />
      <span className="min-w-0 flex-1 truncate">{t('tasks.activityStopped')}</span>
      <span className="shrink-0 font-mono tabular-nums">{n}</span>
    </button>
  );

  const runningBgs = bgSessions.filter((s) => s.state === 'working' || s.state === 'idle');
  const stoppedBgs = recentFirst(bgSessions.filter((s) => s.state !== 'working' && s.state !== 'idle'));

  return (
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
                <BulkToggle
                  onExpand={() => setShowStopped((v) => ({ ...v, agents: true }))}
                  onCollapse={() => setShowStopped((v) => ({ ...v, agents: false }))}
                />,
              )}
              {openGroups.agents && (
                <div className="pl-4">
                  {recentFirst(agents.filter((a) => a.status === 'running')).map((a) => (
                    <AgentRow key={a.agentId} agent={a} onOpen={() => onOpenAgent(a)} />
                  ))}
                  {(() => {
                    const stopped = recentFirst(agents.filter((a) => a.status !== 'running'));
                    return stopped.length > 0 ? (
                      <>
                        {stoppedToggle('agents', stopped.length)}
                        {showStopped.agents && (
                          <div className="pl-4">
                            {stopped.map((a) => (
                              <AgentRow key={a.agentId} agent={a} onOpen={() => onOpenAgent(a)} />
                            ))}
                          </div>
                        )}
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
              {groupHeader(
                'tasks',
                ListChecks,
                t('tasks.activityTasks'),
                running.tasks,
                taskRows.length,
                <BulkToggle
                  onExpand={() => setShowStopped((v) => ({ ...v, tasks: true }))}
                  onCollapse={() => setShowStopped((v) => ({ ...v, tasks: false }))}
                />,
              )}
              {openGroups.tasks && (
                <div className="pl-4">
                  {taskRows
                    .filter((row) => row.status !== 'completed')
                    .map((row) => (
                      <TaskRow key={row.id} row={row} />
                    ))}
                  {(() => {
                    const completed = taskRows.filter((row) => row.status === 'completed');
                    return completed.length > 0 ? (
                      <>
                        {stoppedToggle('tasks', completed.length)}
                        {showStopped.tasks && (
                          <div className="pl-4">
                            {completed.map((row) => (
                              <TaskRow key={row.id} row={row} />
                            ))}
                          </div>
                        )}
                      </>
                    ) : null;
                  })()}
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
                <BulkToggle
                  onExpand={() => setShowStopped((v) => ({ ...v, shells: true }))}
                  onCollapse={() => setShowStopped((v) => ({ ...v, shells: false }))}
                />,
              )}
              {openGroups.shells && (
                <div className="pl-4">
                  {recentFirst(shells.filter((s) => s.status === 'running')).map((s) => (
                    <ShellRow key={s.taskId} shell={s} onOpen={() => onOpenShell(s)} />
                  ))}
                  {(() => {
                    const stopped = recentFirst(shells.filter((s) => s.status !== 'running'));
                    return stopped.length > 0 ? (
                      <>
                        {stoppedToggle('shells', stopped.length)}
                        {showStopped.shells && (
                          <div className="pl-4">
                            {stopped.map((s) => (
                              <ShellRow key={s.taskId} shell={s} onOpen={() => onOpenShell(s)} />
                            ))}
                          </div>
                        )}
                      </>
                    ) : null;
                  })()}
                  {shells.length === 0 && emptyHint(t('tasks.activityShellsEmpty'))}
                </div>
              )}
            </section>
          )}
          {declared.has('monitors') && (
            <section className="pb-1.5">
              {groupHeader(
                'monitors',
                Radar,
                t('tasks.activityMonitors'),
                running.monitors,
                monitors.length,
                <BulkToggle
                  onExpand={() => setShowStopped((v) => ({ ...v, monitors: true }))}
                  onCollapse={() => setShowStopped((v) => ({ ...v, monitors: false }))}
                />,
              )}
              {openGroups.monitors && (
                <div className="pl-4">
                  {recentFirst(monitors.filter((m) => m.status === 'running')).map((m) => (
                    <MonitorRow key={m.taskId} monitor={m} onOpen={() => onOpenMonitor(m)} />
                  ))}
                  {(() => {
                    const stopped = recentFirst(monitors.filter((m) => m.status !== 'running'));
                    return stopped.length > 0 ? (
                      <>
                        {stoppedToggle('monitors', stopped.length)}
                        {showStopped.monitors && (
                          <div className="pl-4">
                            {stopped.map((m) => (
                              <MonitorRow key={m.taskId} monitor={m} onOpen={() => onOpenMonitor(m)} />
                            ))}
                          </div>
                        )}
                      </>
                    ) : null;
                  })()}
                  {monitors.length === 0 && emptyHint(t('tasks.activityMonitorsEmpty'))}
                </div>
              )}
            </section>
          )}
          {declared.has('crons') && (
            <section className="pb-1.5">
              {groupHeader('crons', Clock, t('tasks.activityCrons'), 0, crons.length)}
              {openGroups.crons && (
                <div className="pl-4">
                  {crons.map((c) => (
                    <CronRow key={`${c.source}:${c.id}`} cron={c} />
                  ))}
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
                <BulkToggle
                  onExpand={() => setShowStopped((v) => ({ ...v, backgroundSessions: true }))}
                  onCollapse={() => setShowStopped((v) => ({ ...v, backgroundSessions: false }))}
                />,
              )}
              {openGroups.backgroundSessions && (
                <div className="pl-4">
                  {recentFirst(runningBgs).map((s) => (
                    <BgSessionRow key={s.jobId} session={s} />
                  ))}
                  {stoppedBgs.length > 0 && (
                    <>
                      {stoppedToggle('backgroundSessions', stoppedBgs.length)}
                      {showStopped.backgroundSessions && (
                        <div className="pl-4">
                          {stoppedBgs.map((s) => (
                            <BgSessionRow key={s.jobId} session={s} />
                          ))}
                        </div>
                      )}
                    </>
                  )}
                  {bgSessions.length === 0 && emptyHint(t('tasks.activityBgsEmpty'))}
                </div>
              )}
            </section>
          )}
          {declared.has('workflows') && (
            <section className="pb-1.5">
              {groupHeader(
                'workflows',
                Workflow,
                t('tasks.activityWorkflows'),
                running.workflows,
                workflows.length,
                <BulkToggle
                  onExpand={() => setShowStopped((v) => ({ ...v, workflows: true }))}
                  onCollapse={() => setShowStopped((v) => ({ ...v, workflows: false }))}
                />,
              )}
              {openGroups.workflows && (
                <div className="pl-4">
                  {workflows
                    .filter((w) => w.status === 'running')
                    .map((w) => (
                      <WorkflowRow key={w.runId} workflow={w} onOpen={() => onOpenWorkflow(w)} />
                    ))}
                  {(() => {
                    const stopped = workflows.filter((w) => w.status !== 'running');
                    return stopped.length > 0 ? (
                      <>
                        {stoppedToggle('workflows', stopped.length)}
                        {showStopped.workflows && (
                          <div className="pl-4">
                            {stopped.map((w) => (
                              <WorkflowRow key={w.runId} workflow={w} onOpen={() => onOpenWorkflow(w)} />
                            ))}
                          </div>
                        )}
                      </>
                    ) : null;
                  })()}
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
                <BulkToggle
                  onExpand={() => {
                    setOpenMsgSections({ msgOut: true, msgIn: true, msgFail: true });
                    setMsgHistoryOpen(true);
                    setOpenThreads(new Set(messageThreads.map((th, i) => `${i}:${th.startedAt}:${th.peer}`)));
                  }}
                  onCollapse={() => {
                    setOpenMsgSections({ msgOut: false, msgIn: false, msgFail: false });
                    setMsgHistoryOpen(false);
                    setOpenThreads(new Set());
                  }}
                />,
              )}
              {openGroups.messages && (
                <div className="pl-4">
                  <ActivityMessages
                    messageThreads={messageThreads}
                    freshMessages={freshMessages}
                    openSections={openMsgSections}
                    setOpenSections={setOpenMsgSections}
                    historyOpen={msgHistoryOpen}
                    setHistoryOpen={setMsgHistoryOpen}
                    openThreads={openThreads}
                    setOpenThreads={setOpenThreads}
                  />
                  {messages.length === 0 && emptyHint(t('tasks.activityMessagesEmpty'))}
                </div>
              )}
            </section>
          )}
        </>
      )}
    </div>
  );
}
