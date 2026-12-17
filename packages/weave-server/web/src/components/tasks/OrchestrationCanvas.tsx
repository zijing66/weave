import { useMemo } from 'react';
import '@xyflow/react/dist/style.css';
import { Plus } from 'lucide-react';
import type { ProjectRow, SessionRow } from '@/lib/api';
import { useT } from '@/i18n/I18nProvider';
import { useActionFeedback } from '@/lib/action-feedback';
import { useToast } from '@/components/Toast';
import { ConfirmDialog } from '@/components/ConfirmDialog';
import { useSessionStatus } from './session-status-store';
import { SessionMessages } from './SessionMessages';
import { addSessionNode } from './orchestration-graph';
import { useOrchRuns } from './use-orch-runs';
import { useOrchEdit } from './use-orch-edit';
import { useOrchOverview } from './use-orch-overview';
import { useOrchFlow } from './use-orch-flow';
import { OrchestrationSessionPicker } from './OrchestrationSessionPicker';
import { OrchestrationCronDialog } from './OrchestrationCronDialog';
import {
  useOrchCapabilities,
  useOrchDecisionConfigured,
  useOrchList,
  useOrchNotifyChannels,
} from './orchestration-canvas/use-orch-queries';
import { useOrchCanvasModel } from './orchestration-canvas/use-orch-canvas-model';
import { useOrchEditState } from './orchestration-canvas/use-orch-edit-state';
import { useOrchMessages } from './orchestration-canvas/use-orch-messages';
import { useOrchEnabledToggle } from './orchestration-canvas/use-orch-enabled-toggle';
import { useOrchCandidates } from './orchestration-canvas/use-orch-candidates';
import { useOrchNodeLabel } from './orchestration-canvas/orch-labels';
import { blankEditing } from './orchestration-canvas/orch-helpers';
import { OrchCanvasStage } from './orchestration-canvas/OrchCanvasStage';
import { OrchOverviewView } from './orchestration-canvas/OrchOverviewView';
import { OrchEditView } from './orchestration-canvas/OrchEditView';
import { OrchEditToolbar } from './orchestration-canvas/OrchEditToolbar';
import { OrchInspector } from './orchestration-canvas/OrchInspector';
import { OrchRunLog } from './orchestration-canvas/OrchRunLog';

/**
 * 编排画布（session-orchestration 重做版）：默认是**跨编排合并总览**——所有编排
 * 并成一张有向图（同一会话只摆一个节点，跨编排 n:n 扇入扇出，按层从左往右），
 * 只读；编排名/会话/项目筛选收窄它。编辑入口在**首节点卡片**上（点它编辑以它
 * 为入口的编排、或以它为入口新建）。选中某份编排后是编辑画布：图即编辑面。
 * 节点上的待回计数与边上的流动来自 hook 帧域的两条帧（`orchestration.run` /
 * `orchestration.delivery`，都带全量轻量态），不轮询、不新开 EventSource；
 * 下方是统一的运行日志（可筛选、可取消、可清理）。
 */
export function OrchestrationCanvas({
  projectId,
  projects,
}: {
  /** null = 全局视图（跨项目分组）；数字 = 项目视图（只列该项目的编排）。 */
  projectId: number | null;
  projects: ProjectRow[];
}) {
  const t = useT();
  const fb = useActionFeedback();
  const { show } = useToast();
  const { sessions, statuses } = useSessionStatus();
  const groupProjects = projectId == null;

  const sessionById = useMemo(() => {
    const m = new Map<string, SessionRow>();
    for (const s of sessions ?? []) m.set(s.sessionId, s);
    return m;
  }, [sessions]);

  const { promptLimits, capabilityMap } = useOrchCapabilities();
  const { list, setList, refreshList } = useOrchList(projectId);
  const decisionConfigured = useOrchDecisionConfigured();

  const editState = useOrchEditState({ projectId, list, sessionById, groupProjects, t });
  const {
    editing,
    setEditing,
    draft,
    dirty,
    order,
    patch,
    check,
    statusText,
    statusWarn,
    manualEntryChoices,
    needsProject,
    current,
    nextRunAt,
    canvasFull,
    setCanvasFull,
    sel,
    setSel,
    entryPick,
    setEntryPick,
    edgeInfo,
    setEdgeInfo,
    triggerText,
    setTriggerText,
    triggerEntries,
    setTriggerEntries,
    pickerOpen,
    setPickerOpen,
    cronOpen,
    setCronOpen,
    setEdgeError,
    confirmState,
    setConfirmState,
    selNode,
    selNodeKind,
    selEdge,
    selNodeOut,
  } = editState;

  const notifyChannels = useOrchNotifyChannels(editing != null);

  const {
    sessionQuery,
    setSessionQuery,
    projectQuery,
    setProjectQuery,
    orchQuery,
    setOrchQuery,
    lrMode,
    setLrMode,
    setGroupTouched,
    expandedGroups,
    visible,
    overview,
    canvasSessions,
    groupCounts,
    collapsedGroups,
    laidOverview,
    projectName,
  } = useOrchCanvasModel({
    projectId,
    projects,
    list,
    editing,
    draft,
    order,
    sessionById,
    groupProjects,
    t,
  });

  const { messagesTarget, setMessagesTarget, openMessages, onInterrupt, interruptStateOf } =
    useOrchMessages({ sessionById, capabilityMap, projectName, fb, t, show });

  // 运行日志域：分页/SSE 帧/liveRuns/flash/展开详情/清理取消（hook 自持）
  const {
    runs,
    runStatus,
    setRunStatus,
    runText,
    setRunText,
    expandedRunId,
    runDetail,
    runDetailError,
    liveRuns,
    flash,
    live,
    refreshRuns,
    toggleRun,
    clearRuns,
    cancelRun,
    runsEl,
    pull,
  } = useOrchRuns({
    projectId,
    order,
    list,
    fb,
    t,
    show,
    setConfirmState,
  });

  const canSave = !!draft && !!check?.ok && dirty && fb.stateOf('orch:save') !== 'loading';

  // 总览画布域：合并图节点/边 + 编辑入口手势（hook 自持）
  const {
    enterOrchestration,
    entryOrchestrations,
    pickEntry,
    overviewFlowNodes,
    overviewFlowEdges,
  } = useOrchOverview({
    overview,
    laidOverview,
    flash,
    list,
    setEditing,
    setEdgeInfo,
    setEntryPick,
    openMessages,
    expandedGroups,
    setGroupTouched,
    liveRuns,
    statuses,
    sessionById,
    projectName,
    lrMode,
    t,
  });

  // 编辑画布构建域：布局/边色调/flowNodes/flowEdges（hook 自持）
  const { laid, edgeTone, flowNodes, flowEdges } = useOrchFlow({
    visible,
    draft,
    editing,
    canvasSessions,
    groupProjects,
    collapsedGroups: collapsedGroups ?? new Set(),
    flash,
    sel,
    setSel,
    live,
    statuses,
    sessionById,
    groupCounts,
    setGroupTouched,
    projectName,
    openMessages,
    expandedGroups,
    t,
  });

  // 编辑面操作域：加边/连线/选边/保存/删除/触发/轮换/复制端点
  const { orchNodeIdOf, connectEdge, selectEdge, save, remove, trigger, rotate, copyEndpoint } =
    useOrchEdit({
      editing,
      setEditing,
      draft,
      patch,
      check,
      setEdgeError,
      setSel,
      laid,
      projectId,
      setList,
      triggerText,
      setTriggerText,
      triggerEntries,
      fb,
      t,
      show,
      setConfirmState,
      refreshRuns,
    });

  const toggleEnabled = useOrchEnabledToggle({ setList, fb, t });

  const candidates = useOrchCandidates(sessions, capabilityMap);

  const livePending = live
    ? Object.values(live.pendingCounts).reduce((sum, n) => sum + n, 0)
    : 0;

  /** 节点显示名：session 用会话标题，webhook/trigger 用端点角色名。 */
  const nodeLabel = useOrchNodeLabel(draft, sessionById, t);

  const sidePanel: 'inspector' | 'overview' | null =
    (selNode && draft) || selEdge
      ? 'inspector'
      : entryPick != null || edgeInfo != null
        ? 'overview'
        : null;

  return (
    <div className="space-y-3">
      {/* 画布（全屏 = 对话弹窗同款：fixed 贴满视口；放大钮在画布右上角，检查器开着时左移让位） */}
      <OrchCanvasStage
        canvasFull={canvasFull}
        onToggleFullscreen={() => setCanvasFull((v) => !v)}
        sidePanel={sidePanel}
      >
        {draft === null && (list === null || list.length === 0) ? (
          <div className="flex h-full flex-col items-center justify-center gap-2 px-6 text-center">
            <p className="text-xs text-neutral-600">
              {list === null ? t('hooks.loading') : t('orch.empty')}
            </p>
            {list !== null && list.length === 0 && (
              <button
                type="button"
                onClick={() => setEditing(blankEditing(projectId))}
                className="inline-flex items-center gap-1 rounded border border-edge/[0.1] px-2 py-1 text-11 text-neutral-300 transition-colors hover:bg-edge/[0.06]"
              >
                <Plus className="h-3 w-3" />
                {t('orch.new')}
              </button>
            )}
          </div>
        ) : draft === null && overview != null && overview.nodes.length > 0 ? (
          /* 总览（默认面）：所有编排合并成一张图，只读；编辑入口在首节点卡片上。 */
          <OrchOverviewView
            overviewFlowNodes={overviewFlowNodes}
            overviewFlowEdges={overviewFlowEdges}
            orchNodeIdOf={orchNodeIdOf}
            pickEntry={pickEntry}
            setEdgeInfo={setEdgeInfo}
            setEntryPick={setEntryPick}
            overview={overview}
            list={list}
            editing={editing}
            setEditing={setEditing}
            projectId={projectId}
            liveRuns={liveRuns}
            refreshList={refreshList}
            refreshRuns={refreshRuns}
            orchQuery={orchQuery}
            setOrchQuery={setOrchQuery}
            projectQuery={projectQuery}
            setProjectQuery={setProjectQuery}
            sessionQuery={sessionQuery}
            setSessionQuery={setSessionQuery}
            groupProjects={groupProjects}
            lrMode={lrMode}
            setLrMode={setLrMode}
            entryPick={entryPick}
            edgeInfo={edgeInfo}
            entryOrchestrations={entryOrchestrations}
            enterOrchestration={enterOrchestration}
            sessionById={sessionById}
            nodeLabel={nodeLabel}
          />
        ) : draft === null ? (
          <p className="flex h-full items-center justify-center px-6 text-center text-xs text-neutral-600">
            {t('orch.noMatch')}
          </p>
        ) : draft.nodes.length === 0 ? (
          <div className="flex h-full flex-col items-center justify-center gap-2 px-6 text-center">
            <p className="text-xs text-neutral-600">{t('orch.canvasEmpty')}</p>
            <button
              type="button"
              onClick={() => setPickerOpen(true)}
              className="inline-flex items-center gap-1 rounded border border-edge/[0.1] px-2 py-1 text-11 text-neutral-300 transition-colors hover:bg-edge/[0.06]"
            >
              <Plus className="h-3 w-3" />
              {t('orch.addNode')}
            </button>
          </div>
        ) : editing ? (
          <OrchEditView
            editingId={editing.id}
            flowNodes={flowNodes}
            flowEdges={flowEdges}
            orchNodeIdOf={orchNodeIdOf}
            connectEdge={connectEdge}
            selectEdge={selectEdge}
            setSel={setSel}
            setEdgeError={setEdgeError}
            statusText={statusText}
            statusWarn={statusWarn}
            edgeTone={edgeTone}
            toolbar={
              <OrchEditToolbar
                editing={editing}
                draft={draft}
                list={list}
                projects={projects}
                projectId={projectId}
                dirty={dirty}
                check={check}
                canSave={canSave}
                fb={fb}
                save={save}
                remove={remove}
                needsProject={needsProject}
                setEditing={setEditing}
                patch={patch}
                inspectorOpen={Boolean((selNode && draft) || selEdge)}
                groupProjects={groupProjects}
                projectQuery={projectQuery}
                setProjectQuery={setProjectQuery}
                sessionQuery={sessionQuery}
                setSessionQuery={setSessionQuery}
                setPickerOpen={setPickerOpen}
                manualEntryChoices={manualEntryChoices}
                triggerEntries={triggerEntries}
                setTriggerEntries={setTriggerEntries}
                nodeLabel={nodeLabel}
                triggerText={triggerText}
                setTriggerText={setTriggerText}
                trigger={trigger}
                current={current}
                setCronOpen={setCronOpen}
                live={live}
                livePending={livePending}
                refreshList={refreshList}
                refreshRuns={refreshRuns}
                visible={visible}
                onToggleEnabled={toggleEnabled}
              />
            }
            inspector={
              (selNode && draft) || selEdge ? (
                <OrchInspector
                  draft={draft}
                  editing={editing}
                  selNode={selNode}
                  selNodeKind={selNodeKind}
                  selEdge={selEdge}
                  selNodeOut={selNodeOut}
                  nodeLabel={nodeLabel}
                  sessionById={sessionById}
                  openMessages={openMessages}
                  patch={patch}
                  setSel={setSel}
                  decisionConfigured={decisionConfigured}
                  notifyChannels={notifyChannels}
                  fb={fb}
                  rotate={rotate}
                  copyEndpoint={copyEndpoint}
                />
              ) : null
            }
          />
        ) : null}
      </OrchCanvasStage>

      {/* 运行日志（统一视图：全局看全部，项目视图看该项目起的那些） */}
      <OrchRunLog
        runs={runs}
        runStatus={runStatus}
        setRunStatus={setRunStatus}
        runText={runText}
        setRunText={setRunText}
        expandedRunId={expandedRunId}
        runDetail={runDetail}
        runDetailError={runDetailError}
        toggleRun={toggleRun}
        clearRuns={clearRuns}
        cancelRun={cancelRun}
        runsEl={runsEl}
        pull={pull}
        projects={projects}
        projectName={projectName}
        nodeLabel={nodeLabel}
        fb={fb}
      />

      {pickerOpen && draft && (
        <OrchestrationSessionPicker
          sessions={candidates}
          projects={projects}
          selected={new Set(draft.nodes.filter((n) => n.kind === 'session').map((n) => n.id))}
          onPick={(sessionId) => patch((d) => addSessionNode(d, sessionId))}
          onClose={() => setPickerOpen(false)}
        />
      )}

      {/* 破坏性动作的应用内确认（原生 confirm/alert 不用）。 */}
      <ConfirmDialog
        open={confirmState != null}
        title={confirmState?.title ?? ''}
        message={confirmState?.message ?? ''}
        confirmLabel={confirmState?.confirmLabel ?? ''}
        onConfirm={() => confirmState?.action()}
        onClose={() => setConfirmState(null)}
      />

      {cronOpen && draft && (
        <OrchestrationCronDialog
          expr={draft.cron}
          nextRunAt={nextRunAt}
          onApply={(expression) => {
            patch((d) => ({ ...d, cron: expression }));
            setCronOpen(false);
          }}
          onClear={() => {
            patch((d) => ({ ...d, cron: null }));
            setCronOpen(false);
          }}
          onClose={() => setCronOpen(false)}
        />
      )}

      {messagesTarget && (
        <SessionMessages
          key={messagesTarget.sessionId}
          sessionId={messagesTarget.sessionId}
          projectId={messagesTarget.projectId}
          label={messagesTarget.label}
          projectLabel={messagesTarget.projectLabel}
          capability={messagesTarget.capability}
          promptLimits={promptLimits}
          minimized={messagesTarget.minimized}
          onInterrupt={onInterrupt}
          interruptStateOf={interruptStateOf}
          onMinimize={() => setMessagesTarget((prev) => (prev ? { ...prev, minimized: true } : prev))}
          onClose={() => setMessagesTarget(null)}
        />
      )}
    </div>
  );
}
