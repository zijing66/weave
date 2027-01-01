import { memo, useCallback, useEffect, useMemo, useRef } from 'react';
import type { ProjectHarness } from '@/lib/api';
import { useT } from '@/i18n/I18nProvider';
import { useActionFeedback } from '@/lib/action-feedback';
import { useUiMode } from '@/lib/ui-mode';
import { useSessionGitForeground } from '@/hooks/use-session-git-foreground';
import { cn } from '@/lib/utils';
import { setConvScreenOpen } from '@/lib/conv-screen';
import { Overlay } from '@/components/ui/overlay';
import { ConfirmDialog } from '@/components/ConfirmDialog';
import { useSessionStatus } from './session-status-store';
import { focusSessionPanes } from './term-panes/term-pane-store';
import { TerminalPicker } from './TerminalPicker';
import { useTasksQueries } from './tasks-panel/use-tasks-queries';
import { useSessionFilters } from './tasks-panel/use-session-filters';
import { useTaskSelection } from './tasks-panel/use-task-selection';
import { useConversations } from './tasks-panel/use-conversations';
import { useTerminalControls } from './tasks-panel/use-terminal-controls';
import { useSessionActions } from './tasks-panel/use-session-actions';
import { useWatchControls } from './tasks-panel/use-watch-controls';
import { useDispatchRun } from './tasks-panel/use-dispatch-run';
import { TasksListPane } from './tasks-panel/TasksListPane';
import { TasksDetailPane, TasksMobileDrawer } from './tasks-panel/TasksDetailPane';

export { windowGroups } from './tasks-panel/window-groups';

/**
 * 任务视图容器（项目级两栏）：左 = 会话列表（状态/计数/改名/拖拽目标），
 * 右 = 选中会话的对话（选中即挂、切走只藏不卸）；没有对话面的 harness 右栏
 * 仍是事件链本尊 = 分组组头列表（滚动窗口：默认最新 10 条、向上滚动加载更早）
 * + 单组合体事件链画布（默认全折叠，点击展开才按需挂载导图），对话在场时它
 * 从对话头部那枚按钮开成弹窗。
 * 会话列表与状态来自全局状态总线（SessionStatusProvider）；本面板只自管事件链
 * 明细：SSE 总线的 hook 订阅驱动选中会话的事件按需刷新。
 */
export const TasksPanel = memo(function TasksPanel({
  projectId,
  initialSessionId,
  onSelectSession,
  projectLabel,
  harnesses,
  superagent = false,
}: {
  projectId: number;
  /** 初始选中会话（全局总览跳转用）；不传则默认最新会话。 */
  initialSessionId?: string;
  /** 选中/取消选中会话 → 写 URL（三级位置，App 统一落）。 */
  onSelectSession?: (sessionId: string | null) => void;
  /** 项目目录名（对话弹窗标题副行；CategoryDetail 按 projectId 解好）。 */
  projectLabel: string;
  /** 本项目已接入的 harness（init 选择结果，与项目卡标签同源）。 */
  harnesses: ProjectHarness[];
  /** 超级代理宿主仓（会话元信息展示与新建主项目选择只对它开放）。 */
  superagent?: boolean;
}) {
  const t = useT();
  const fb = useActionFeedback();
  const {
    sessions: allSessions,
    statuses,
    inflight: inflightCounts,
    failedDeliveries,
    questions,
    archivedIds,
    archivedByProject,
    loadArchived,
    startupEntries: allStartupEntries,
    firstTurnHarnesses,
    refresh: refreshStatus,
  } = useSessionStatus();
  // 移动布局：列表态 ⇄ 右栏全屏态；平板/桌面：列表 + 对话双栏 inline。
  const { layout } = useUiMode();
  const isDesktop = layout !== 'mobile';

  const { messagingCaps, promptLimits, capabilityMap, dashboardWatches, watchOf, refreshWatches, webMode } =
    useTasksQueries();

  /** 本项目会话：总线全量列表按 projectId 过滤（null = 首次加载中，沿用总线状态）。 */
  const projectSessions = useMemo(
    () => (allSessions === null ? null : allSessions.filter((s) => s.projectId === projectId)),
    [allSessions, projectId],
  );
  /** 本项目的启动条目（状态总线派生——卡片要等首条消息的 harness 的未建档实例，
   *  首条消息前它就是那个会话的卡片）：sessionId = 实例 id。 */
  const startupEntries = useMemo(
    () => allStartupEntries.filter((s) => s.projectId === projectId),
    [allStartupEntries, projectId],
  );
  const { harnessFilter, setHarnessFilter, nameFilter, setNameFilter, sessions, visibleSessions } =
    useSessionFilters(projectSessions, startupEntries);

  /** 会话行的同步影子：等「转绿」时要现读最新行，拿不到下一次 render 的闭包。 */
  const sessionsRef = useRef(sessions);
  sessionsRef.current = sessions;

  const {
    selectedId,
    setSelectedId,
    paneOpen,
    setPaneOpen,
    highlightId,
    promotedId,
    startupSelected,
    selectedHarness,
    selectedRow,
    activeStatus,
    applySelection,
    clearSelection,
  } = useTaskSelection({
    projectId,
    initialSessionId,
    onSelectSession,
    sessions,
    statuses,
    allSessions,
    startupEntries,
    loadArchived,
    isDesktop,
  });

  // 默认选中（URL 尚未带 sessionId）也要让后端知道当前前台会话；用户点击后由路由上报。
  useSessionGitForeground(null, initialSessionId == null && selectedId ? [selectedId] : []);

  const { convs, openConv, poppedConvs, popupWindows, popoutConversation, reclaimConversation } =
    useConversations({
      projectId,
      projectLabel,
      selectedId,
      selectedHarness,
      promotedId,
      startupEntries,
      projectSessions,
      sessionsRef,
      capabilityMap,
      clearSelection,
      allSessions,
    });

  /** 点会话（行本体或对话图标）= 选中它并挂上它的对话；<lg 进全屏态。 */
  const focusSession = useCallback(
    (sessionId: string): void => {
      applySelection(sessionId);
      openConv(sessionId);
      // Web 终端与对话同区、同生命周期：切会话时别家 pane 让位（detach，进程照跑）
      focusSessionPanes(sessionId);
      if (!isDesktop) setPaneOpen(true);
    },
    [applySelection, openConv, isDesktop, setPaneOpen],
  );

  /** <lg 时右栏只在选中会话且 paneOpen 时渲染——从列表卡片触发的任何跳转
      （进终端 / headless 落对话）必须同时选中该会话并展开滑出层，否则状态设了、
      屏上没东西（点了没反应）。 */
  const focusOnMobile = useCallback(
    (sessionId: string): void => {
      if (isDesktop) return;
      applySelection(sessionId);
      openConv(sessionId);
      setPaneOpen(true);
    },
    [isDesktop, applySelection, openConv, setPaneOpen],
  );

  const terminal = useTerminalControls({
    projectId,
    sessions,
    sessionsRef,
    startupEntries,
    projectSessions,
    webMode,
    fb,
    refreshStatus,
    focusOnMobile,
    popupWindows,
  });

  /** 待答阻塞问题（总线随帧刷新）：会话行问答图标的 amber + 角标。 */
  const questionOf = useCallback(
    (sessionId: string) => questions.get(sessionId),
    [questions],
  );
  /** 在途消息条数（总线 push 快照）：会话行消息图标的 amber + 角标。 */
  const inflightOf = useCallback(
    (sessionId: string) => inflightCounts.get(sessionId) ?? 0,
    [inflightCounts],
  );
  /** 常驻失败行条数（同帧 failed 快照）：会话行消息图标的红 = 错误色（优先展示）。 */
  const failedOf = useCallback(
    (sessionId: string) => failedDeliveries.get(sessionId) ?? 0,
    [failedDeliveries],
  );

  const sessionActions = useSessionActions({
    fb,
    refreshStatus,
    sessions,
    selectedId,
    clearSelection,
    questionOf,
  });
  const watchControls = useWatchControls({ fb, dashboardWatches, refreshWatches });
  const dispatchRun = useDispatchRun({ fb, sessions, refreshStatus });

  /** 右栏主体是对话还是事件链：选中会话解不出对话面（无闭轮事件的 harness）→ 事件链。 */
  const hasConv = selectedId !== null && convs.has(selectedId);
  // 整屏对话盖住右下角：AI 浮球（`fixed bottom-4 right-4`）该退场（见 lib/conv-screen）
  useEffect(() => {
    setConvScreenOpen(!isDesktop && paneOpen && hasConv);
  }, [isDesktop, paneOpen, hasConv]);
  useEffect(() => () => setConvScreenOpen(false), []);

  /** 右栏主体：选中会话有对话面 → 对话（事件链改从头部按钮开弹窗）；
   *  解不出能力（无闭轮事件的 harness）→ 仍是事件链本尊。 */
  const terminalPicker = terminal.terminalPicker;
  const detailPane = (
    <TasksDetailPane
      selectedId={selectedId}
      projectId={projectId}
      projectLabel={projectLabel}
      selectedRow={selectedRow}
      convs={convs}
      poppedConvs={poppedConvs}
      popupWindows={popupWindows}
      promptLimits={promptLimits}
      questionOf={questionOf}
      onOpenAnswer={sessionActions.setAnswerFor}
      onInterrupt={sessionActions.onInterrupt}
      interruptStateOf={sessionActions.interruptStateOf}
      webTerminalEntry={terminal.webTerminalEntry}
      handleClosePane={terminal.handleClosePane}
      popoutConversation={popoutConversation}
      reclaimConversation={reclaimConversation}
      hasConv={hasConv}
      messagingCaps={messagingCaps}
      startupSelected={startupSelected}
      promotedId={promotedId}
      paneHidden={!isDesktop && !paneOpen}
    />
  );

  return (
    <div className={cn('flex h-full min-h-0', isDesktop ? 'flex-row gap-0' : 'flex-col gap-3')}>
      <TasksListPane
        isDesktop={isDesktop}
        projectId={projectId}
        harnesses={harnesses}
        webMode={webMode}
        superagent={superagent}
        firstTurnHarnesses={firstTurnHarnesses}
        sessionsRef={sessionsRef}
        gate={terminal.gate}
        fb={fb}
        setSelectedId={setSelectedId}
        setPaneOpen={setPaneOpen}
        sessions={sessions}
        visibleSessions={visibleSessions}
        harnessFilter={harnessFilter}
        setHarnessFilter={setHarnessFilter}
        nameFilter={nameFilter}
        setNameFilter={setNameFilter}
        statuses={statuses}
        selectedId={selectedId}
        highlightId={highlightId}
        onSelect={focusSession}
        onRename={(id, title) => void sessionActions.onRename(id, title)}
        onDropDispatch={dispatchRun.onDropDispatch}
        onOpenTerminal={terminal.onOpenTerminal}
        openTerminalStateOf={terminal.openTerminalStateOf}
        onClosePane={terminal.handleClosePane}
        closePaneStateOf={terminal.closePaneStateOf}
        capabilities={messagingCaps === null ? null : capabilityMap}
        inflightOf={inflightOf}
        failedOf={failedOf}
        questionOf={questionOf}
        onAnswer={sessionActions.onAnswerQuestion}
        answerStateOf={sessionActions.answerStateOf}
        answerFor={sessionActions.answerFor}
        onSetAnswerFor={sessionActions.setAnswerFor}
        watchOf={watchOf}
        watchStateOf={watchControls.watchStateOf}
        onSubscribeWatch={watchControls.onSubscribeWatch}
        onUnwatch={watchControls.onUnwatch}
        onDelete={sessionActions.handleDeleteSession}
        deleteStateOf={sessionActions.deleteStateOf}
        archivedIds={archivedIds}
        archivedCount={archivedByProject[String(projectId)] ?? 0}
        onLoadArchived={loadArchived}
        refreshStatus={refreshStatus}
      />

      {/* 桌面：右栏 inline 常驻（对话，或没有对话面时的事件链） */}
      {isDesktop && (
        <div className="relative flex min-w-0 min-h-0 flex-1 flex-col">
          {detailPane}
        </div>
      )}

      {/* <lg：点会话 → 右栏全屏右侧滑出（同 paneEl），收起回列表。收起只藏不卸
          ——挂载态跟着走，再展开时草稿与已选图片都还在。 */}
      {!isDesktop && selectedId && (
        <TasksMobileDrawer
          selectedId={selectedId}
          selectedRow={selectedRow}
          activeStatus={activeStatus}
          paneOpen={paneOpen}
          onClose={() => setPaneOpen(false)}
        >
          {detailPane}
        </TasksMobileDrawer>
      )}

      {/* 拖拽执行确认 */}
      <Overlay
        open={dispatchRun.pendingRun != null}
        onClose={dispatchRun.cancelPendingRun}
        dismissible={false}
        closeOnBackdrop={false}
        zIndex={50}
        containerClassName="inset-0 z-50 flex items-center justify-center"
        backdrop="bg-black/60"
      >
        {dispatchRun.pendingRun && (
          <div className="w-80 rounded-lg border border-edge/[0.1] bg-neutral-900 p-4 shadow-xl">
            <p className="text-sm text-neutral-200">
              {t('hooks.runConfirm', {
                id: dispatchRun.pendingRun.dispatchId,
                session: dispatchRun.pendingRun.sessionLabel,
              })}
            </p>
            <div className="mt-4 flex justify-end gap-2">
              <button
                type="button"
                onClick={dispatchRun.cancelPendingRun}
                className="rounded-md px-3 py-1.5 text-xs text-neutral-400 hover:bg-edge/[0.06]"
              >
                {t('hooks.cancel')}
              </button>
              <button
                type="button"
                onClick={dispatchRun.confirmRun}
                className="rounded-md bg-blue-600/80 px-3 py-1.5 text-xs font-medium text-white hover:bg-blue-500"
              >
                {t('hooks.runConfirmYes')}
              </button>
            </div>
          </div>
        )}
      </Overlay>
      {/* 删会话确认弹窗：替代原生 window.confirm */}
      <ConfirmDialog
        open={sessionActions.deleteTarget !== null}
        title={t('tasks.deleteSession')}
        message={sessionActions.deleteTarget ? t('tasks.deleteConfirm', { id: sessionActions.deleteTarget.label }) : ''}
        confirmLabel={t('common.confirm')}
        onConfirm={sessionActions.confirmDeleteSession}
        onClose={() => sessionActions.setDeleteTarget(null)}
      />

      {/* 关 pane 确认弹窗：杀掉宿主进程，必须二次确认 */}
      <ConfirmDialog
        open={terminal.closePaneTarget !== null}
        title={t('tasks.closePaneTitle')}
        message={terminal.closePaneTarget ? t('tasks.closePaneConfirm', { id: terminal.closePaneTarget.label }) : ''}
        confirmLabel={t('common.confirm')}
        onConfirm={() => {
          if (terminal.closePaneTarget) terminal.runClosePane(terminal.closePaneTarget.sessionId);
        }}
        onClose={() => terminal.setClosePaneTarget(null)}
      />

      {/* 会话终端附加：项目开着多个终端时才弹窗选（列表按最近活跃排序） */}
      {terminalPicker && (
        <TerminalPicker
          targets={terminalPicker.targets}
          busy={fb.stateOf(`openTerm:${terminalPicker.sessionId}`) === 'loading'}
          projectId={sessions?.find((s) => s.sessionId === terminalPicker.sessionId)?.projectId ?? null}
          onPick={(targetId) => {
            const { sessionId } = terminalPicker;
            terminal.setTerminalPicker(null);
            terminal.runOpenTerminal(sessionId, targetId);
          }}
          onClose={() => terminal.setTerminalPicker(null)}
        />
      )}
    </div>
  );
});
