import { useEffect, useMemo, useRef, useState, type Dispatch, type SetStateAction } from 'react';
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
import { EAGER_BUDGET_PX, approxUnitHeight } from './conv-row-gate';
import { ConvFilterBar } from './conv-filter-bar';
import { ConvThreadView } from './conv-thread-view';
import { ConvComposer } from './conv-composer';
import { ConvSelectToolbar } from './conv-select-toolbar';
import { MarqueeText } from './conv-widgets';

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
  const [recapOpenFor, setRecapOpenFor] = useState<string | null>(null);
  const recapOpen = recapOpenFor === sessionId;
  const recapRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!recapOpen) return;
    const onPointerDown = (e: PointerEvent): void => {
      const host = recapRef.current;
      if (host && e.target instanceof Node && host.contains(e.target)) return;
      setRecapOpenFor(null);
    };
    window.addEventListener('pointerdown', onPointerDown, true);
    return () => window.removeEventListener('pointerdown', onPointerDown, true);
  }, [recapOpen]);
  const agentNames = useMemo(() => {
    const map = new Map<string, string>();
    for (const a of sessionActivity?.agents ?? []) {
      if (a.description) map.set(a.agentId, a.description);
    }
    return map;
  }, [sessionActivity]);
  const {
    filter, setFilter,
    entries, cacheReady, loadingEarlier,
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

  /** 对话渲染单元（含回退节点）+ 首屏预渲染起点：从尾部往前累计估算高度到
   *  EAGER_BUDGET_PX，这一段首帧即渲染（最新几条不做纯文本占位、不二次渲染）。 */
  const convUnitsList = useMemo(() => convUnits(visible), [visible]);
  const eagerFrom = useMemo(() => {
    let h = 0;
    let i = convUnitsList.length;
    while (i > 0 && h < EAGER_BUDGET_PX) {
      i--;
      h += approxUnitHeight(convUnitsList[i]!);
    }
    return i;
  }, [convUnitsList]);
  /** 手动展开/收起的账（键 → 展开）：不记 = 按「最新那条展开、更早的收起」默认。 */
  const [expanded, setExpanded] = useState<ReadonlyMap<string, boolean>>(() => new Map());
  const isOpen = (key: string): boolean =>
    expanded.get(key) ?? (key === newestAssistantKey || key === newestUserKey);
  const toggleOpen = (key: string): void =>
    setExpanded((prev) => new Map(prev).set(key, !isOpen(key)));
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

      {conv.recap && (
        <div
          ref={recapRef}
          className="shrink-0 border-b border-edge/[0.06] px-3 py-1 font-mono text-11 text-neutral-400"
        >
          {recapOpen ? (
            <div className="flex items-start gap-1.5">
              <span className="shrink-0 text-neutral-500">{t('tasks.convRecapTag')}</span>
              <div className="min-w-0 flex-1 whitespace-pre-wrap break-words leading-relaxed text-neutral-300">
                {conv.recap.text}
              </div>
            </div>
          ) : (
            <button
              type="button"
              onClick={() => setRecapOpenFor(sessionId)}
              className="flex w-full items-center gap-1.5 text-left"
              title={conv.recap.text}
            >
              <span className="shrink-0 text-neutral-500">{t('tasks.convRecapTag')}</span>
              <MarqueeText text={conv.recap.text} className="min-w-0 flex-1" />
            </button>
          )}
        </div>
      )}

      <ConvThreadView
        embedded={embedded}
        cacheReady={cacheReady}
        entries={entries}
        thread={thread}
        outbox={outbox}
        visible={visible}
        convUnitsList={convUnitsList}
        eagerFrom={eagerFrom}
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
        onOpenAnswer={onOpenAnswer}
        agentNames={agentNames}
        onOpenWidget={onOpenWidget}
      />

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
        inset={embedded}
      />
    </>
  );
}
