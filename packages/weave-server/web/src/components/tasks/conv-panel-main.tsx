import { useCallback, useMemo, useRef, useState, type Dispatch, type SetStateAction } from 'react';
import { Minus } from 'lucide-react';
import type {
  CommandInputModeRow,
  HarnessCommandRow,
  MessagingCapability,
  PromptLimits,
  SessionActivity,
} from '@/lib/api';
import type { ActionFeedback, ActionState } from '@/lib/action-feedback';
import { useT } from '@/i18n/I18nProvider';
import { TerminalPanes } from './term-panes/TerminalPanes';
import { TerminalView } from '@/components/TerminalView';
import { StatuslineBar } from './StatuslineBar';
import {
  commandModeOf,
  refSigilsOf,
  SIGIL_KEY,
  type CmdInfo,
  type CmdSigil,
} from './draft-editor';
import { convUnits } from './conv-stack';
import type { useConvThread } from './use-conv-thread';
import type { useDraftEditor } from './use-draft-editor';
import type { useConvSelect } from './use-conv-select';
import type { useConvShare } from './use-conv-share';
import type { useConvQueue } from './use-conv-queue';
import type { useSessionControls } from './use-session-controls';
import type { useConvPanelLayout } from './use-conv-panel-layout';
import type { useConvActions } from './use-conv-actions';
import type { useConvDialogState } from './use-conv-dialog-state';
import type { ConvWorktree } from './conv-panel-header';
import type { StagedFile } from './attach';
import { ConvFilterBar } from './conv-filter-bar';
import { ConvSearchHighlightProvider } from './conv-highlight';
import { ConvThreadView } from './conv-thread-view';
import { ConvComposer } from './conv-composer';
import { ConvSelectToolbar } from './conv-select-toolbar';

/** 对话面板主列：终端覆盖层、过滤行、气泡区、输入区与状态栏条（不含头部、
 *  活动列与浮层）。渲染单元、首屏预渲染起点、bash 队列账与展开账都在这里。 */
export function ConvPanelMain({
  sessionId,
  projectId,
  label,
  projectLabel,
  embedded,
  pane,
  poppedOut,
  paneTerminal,
  capability,
  promptLimits,
  asking,
  answerPending,
  staged,
  liveOpen,
  setLiveOpen,
  onModeClick,
  conv,
  editor,
  select,
  share,
  queue,
  controls,
  layout,
  actions,
  dialogs,
  commands,
  inputModes,
  commandInfoOf,
  hasPanelPanes,
  worktree,
  webTerminal,
  fb,
  onOpenSide,
  onOpenChain,
  onOpenPaneChain,
  onOpenExtExec,
  activityShown,
  onToggleActivity,
  widgetCount,
  onOpenWidget,
  sessionActivity,
  onMinimize,
  onOpenAnswer,
  quoteSel,
  onQuote,
  interruptState,
  coarse,
}: {
  sessionId: string;
  projectId: number;
  label: string;
  projectLabel: string;
  embedded?: boolean;
  pane?: boolean;
  poppedOut?: boolean;
  paneTerminal?: { instanceId: string; onClose: () => void } | null;
  capability: MessagingCapability;
  promptLimits: PromptLimits | null;
  asking: boolean;
  answerPending: boolean;
  staged: StagedFile[];
  liveOpen: boolean;
  setLiveOpen: Dispatch<SetStateAction<boolean>>;
  onModeClick: () => void;
  conv: ReturnType<typeof useConvThread>;
  editor: ReturnType<typeof useDraftEditor>;
  select: ReturnType<typeof useConvSelect>;
  share: ReturnType<typeof useConvShare>;
  queue: ReturnType<typeof useConvQueue>;
  controls: ReturnType<typeof useSessionControls>;
  layout: ReturnType<typeof useConvPanelLayout>;
  actions: ReturnType<typeof useConvActions>;
  dialogs: ReturnType<typeof useConvDialogState>;
  commands: HarnessCommandRow[] | null;
  inputModes: CommandInputModeRow[];
  commandInfoOf: (sigil: CmdSigil, name: string) => CmdInfo | undefined;
  hasPanelPanes: boolean;
  worktree: ConvWorktree | null | undefined;
  webTerminal?: { available: boolean; onOpen: () => void } | null;
  fb: ActionFeedback;
  onOpenSide: () => void;
  onOpenChain?: () => void;
  onOpenPaneChain: () => void;
  onOpenExtExec: () => void;
  activityShown: boolean;
  onToggleActivity: () => void;
  widgetCount: number;
  onOpenWidget: (key: string) => void;
  sessionActivity: SessionActivity | null;
  onMinimize?: () => void;
  onOpenAnswer: () => void;
  quoteSel: string | null;
  onQuote: () => void;
  interruptState: ActionState;
  coarse: boolean;
}) {
  const t = useT();
  const agentNames = useMemo(() => {
    const map = new Map<string, string>();
    for (const a of sessionActivity?.agents ?? []) {
      if (a.description) map.set(a.agentId, a.description);
    }
    return map;
  }, [sessionActivity]);
  const agentModels = useMemo(() => {
    const map = new Map<string, string>();
    for (const a of sessionActivity?.agents ?? []) {
      if (a.model) map.set(a.agentId, a.model);
    }
    return map;
  }, [sessionActivity]);
  const {
    filter, setFilter,
    textFilter, setTextFilter,
    entries, cacheReady, loadingEarlier, headDone, loadEarlier,
    thread, outbox, visible, newestAssistantKey, newestUserKey, now,
    error,
    threadRef,
    contentRef,
    stick, atBottom, lastScroll, lastAnchor, anchorAtTop, userScrolled, touching,
    cancelScrollRestore,
    compacting, interrupted, generating, failed, liveText, liveEvent,
    pull,
    refreshMessages,
  } = conv;
  const {
    selecting, setSelecting, picked, setPicked,
    allPicked, toggleAll, togglePick, groupPickedCount, groupAllPicked, toggleGroup,
    rowProps, cancelTap,
  } = select;
  const { stageFiles, unstage, queueActions } = queue;
  const { openShareMenu } = share;
  const {
    sessionRow: controlsRow, modeNames, modelNames, effortLevels, availableEffortLevels,
    currentMode, contextLabel, contextPercent, modePending, modeTint,
    applyModel, applyEffort, modelOptions, modelValue, modelDisplay,
  } = controls;
  const {
    inputRows, onRowsDown, onRowsMove, onRowsUp,
    sendKey, setSendKey, sendKeyMenu, setSendKeyMenu, sendCombo, newlineCombo,
    escCooldown: escLeft, ctrlCCooldown: ctrlCLeft,
  } = layout;
  const {
    submit, reconcilePlaced, retryWorktreeMerge, dispatchWorktreeRepair,
    requestClose, interruptNow, pressCtrlC, pressEnter,
  } = actions;
  const { setLightbox, setPicker } = dialogs;

  const convUnitsList = useMemo(() => convUnits(visible), [visible]);
  /** 手动展开/收起的账（键 → 展开）：不记 = 最新那条系统回复展开；最新用户气泡
   *  只在仍是尾条（还没开始回话）时展开，助手一回话就及时折叠，与更早的回复同规。 */
  const [expanded, setExpanded] = useState<ReadonlyMap<string, boolean>>(() => new Map());
  const userTailOpen = newestUserKey != null && thread[thread.length - 1]?.key === newestUserKey;
  const textFilterActive = textFilter.trim() !== '';
  const newestRef = useRef({ assistant: newestAssistantKey, user: newestUserKey, userTailOpen, textFilterActive });
  newestRef.current = { assistant: newestAssistantKey, user: newestUserKey, userTailOpen, textFilterActive };
  const isOpen = useCallback(
    (key: string): boolean =>
      expanded.get(key) ??
      (textFilterActive || key === newestAssistantKey || (key === newestUserKey && userTailOpen)),
    [expanded, newestAssistantKey, newestUserKey, userTailOpen, textFilterActive],
  );
  const toggleOpen = useCallback((key: string): void => {
    setExpanded((prev) => {
      const cur =
        prev.get(key) ??
        (newestRef.current.textFilterActive ||
          key === newestRef.current.assistant ||
          (key === newestRef.current.user && newestRef.current.userTailOpen));
      return new Map(prev).set(key, !cur);
    });
  }, []);
  /** 「滚到最下」按钮：距底超过一屏小半（240px）才显。 */
  const [showJump, setShowJump] = useState(false);
  /** 队列气泡里展开看全文的那一行（多条时每行一句，点开才完整）。 */
  const [openQueued, setOpenQueued] = useState<string | null>(null);

  /** 队列里哪些行是 bash 命令（`!`）：容器配色与行分隔线共用这一份。 */
  const bashQueueIds = useMemo(
    () =>
      new Set(
        outbox.filter((m) => commandModeOf(m.text, inputModes)?.kind === 'bash').map((m) => m.id),
      ),
    [outbox, inputModes],
  );
  /** placeholder 上的引用块触发符：只摆这个 harness 真能敲出来的。 */
  const refHints = useMemo(
    () =>
      refSigilsOf(capability.pathRefs, inputModes, commands).map(
        (sigil) => `${sigil} ${t(SIGIL_KEY[sigil] ?? 'tasks.sigilSession')}`,
      ),
    [capability.pathRefs, inputModes, commands, t],
  );

  return (
    <>
      {embedded && !pane && !poppedOut && hasPanelPanes && (
        <div className="absolute inset-0 z-30 flex flex-col overflow-hidden rounded bg-neutral-900">
          <TerminalPanes slot="panel" projectId={projectId} projectLabel={projectLabel} sessionId={sessionId} />
        </div>
      )}
      {pane && paneTerminal && (
        <div className="absolute inset-0 z-30 flex flex-col overflow-hidden rounded bg-neutral-900">
          <div className="flex shrink-0 items-center gap-2 border-b border-edge/[0.06] bg-neutral-900/80 px-2 py-1 text-10 text-neutral-500">
            <span className="min-w-0 truncate">{label}</span>
            <button
              type="button"
              aria-label={t('tasks.webTerminalClose')}
              onClick={paneTerminal.onClose}
              className="ml-auto shrink-0 rounded p-0.5 text-neutral-600 transition-colors hover:bg-edge/[0.06] hover:text-neutral-300"
            >
              <Minus className="size-3" />
            </button>
          </div>
          <TerminalView instanceId={paneTerminal.instanceId} />
        </div>
      )}

      <ConvFilterBar
        filter={filter}
        setFilter={setFilter}
        textFilter={textFilter}
        setTextFilter={setTextFilter}
        harness={capability.harness}
        unitCount={convUnitsList.filter((u) => u.kind !== 'rewind').length}
        embedded={embedded}
        pane={pane}
        capability={capability}
        webTerminal={webTerminal}
        onOpenSide={onOpenSide}
        onOpenChain={onOpenChain}
        onOpenPaneChain={onOpenPaneChain}
        onOpenExtExec={onOpenExtExec}
        worktree={worktree}
        fb={fb}
        onRetryWorktree={retryWorktreeMerge}
        onRepairWorktree={dispatchWorktreeRepair}
        sessionId={sessionId}
        activityShown={activityShown}
        onToggleActivity={onToggleActivity}
        widgetCount={widgetCount}
        sessionActivity={sessionActivity}
        onMinimize={onMinimize}
        onRequestClose={requestClose}
      />

      <ConvSearchHighlightProvider query={textFilter}>
      <ConvThreadView
        embedded={embedded}
        recap={conv.recap?.text ?? null}
        cacheReady={cacheReady}
        entries={entries}
        thread={thread}
        outbox={outbox}
        windowAnchorKey={conv.windowAnchorKey}
        visible={visible}
        convUnitsList={convUnitsList}
        loadingEarlier={loadingEarlier}
        answerPending={answerPending}
        generating={generating}
        interrupted={interrupted}
        failed={failed}
        compacting={compacting}
        liveText={liveText}
        liveEvent={liveEvent}
        liveOpen={liveOpen}
        setLiveOpen={setLiveOpen}
        showJump={showJump}
        setShowJump={setShowJump}
        sessionId={sessionId}
        coarse={coarse}
        selecting={selecting}
        picked={picked}
        isOpen={isOpen}
        toggleOpen={toggleOpen}
        rowProps={rowProps}
        groupPickedCount={groupPickedCount}
        groupAllPicked={groupAllPicked}
        toggleGroup={toggleGroup}
        togglePick={togglePick}
        cancelTap={cancelTap}
        commandInfoOf={commandInfoOf}
        setLightbox={setLightbox}
        fb={fb}
        refreshMessages={refreshMessages}
        queueActions={queueActions}
        bashQueueIds={bashQueueIds}
        openQueued={openQueued}
        setOpenQueued={setOpenQueued}
        now={now}
        threadRef={threadRef}
        contentRef={contentRef}
        stick={stick}
        userScrolled={userScrolled}
        touching={touching}
        atBottom={atBottom}
        lastScroll={lastScroll}
        lastAnchor={lastAnchor}
        anchorAtTop={anchorAtTop}
        cancelScrollRestore={cancelScrollRestore}
        pull={pull}
        onNearTop={() => {
          if (!cacheReady || loadingEarlier || headDone) return;
          void loadEarlier();
        }}
        onOpenAnswer={onOpenAnswer}
        agentNames={agentNames}
        agentModels={agentModels}
        harness={capability.harness}
        projectId={projectId}
        onOpenWidget={onOpenWidget}
      />
      </ConvSearchHighlightProvider>

      {/* 分界拖拽手柄：贴在**对话区的下边线**上（拖动 = 调对话区大小，输入区
          让位/收回）。负边距吃掉 flex gap，常显不添空隙；pointer capture +
          touch-none，移动端同款。 */}
      <div
        role="separator"
        aria-label={t('tasks.msgResizeInput')}
        onPointerDown={onRowsDown}
        onPointerMove={onRowsMove}
        onPointerUp={onRowsUp}
        onPointerCancel={onRowsUp}
        className="group -my-1 flex h-3 shrink-0 cursor-ns-resize touch-none items-center justify-center"
      >
        <span className="h-0.5 w-8 rounded-full bg-edge/[0.12] transition-colors group-hover:bg-blue-500/50" />
      </div>

      {error && (
        <p className="mt-1 shrink-0 rounded border border-red-500/30 bg-red-950/30 px-2 py-1 text-11 text-red-300">
          {error}
        </p>
      )}

      {selecting ? (
        <ConvSelectToolbar
          sessionId={sessionId}
          fb={fb}
          pickedCount={picked.size}
          threadLength={thread.length}
          allPicked={allPicked}
          shareMenuUp={select.menu?.kind === 'share' && select.menu.up}
          onToggleAll={toggleAll}
          onOpenShareMenu={openShareMenu}
          onCancel={() => {
            setSelecting(false);
            setPicked(new Set());
          }}
        />
      ) : (
        <ConvComposer
          sessionId={sessionId}
          capability={capability}
          promptLimits={promptLimits}
          asking={asking}
          attachKinds={capability.attachKinds ?? []}
          staged={staged}
          stageFiles={stageFiles}
          unstage={unstage}
          setLightbox={setLightbox}
          setPicker={setPicker}
          editor={editor}
          inputModes={inputModes}
          refHints={refHints}
          inputRows={inputRows}
          sendKey={sendKey}
          setSendKey={setSendKey}
          sendKeyMenu={sendKeyMenu}
          setSendKeyMenu={setSendKeyMenu}
          sendCombo={sendCombo}
          newlineCombo={newlineCombo}
          submit={submit}
          reconcilePlaced={reconcilePlaced}
          fb={fb}
          modeNames={modeNames}
          modelNames={modelNames}
          effortLevels={effortLevels}
          availableEffortLevels={availableEffortLevels}
          currentMode={currentMode}
          modePending={modePending}
          modeTint={modeTint}
          contextLabel={contextLabel}
          contextPercent={contextPercent}
          modelOptions={modelOptions}
          modelValue={modelValue}
          applyModel={applyModel}
          controlsRow={controlsRow}
          applyEffort={applyEffort}
          onModeClick={onModeClick}
          quoteSel={quoteSel}
          onQuote={onQuote}
          interruptState={interruptState}
          escCooldown={escLeft}
          onEscClick={interruptNow}
          ctrlCCooldown={ctrlCLeft}
          onCtrlC={pressCtrlC}
          onPressEnter={pressEnter}
        />
      )}

      {/* 状态栏条（输入框下方、贴底边）：只读，配置入口在个性化配置里；
          一块都渲染不出（配置里的块都要宿主 stdin 字段）就不摆（见 StatuslineBar）。 */}
      <StatuslineBar
        projectId={projectId}
        sessionName={controlsRow?.title ?? label}
        model={modelDisplay}
        effort={controlsRow?.effort ?? null}
        contextTokens={controlsRow?.contextTokens ?? null}
        contextPercent={contextPercent}
        contextWindow={controlsRow?.contextWindow ?? null}
        inset={embedded}
      />
    </>
  );
}
