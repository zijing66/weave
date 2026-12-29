import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useT } from '@/i18n/I18nProvider';
import { cn } from '@/lib/utils';
import { useToast } from '@/components/Toast';
import { useTermPanes } from './term-panes/term-pane-store';
import { Overlay } from '@/components/ui/overlay';
import { useUiMode } from '@/lib/ui-mode';
import { useTheme } from '@/lib/theme';
import { useSessionActivity } from './use-session-activity';
import { useActionFeedback } from '@/lib/action-feedback';
import { useHarnessCatalog } from '@/lib/harness-catalog';
import type { HarnessDescriptor } from '@/lib/api';
import { useSessionStatusSelector } from './session-status-store';
import type { SessionStatus } from './session-status';
import { setConvScreenOpen } from '@/lib/conv-screen';
import { useSessionScopeOrNull } from './session-scope';
import { useConvThread } from './use-conv-thread';
import { useDraftEditor } from './use-draft-editor';
import { useConvSelect } from './use-conv-select';
import { useConvShare } from './use-conv-share';
import { useConvQueue } from './use-conv-queue';
import { useSessionControls } from './use-session-controls';
import { useConvWindow } from './use-conv-window';
import { attachedFilesFrom, type StagedFile } from './attach';
import { requeueSharedFiles, subscribeSharedFiles, takeSharedFiles } from '@/lib/share-target';
import { editsWindowOf, sessionWidgetToolTabsOf } from './conv-model';
import type { CmdInfo, CmdSigil } from './draft-editor';
import { useConvCommands } from './use-conv-commands';
import { useConvPanelLayout } from './use-conv-panel-layout';
import { useConvQuote } from './use-conv-quote';
import { useConvShuttle } from './use-conv-shuttle';
import { useConvDialogState } from './use-conv-dialog-state';
import { useConvActions } from './use-conv-actions';
import { useConvDraftHandoff } from './use-conv-draft-handoff';
import { useConvInteractions } from './use-conv-interactions';
import { ConvPanelMain } from './conv-panel-main';
import { ConvPanelHeader } from './conv-panel-header';
import { ConvActivityPane, type SidePaneTab } from './conv-activity-pane';
import { PinnedWidgetCallProvider } from './conv-widget-pane';
import { consumePreviewTab, usePreviewTabPending } from '@/components/preview/session-preview-store';
import { ConvPanelOverlays } from './conv-panel-overlays';
import type { SessionMessagesProps } from './session-messages-props';

/**
 * 会话对话：双向时间线 = 用户投递的消息 + 每轮 Stop 的最终总结，外加还
 * 没落进事件流的在途投递行（含暂停闸成因的重发入口）。历史就是既有的事件
 * 流本身——**不落库、不复制存储**，前端翻页直接查事件（`types` 只取开/闭
 * 轮两类，不拉整条事件链），翻过的页留在组件状态里，向上滚到顶再取更早。
 * 投递无模式选择——服务端恒走 prompt 通道全自动（原生 SendMessage 中继 →
 * 终端 send-text 降级 → 未开会话积压队列），故 web 不展示也不传 mode。
 * 刷新挂 SSE 总线的 hook 订阅（开/闭轮事件 + message.*，sessionId 定向），
 * 不新开轮询。两种形态共用同一份面板：任务视图右栏嵌入（`embedded`，事件链
 * 改从头部那枚按钮开弹窗），编排画布仍是浮窗。
 */
function SessionMessagesInner(props: SessionMessagesProps) {
  const t = useT();
  const catalog = useHarnessCatalog();
  const descriptor = catalog.get(props.capability.harness);
  if (!descriptor) {
    return (
      <div className="flex flex-1 items-center justify-center p-4 text-xs text-neutral-500">
        {catalog.settled
          ? t('hooks.loadFailed', { error: String(catalog.error ?? props.capability.harness) })
          : t('hooks.loading')}
      </div>
    );
  }
  return <SessionMessagesContent {...props} descriptor={descriptor} />;
}

const EMPTY_STATUSES: ReadonlyMap<string, SessionStatus> = new Map();

const sameSessionMessagesProps = (a: SessionMessagesProps, b: SessionMessagesProps): boolean =>
  a.sessionId === b.sessionId &&
  a.projectId === b.projectId &&
  a.label === b.label &&
  a.projectLabel === b.projectLabel &&
  a.capability === b.capability &&
  a.promptLimits === b.promptLimits &&
  a.answerPending === b.answerPending &&
  a.minimized === b.minimized &&
  a.poppedOut === b.poppedOut &&
  a.embedded === b.embedded &&
  a.pane === b.pane &&
  a.headerCursor === b.headerCursor &&
  a.onInterrupt === b.onInterrupt &&
  a.interruptStateOf(a.sessionId) === b.interruptStateOf(b.sessionId) &&
  (a.webTerminal?.available ?? false) === (b.webTerminal?.available ?? false) &&
  (a.paneTerminal?.instanceId ?? null) === (b.paneTerminal?.instanceId ?? null);

export const SessionMessages = memo(SessionMessagesInner, sameSessionMessagesProps);

function SessionMessagesContent({
  sessionId,
  projectId,
  label,
  projectLabel,
  capability,
  promptLimits,
  answerPending: answerPendingProp,
  onOpenAnswer,
  onInterrupt,
  interruptStateOf,
  minimized,
  poppedOut,
  onMinimize,
  onClose,
  embedded,
  onOpenChain,
  webTerminal,
  onPopout,
  pane,
  onFrameReclaim,
  onFrameClose,
  headerCursor,
  paneTerminal,
  descriptor,
}: SessionMessagesProps & { descriptor: HarnessDescriptor }) {
  const t = useT();
  const { show } = useToast();
  const fb = useActionFeedback();
  const theme = useTheme();
  const dialogs = useConvDialogState();
  const {
    sideOpen, setSideOpen, extExecOpen, setExtExecOpen, paneChainOpen, setPaneChainOpen,
    shareOpen, setShareOpen, rewindOpen, setRewindOpen, paneAnswerOpen, setPaneAnswerOpen,
    editsOpen, setEditsOpen, usageOpen, setUsageOpen, editsRange, setEditsRange,
    usageRange, setUsageRange, picker, setPicker, lightbox, setLightbox,
    fullscreen, setFullscreen, confirming, setConfirming, confirmMode, setConfirmMode,
  } = dialogs;

  const selected = useSessionStatusSelector(
    (v) => ({
      row: v.sessions?.find((s) => s.sessionId === sessionId) ?? null,
      status: v.statuses.get(sessionId),
      modelCatalog: v.modelCatalog,
      hasQuestion: v.questions.has(sessionId),
      refresh: v.refresh,
    }),
    (a, b) =>
      a.row === b.row &&
      a.status === b.status &&
      a.modelCatalog === b.modelCatalog &&
      a.hasQuestion === b.hasQuestion &&
      a.refresh === b.refresh,
    sessionId,
  );
  /** 会话域缝：pane 形态走单会话域（结构隔离，pane 互不影响——见 session-scope.tsx），
   *  嵌入态走全局状态总线。两 hook 都调用再择值（不条件调用 hooks）。 */
  const scope = useSessionScopeOrNull();
  const sessionRow = pane ? (scope?.sessionRow ?? null) : selected.row;
  const status = pane ? scope?.status : selected.status;
  const modelCatalog = pane ? (scope?.modelCatalog ?? selected.modelCatalog) : selected.modelCatalog;
  /** pane 形态的「重拉」：会话域 refreshRow（行+目录），包成全局 refresh 的签名。 */
  const paneRefresh = useCallback(async (): Promise<string | null> => {
    await scope?.refreshRow();
    return null;
  }, [scope?.refreshRow]);
  /** 挂着待答问题时宿主在等键盘（模态框），此刻发的消息既送不进去也容易打乱作答
   *  ⇒ 整个输入面（输入框与同排按钮）置灰。pane 形态的问题清单在会话域
   *  （session-scope 的 sessionQuestions 订阅），嵌入态走全局状态总线。 */
  const paneEntry = pane ? scope?.question ?? null : null;
  // 本会话的 panel 终端 pane（Web 终端盖在气泡区的账；pane 与会话同生命周期）
  const termPanes = useTermPanes();
  const panelPaneIds = useMemo(
    () =>
      Object.values(termPanes.panes).filter(
        (p) => p.slot === 'panel' && p.sessionId === sessionId && !p.minimized,
      ),
    [termPanes.panes, sessionId],
  );
  const asking = pane ? paneEntry != null : selected.hasQuestion;
  const answerPending = pane ? asking : answerPendingProp ?? false;
  // 对话数据域：翻页/SSE 增量/投递认领/贴底跟随（数据形状与刷新节奏都在 hook 里）
  const conv = useConvThread({
    sessionId,
    projectId,
    descriptor,
    sessionStatus: pane ? scope?.status : selected.status,
    answerPending: answerPending === true,
    minimized,
  });
  const {
    thread, newestQueuedId, threadRef, lastAnchor, stick,
    refreshMessages, setMessages, reload,
  } = conv;

  const uiMode = useUiMode();
  const layoutMode = uiMode.layout;
  const inputMode = uiMode.input;
  const isDesktop = layoutMode === 'desktop';
  const coarse = inputMode === 'touch';

  /** 会话活动右栏（桌面同屏列 / 平板与窄窗 flex 到对话框下方 / 移动布局 modal）。
   *  桌面默认打开；平板与移动布局默认不激活，手动点开。用户覆盖态跨档位保留。 */
  const { activity: sessionActivity, phase: activityPhase } = useSessionActivity(sessionId);
  const activityDefault = layoutMode === 'desktop' && inputMode !== 'touch';
  const [activityOverride, setActivityOverride] = useState<boolean | null>(null);
  const activityOpen = activityOverride ?? activityDefault;
  const setActivityOpen = useCallback(
    (next: boolean | ((prev: boolean) => boolean)) => {
      setActivityOverride((prev) => {
        const base = prev ?? activityDefault;
        return typeof next === 'function' ? next(base) : next;
      });
    },
    [activityDefault],
  );
  /** 移动端返回层级（spec §2.3）：面板处于详情下钻时第一次返回回列表、第二次才关面板
   *  ——面板内部把「退回列表」函数填进这个 ref，返回键处理读它判层级。 */
  const activityMobileBackRef = useRef<(() => boolean) | null>(null);
  // 终端覆盖层与活动列同开时宽度打架：终端 open 时活动列让位——只把让位记进
  // 活动列的显隐条件（activityOpen 状态不动），终端关掉后列自动回来（保持展开）。
  // pane 形态（弹出窗）的 paneTerminal 覆盖同样让位：终端该与对话主窗一致，盖住
  // 活动列所在整块。
  const terminalOpen = (embedded && !pane && panelPaneIds.length > 0) || (!!pane && !!paneTerminal);
  const activityShown = activityOpen && !terminalOpen;

  /** 实时卡片：右列每个卡片工具一个页签，页签内按调用历史切换实例（旧实例只读）。 */
  const allWidgetTabs = useMemo(() => sessionWidgetToolTabsOf(conv.widgets), [conv.widgets]);
  const [closedWidgetAt, setClosedWidgetAt] = useState<Record<string, number>>({});
  const allWidgetTabsRef = useRef(allWidgetTabs);
  useEffect(() => {
    allWidgetTabsRef.current = allWidgetTabs;
  }, [allWidgetTabs]);
  const widgetTabs = useMemo(
    () => allWidgetTabs.filter((tab) => closedWidgetAt[tab.key] === undefined || tab.latestAt > (closedWidgetAt[tab.key] ?? Infinity)),
    [allWidgetTabs, closedWidgetAt],
  );
  const [sideTab, setSideTab] = useState<SidePaneTab>('activity');
  const [activeWidgetKey, setActiveWidgetKey] = useState<string | null>(null);
  const [activeWidgetCallId, setActiveWidgetCallId] = useState<string | null>(null);
  const closeWidget = useCallback((key: string) => {
    const tab = allWidgetTabsRef.current.find((t) => t.key === key);
    setClosedWidgetAt((prev) => ({ ...prev, [key]: tab?.latestAt ?? 0 }));
    setActiveWidgetKey((prev) => (prev === key ? null : prev));
    setActiveWidgetCallId((prev) => (prev && tab?.history.some((h) => h.callId === prev) ? null : prev));
  }, []);
  const openWidget = useCallback((callId: string) => {
    const tab = allWidgetTabsRef.current.find((t) => t.history.some((h) => h.callId === callId));
    if (!tab) return;
    setClosedWidgetAt((prev) => {
      if (!(tab.key in prev)) return prev;
      const next = { ...prev };
      delete next[tab.key];
      return next;
    });
    setActiveWidgetKey(tab.key);
    setActiveWidgetCallId(callId === tab.latest.callId ? null : callId);
    setSideTab('widgets');
    setActivityOpen(true);
  }, []);
  const selectWidgetTab = useCallback((key: string) => {
    setActiveWidgetKey(key);
    setActiveWidgetCallId(null);
  }, []);
  const selectWidgetCall = useCallback((callId: string) => {
    const tab = widgetTabs.find((t) => t.key === activeWidgetKey) ?? widgetTabs[widgetTabs.length - 1];
    setActiveWidgetCallId(tab && callId === tab.latest.callId ? null : callId);
  }, [widgetTabs, activeWidgetKey]);
  useEffect(() => {
    setClosedWidgetAt({});
    setActiveWidgetKey(null);
    setActiveWidgetCallId(null);
    setSideTab('activity');
  }, [sessionId]);
  const pinnedWidgetCallId = useMemo(() => {
    if (!activityShown || sideTab !== 'widgets') return null;
    const tab = widgetTabs.find((item) => item.key === activeWidgetKey) ?? widgetTabs[widgetTabs.length - 1];
    if (!tab) return null;
    return (activeWidgetCallId
      ? tab.history.find((entry) => entry.callId === activeWidgetCallId) ?? tab.latest
      : tab.latest
    ).callId;
  }, [activityShown, sideTab, widgetTabs, activeWidgetKey, activeWidgetCallId]);
  const previewTabPending = usePreviewTabPending(sessionId);
  useEffect(() => {
    if (!previewTabPending) return;
    setSideTab('preview');
    setActivityOpen(true);
    consumePreviewTab(sessionId);
  }, [previewTabPending, sessionId, setActivityOpen]);

  /** 本条待发的附件（上传中/已落盘/失败三态都在这一份里）；发走或关弹窗即清。 */
  const [staged, setStaged] = useState<StagedFile[]>([]);
  /** 生成中状态条点开的「本轮在跑什么」展开面；null = 收起。回合收尾自动关。 */
  const [liveOpen, setLiveOpen] = useState(false);
  useEffect(() => {
    if (liveOpen && !conv.generating) setLiveOpen(false);
  }, [liveOpen, conv.generating]);

  /** `/` 命令候选与输入形态表（归 harness 能力面，随候选一起下发）。 */
  const { commands, inputModes } = useConvCommands(sessionId);
  /** 触发符 + 名字 → 候选：胶囊颜色（skill 红 / 官方命令黄）与「句中能不能认」
   *  都按它判；同名不同触发符的两条互不覆盖。 */
  const commandInfoOf = useCallback(
    (sigil: CmdSigil, name: string): CmdInfo | undefined => {
      const hit = (commands ?? []).find((c) => c.name === name && (c.sigil ?? '/') === sigil);
      return hit ? { source: hit.source, sigil, inline: hit.inline } : undefined;
    },
    [commands],
  );

  // 草稿编辑器域：contenteditable 的全部 DOM 手术与草稿持久化（hook 自持 draft 镜像）
  const editor = useDraftEditor({
    sessionId,
    commands,
    commandInfoOf,
    staged,
    setStaged,
    picker,
    setPicker,
  });
  const {
    draft, setDraft, draftRef,
    sessionPickerOpen, setSessionPickerOpen,
    insertText, buildChip, buildCmdChip, buildAttachChip, insertAttach,
    insertRefs,
    closePicker, insertSessionTarget, closeSessionPicker,
    buildSessionChip, insertProjectTarget, buildProjectChip,
    setDraftText,
  } = editor;

  const shuttleSlice = useSessionStatusSelector(
    (v) =>
      sessionPickerOpen
        ? { sessions: v.sessions, statuses: v.statuses }
        : { sessions: null, statuses: EMPTY_STATUSES },
    (a, b) => a.sessions === b.sessions && a.statuses === b.statuses,
    `${sessionId}|${sessionPickerOpen ? 1 : 0}`,
  );
  const shuttle = useConvShuttle({
    sessionId,
    projectId,
    pane,
    sessions: shuttleSlice.sessions,
    sessionRow,
    sessionPickerOpen,
    insertSessionTarget,
    insertProjectTarget,
    setSessionPickerOpen,
  });

  // 附件暂存 + 发送队列域：选文件把关/上传/撤格，发送/出队/队列行操作
  const queue = useConvQueue({
    sessionId,
    attachKinds: capability.attachKinds ?? [],
    promptLimits,
    staged,
    setStaged,
    draftRef,
    setDraft,
    setDraftText,
    insertAttach,
    stick,
    fb,
    t,
    show,
    refreshMessages,
    setMessages,
    newestQueuedId,
  });
  const { stageFiles, unstage, send } = queue;
  const stageFilesRef = useRef(stageFiles);
  stageFilesRef.current = stageFiles;
  useEffect(() => {
    if (poppedOut) return;
    let cancelled = false;
    const deliver = (): void => {
      void takeSharedFiles(sessionId).then((files) => {
        if (files.length === 0) return;
        if (cancelled) {
          requeueSharedFiles(sessionId, files);
          return;
        }
        stageFilesRef.current(files);
      });
    };
    deliver();
    const unsubscribe = subscribeSharedFiles(sessionId, deliver);
    return () => {
      cancelled = true;
      unsubscribe();
    };
  }, [sessionId, poppedOut]);

  // 会话控制面（执行模式/模型/effort）：显示恒为「最后已知」，切换只标本地乐观态
  const controls = useSessionControls({
    sessionId,
    descriptor,
    sessionRow: sessionRow ?? undefined,
    modelCatalog,
    fb,
    t,
    show,
    refresh: pane ? paneRefresh : selected.refresh,
  });
  const { sessionRow: controlsRow, cycleMode } = controls;

  // 浮窗几何域：尺寸/位移记忆、拖角缩放、标题栏拖动、全屏快照
  const windowState = useConvWindow({
    embedded,
    isDesktop,
    fullscreen,
    setFullscreen,
    draftRef,
    setDraft,
    buildChip,
    buildCmdChip,
    buildAttachChip,
    buildSessionChip,
    staged,
    threadRef,
  });
  const {
    size, pos, panelRef, toggleFullscreen,
    onGripDown, onGripMove, onGripUp,
    onDragDown, onDragMove, onDragUp,
  } = windowState;

  // 布局域：面板宽度观测、活动列分界拖拽、输入框行数拖拽、发送键序、键帽冷却
  const layout = useConvPanelLayout({ panelRef, threadRef });
  const {
    panelWide, actW, actH, onActGripDown, onActGripMove, onActGripUp,
    sendKeyMenu, setSendKeyMenu, setEscCooldown, setCtrlCCooldown,
  } = layout;

  // 对话 composer 贴右下角：浮球虽不再让位（恒贴角 fixed），布尔口照旧置位
  // （总线保留给后续「整屏对话退场」类需求；pane 弹出窗独立窗口置位无害）。
  const convOverlay = !minimized;
  useEffect(() => {
    if (!convOverlay) return;
    setConvScreenOpen(true);
    return () => setConvScreenOpen(false);
  }, [convOverlay]);

  const { handoffCurrentDraft } = useConvDraftHandoff({
    sessionId,
    minimized,
    draftRef,
    buildChip,
    buildCmdChip,
    buildAttachChip,
    buildSessionChip,
    buildProjectChip,
    setDraft,
    staged,
    setStaged,
  });

  // 多选 + 气泡手势域：勾选账、右键/双击开菜单
  const select = useConvSelect({ thread, coarse });
  const {
    selecting, setSelecting, setPicked, menu, setMenu, enterSelect, pickedEntries,
  } = select;

  // 划选引用：选区快照 + 常驻「引用」按钮 + 空格快捷
  const { quoteSel, quoteSelection } = useConvQuote({ selecting, threadRef, insertText });

  // 分享/导出域：复制 / canvas 图片 / 单页 HTML（反馈键共用 convImg:<id>）
  const share = useConvShare({
    sessionId,
    label,
    pickedEntries,
    setMenu,
    theme,
    fb,
    t,
    show,
  });
  const { copyPicked, shareImage, shareViaSheet, exportHtml, exportMarkdown } = share;

  const actions = useConvActions({
    sessionId,
    asking,
    draft,
    draftRef,
    setDraftText,
    setRewindOpen,
    send,
    reload,
    refreshMessages,
    staged,
    unstage,
    fb,
    t,
    show,
    refresh: selected.refresh,
    setConfirming,
    onClose,
    onInterrupt,
    setEscCooldown,
    setCtrlCCooldown,
  });
  const { onRewindDone } = actions;

  useConvInteractions({
    minimized,
    menu,
    setMenu,
    sendKeyMenu,
    setSendKeyMenu,
    selecting,
    setSelecting,
    setPicked,
    confirmMode,
    setConfirmMode,
    confirming,
    setConfirming,
    fullscreen,
    toggleFullscreen,
    onMinimize,
    coarse: layoutMode === 'mobile',
    activityOpen,
    setActivityOpen,
    activityMobileBackRef,
    liveOpen,
    setLiveOpen,
    lastAnchor,
    threadRef,
  });

  /** 右键锚定的那条（菜单项按它的角色出）：改动汇总只对宿主回复的气泡有意义
   *  ——我方发送的气泡没有「改动」可言，菜单里不摆这一项。 */
  const menuEntry = menu?.kind === 'bubble' ? thread.find((e) => e.key === menu.key) : undefined;

  /** 面板本体：两种形态共用（浮窗与嵌入右栏只差容器类、定位样式与是否套门户）。 */
  const body = (
      <div
        ref={panelRef}
        // 浮窗：桌面宽高跟屏幕走、拖角可改（记住）、拖标题栏可挪位；<lg 铺满可视宽。
        // 缺省高走 h-[70%]（父容器 inset-0 蒙版有确定高），size.h 拖过后行内覆盖。
        style={{
          // 活动列拖拽记忆走 CSS 变量（容器查询规则引用）——inline width/height
          // 会压过 @container 规则，故几何只从这里下发。
          ['--act-w' as string]: `${actW}%`,
          ['--act-h' as string]: `${actH}%`,
          ...(!embedded && isDesktop && !fullscreen
            ? {
                width: size.w,
                height: size.h || undefined,
                transform: pos.x || pos.y ? `translate(${pos.x}px, ${pos.y}px)` : undefined,
              }
            : {}),
        }}
        className={cn(
          'conv-activity-host relative min-h-0 w-full flex-col overflow-hidden p-3 max-lg:pt-2',
          fullscreen
            ? // 全屏：自己铺满视口（不复用右栏/浮窗那套尺寸），z-55 在右栏之上、
              // 菜单(60)/弹窗(60-70) 之下——开菜单或看大图不会被它挡住。
              // inset-0 拉伸即可，h/w 显式视口单位在根 zoom 下被二次放大（见 index.css #root 注）
              'absolute inset-0 z-[55] flex rounded-none border-0 bg-neutral-900 shadow-none'
            : embedded
              ? // 嵌入右栏不再套卡片壳：右栏就是这扇对话，再描一圈边框只是多一道线
                // display 只给一个：hidden 与 flex 同体并列是 Tailwind 源序赌局
                cn('flex-1', minimized ? 'hidden' : 'flex')
              // 浮窗高度：桌面拖角记忆（size.h），没拖过走父容器（inset-0 蒙版）的
              // 百分比——显式 dvh 在根 zoom 下被二次放大（见 index.css #root 注）
              : 'flex h-[70%] max-lg:h-[88%] rounded-xl border border-edge/[0.08] bg-neutral-900 shadow-mac',
        )}
        onClick={(e) => e.stopPropagation()}
        // 拖放面 = 整块面板（拖进任何一处都算，别让浏览器接管去打开那个文件）
        onDragOver={(e) => e.preventDefault()}
        onDrop={(e) => {
          e.preventDefault();
          const files = attachedFilesFrom(e.dataTransfer);
          if (files.length > 0) stageFiles(files);
        }}
      >
        <ConvPanelHeader
          status={status}
          harness={capability.harness}
          label={label}
          projectLabel={projectLabel}
          worktree={controlsRow?.worktree}
          pane={pane}
          embedded={embedded}
          fullscreen={fullscreen}
          onToggleFullscreen={toggleFullscreen}
          onShareOpen={() => setShareOpen(true)}
          onPopout={onPopout}
          onHandoffDraft={handoffCurrentDraft}
          onFrameReclaim={onFrameReclaim}
          onFrameClose={onFrameClose}
          headerCursor={headerCursor}
          dragEnabled={!embedded && !fullscreen}
          onDragDown={onDragDown}
          onDragMove={onDragMove}
          onDragUp={onDragUp}
        />

        {/* Web 终端要盖住的区域（过滤行 + 气泡区 + 分界条 + 输入区）的壳 + 活动右列：
            外层 flex 方向跟容器判据走（panelWide：行 = 壳 + 右列；窄 = 列，活动块
            flex 到对话框**下方**，会话区 flex-1 保底）。终端覆盖层与活动列同开时
            宽度打架：终端 open 时活动列让位（显隐走 activityShown，activityOpen
            不被终端改动，终端关掉列即回来）。pane 形态（弹出窗）走 paneTerminal
            就地覆盖（ConversationPane 自持实例，不进 term-pane-store——跨窗共享
            账会在主窗再渲染一份）。 */}
        <div className={cn('conv-activity-split flex min-h-0 flex-1', panelWide ? 'flex-row' : 'flex-col')}>
        <div className="conv-main-col relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
          <ConvPanelMain
            sessionId={sessionId}
            projectId={projectId}
            label={label}
            projectLabel={projectLabel}
            embedded={embedded}
            pane={pane}
            poppedOut={poppedOut}
            paneTerminal={paneTerminal}
            capability={capability}
            promptLimits={promptLimits}
            asking={asking}
            answerPending={answerPending}
            staged={staged}
            liveOpen={liveOpen}
            setLiveOpen={setLiveOpen}
            onModeClick={() => setConfirmMode(true)}
            conv={conv}
            editor={editor}
            select={select}
            share={share}
            queue={queue}
            controls={controls}
            layout={layout}
            actions={actions}
            dialogs={dialogs}
            commands={commands}
            inputModes={inputModes}
            commandInfoOf={commandInfoOf}
            hasPanelPanes={panelPaneIds.length > 0}
            worktree={controlsRow?.worktree}
            webTerminal={webTerminal}
            fb={fb}
            onOpenSide={() => setSideOpen(true)}
            onOpenChain={onOpenChain}
            onOpenPaneChain={() => setPaneChainOpen(true)}
            onOpenExtExec={() => setExtExecOpen(true)}
            activityShown={activityShown}
            onToggleActivity={() => {
              if (activityShown) setActivityOpen(false);
              else {
                setSideTab('activity');
                setActivityOpen(true);
              }
            }}
            widgetCount={widgetTabs.length}
            onOpenWidget={openWidget}
            sessionActivity={sessionActivity}
            onMinimize={onMinimize}
            onOpenAnswer={() => (pane ? setPaneAnswerOpen(true) : onOpenAnswer?.())}
            quoteSel={quoteSel}
            onQuote={quoteSelection}
            interruptState={interruptStateOf(sessionId)}
            coarse={coarse}
          />
        </div>

        <ConvActivityPane
          sessionId={sessionId}
          harness={capability.harness}
          projectId={projectId}
          activity={sessionActivity}
          phase={activityPhase}
          shown={activityShown}
          mobileModal={layoutMode === 'mobile'}
          tab={sideTab}
          onTabChange={setSideTab}
          widgetTabs={widgetTabs}
          activeWidgetKey={activeWidgetKey}
          activeWidgetCallId={activeWidgetCallId}
          onSelectWidget={selectWidgetTab}
          onSelectWidgetCall={selectWidgetCall}
          onCloseWidget={closeWidget}
          onClose={() => setActivityOpen(false)}
          mobileBackRef={activityMobileBackRef}
          onActGripDown={onActGripDown}
          onActGripMove={onActGripMove}
          onActGripUp={onActGripUp}
        />
        </div>

        {/* 拖角改大小（浮窗限定：嵌入右栏时尺寸归布局；全屏时尺寸归视口。
            触屏同样可用——pointer capture + touch-none，grip 自身不吃滚动） */}
        {!embedded && !fullscreen && (
          <div
            role="separator"
            aria-label={t('app.resizeDialog')}
            onPointerDown={onGripDown}
            onPointerMove={onGripMove}
            onPointerUp={onGripUp}
            onPointerCancel={onGripUp}
            onClick={(e) => e.stopPropagation()}
            className="absolute bottom-0 right-0 h-4 w-4 cursor-nwse-resize touch-none max-lg:h-6 max-lg:w-6"
          >
            <span className="pointer-events-none absolute bottom-1 right-1 h-2 w-2 rounded-br border-b border-r border-edge/20 max-lg:bottom-1.5 max-lg:right-1.5 max-lg:h-3 max-lg:w-3" />
          </div>
        )}

        <ConvPanelOverlays
          sessionId={sessionId}
          projectId={projectId}
          label={label}
          projectLabel={projectLabel}
          pane={pane}
          capability={capability}
          menu={menu}
          menuEntry={menuEntry}
          onEnterSelect={enterSelect}
          onOpenEdits={(key) => {
            setMenu(null);
            setEditsRange(editsWindowOf(thread, key));
            setEditsOpen(true);
          }}
          onOpenUsage={(key) => {
            setMenu(null);
            setUsageRange(editsWindowOf(thread, key));
            setUsageOpen(true);
          }}
          onCopyPicked={copyPicked}
          onShareImage={shareImage}
          onExportMarkdown={() => exportMarkdown(pickedEntries())}
          onExportHtml={exportHtml}
          shareViaSheet={shareViaSheet}
          lightbox={lightbox}
          setLightbox={setLightbox}
          confirming={confirming}
          setConfirming={setConfirming}
          onClose={onClose}
          confirmMode={confirmMode}
          setConfirmMode={setConfirmMode}
          cycleMode={cycleMode}
          paneEntry={paneEntry}
          paneAnswerOpen={paneAnswerOpen}
          setPaneAnswerOpen={setPaneAnswerOpen}
          fb={fb}
          refreshRow={scope?.refreshRow}
          picker={picker}
          closePicker={closePicker}
          insertRefs={insertRefs}
          sessionPickerOpen={sessionPickerOpen}
          shuttleCandidates={shuttle.shuttleCandidates}
          shuttleProjects={shuttle.shuttleProjects}
          statuses={shuttleSlice.statuses}
          shuttleProjectId={shuttle.shuttleProjectId}
          federatedPeers={shuttle.federatedPeers}
          onShuttlePick={shuttle.handleShuttlePick}
          onShuttlePickBatch={shuttle.handleShuttlePickBatch}
          onShuttlePickProject={shuttle.handleShuttlePickProject}
          onShuttlePickProjectsBatch={shuttle.handleShuttlePickProjectsBatch}
          superagentTitle={shuttle.superagentTitle}
          closeSessionPicker={closeSessionPicker}
          editsOpen={editsOpen}
          editsRange={editsRange}
          onCloseEdits={() => setEditsOpen(false)}
          usageOpen={usageOpen}
          usageRange={usageRange}
          onCloseUsage={() => setUsageOpen(false)}
          paneChainOpen={paneChainOpen}
          onClosePaneChain={() => setPaneChainOpen(false)}
          extExecOpen={extExecOpen}
          onCloseExtExec={() => setExtExecOpen(false)}
          shareOpen={shareOpen}
          onCloseShare={() => setShareOpen(false)}
          rewindOpen={rewindOpen}
          onCloseRewind={() => setRewindOpen(false)}
          onRewindDone={onRewindDone}
          sideOpen={sideOpen}
          onCloseSide={() => setSideOpen(false)}
        />
      </div>
  );
  const pinnedBody = (
    <PinnedWidgetCallProvider value={pinnedWidgetCallId}>{body}</PinnedWidgetCallProvider>
  );

  // 嵌入右栏时 body 本来就在文档流里；全屏要脱离右栏的容器（祖先可能有
  // transform/filter 建了包含块），故那一刻改走 portal。
  if (embedded) {
    return fullscreen ? (
      <Overlay
        open
        onClose={toggleFullscreen}
        dismissible={false}
        backdrop={false}
        zIndex={55}
        containerClassName="inset-0 z-[55] flex"
        className="contents"
      >
        {pinnedBody}
      </Overlay>
    ) : (
      pinnedBody
    );
  }

  return (
    <Overlay
      open
      onClose={() => onMinimize?.()}
      dismissible={false}
      closeOnBackdrop
      zIndex={50}
      containerClassName={cn(
        'inset-0 z-50 items-center justify-center p-4',
        minimized ? 'hidden' : 'flex',
      )}
      backdrop="bg-black/50"
      className="contents"
    >
      {pinnedBody}
    </Overlay>
  );
}
