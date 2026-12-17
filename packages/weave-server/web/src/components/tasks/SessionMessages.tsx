import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent, type ReactNode, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import { Activity, AlertTriangle, Ban, Check, CheckCheck, ChevronDown, ChevronUp, Copy, CornerDownLeft, Download, Eraser, ExternalLink, FileCode, FileDiff, FileText, Gauge, GitMerge, HelpCircle, Image as ImageIcon, Loader2, Maximize, MessageCircleQuestion, Minimize, Minus, Paperclip, RotateCcw, Send, Share2, SquareTerminal, TextQuote, Trash2, Undo2, Workflow, X } from 'lucide-react';
import type { HarnessLifecycle } from '@weavecode/core/harness';
import {
  API_BASE,
  api,
  type CommandInputModeRow,
  type HarnessCommandRow,
  type HookEventRow,
  type MessagingCapability,
  type PromptLimits,
  type UploadFile,
} from '@/lib/api';
import { collapseDiff, diffLines } from '@/lib/text-diff';
import { DiffRows } from '@/components/ui/diff-rows';
import { useT } from '@/i18n/I18nProvider';
import { useQuery } from '@tanstack/react-query';
import { cn } from '@/lib/utils';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Combobox } from '@/components/ui/combobox';
import { EnumSlider } from '@/components/ui/enum-slider';
import { AssistantMarkdown } from '@/components/ui/assistant-markdown';
import { hasPathLike } from '@/components/ui/path-links';
import { useToast } from '@/components/Toast';
import { FeedbackIcon } from '@/components/FeedbackIcon';
import { ConfirmDialog } from '@/components/ConfirmDialog';
import { QuestionAnswer } from './QuestionAnswer';
import { ShareDialog } from './ShareDialog';
import { SessionChainPanel } from './SessionChainPanel';
import { TerminalPanes } from './term-panes/TerminalPanes';
import { TerminalView } from '@/components/TerminalView';
import { useTermPanes } from './term-panes/term-pane-store';
import { Tooltip } from '@/components/ui/tooltip';
import { Overlay } from '@/components/ui/overlay';
import { useMediaQuery } from '@/lib/use-media-query';
import { useBackPop } from '@/lib/back-pop';
import { menuPos } from '@/lib/font-scale';
import { PROJECTS_QUERY } from '@/hooks/use-projects';
import { useShuttleData } from './use-shuttle-data';
import { useTheme } from '@/lib/theme';
import { FilePicker, type PickTarget } from './FilePicker';
import { SessionShuttlePicker } from './SessionShuttlePicker';
import { useFederatedPeerBuckets } from './use-federated-peers';
import { SessionEditsDialog } from './SessionEditsDialog';
import { SessionUsageDialog } from './SessionUsageDialog';
import { SessionExtensionExecutionsDialog } from '@/components/extensions/SessionExtensionExecutionsDialog';
import { SideQuestionDialog } from './SideQuestionDialog';
import { RewindPicker } from './RewindPicker';
import { StatuslineBar } from './StatuslineBar';
import { ActivityButton } from './activity-strip';
import { ActivityPanel } from './activity-panel';
import { useSessionActivity } from './use-session-activity';
import { SessionStatusIcon } from './SessionStatusIcon';
import { errorText, useActionFeedback, type ActionState } from '@/lib/action-feedback';
import {
  EVENT_TYPE_STYLES,
  formatStamp,
  formatTime,
  parseDetail,
  summarizeEvent,
} from '@/lib/hook-payload';
import { HARNESS_LIFECYCLE } from './lifecycle';
import { useSessionStatus } from './session-status-store';
import { setConvScreenOpen } from '@/lib/conv-screen';
import { useSessionScopeOrNull } from './session-scope';
import { useConvThread } from './use-conv-thread';
import { useDraftEditor } from './use-draft-editor';
import { useConvSelect } from './use-conv-select';
import { useConvShare } from './use-conv-share';
import { useConvQueue } from './use-conv-queue';
import { useSessionControls } from './use-session-controls';
import { useConvWindow } from './use-conv-window';
import {
  ATTACH_MAX_COUNT,
  IMAGE_TYPES,
  attachedFilesFrom,
  isImageUpload,
  settledUploads,
  sizeLabel,
  StagedRow,
  StagedTile,
  type StagedFile,
} from './attach';
import {
  countdownLabel,
  editsWindowOf,
  hasVisualizeRef,
  imageMarkerSegments,
  pipePathSegments,
  visualizeSegments,
  CONV_FILTERS,
  STATUS_BADGE,
  STATUS_KEY,
  queueStatusKey,
  isRemotePrompt,
} from './conv-model';
import { VizSegments } from './VisualizationFrame';
import { WidgetBubbles } from './WidgetFrame';
import { CONV_SCROLLER_ATTR } from '@/lib/visualization';
import {
  applyDraftSnapshot,
  BASH_ECHO_CLASS,
  cmdChipClass,
  commandModeClass,
  commandModeOf,
  commandTokensOf,
  draftSnapshotOf,
  refSigilsOf,
  SIGIL_KEY,
  isRewindCommand,
  serializeDraft,
  handoffDraft,
  takeHandoffDraft,
  ATTACH_ATTR,
  REF_ATTR,
  type CmdSigil,
  type CmdInfo,
} from './draft-editor';
import {
  CheckBox,
  Collapsible,
  EventTicker,
  ImageLightbox,
  LightboxBackPop,
  MENU_H,
  MENU_W,
  quoteIsBlock,
  quoteWrap,
  RawTextButton,
} from './conv-widgets';
import { convUnits, NarrationStack, type RewindUnit, type StackUnit } from './conv-stack';
import { pickTip } from '@/lib/tips';

/** ESC 键帽点完歇几秒：连点会连发好几记（宿主的 ESC 后面接 rewind，连发会把
 *  刚开的那层菜单也退掉）。冷却只为防连发，与「能不能点」无关。 */
const ESC_COOLDOWN_S = 3;

/** 输入框高度（行数）：分界线可拖（拖动 = 调对话区大小），2~20 行，localStorage 记住；
 *  拖拽时另按面板实测高度动态封顶——对话区至少留 {@link MIN_CONV_PX}，挤不没。 */
const INPUT_ROWS_MIN = 2;
const INPUT_ROWS_MAX = 20;
/** 一行的高度（px）：拖拽位移换算行数用，与 textarea 的实际行高同量级。 */
const INPUT_ROW_PX = 16;
/** 拖拽时对话区的保底高度（px）：输入区再能吃，也不许把对话区挤到看不见。 */
const MIN_CONV_PX = 120;

/** 发送快捷键：`ctrl-enter` = Ctrl+Enter 发送 / Enter 换行；`enter` = 反过来。
 *  全局偏好，localStorage 记住（与输入框行数同一口径）。 */
type SendKeyMode = 'ctrl-enter' | 'enter';
const SEND_KEY_KEY = 'weave:conv-send-key';
const sendKeyOf = (): SendKeyMode =>
  localStorage.getItem(SEND_KEY_KEY) === 'enter' ? 'enter' : 'ctrl-enter';

/** token 读数的紧凑形（1.2k / 3.4m）：气泡头一行的空间只够短串。 */
const fmtTokens = (n: number): string =>
  n >= 1_000_000 ? `${(n / 1_000_000).toFixed(1)}m` : n >= 1_000 ? `${(n / 1_000).toFixed(1)}k` : String(n);

/** 加载蒙版中央的毛玻璃文字区：加载中 + tips 两行。挂载即取一条（切会话
 *  逐次换条），揭幕即卸载。neutral-800 底（与回复气泡 neutral-900、蒙版都
 *  差一档）+ backdrop-blur。内外双层渐隐（用户裁决 2026-12-07）：内层 mask
 *  只戴在背景层上（文字层不戴，字不糊），四边在盒边前衰减到零；外层 halo 渐到
 *  **蒙版同色**（neutral-950/40）接住内层边缘。文字区自身 pointer-events-none，
 *  手势落回蒙版拦截层。 */
function ConvLoadingTip() {
  const t = useT();
  const tip = useMemo(() => pickTip('conv'), []);
  return (
    <div className="pointer-events-none absolute inset-0 flex items-center justify-center">
      <div className="relative max-w-[min(90%,480px)]">
        {/* 外渐变：同轴 halo，渐到蒙版色本身（neutral-950/40）——与蒙版在
            过渡带同色相融，接住内层边缘、无环 */}
        <div
          aria-hidden
          className="absolute -inset-10"
          style={{
            background: 'rgb(var(--w-neutral-950) / 0.4)',
            maskImage:
              'linear-gradient(to right, transparent 0, black 40px, black calc(100% - 40px), transparent 100%), linear-gradient(to bottom, transparent 0, black 40px, black calc(100% - 40px), transparent 100%)',
            WebkitMaskImage:
              'linear-gradient(to right, transparent 0, black 40px, black calc(100% - 40px), transparent 100%), linear-gradient(to bottom, transparent 0, black 40px, black calc(100% - 40px), transparent 100%)',
            maskComposite: 'intersect',
            WebkitMaskComposite: 'source-in',
          }}
        />
        {/* 内渐变：背景层单独戴 mask（四边渐隐到零，盒边无痕）；文字层在外层
            不受 mask 影响，保持清晰 */}
        <div className="relative px-10 py-4 text-center">
          <div
            aria-hidden
            className="absolute inset-0 rounded-lg"
            style={{
              background: 'rgb(var(--w-neutral-800) / 0.82)',
              backdropFilter: 'blur(14px)',
              WebkitBackdropFilter: 'blur(14px)',
              maskImage:
                'linear-gradient(to right, transparent 0, black 28px, black calc(100% - 28px), transparent 100%), linear-gradient(to bottom, transparent 0, black 14px, black calc(100% - 14px), transparent 100%)',
              WebkitMaskImage:
                'linear-gradient(to right, transparent 0, black 28px, black calc(100% - 28px), transparent 100%), linear-gradient(to bottom, transparent 0, black 14px, black calc(100% - 14px), transparent 100%)',
              maskComposite: 'intersect',
              WebkitMaskComposite: 'source-in',
            }}
          />
          <div className="relative">
            <div className="flex items-center justify-center gap-1.5 text-xs text-neutral-300">
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
              {t('hooks.loading')}
            </div>
            <p className="mt-2 text-11 leading-4 text-neutral-400">
              {t('tips.prefix')}：{t(tip.key)}
            </p>
          </div>
        </div>
      </div>
    </div>
  );
}

/** 预加载带：视口上下各扩这么远先渲染，滚到时已就绪（虚拟列表的 overscan /
 *  `IntersectionObserver.rootMargin` 预取的同一思路，市面通行的「渲染一带」）。 */
const PRELOAD_PX = 800;

/** 首屏预渲染预算（高度粗估，约一屏多一点）：从尾部往前累计到超过它为止，
 *  这些行 eager 首帧即渲染——进会话就停在底部，最新几条必须是 markdown 而非
 *  纯文本占位，避免「看得见渲染前状态」和二次渲染。 */
const EAGER_BUDGET_PX = 1800;

/** 首屏预渲染用的高度粗估（只求量级）：正文按每行约 60 字折行。 */
function approxUnitHeight(unit: StackUnit | RewindUnit): number {
  if (unit.kind === 'rewind') return 24;
  if (unit.kind === 'group') return 140;
  return Math.min(2400, Math.ceil(Math.max(1, unit.entry.text.length / 60)) * 18 + 56);
}

/**
 * 对话行的「进预取带再激活」门：独立小组件持有 useState（列表 map 里直接
 * 调 hooks 会在翻页增减条目时破坏 hooks 次序）。
 *
 * **为什么要门**：长会话首屏要解析上百条 markdown、扫上百条路径正则，是打开
 * 卡顿的主因。激活前只摆纯文本（可选中/可搜索，不重解析、不识别路径、不出
 * 预览图标）；激活后常驻，来回滚动不反复重算。
 *
 * **何时激活**：
 *  - `eager`（最新一屏的预算内）→ **首帧即 active**，第一帧就是渲染后的正文，
 *    用户看不到纯文本占位，也不会「先纯文本再 markdown」二次渲染；
 *  - 其余行进入 `PRELOAD_PX` 预取带（视口上下各扩一圈）→ **立即**激活，不再
 *    走空闲延迟判断。
 *
 * 还顺带持有气泡正文的形态状态机（`mode`）：md（markdown 渲染，缺省）/
 * raw（原样文本）/ rich（markdown + 路径 chip）三态互斥——文本与富预览都是
 * markdown 基础上的展示，不允许混合，同时只处一个状态；`richable` 只在激活后扫。
 */
function ConvRowGate({
  bodyText,
  eager = false,
  rootRef,
  children,
}: {
  /** 用于富预览识别的正文；null = 本行不参与（如失败行）。 */
  bodyText: string | null;
  /** 首屏即渲染（最新一屏预加载）：跳过门，第一帧直接出正文。 */
  eager?: boolean;
  /** 滚动容器：IO 的 root 必须是它——默认 viewport 会被滚动容器的 overflow
   *  裁剪，rootMargin 预取带失效，行只在贴到视口顶那刻才激活。 */
  rootRef: RefObject<HTMLDivElement | null>;
  children: (api: {
    /** 挂到行根元素上（IntersectionObserver 观察它）。 */
    rowRef: (el: HTMLDivElement | null) => void;
    /** 进预取带或 eager 后为 true；此后做重活。 */
    active: boolean;
    /** active 且正文里有路径——决定出不出预览图标。 */
    richable: boolean;
    /** 正文形态（md / raw / rich）。 */
    mode: 'md' | 'raw' | 'rich';
    setMode: (m: 'md' | 'raw' | 'rich') => void;
  }) => ReactNode;
}) {
  const elRef = useRef<HTMLDivElement | null>(null);
  const [active, setActive] = useState(eager);
  const [mode, setMode] = useState<'md' | 'raw' | 'rich'>('md');
  const rowRef = useCallback((el: HTMLDivElement | null) => {
    elRef.current = el;
  }, []);
  useEffect(() => {
    if (active) return;
    const el = elRef.current;
    if (!el) return;
    const io = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) {
          setActive(true);
          io.disconnect();
        }
      },
      { root: rootRef.current, rootMargin: `${PRELOAD_PX}px 0px` },
    );
    io.observe(el);
    return () => io.disconnect();
  }, [active, rootRef]);
  // 只在激活后扫路径。
  const richable = useMemo(() => active && bodyText !== null && hasPathLike(bodyText), [active, bodyText]);
  return (
    <>
      {children({
        rowRef,
        active,
        richable,
        // rich 态只在真有 chip 时成立；切走（richable 翻 false）回落 md
        mode: mode === 'rich' && !richable ? 'md' : mode,
        setMode,
      })}
    </>
  );
}

/** tool_input 里抓 diff 对：Edit/MultiEdit 的 old_string/new_string、Write 的
 *  旧内容（toolResponse.prepend）与新 content。抓得到才出 diff 块。 */
function diffPairOf(e: HookEventRow): { before: string; after: string } | null {
  const d = parseDetail(e.payload);
  const input = (d.toolInput ?? {}) as Record<string, unknown>;
  const response = (d.toolResponse ?? {}) as Record<string, unknown>;
  const s = (v: unknown): string | null => (typeof v === 'string' ? v : null);
  if (d.toolName === 'Edit' || d.toolName === 'MultiEdit') {
    const before = s(input.old_string);
    const after = s(input.new_string);
    if (before != null || after != null) return { before: before ?? '', after: after ?? '' };
  }
  if (d.toolName === 'Write') {
    const after = s(input.content);
    if (after != null) return { before: s(response.prepend) ?? '', after };
  }
  return null;
}

/** 展开面里的一条事件：类型徽标 + 时刻 + 具体内容。tool 事件摆命令/文件路径/
 *  工具参数；Edit/Write 摆 diff（增行绿、删行红）；无正文的给类型名。 */
function LiveEventItem({ event: e }: { event: HookEventRow }) {
  const d = parseDetail(e.payload);
  const diff = diffPairOf(e);
  const arg =
    d.toolName != null
      ? ((): string | null => {
          const input = (d.toolInput ?? {}) as Record<string, unknown>;
          const s = (v: unknown): string | null => (typeof v === 'string' ? v : null);
          return (
            s(input.file_path) ??
            s(input.path) ??
            s(input.notebook_path) ??
            s(input.command) ??
            s(input.pattern) ??
            s(input.url) ??
            null
          );
        })()
      : null;
  return (
    <li className="min-w-0 px-3 py-1.5 text-11">
      <div className="flex flex-wrap items-center gap-2">
        <span
          className={cn(
            'shrink-0 rounded px-1 py-0.5 text-10',
            EVENT_TYPE_STYLES[e.eventType] ?? 'bg-neutral-800 text-neutral-400',
          )}
        >
          {d.toolName ?? e.eventType}
        </span>
        <span className="shrink-0 text-10 text-neutral-600">{formatTime(e.createdAt)}</span>
        {arg && (
          <span className="min-w-0 truncate text-neutral-400" title={arg}>
            {arg}
          </span>
        )}
      </div>
      {/* 具体内容：diff 对（Edit/Write）整块摆出；其余给 prompt/通知/结束消息等正文 */}
      {diff ? (
        <div className="mt-1 overflow-hidden rounded border border-edge/[0.08] font-mono text-10">
          <DiffRows rows={collapseDiff(diffLines(diff.before, diff.after), 2)} />
        </div>
      ) : (
        (() => {
          const text = summarizeEvent(e).trim();
          if (!text) return null;
          return <p className="mt-0.5 whitespace-pre-wrap break-words text-neutral-300">{text}</p>;
        })()
      )}
    </li>
  );
}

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
export function SessionMessages({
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
}: {
  sessionId: string;
  /** 会话所属项目（路由锚点；会话可能采集到跨项目事件，过滤只按 sessionId）。 */
  projectId: number;
  /** 会话显示名（title 回退 sessionId 前 8 位，调用方已解好）。 */
  label: string;
  /** 项目目录名（标题副行）：跨项目同名会话只靠会话名分不清。 */
  projectLabel: string;
  /** 该会话 harness 的能力行（TasksPanel 从能力矩阵按 harness 取）。 */
  capability: MessagingCapability;
  /** prompt 长度策略（服务端下发；未就绪 null = 不预检、不提示）。 */
  promptLimits: PromptLimits | null;
  /** 本会话被阻塞问答挂起（弹窗状态归 TasksPanel，与会话行图标/组头 tag 同一份）。 */
  answerPending?: boolean;
  /** 开作答弹窗：尾部那枚「回答」按钮（关掉不丢入口，答完待答面没了按钮随之消失）。 */
  onOpenAnswer?: () => void;
  /** 停止会话（向 pane 打一记 ESC）：与事件链组头那枚同一实现、同一 fb 键，
   *  两处按钮同转同灭。 */
  onInterrupt: (sessionId: string) => void;
  interruptStateOf: (sessionId: string) => ActionState;
  /** 挂起中（只藏不卸）：草稿与已选图片都还在，几扇对话各自独立互不影响。 */
  minimized: boolean;
  /** 对话已弹出到独立窗口：主窗隐藏的终端面板不再占用同一终端实例。 */
  poppedOut?: boolean;
  /** 挂起（浮窗限定：嵌入形态下切走由调用方置 `minimized`）。 */
  onMinimize?: () => void;
  /** 真销毁（浮窗限定：嵌入形态右栏就是这扇对话，没有关闭这回事；框架页 pane
   *  复用同一通道关自己的 pane）。 */
  onClose?: () => void;
  /** 嵌进任务视图右栏（不再套门户与蒙版、不可拖拽缩放，填满容器）。 */
  embedded?: boolean;
  /** 右上角「事件链」：把事件链开成弹窗（嵌入形态下才有这一枚）。 */
  onOpenChain?: () => void;
  /** 有活 Web 终端实例时才给：头部那枚切到右栏终端视图（busy/resume/gone 都不摆）。 */
  webTerminal?: {
    available: boolean;
    onOpen: () => void;
  } | null;
  /** 嵌入形态才给：把这扇对话弹出到独立框架页（右栏留占位 + 切回）。 */
  onPopout?: () => void;
  /** 独立框架页形态（/pane 弹出窗里的那扇）：状态读取窄化到本会话、询问清单
   *  就地拉、状态栏条跳过（配置入口在主窗），输入面照常可用。 */
  pane?: boolean;
  /** 框架页窗控·切回（头部右上角、关闭左侧）：视图归还主窗（主窗留空壳占位），
   *  本窗 pane 不销毁。 */
  onFrameReclaim?: () => void;
  /** 框架页窗控·关闭（头部右上角最右）：释放这扇 pane（主窗占位一并撤）。 */
  onFrameClose?: () => void;
  /** 框架页 pane 头部 = 拖拽把手：'grab'（悬停提示可拖）/'grabbing'（拖拽中）/
   *  缺省（主窗/浮窗）不带拖拽语义。 */
  headerCursor?: 'grab' | 'grabbing';
  /** 框架页 pane 的就地 Web 终端（ConversationPane 自持实例 id）：非空时终端
   *  覆盖「过滤行+气泡区+输入区」整块、只留标题行——与主窗 panel 覆盖同形。 */
  paneTerminal?: { instanceId: string; onClose: () => void } | null;
}) {
  const t = useT();
  const { show } = useToast();
  const fb = useActionFeedback();
  const theme = useTheme();
  /** 旁路会话弹窗（旁路历史与提问都在这扇里）。 */
  const [sideOpen, setSideOpen] = useState(false);
  /** 扩展执行日志弹窗（该会话生效的绑定 + 逐拍执行，SSE extension.execution 驱动）。 */
  const [extExecOpen, setExtExecOpen] = useState(false);
  /** pane 形态的事件链弹窗（SessionChainPanel 数据自持，挂上即用）。 */
  const [paneChainOpen, setPaneChainOpen] = useState(false);
  /** 只读分享弹窗（创建链接 + 管理本会话分享）。 */
  const [shareOpen, setShareOpen] = useState(false);
  /** 回退选择器（输入框敲 `/rewind` 开）：宿主面板由服务端驱动，这扇只做选择。 */
  const [rewindOpen, setRewindOpen] = useState(false);
  const { sessions, statuses, refresh, modelCatalog: globalModelCatalog, questions } = useSessionStatus();
  /** 会话域缝：pane 形态走单会话域（结构隔离，pane 互不影响——见 session-scope.tsx），
   *  嵌入态走全局状态总线。两 hook 都调用再择值（不条件调用 hooks）。 */
  const scope = useSessionScopeOrNull();
  const sessionRow = pane
    ? (scope?.sessionRow ?? null)
    : (sessions?.find((s) => s.sessionId === sessionId) ?? null);
  const status = pane ? scope?.status : statuses.get(sessionId);
  const modelCatalog = pane ? (scope?.modelCatalog ?? globalModelCatalog) : globalModelCatalog;
  /** pane 形态的「重拉」：会话域 refreshRow（行+目录），包成全局 refresh 的签名。 */
  const paneRefresh = useCallback(async (): Promise<string | null> => {
    await scope?.refreshRow();
    return null;
  }, [scope?.refreshRow]);
  /** 挂着待答问题时宿主在等键盘（模态框），此刻发的消息既送不进去也容易打乱作答
   *  ⇒ 整个输入面（输入框与同排按钮）置灰。pane 形态的问题清单在会话域
   *  （session-scope 的 sessionQuestions 订阅），嵌入态走全局状态总线。 */
  const paneEntry = pane ? scope?.question ?? null : null;
  /** pane 形态的就地作答：与主窗同一枚 QuestionAnswer 弹窗（数据全走独立 API，
   *  不依赖 TasksPanel 回调链）。 */
  const [paneAnswerOpen, setPaneAnswerOpen] = useState(false);
  // 本会话的 panel 终端 pane（Web 终端盖在气泡区的账；pane 与会话同生命周期）
  const termPanes = useTermPanes();
  const panelPaneIds = useMemo(
    () =>
      Object.values(termPanes.panes).filter(
        (p) => p.slot === 'panel' && p.sessionId === sessionId && !p.minimized,
      ),
    [termPanes.panes, sessionId],
  );
  const asking = pane ? paneEntry != null : questions.has(sessionId);
  const answerPending = pane ? asking : answerPendingProp ?? false;
  const lifecycle: HarnessLifecycle = HARNESS_LIFECYCLE[capability.harness];
  // 对话数据域：翻页/SSE 增量/投递认领/贴底跟随（数据形状与刷新节奏都在 hook 里）
  const {
    filter, setFilter,
    entries, cacheReady, loadingEarlier,
    thread, outbox, visible, newestAssistantKey, newestUserKey, newestQueuedId, now,
    error,
    threadRef,
    contentRef,
    stick, atBottom, lastScroll, lastAnchor, anchorAtTop, userScrolled, touching,
    cancelScrollRestore,
    compacting, interrupted, generating, failed, liveText, liveEvent,
    pull,
    refreshMessages,
    setMessages,
    reload,
  } = useConvThread({
    sessionId,
    projectId,
    lifecycle,
    harness: capability.harness,
    sessionStatus: pane ? scope?.status : statuses.get(sessionId),
    answerPending: answerPending === true,
    minimized,
  });

  /** 会话活动右栏（lg+ 同屏列 / 窄窗 flex 到对话框下方 / 触屏 modal，同一份数据与 JSX）。
   *  桌面（lg+ 与窄窗）默认打开（用户裁决 2026-12-04：常驻）；触屏默认不激活，
   *  手动点开才弹 modal（用户裁决 2026-12-04）。 */
  const { activity: sessionActivity, phase: activityPhase } = useSessionActivity(sessionId);
  const [activityOpen, setActivityOpen] = useState(
    () =>
      typeof window !== 'undefined' &&
      window.matchMedia('(min-width: 1024px)').matches &&
      !window.matchMedia('(pointer: coarse)').matches,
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

  /** 这条此刻展开没有：手动账优先，没记过账就看是不是最新那条（回复与发送各认各的最新）。 */
  const isOpen = (key: string): boolean =>
    expanded.get(key) ?? (key === newestAssistantKey || key === newestUserKey);
  const toggleOpen = (key: string): void =>
    setExpanded((prev) => new Map(prev).set(key, !isOpen(key)));
  /** 本条待发的附件（上传中/已落盘/失败三态都在这一份里）；发走或关弹窗即清。 */
  const [staged, setStaged] = useState<StagedFile[]>([]);
  /** 点开的大图（缩略图点击）；null = 没开。 */
  const [lightbox, setLightbox] = useState<UploadFile | null>(null);
  /** 生成中状态条点开的「本轮在跑什么」展开面；null = 收起。回合收尾自动关。 */
  const [liveOpen, setLiveOpen] = useState(false);
  useEffect(() => {
    if (liveOpen && !generating) setLiveOpen(false);
  }, [liveOpen, generating]);
  /** 「滚到最下」按钮：距底超过一屏小半（240px）才显——上翻阅读时的回底入口，
   *  贴底跟随在场时它没有存在意义。onScroll 里同步置态（滚动高频，不进 render）。 */
  const [showJump, setShowJump] = useState(false);
  /** 附件面收哪些类型（daemon 还没升级时这个字段缺席：当「不收」处理，按钮置灰
   *  而不是整扇对话崩掉）。 */
  const attachKinds = capability.attachKinds ?? [];
  /** 文件引用选择器开着（三层：父目录 | 当前目录 | 预览）；`chip` 非空 = 在改那枚胶囊。 */
  const [picker, setPicker] = useState<{ chip: HTMLElement | null; initial?: PickTarget } | null>(null);
  /** `/` 命令菜单：候选来自 harness 能力面（null = 还没取到）。`query` 是已经敲进去的
   *  那截命令名，`active` 是键盘高亮项。 */
  const [commands, setCommands] = useState<HarnessCommandRow[] | null>(null);
  /** 输入框的命令形态表（`/` 命令、claude 的 `!` bash 模式）：归 harness 能力面，
   *  随候选一起下发；web 只按 `kind` 上色，不自带触发符知识。 */
  const [inputModes, setInputModes] = useState<CommandInputModeRow[]>([]);
  const fileRef = useRef<HTMLInputElement>(null);
  /** 图片选择器（移动端 `accept` 收窄成相册；文件选择器不带 accept 才能选任意类型）。 */
  const imageFileRef = useRef<HTMLInputElement>(null);
  /** `/` 命令菜单容器：键盘高亮项要滚进视野。 */
  const cmdMenuRef = useRef<HTMLDivElement>(null);
  /** 全屏：面板自己铺满视口（两种形态都支持，ESC 也能退）。 */
  const [fullscreen, setFullscreen] = useState(false);
  const [confirming, setConfirming] = useState(false);
  /** 切模式前先问一句：一记 Shift+Tab 就拨一格、没有反向入口，误触可能越过 plan。 */
  const [confirmMode, setConfirmMode] = useState(false);
  /** ESC 的冷却剩余秒数（0 = 可点），防连发。 */
  const [escCooldown, setEscCooldown] = useState(0);
  /** Ctrl+C 键帽的冷却剩余秒数（0 = 可点），防连发（硬中断连发没有意义）。 */
  const [ctrlCCooldown, setCtrlCCooldown] = useState(0);
  /** 手动展开/收起的账（键 → 展开）：不记 = 按「最新那条展开、更早的收起」默认。 */
  const [expanded, setExpanded] = useState<ReadonlyMap<string, boolean>>(() => new Map());
  /** 改动汇总弹窗（默认按轮：右键哪条气泡就看那一轮的改动；「全部对话」是逃生门）。 */
  const [editsOpen, setEditsOpen] = useState(false);
  const [usageOpen, setUsageOpen] = useState(false);
  const [editsRange, setEditsRange] = useState<{ since: string | null; until: string | null }>({
    since: null,
    until: null,
  });
  /** token 用量弹窗的轮窗口（与改动汇总同一条 `editsWindowOf` 轮界；null = 无锚，弹窗回落灰态）。 */
  const [usageRange, setUsageRange] = useState<{ since: string | null; until: string | null } | null>(null);
  /** 队列气泡里展开看全文的那一行（多条时每行一句，点开才完整）。 */
  const [openQueued, setOpenQueued] = useState<string | null>(null);
  const isDesktop = useMediaQuery('(min-width: 1024px)');
  const coarse = useMediaQuery('(pointer: coarse)');
  const sendGroupRef = useRef<HTMLDivElement | null>(null);
  const [inputRows, setInputRows] = useState<number>(() => {
    const v = Number(localStorage.getItem('weave:conv-input-rows'));
    return Number.isFinite(v) && v > 0
      ? Math.min(INPUT_ROWS_MAX, Math.max(INPUT_ROWS_MIN, v))
      : INPUT_ROWS_MIN;
  });
  useEffect(() => localStorage.setItem('weave:conv-input-rows', String(inputRows)), [inputRows]);
  const rowsGrip = useRef<{ y: number; rows: number; chrome: number } | null>(null);
  /** 发送快捷键（全局偏好）：ctrl-enter = Ctrl+Enter 发送 / Enter 换行；enter = 交换。 */
  const [sendKey, setSendKey] = useState<SendKeyMode>(sendKeyOf);
  useEffect(() => localStorage.setItem(SEND_KEY_KEY, sendKey), [sendKey]);
  const sendCombo = sendKey === 'ctrl-enter' ? 'Ctrl+Enter' : 'Enter';
  const newlineCombo = sendKey === 'ctrl-enter' ? 'Enter' : 'Ctrl+Enter';
  /** 发送钮的下拉（桌面限定：切发送/换行键序；移动端只有发送钮本体）。 */
  const [sendKeyMenu, setSendKeyMenu] = useState(false);
  const sendKeyMenuRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    if (!sendKeyMenu) return;
    const dismiss = (e: Event): void => {
      if ((e.target as HTMLElement | null)?.closest?.('[data-send-key-menu]')) return;
      setSendKeyMenu(false);
    };
    window.addEventListener('pointerdown', dismiss, true);
    return () => window.removeEventListener('pointerdown', dismiss, true);
  }, [sendKeyMenu]);

  /** `/` 菜单的候选：进面板取一次（目录扫描，不随每条消息重取）。
   *  失败（daemon 正在重启 / 网络抖动）不把空表钉死——退一拍重试，最多两拍；
   *  否则面板会一直「敲 / 没有候选」，只能等重挂载才自愈。 */
  useEffect(() => {
    let alive = true;
    let timer: number | null = null;
    const load = (attempt: number): void => {
      void api.listSessionCommands(sessionId).then(
        (r) => {
          if (!alive) return;
          setCommands(r.commands);
          setInputModes(r.inputModes ?? []);
        },
        () => {
          if (!alive) return;
          if (attempt < 2) timer = window.setTimeout(() => load(attempt + 1), 3_000);
          else setCommands([]);
        },
      );
    };
    load(0);
    return () => {
      alive = false;
      if (timer !== null) window.clearTimeout(timer);
    };
  }, [sessionId]);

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
  const {
    draft, setDraft,
    draftRef,
    cmdMenu, setCmdMenu,
    sessionPickerOpen, setSessionPickerOpen,
    insertText, insertNewline,
    buildChip, buildCmdChip, buildAttachChip, insertAttach,
    syncCmdMenu, insertCommand, cmdMatches,
    insertRefs, insertRichText,
    closePicker, openChip, maybeOpenPicker,
    buildSessionChip, insertSessionTarget, maybeOpenSessionPicker, closeSessionPicker,
    buildProjectChip, insertProjectTarget,
    onChipDragOver, onChipDrop, onChipDragEnd, onChipDragStart,
    setDraftText,
  } = useDraftEditor({
    sessionId,
    commands,
    commandInfoOf,
    staged,
    setStaged,
    picker,
    setPicker,
  });

  // 项目 + 联邦账（`#` 选择器的数据面）：主窗常拉 TanStack 缓存；pane 每窗拉一次
  // 项目清单（staleTime Infinity + sessionStorage 种子先行，很轻）。
  const shuttle = useShuttleData(pane === true);
  const federatedMain = useFederatedPeerBuckets(!pane && sessionPickerOpen);
  const projectsMainQuery = useQuery({ ...PROJECTS_QUERY, enabled: !pane });
  const projects = pane ? shuttle.projects : projectsMainQuery.data;

  /** 草稿此刻的命令形态（`!` bash 模式 / `/` 命令）：输入框据此换色——这些形态
   *  宿主自己执行、不当作 prompt 提交，发出去之前就该看得出来（claude 同款）。 */
  const draftMode = useMemo(() => commandModeOf(draft, inputModes), [draft, inputModes]);

  /** 队列里哪些行是 bash 命令（`!`）：容器配色与行分隔线共用这一份，
   *  不再每次渲染对每条 outbox 重跑 trim + 正则。 */
  const bashQueueIds = useMemo(
    () =>
      new Set(
        outbox.filter((m) => commandModeOf(m.text, inputModes)?.kind === 'bash').map((m) => m.id),
      ),
    [outbox, inputModes],
  );

  /** `#` 选择器的入参：只在它开着时有意义，但新数组引用会打穿子组件的 memo
   *  （父组件每次击键、每条 SSE 帧都会重渲染）。 */
  const shuttleCandidates = useMemo(
    () => (sessions ?? []).filter((s) => s.sessionId !== sessionId),
    [sessions, sessionId],
  );
  const federatedPeers = pane ? shuttle.federatedPeers : federatedMain;
  const shuttleProjects = useMemo(() => projects ?? [], [projects]);
  const shuttleProjectId = projectId;
  const handleShuttlePick = useCallback(
    (picked: string, name: string) => {
      insertSessionTarget(picked, name);
      setSessionPickerOpen(false);
    },
    [insertSessionTarget, setSessionPickerOpen],
  );
  /** 整批落定（Space 多选）：按勾选序逐枚插入（每枚自带前后空格，连排也合法）。 */
  const handleShuttlePickBatch = useCallback(
    (items: ReadonlyArray<{ sessionId: string; name: string }>) => {
      for (const it of items) insertSessionTarget(it.sessionId, it.name);
      setSessionPickerOpen(false);
    },
    [insertSessionTarget, setSessionPickerOpen],
  );
  /** 引用整个项目（青色标注胶囊 `#p<id>「名」`，纯上下文——模型自己读项目）。 */
  const handleShuttlePickProject = useCallback(
    (projectId: number, name: string) => {
      insertProjectTarget(String(projectId), name);
      setSessionPickerOpen(false);
    },
    [insertProjectTarget, setSessionPickerOpen],
  );
  /** 项目整批落定（Space 多选项目后 Enter）：按勾选序逐枚插入。 */
  const handleShuttlePickProjectsBatch = useCallback(
    (items: ReadonlyArray<{ projectId: number; name: string }>) => {
      for (const it of items) insertProjectTarget(String(it.projectId), it.name);
      setSessionPickerOpen(false);
    },
    [insertProjectTarget, setSessionPickerOpen],
  );
  /** 标题换 superagent 版（「引用项目/会话」）：当前会话属于内建超级代理仓才换。 */
  const superagentTitle = useMemo(
    () => sessionRow != null
      ? (projects ?? []).some((p) => p.superagent && p.id === shuttleProjectId)
      : false,
    [sessionRow, projects, shuttleProjectId],
  );

  /** placeholder 上的引用块触发符：只摆这个 harness 真能敲出来的（`@` 看
   *  pathRefs、`/` 与 `!` 看 inputModes、`$` 看候选清单），`#` 会话引用恒有。 */
  const refHints = useMemo(
    () =>
      refSigilsOf(capability.pathRefs, inputModes, commands).map(
        (sigil) => `${sigil} ${t(SIGIL_KEY[sigil] ?? 'tasks.sigilSession')}`,
      ),
    [capability.pathRefs, inputModes, commands, t],
  );

  /** 键盘高亮项滚进视野：候选超过 max-h-56 后上下键会走出可视区。 */
  useEffect(() => {
    cmdMenuRef.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest' });
  }, [cmdMenu?.active, cmdMatches]);

  // 附件暂存 + 发送队列域：选文件把关/上传/撤格，发送/出队/队列行操作
  const { stageFiles, unstage, send, queueActions } = useConvQueue({
    sessionId,
    attachKinds,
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

  /** 发送入口（回车与按钮共用）：`/rewind` 是 weave 自己的回退入口——不投给
   *  宿主（投过去只是让 TUI 弹面板、网页这边毫无反馈），改开选择器，由服务端
   *  读屏把宿主面板驱动完。 */
  const submit = (): void => {
    if (asking) return;
    if (isRewindCommand(serializeDraft(draftRef.current))) {
      setDraftText('');
      setRewindOpen(true);
      return;
    }
    send();
  };

  /** 回退跑完：转录被就地改写（事件账不变），补拉对话与回退锚点；被回退的那条
   *  原文回到输入框（TUI 里的回填已由服务端清掉），改完即可直接重发。 */
  const onRewindDone = (prompt: string, cleared: boolean): void => {
    setRewindOpen(false);
    if (cleared && prompt) {
      setDraftText(prompt);
      const el = draftRef.current;
      if (el) {
        el.focus({ preventScroll: true });
        const sel = window.getSelection();
        if (sel) {
          const r = document.createRange();
          r.selectNodeContents(el);
          r.collapse(false);
          sel.removeAllRanges();
          sel.addRange(r);
        }
      }
    }
    void reload.conversation();
    void reload.rewinds();
    void refreshMessages();
  };

  /** 用户编辑正文后的对账：占位与暂存格是同一条附件的两个面（1:1）——胶囊被
   *  退格/剪切/撤销删掉时，暂存格随之撤掉（反向的「撤格摘胶囊」在 unstage 里）。
   *  只挂在 onInput：程序性重写（出队回填/快照还原/发送清空）不走这里，不会把
   *  那些场景下暂时不在正文里的附件误撤掉。 */
  const reconcilePlaced = (el: HTMLDivElement): void => {
    const ids = new Set(
      Array.from(el.querySelectorAll(`[${ATTACH_ATTR}]`)).map((n) => n.getAttribute(ATTACH_ATTR) ?? ''),
    );
    for (const s of staged) {
      if (s.state === 'done' && s.upload && !ids.has(s.upload.id)) unstage(s);
    }
  };

  // 会话控制面（执行模式/模型/effort）：显示恒为「最后已知」，切换只标本地乐观态
  const {
    sessionRow: controlsRow, modeNames, modelNames, effortLevels, availableEffortLevels,
    currentMode, contextLabel, contextPercent, modePending, modeTint,
    cycleMode, applyModel, applyEffort, modelOptions, modelValue, modelDisplay,
  } = useSessionControls({
    sessionId,
    harness: capability.harness,
    sessionRow: sessionRow ?? undefined,
    modelCatalog,
    fb,
    t,
    show,
    refresh: pane ? paneRefresh : refresh,
  });

  // 浮窗几何域：尺寸/位移记忆、拖角缩放、标题栏拖动、全屏快照
  const {
    size, pos, panelRef,
    toggleFullscreen,
    onGripDown, onGripMove, onGripUp,
    onDragDown, onDragMove, onDragUp,
  } = useConvWindow({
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

  /** 对话面板自身宽度（ResizeObserver 观测 panelRef）：活动列横纵的判据——
   *  浮窗拖窄 / 嵌入右栏不宽时视口再宽也该落底部，按视口判会挤占对话区
   *  （2026-12-04 用户截图实测）。640px = 右列 320px + 对话可读下限。 */
  const [panelWide, setPanelWide] = useState<boolean | null>(null);
  useLayoutEffect(() => {
    const el = panelRef.current;
    if (!el || typeof ResizeObserver === 'undefined') {
      setPanelWide((prev) => prev ?? true);
      return;
    }
    // 只认 clientWidth 一把尺（CSS px，根 zoom 不改布局值）：gBCR 是视觉 px、
    // contentRect 不含 padding——两把尺对 640 各判各的，正是首帧「先纵后横」闪动。
    const apply = (): void => setPanelWide(el.clientWidth >= 640);
    // 首帧 paint 前同步量一次：初值不猜方向。
    apply();
    const ro = new ResizeObserver(() => apply());
    ro.observe(el);
    return () => ro.disconnect();
  }, [panelRef]);

  /** 活动分界的拖拽域（百分比记忆，横纵各一份）：右侧列记宽占比、底部块记高
   *  占比——面板 resized 后占比仍成立。钳制：对话区保底（MIN_CONV_PX / 40%）。 */
  const ACT_W_KEY = 'weave:conv-activity-w';
  const ACT_H_KEY = 'weave:conv-activity-h';
  const pctOf = (v: string | null, dflt: number): number => {
    const n = Number(v);
    return Number.isFinite(n) && n >= 15 && n <= 70 ? n : dflt;
  };
  const [actW, setActW] = useState<number>(() => pctOf(localStorage.getItem(ACT_W_KEY), 32));
  const [actH, setActH] = useState<number>(() => pctOf(localStorage.getItem(ACT_H_KEY), 35));
  const actGrip = useRef<{ x: number; y: number; w: number; h: number; pw: number; ph: number } | null>(null);
  const onActGripDown = (e: ReactPointerEvent<HTMLDivElement>): void => {
    const panel = panelRef.current?.getBoundingClientRect();
    const aside = (e.currentTarget.parentElement as HTMLElement | null)?.getBoundingClientRect();
    actGrip.current = {
      x: e.clientX,
      y: e.clientY,
      w: aside?.width ?? 0,
      h: aside?.height ?? 0,
      pw: panel?.width ?? 1,
      ph: panel?.height ?? 1,
    };
    e.currentTarget.setPointerCapture(e.pointerId);
  };
  const onActGripMove = (e: ReactPointerEvent<HTMLDivElement>): void => {
    const g = actGrip.current;
    if (!g) return;
    if (panelWide) {
      // 右侧列：手柄拖左 = 变宽。占面板宽的百分比，钳 [15, 55]。
      const wPct = ((g.w - (e.clientX - g.x)) / g.pw) * 100;
      setActW(Math.min(55, Math.max(15, Math.round(wPct * 10) / 10)));
    } else {
      // 底部块：手柄拖上 = 变高。占面板高的百分比，钳 [15, 60]。
      const hPct = ((g.h - (e.clientY - g.y)) / g.ph) * 100;
      setActH(Math.min(60, Math.max(15, Math.round(hPct * 10) / 10)));
    }
  };
  const onActGripUp = (): void => {
    if (!actGrip.current) return;
    actGrip.current = null;
    try {
      localStorage.setItem(ACT_W_KEY, String(actW));
      localStorage.setItem(ACT_H_KEY, String(actH));
    } catch {
      // 隐私模式禁写：本次会话有效
    }
  };

  // 对话 composer 贴右下角：浮球虽不再让位（恒贴角 fixed），布尔口照旧置位
  // （总线保留给后续「整屏对话退场」类需求；pane 弹出窗独立窗口置位无害）。
  const convOverlay = !minimized;
  useEffect(() => {
    if (!convOverlay) return;
    setConvScreenOpen(true);
    return () => setConvScreenOpen(false);
  }, [convOverlay]);

  // 跨窗草稿交接（主窗 ↔ 弹出框架页）：草稿真源在本窗 sessionStorage，跨窗不通
  // ——弹出/切回时这扇把草稿快照经 localStorage 递一次（handoffDraft），对方
  // 「变为可见」的那一拍读走并落回它自己的账。读走即删、键带 sessionId 防串；
  // 本窗已有草稿时不覆盖（交接只补空窗）。
  useEffect(() => {
    if (minimized) return;
    if ((draftRef.current?.textContent ?? '').length > 0) return;
    const snap = takeHandoffDraft(sessionId);
    if (!snap) return;
    const el = draftRef.current;
    if (!el) return;
    applyDraftSnapshot(el, snap, buildChip, buildCmdChip, buildAttachChip, buildSessionChip, buildProjectChip);
    setDraft(serializeDraft(el));
    if (snap.staged.length > 0)
      setStaged(
        snap.staged.map((u) => ({
          key: `d:${u.id}`,
          name: u.name,
          mediaType: u.mediaType,
          size: u.size ?? 0,
          progress: 1,
          state: 'done' as const,
          upload: u,
        })),
      );
    // 只在「变为可见」这一拍跑；build* 每渲染新引用，不进依赖
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [minimized, sessionId]);
  /** 弹出/切回按钮共用：把当前草稿递给对方窗（空草稿也递 = 清掉对方旧账）。 */
  const handoffCurrentDraft = (): void => {
    handoffDraft(
      sessionId,
      draftSnapshotOf(draftRef.current, settledUploads(staged)),
    );
  };

  // 多选 + 气泡手势域：勾选账、右键/双击开菜单
  const {
    selecting, setSelecting, picked, setPicked, menu, setMenu,
    enterSelect, pickedEntries, allPicked, toggleAll,
    togglePick, groupPickedCount, groupAllPicked, toggleGroup,
    rowProps, cancelTap,
  } = useConvSelect({ thread, coarse });

  // 划选引用：选区快照（selectionchange 防抖）+ 常驻「引用」按钮 + 空格快捷。
  // 快照在事件里取好（click/keydown 里 selection 可能已被那一击收掉）；多扇
  // 同开时按 anchorNode 归属本扇气泡区，别的扇选的字本扇不接。
  const [quoteSel, setQuoteSel] = useState<string | null>(null);
  useEffect(() => {
    if (selecting) return;
    let timer = 0;
    const read = (): void => {
      const sel = window.getSelection();
      const text = sel?.toString() ?? '';
      const host = threadRef.current;
      if (!sel || sel.isCollapsed || !text.trim() || !host) {
        setQuoteSel(null);
        return;
      }
      const anchor = sel.anchorNode;
      if (!anchor || !host.contains(anchor.nodeType === 1 ? anchor : anchor.parentNode)) {
        setQuoteSel(null);
        return;
      }
      setQuoteSel(text);
    };
    const onChange = (): void => {
      window.clearTimeout(timer);
      timer = window.setTimeout(read, 200);
    };
    document.addEventListener('selectionchange', onChange);
    return () => {
      document.removeEventListener('selectionchange', onChange);
      window.clearTimeout(timer);
    };
  }, [selecting, threadRef]);

  /** 引用快照文本进输入框（智能格式），收快照。常驻按钮与空格快捷共用。 */
  const quoteSelection = useCallback((): void => {
    if (!quoteSel) return;
    insertText(quoteWrap(quoteSel, quoteIsBlock(quoteSel)));
    setQuoteSel(null);
  }, [quoteSel, insertText]);

  // 空格快捷：气泡区有选区时，Space = 引用（输入框内的正常打字不受影响——
  // 那时选区已不在气泡区，快照已清）。
  useEffect(() => {
    if (!quoteSel) return;
    const onKey = (e: KeyboardEvent): void => {
      if (e.key !== ' ' || e.ctrlKey || e.altKey || e.metaKey) return;
      const target = e.target as HTMLElement | null;
      // 焦点在输入控件里时空格归打字（选区在气泡区的判据已保证快照非空，但
      // 焦点可能已经在按钮上——按钮空格是「按下它」，也放行引用）
      if (target && target !== document.body && !(target instanceof HTMLButtonElement)) return;
      e.preventDefault();
      quoteSelection();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [quoteSel, quoteSelection]);

  // 多选切换的视口补偿：进/出多选会把过程输出叠层整叠摊平（或收回成叠），
  // 对话中部布局剧变而滚动位置不动 → 视口跳到错误的气泡。摊平后的首拍把
  // 切换前记的锚（视口顶那条气泡）滚回原位——锚不在已加载窗口（清空勾选等）
  // 就不动，交贴底缺省。
  const selectingPrev = useRef(false);
  useLayoutEffect(() => {
    if (selecting === selectingPrev.current) return;
    selectingPrev.current = selecting;
    const a = lastAnchor.current;
    if (!a) return;
    requestAnimationFrame(() => {
      const node = threadRef.current?.querySelector(
        `[data-conv-anchor="${CSS.escape(a.key)}"]`,
      );
      const el = threadRef.current;
      if (!el || !node) return;
      el.scrollTop =
        node.getBoundingClientRect().top - el.getBoundingClientRect().top + el.scrollTop - a.offset;
    });
  }, [selecting]);

  // 分享/导出域：复制 / canvas 图片 / 单页 HTML（反馈键共用 convImg:<id>）
  const { copyPicked, shareImage, shareViaSheet, exportHtml, exportMarkdown, openShareMenu } = useConvShare({
    sessionId,
    label,
    pickedEntries,
    setMenu,
    theme,
    fb,
    t,
    show,
  });

  // Esc 逐层退：右键菜单 → 多选态 → 关闭确认 → 最小化（一层层退出，不一把关掉）。
  // 挂起中不挂这个监听：几扇对话同时存活时，只有露着的那扇该吃 ESC。
  useEffect(() => {
    if (minimized) return;
    const onKey = (e: KeyboardEvent): void => {
      if (e.key !== 'Escape') return;
      if (menu) setMenu(null);
      else if (sendKeyMenu) setSendKeyMenu(false);
      else if (selecting) {
        setSelecting(false);
        setPicked(new Set());
      } else if (confirmMode) setConfirmMode(false);
      else if (confirming) setConfirming(false);
      // 全屏优先于挂起：ESC 先把全屏退回去，再按一次才收面板
      else if (fullscreen) toggleFullscreen();
      else onMinimize?.();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [menu, sendKeyMenu, selecting, confirmMode, confirming, fullscreen, minimized, onMinimize, staged]);

  // 移动端返回键/侧滑逐层退：与 ESC 同一顺序（挂起中的扇子不吃返回——只有露着
  // 的那扇该退；嵌入形态没有「挂起」这回事，恒挂）。文件选择器/大图/改动汇总/
  // 旁路会话是各自挂层的弹窗（后挂的先退），不在这条链里。
  useBackPop(!minimized, () => {
    if (menu) {
      setMenu(null);
      return true;
    }
    if (selecting) {
      setSelecting(false);
      setPicked(new Set());
      return true;
    }
    if (confirmMode) {
      setConfirmMode(false);
      return true;
    }
    if (confirming) {
      setConfirming(false);
      return true;
    }
    if (fullscreen) {
      toggleFullscreen();
      return true;
    }
    onMinimize?.();
    return true;
  });

  // 活动面板（触屏 modal）：单独挂层——后挂的先退。返回层级（spec §2.3）：
  // 详情下钻时第一次返回回列表（面板通过 mobileBackRef 登记），列表态返回才关面板。
  // 窄窗桌面走 inline 块（不占返回层）。
  useBackPop(coarse && activityOpen, () => {
    if (activityMobileBackRef.current?.()) return true;
    setActivityOpen(false);
    return true;
  });

  // ESC 键帽的冷却：一秒一格倒数，数到 0 才允许下一记。
  useEffect(() => {
    if (escCooldown <= 0) return;
    const id = window.setTimeout(() => setEscCooldown((n) => n - 1), 1000);
    return () => window.clearTimeout(id);
  }, [escCooldown]);

  // Ctrl+C 键帽的冷却：同 ESC 口径。
  useEffect(() => {
    if (ctrlCCooldown <= 0) return;
    const id = window.setTimeout(() => setCtrlCCooldown((n) => n - 1), 1000);
    return () => window.clearTimeout(id);
  }, [ctrlCCooldown]);

  // B5 并回冲突卡的两枚 AI 通道（2026-11-10 裁决「冲突闭环恒走 AI」，不摆人工
  // git 操作面）：重试 = 再扫一轮合并梯；修补 = 在 worktree 原地重开会话并投递
  // 带冲突现场的修补 prompt。
  const retryWorktreeMerge = useCallback(() => {
    void fb.run(
      'wt-retry',
      async () => {
        const r = await api.retrySessionWorktreeMerge(sessionId);
        if (r.merged) {
          show('success', t('tasks.worktreeRetryDone'));
        } else {
          show(
            'error',
            t('tasks.worktreeRetryStill', {
              detail: r.message ?? t(`tasks.worktreeStatus.${r.status ?? 'conflict'}` as Parameters<typeof t>[0]),
            }),
          );
        }
        await refresh();
      },
      { fail: (e) => t('tasks.worktreeRetryFailed', { error: errorText(e) }) },
    );
  }, [fb, sessionId, show, t, refresh]);

  const dispatchWorktreeRepair = useCallback(() => {
    void fb.run(
      'wt-repair',
      async () => {
        await api.repairSessionWorktree(sessionId);
        show('success', t('tasks.worktreeRepairDone'));
        await refresh();
      },
      { fail: (e) => t('tasks.worktreeRepairFailed', { error: errorText(e) }) },
    );
  }, [fb, sessionId, show, t, refresh]);

  /** 右键锚定的那条（菜单项按它的角色出）：改动汇总只对宿主回复的气泡有意义
   *  ——我方发送的气泡没有「改动」可言，菜单里不摆这一项。 */
  const menuEntry = menu?.kind === 'bubble' ? thread.find((e) => e.key === menu.key) : undefined;

  // 菜单外点一下就关（并吞掉这一下：否则同一击会顺手把整扇弹窗关掉）
  useEffect(() => {
    if (!menu) return;
    const dismiss = (e: Event): void => {
      if ((e.target as HTMLElement | null)?.closest?.('[data-conv-menu]')) return;
      e.stopPropagation();
      setMenu(null);
    };
    const close = (): void => setMenu(null);
    window.addEventListener('pointerdown', dismiss, true);
    window.addEventListener('contextmenu', dismiss, true);
    window.addEventListener('wheel', close, { capture: true, passive: true });
    window.addEventListener('resize', close);
    return () => {
      window.removeEventListener('pointerdown', dismiss, true);
      window.removeEventListener('contextmenu', dismiss, true);
      window.removeEventListener('wheel', close, true);
      window.removeEventListener('resize', close);
    };
  }, [menu]);

  // 展开面外点一下就收（与菜单同一范式：pointerdown capture 吞掉这一击，滚轮/
  // 缩放也收）——面板自身 onClick stopPropagation，内部滚动不误关。
  useEffect(() => {
    if (!liveOpen) return;
    const dismiss = (e: Event): void => {
      if ((e.target as HTMLElement | null)?.closest?.('[data-live-panel]')) return;
      e.stopPropagation();
      setLiveOpen(false);
    };
    const close = (): void => setLiveOpen(false);
    window.addEventListener('pointerdown', dismiss, true);
    window.addEventListener('wheel', close, { capture: true, passive: true });
    window.addEventListener('resize', close);
    return () => {
      window.removeEventListener('pointerdown', dismiss, true);
      window.removeEventListener('wheel', close, true);
      window.removeEventListener('resize', close);
    };
  }, [liveOpen]);



  /** 分界线拖拽（调对话区大小，等价于反向调输入框行数）：向上拖 = 输入框变高、
   *  对话区让位；**上限按拖拽起点实测**——面板高 − 对话保底 − 输入区其余（控制行/
   *  头部/边距，起点量一次）⇒ 输入框最多能让到几行。死值 20 行在矮面板里会把对话
   *  挤没；算错则怎么拖都被钳在原地（2026-11-11 用户实测「拖动没效果」两连）。 */
  const onRowsDown = (e: ReactPointerEvent<HTMLDivElement>): void => {
    let chrome = 0;
    const panel = panelRef.current;
    const conv = threadRef.current;
    if (panel && conv) {
      chrome = panel.offsetHeight - conv.clientHeight - (inputRows * INPUT_ROW_PX + 12);
    }
    rowsGrip.current = { y: e.clientY, rows: inputRows, chrome };
    e.currentTarget.setPointerCapture(e.pointerId);
  };
  const onRowsMove = (e: ReactPointerEvent<HTMLDivElement>): void => {
    const g = rowsGrip.current;
    if (!g) return;
    const rows = g.rows + Math.round((g.y - e.clientY) / INPUT_ROW_PX);
    let max = INPUT_ROWS_MAX;
    if (g.chrome > 0 || panelRef.current) {
      const panelH = panelRef.current?.offsetHeight ?? 0;
      max = Math.max(
        INPUT_ROWS_MIN,
        Math.floor((panelH - MIN_CONV_PX - g.chrome) / INPUT_ROW_PX),
      );
    }
    setInputRows(Math.min(INPUT_ROWS_MAX, max, Math.max(INPUT_ROWS_MIN, rows)));
  };
  const onRowsUp = (e: ReactPointerEvent<HTMLDivElement>): void => {
    rowsGrip.current = null;
    e.currentTarget.releasePointerCapture(e.pointerId);
  };



  /** 真销毁（关）：输入框里还有未提交内容时先问一句。只有浮窗的关闭钮走这条路——
   *  ESC、最小化钮、点蒙版都走挂起，不销毁。 */
  const requestClose = (): void => {
    if (draft.trim() || staged.length > 0) setConfirming(true);
    else onClose?.();
  };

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
        <div className="grid shrink-0 grid-cols-[minmax(0,1fr)_auto_auto] items-center gap-x-2 gap-y-2 pb-2 max-lg:gap-x-1 max-lg:gap-y-1 max-lg:pb-1">
        <div
          {...(embedded || fullscreen
            ? {}
            : {
                onPointerDown: onDragDown,
                onPointerMove: onDragMove,
                onPointerUp: onDragUp,
                onPointerCancel: onDragUp,
              })}
          className={cn(
            'contents',
          )}
        >
          <div
            className={cn(
              'col-start-1 row-start-1 flex min-w-0 items-center gap-1.5',
              headerCursor === 'grabbing' && 'cursor-grabbing select-none',
              headerCursor === 'grab' && 'cursor-grab',
            )}
          >
            {/* 与会话列表同一枚状态图标（SessionStatusIcon 唯一渲染点）：跑马灯/静态
                形/状态点三种形态都跟列表一致，不再自画 */}
            <SessionStatusIcon status={status ?? 'open'} harness={capability.harness} />
            <div className="min-w-0">
              <p className="truncate text-xs font-medium text-neutral-200">
                {t('tasks.messagesTitle')} · {label}
              </p>
              <p className="truncate text-10 text-neutral-500">
                {projectLabel}
                {controlsRow?.worktree && (
                  <Tooltip
                    label={
                      controlsRow.worktree.status === 'conflict' || controlsRow.worktree.status === 'error'
                        ? controlsRow.worktree.message ??
                          t(`tasks.worktreeStatus.${controlsRow.worktree.status}` as Parameters<typeof t>[0])
                        : controlsRow.worktree.branch
                    }
                    className="ml-1.5"
                  >
                    <span
                      className={cn(
                        'inline-block rounded px-1 align-[1px] text-10 leading-tight',
                        controlsRow.worktree.status === 'active' && 'bg-sky-500/15 text-sky-300',
                        controlsRow.worktree.status === 'merged' && 'bg-emerald-500/15 text-emerald-300',
                        controlsRow.worktree.status === 'conflict' && 'bg-amber-500/15 text-amber-300',
                        controlsRow.worktree.status === 'error' && 'bg-red-500/15 text-red-300',
                      )}
                    >
                      {t(
                        `tasks.worktreeStatus.${controlsRow.worktree.status}` as Parameters<typeof t>[0],
                      )}
                    </span>
                  </Tooltip>
                )}
              </p>
            </div>
          </div>
          {/* 弹出：右上角独立格（与功能按钮排同列右对齐、跨行同右缘）。
              只读分享贴在它左侧——分享是「对外」动作，不混进功能按钮排。
              pane 形态不渲染此格：窗控组占同一格，分享按钮并入那边（见下）。 */}
          {!pane && (onPopout || embedded) && (
            <div className="col-start-3 row-start-1 flex shrink-0 items-center gap-0.5 justify-self-end">
              <button
                type="button"
                aria-label={t('share.dialogTitle')}
                onClick={() => setShareOpen(true)}
                className="inline-flex shrink-0 items-center rounded p-1 text-neutral-500 transition-colors hover:bg-edge/[0.06] hover:text-neutral-200"
              >
                <Share2 className="h-3.5 w-3.5" />
              </button>
              {/* 全屏：两种形态都能用（嵌入右栏被挤窄时尤其有用）；ESC 也能退。
                  与分享同行（用户裁决：右上角、分享右侧），图标四角括线（放大 = 往外、缩小 = 往里）。 */}
              <button
                type="button"
                aria-label={fullscreen ? t('tasks.convExitFullscreen') : t('tasks.convFullscreen')}
                onClick={toggleFullscreen}
                className="inline-flex shrink-0 items-center rounded p-1 text-neutral-500 transition-colors hover:bg-edge/[0.06] hover:text-neutral-200"
              >
                {fullscreen ? <Minimize className="h-3.5 w-3.5" /> : <Maximize className="h-3.5 w-3.5" />}
              </button>
              {/* 全屏态不摆弹出：整块已是视口铺满，再弹独立窗没有意义 */}
              {onPopout && !fullscreen && (
                <button
                  type="button"
                  aria-label={t('tasks.panePopout')}
                  onClick={() => {
                    handoffCurrentDraft();
                    onPopout();
                  }}
                  className="inline-flex shrink-0 items-center rounded p-1 text-neutral-500 transition-colors hover:bg-edge/[0.06] hover:text-neutral-200"
                >
                  <ExternalLink className="h-3.5 w-3.5" />
                </button>
              )}
            </div>
          )}
          {/* 框架页窗控（pane 形态）：头部右上角独立格——切回（留主窗占位）在
              关闭（释放 pane）左侧，分享贴最左（对外动作，不混功能按钮排），
              样式与「弹出」同款镜像（图标反向、桌面带文字、移动端纯图标），
              语义不同不并进功能按钮排。pane 与 embedded 同真时只此一格渲染
              （弹出独立格已让位，防两格同位重叠）。 */}
          {pane && (onFrameReclaim || onFrameClose) && (
            <div className="col-start-3 row-start-1 flex shrink-0 items-center gap-1 justify-self-end">
              {embedded && (
                <button
                  type="button"
                  aria-label={t('share.dialogTitle')}
                  onClick={() => setShareOpen(true)}
                  className="inline-flex shrink-0 items-center rounded p-1 text-neutral-500 transition-colors hover:bg-edge/[0.06] hover:text-neutral-200"
                >
                  <Share2 className="h-3.5 w-3.5" />
                </button>
              )}
              {onFrameReclaim && (
                <Tooltip label={t('tasks.paneReclaim')} className="shrink-0">
                  <button
                    type="button"
                    aria-label={t('tasks.paneReclaim')}
                    onClick={() => {
                      handoffCurrentDraft();
                      onFrameReclaim();
                    }}
                    className="inline-flex shrink-0 items-center gap-1 rounded border border-edge/[0.08] px-1.5 py-0.5 text-10 text-neutral-400 transition-colors hover:border-edge/[0.16] hover:text-neutral-200 max-lg:h-6 max-lg:w-6 max-lg:justify-center max-lg:px-0"
                  >
                    <Undo2 className="h-3 w-3 text-sky-400" />
                    <span className="max-lg:hidden">{t('tasks.paneReclaimShort')}</span>
                  </button>
                </Tooltip>
              )}
              {onFrameClose && (
                <button
                  type="button"
                  aria-label={t('tasks.paneClose')}
                  onClick={onFrameClose}
                  className="inline-flex shrink-0 items-center rounded p-1 text-neutral-400 transition-colors hover:bg-edge/[0.06] hover:text-neutral-200"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              )}
            </div>
          )}

          {/* 历史过滤：只改显示，不动手上的翻页游标与勾选；与功能按钮同一行。
              整行归「Web 终端要盖住的区域」——覆盖壳从这里开始（下方壳注释）。 */}
          </div>
          </div>

        {/* Web 终端要盖住的区域（过滤行 + 气泡区 + 分界条 + 输入区）的壳 + 活动右列：
            外层 flex 方向跟容器判据走（panelWide：行 = 壳 + 右列；窄 = 列，活动块
            flex 到对话框**下方**，会话区 flex-1 保底）。终端覆盖层与活动列同开时
            宽度打架：终端 open 时活动列让位（显隐走 activityShown，activityOpen
            不被终端改动，终端关掉列即回来）。pane 形态（弹出窗）走 paneTerminal
            就地覆盖（ConversationPane 自持实例，不进 term-pane-store——跨窗共享
            账会在主窗再渲染一份）。 */}
        <div className={cn('conv-activity-split flex min-h-0 flex-1', panelWide ? 'flex-row' : 'flex-col')}>
        <div className="relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
        {embedded && !pane && !poppedOut && panelPaneIds.length > 0 && (
          <div className="absolute inset-0 z-30 flex flex-col overflow-hidden rounded bg-neutral-900">
            <TerminalPanes slot="panel" projectId={projectId} projectLabel={projectLabel} />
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

          <div className="mt-1 mb-2 flex shrink-0 items-center gap-1 max-lg:overflow-x-auto">
          {CONV_FILTERS.map((f) => (
            <button
              key={f}
              type="button"
              onClick={() => setFilter(f)}
              className={cn(
                'rounded border px-1.5 py-0.5 text-10 transition-colors',
                filter === f
                  ? 'border-blue-500/40 bg-blue-500/10 text-blue-300'
                  : 'border-edge/[0.08] text-neutral-500 hover:text-neutral-300',
              )}
            >
              {f === 'all'
                ? t('tasks.convFilterAll')
                : f === 'user'
                  ? t('tasks.convFilterSent')
                  : f === 'remote'
                    ? t('tasks.convFilterRemote')
                    : capability.harness}
            </button>
          ))}
          <span className="ml-auto shrink-0 text-10 text-neutral-600">
            {t('tasks.convCount', { n: convUnitsList.filter((u) => u.kind !== 'rewind').length })}
          </span>
          <div className="flex shrink-0 items-center gap-1">
            {/* 嵌入形态：事件链不再占右栏，从这枚按钮开成弹窗 */}
            {embedded && (
              <>
                {/* 旁路会话（claude 的 /btw）：能力面没有这种机制就不渲染 */}
                {capability.sideQuestion && (
                  <button
                    type="button"
                    aria-label={t('tasks.sideTitle')}
                    onClick={() => setSideOpen(true)}
                    className="inline-flex shrink-0 items-center gap-1 rounded border border-edge/[0.08] px-1.5 py-0.5 text-10 text-neutral-400 transition-colors hover:border-edge/[0.16] hover:text-neutral-200 max-lg:h-6 max-lg:w-6 max-lg:justify-center max-lg:px-0"
                  >
                    <MessageCircleQuestion className="h-3 w-3 text-violet-400" />
                    <span className="max-lg:hidden">{t('tasks.sideTitle')}</span>
                  </button>
                )}
                {webTerminal && (
                  <button
                    type="button"
                    aria-label={t('tasks.openWebTerminal')}
                    disabled={!webTerminal.available}
                    onClick={webTerminal.onOpen}
                    className="inline-flex shrink-0 items-center gap-1 rounded border border-edge/[0.08] px-1.5 py-0.5 text-10 text-neutral-400 transition-colors hover:border-edge/[0.16] hover:text-neutral-200 disabled:cursor-not-allowed disabled:hover:border-edge/[0.08] disabled:hover:text-neutral-400 max-lg:h-6 max-lg:w-6 max-lg:justify-center max-lg:px-0"
                  >
                    <SquareTerminal className="h-3 w-3 text-emerald-400" />
                    <span className="max-lg:hidden">{t('tasks.webTerminalShort')}</span>
                  </button>
                )}
                <button
                  type="button"
                  aria-label={t('tasks.chainTitle')}
                  onClick={pane ? () => setPaneChainOpen(true) : onOpenChain}
                  className="inline-flex shrink-0 items-center gap-1 rounded border border-edge/[0.08] px-1.5 py-0.5 text-10 text-neutral-400 transition-colors hover:border-edge/[0.16] hover:text-neutral-200 max-lg:h-6 max-lg:w-6 max-lg:justify-center max-lg:px-0"
                >
                  <Activity className="h-3 w-3 text-rose-400" />
                  <span className="max-lg:hidden">{t('tasks.chainTitle')}</span>
                </button>
                {/* 扩展执行日志（该会话生效的绑定 + 逐拍记录；SSE 帧驱动） */}
                <button
                  type="button"
                  aria-label={t('ext.execTitle')}
                  onClick={() => setExtExecOpen(true)}
                  className="inline-flex shrink-0 items-center gap-1 rounded border border-edge/[0.08] px-1.5 py-0.5 text-10 text-neutral-400 transition-colors hover:border-edge/[0.16] hover:text-neutral-200 max-lg:h-6 max-lg:w-6 max-lg:justify-center max-lg:px-0"
                >
                  <Workflow className="h-3 w-3 text-cyan-400" />
                  <span className="max-lg:hidden">{t('ext.execTitle')}</span>
                </button>
              </>
            )}
            {/* B5 并回冲突/失败卡的两枚 AI 通道（冲突闭环恒走 AI）：重试恒在，
                修补只在冲突态摆（error 多为环境问题，改派修补不解决问题）。 */}
            {controlsRow?.worktree &&
              (controlsRow.worktree.status === 'conflict' || controlsRow.worktree.status === 'error') && (
                <>
                  <button
                    type="button"
                    aria-label={t('tasks.worktreeRetry')}
                    disabled={fb.stateOf('wt-retry') === 'loading'}
                    onClick={retryWorktreeMerge}
                    className="inline-flex shrink-0 items-center gap-1 rounded border border-amber-500/30 px-1.5 py-0.5 text-10 text-amber-300 transition-colors hover:border-amber-500/50 disabled:opacity-40 max-lg:h-6 max-lg:w-6 max-lg:justify-center max-lg:px-0"
                  >
                    <FeedbackIcon
                      state={fb.stateOf('wt-retry')}
                      className="h-3 w-3"
                      icon={<RotateCcw className="h-3 w-3" />}
                    />
                    <span className="max-lg:hidden">{t('tasks.worktreeRetry')}</span>
                  </button>
                  {controlsRow.worktree.status === 'conflict' && (
                    <button
                      type="button"
                      aria-label={t('tasks.worktreeRepair')}
                      disabled={fb.stateOf('wt-repair') === 'loading'}
                      onClick={dispatchWorktreeRepair}
                      className="inline-flex shrink-0 items-center gap-1 rounded border border-amber-500/30 px-1.5 py-0.5 text-10 text-amber-300 transition-colors hover:border-amber-500/50 disabled:opacity-40 max-lg:h-6 max-lg:w-6 max-lg:justify-center max-lg:px-0"
                    >
                      <FeedbackIcon
                        state={fb.stateOf('wt-repair')}
                        className="h-3 w-3"
                        icon={<GitMerge className="h-3 w-3" />}
                      />
                      <span className="max-lg:hidden">{t('tasks.worktreeRepair')}</span>
                    </button>
                  )}
                </>
              )}
            {/* 会话活动开关（各形态都要——桌面列默认开后得有关得上的入口）：
                紧跟 worktree 通道之后、窗控之前。 */}
            <ActivityButton
              sessionId={sessionId}
              open={activityShown}
              onToggle={() => setActivityOpen((v) => !v)}
              activity={sessionActivity}
            />
            {/* 嵌入形态没有挂起/关闭：右栏就是这扇对话，关掉等于把这块地方空出来 */}
            {!embedded && (
              <>
                <button
                  type="button"
                  aria-label={t('tasks.messagesMinimize')}
                  onClick={onMinimize}
                  className="rounded p-0.5 text-neutral-500 hover:text-neutral-200"
                >
                  <Minus className="h-3.5 w-3.5" />
                </button>
                <button
                  type="button"
                  aria-label={t('tasks.messagesClose')}
                  onClick={requestClose}
                  className="rounded p-0.5 text-neutral-500 hover:text-neutral-200"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              </>
            )}
          </div>
          </div>

        {/* 对话 = 用户投递 + 每轮 Stop 的最终总结（历史查事件流，不落库）；
            尾巴上把还没落进事件流的投递行当最新气泡摆着（Held/失败/暂停闸成因 + 重发）。
            外层 relative 壳：生成中状态条 absolute 挂它上面（滚动容器内挂 absolute
            会随内容滚走，bottom-0 相对整个内容高度）；嵌入态描边也挂壳上——渐变
            层在壳内、边框在壳上，状态条不会盖住气泡框底边。 */}
        <div
          className={cn(
            'relative min-h-0 flex-1',
            embedded && 'overflow-hidden rounded border border-edge/[0.1]',
          )}
        >
        {/* 加载态蒙版：半透明盖在气泡区上、拦下滚动与点击（下方缓存气泡的渲染
            过程透出来可见，中央不透明文字区提示加载中 + tips）；缓存批次画完
            （双 rAF）揭走。只覆盖本地缓存加载，实时接口的增量（网络页对账/
            旁白补采/SSE）不蒙、到了照常渲染。 */}
        {!cacheReady && (
          <div
            className="absolute inset-0 z-10 bg-neutral-950/40"
            style={{
              // 边缘平滑过渡：径向遮罩让四周渐隐（中心不透明、靠边淡出），
              // 拦截面仍是整块 inset-0——遮罩只管视觉，手势不受影响
              maskImage: 'radial-gradient(ellipse 80% 80% at center, black 55%, transparent 100%)',
              WebkitMaskImage:
                'radial-gradient(ellipse 80% 80% at center, black 55%, transparent 100%)',
            }}
            onWheel={(e) => e.preventDefault()}
            onTouchMove={(e) => e.preventDefault()}
            onClick={(e) => e.stopPropagation()}
            onMouseDown={(e) => e.stopPropagation()}
            onTouchStart={(e) => e.stopPropagation()}
          >
            <ConvLoadingTip />
          </div>
        )}
        <div
          ref={threadRef}
          onScroll={() => {
            const el = threadRef.current;
            // 藏起来那一下的 scroll 事件（布局盒已拆、clientHeight 为 0）不算数：
            // 它会把「读到一半」误记成贴底
            if (el && el.clientHeight > 0) {
              const bottom = atBottom();
              lastScroll.current = { top: el.scrollTop, atBottom: bottom };
              setShowJump(
                el.scrollHeight - el.scrollTop - el.clientHeight > 240,
              );
              // 布局性 scroll（迟加载内容撑高把视口顶走）不是用户意图：用户没
              // 滚过时 stick 维持 true，贴底补拍才能接住迟加载（hook userScrolled 注）
              if (!userScrolled.current) stick.current = true;
              else stick.current = bottom;
              // 锚抓拍与 lastScroll 同拍：切走那刻布局盒已拆、事后抓不到，只能滚动时记
              lastAnchor.current = anchorAtTop();
            }
            cancelTap(); // 手指在滑 = 这一击不算轻点
            pull.syncEdge();
          }}
          onWheel={(e) => {
            // 用户手势滚动（滚轮/触摸）才置位：布局性 scroll 不带手势（hook userScrolled 注）
            userScrolled.current = true;
            cancelScrollRestore();
            pull.wheel(e.deltaY, e.deltaMode);
          }}
          onTouchStart={(e) => {
            userScrolled.current = true;
            cancelScrollRestore();
            touching.current = true;
            pull.touchStart(e.touches[0]?.clientY ?? 0);
          }}
          onTouchMove={(e) => {
            userScrolled.current = true;
            cancelScrollRestore();
            pull.touchMove(e.touches[0]?.clientY ?? 0);
          }}
          onTouchEnd={() => {
            touching.current = false;
            pull.touchEnd();
          }}
          onTouchCancel={() => {
            touching.current = false;
            pull.touchEnd();
          }}
          onPointerDown={() => cancelScrollRestore()}
          onKeyDown={() => cancelScrollRestore()}
          // 嵌入右栏时右栏本身没有卡片壳（见上面的面板类），气泡区就成了「白底上
          // 一片没有边的对话」——给滚动区自己描一圈（用户报「气泡显示区域没有边框」）。
          // 浮窗/全屏那份外层已经有一圈边框，这里不再叠。
          // 不再让出发送组那一列（`--conv-inset` 已退役）：发送组只占输入框行右下
          // 角，整条高度让位只会在对话区右侧留一条空竖条（2026-11-08 用户截图）；
          // 气泡区用满宽度，右边与控制行（模式/模型）对齐。
          className={cn(
            'min-h-0 h-full overflow-y-auto overflow-x-hidden overscroll-contain',
            // 原生滚动锚定（Chrome/Edge/Firefox）负责视口上方高度变化补偿（懒激活/
            // markdown 重排/图片撑高）；Safari 不支持，由翻页锚 pageAnchor 手动兜底。
            embedded ? 'bg-neutral-950 p-2' : 'pr-1',
          )}
          // 渲染块的高度上限按这个容器算（见 lib/visualization 的 CONV_SCROLLER_ATTR）
          {...{ [CONV_SCROLLER_ATTR]: '' }}
        >
          {/* 拉动位移：正文整体往下让位（transform 不进布局，故不影响翻页时的滚动补偿），
              提示贴在这段空隙里跟着走 */}
          {pull.px > 0 && (
            <div
              aria-hidden
              className="pointer-events-none absolute left-0 right-0 top-1 flex justify-center [overflow-anchor:none]"
              style={{ transform: `translateY(${pull.px}px)` }}
            >
              <span className="text-10 text-neutral-600">{t('tasks.pullMore')}</span>
            </div>
          )}
          <div
            ref={contentRef}
            className="flex min-h-full flex-col space-y-2"
            style={{
              // 悬浮状态条在场时内容尾部让位：最后一条气泡不被状态条盖住
              //（状态条高度约 30px + 边距）。
              paddingBottom: answerPending || generating || interrupted ? 38 : undefined,
              ...(pull.px > 0 ? { transform: `translateY(${pull.px}px)` } : {}),
            }}
          >
          {/* 加载中不摆文字行：蒙版（半透明层 + 居中胶囊）已经提示了，这里再放
              一行只会落在顶部挤开气泡（用户裁决：只留蒙版） */}
          {entries === null ? null : thread.length === 0 && outbox.length === 0 ? (
            <p className="pt-6 text-center text-xs text-neutral-600">
              {t('tasks.messagesEmpty')}
            </p>
          ) : (
            <>
              {loadingEarlier && (
                <p className="flex items-center justify-center gap-1.5 pt-1 text-10 text-neutral-600 [overflow-anchor:none]">
                  <Loader2 className="h-3 w-3 animate-spin" />
                  {t('tasks.msgEarlier')}
                </p>
              )}
              {visible.length === 0 && (
                <p className="pt-6 text-center text-xs text-neutral-600">
                  {t('tasks.convFilterEmpty')}
                </p>
              )}
              {convUnitsList.map((unit, ui) => {
                const eager = ui >= eagerFrom;
                if (unit.kind === 'rewind') {
                  // 回退点：以上被退掉、以下从新分支继续（不是谁说的话，不参与勾选）
                  return (
                    <div key={unit.key} className="flex items-center gap-2 py-1 text-10 text-red-300/80">
                      <span className="h-px flex-1 border-t border-dashed border-red-500/40" />
                      <span className="shrink-0">{t('tasks.convRewindPoint', { n: unit.count })}</span>
                      <span className="h-px flex-1 border-t border-dashed border-red-500/40" />
                    </div>
                  );
                }
                if (unit.kind === 'group') {
                  const g = unit.group;
                  return (
                    <ConvRowGate key={g.key} bodyText={null} eager={eager} rootRef={threadRef}>
                      {({ rowRef, active }) => (
                        <div ref={rowRef} data-conv-anchor={g.key} className="weave-conv-row group/stack">
                          <NarrationStack
                            group={g}
                            sessionId={sessionId}
                            active={active}
                            selecting={selecting}
                            coarse={coarse}
                            isOpen={isOpen}
                            toggleOpen={toggleOpen}
                            pickedCount={groupPickedCount(g.segs)}
                            allPicked={groupAllPicked(g.segs)}
                            segPickedKeys={picked}
                            onToggleSeg={togglePick}
                            onToggleGroup={() => toggleGroup(g.segs)}
                            bubbleGestures={rowProps(g.segs[Math.max(0, g.segs.length - 1)]!.key)}
                          />
                        </div>
                      )}
                    </ConvRowGate>
                  );
                }
                const m = unit.entry;
                if (m.role === 'compaction') {
                  // 压缩分隔：不是谁说的话，只标上下文在这里断过一次（不参与勾选）
                  return (
                    <div key={m.key} className="weave-conv-row flex items-center gap-2 py-1 text-10 text-neutral-600">
                      <span className="h-px flex-1 bg-edge/[0.08]" />
                      <span className="shrink-0">
                        {t('hooks.mindmap.compactTag')} · {formatStamp(m.at)}
                      </span>
                      <span className="h-px flex-1 bg-edge/[0.08]" />
                    </div>
                  );
                }
                if (m.role === 'assistant') {
                  return (
                    <ConvRowGate key={m.key} bodyText={m.failed ? null : m.text} eager={eager} rootRef={threadRef}>
                      {({ rowRef, active, richable, mode, setMode }) => {
                        // 渲染块引用行只在**激活后**才切（滚动期不扫）；无引用行 null。
                        const vizSegs = !active || m.failed ? null : hasVisualizeRef(m.text) ? visualizeSegments(m.text) : null;
                        const vizCount = vizSegs?.filter((s) => s.kind === 'viz').length ?? 0;
                        return (
                          <div
                            ref={rowRef}
                            data-conv-anchor={m.key}
                            {...rowProps(m.key)}
                            className={cn(
                              // touch-manipulation：双击是我们开菜单的手势，压掉移动浏览器的双击缩放
                              'weave-conv-row flex touch-manipulation justify-start',
                              selecting && 'select-none',
                            )}
                          >
                      {/* 长内容（markdown 里没得换行的长串）在气泡自己里面横滚，
                          不把整块对话撑出横向滚动条。过程输出单段（未成叠）与叠层
                          顶卡同款右侧滑入——实时进场的第一段也有方向感。 */}
                      <div
                        className={cn(
                          'min-w-0 max-w-[92%] overflow-x-auto rounded-lg border px-2 py-1.5',
                          // 气泡边的线色/线宽与输入框、对话区框同款（0.1）：更重会比
                          // 那两圈框抢眼（用户报「气泡边框太粗」）
                          // 底色一律实心（用户裁决：气泡不要半透明，半透明只留给过程输出
                          // 叠层的下层卡边）——半透明底色在白底上被读成「没上色」
                          m.failed
                            ? 'border-red-500/40 bg-red-950'
                            : 'border-edge/[0.1] bg-neutral-900',
                          // 被回退的段落：红虚线框 + 保留展示（一眼看出已退场）。整块不再降
                          // 不透明度（用户裁决：气泡不要半透明），只靠虚线认；线宽与普通气泡
                          // 同为 1px，靠颜色提亮而不是加粗
                          m.rewound === true && 'border-dashed border-red-500/70',
                          m.narration === true && 'weave-card-in',
                        )}
                      >
                        <span className="mb-0.5 flex items-center gap-1.5 text-10 text-neutral-600">
                          {formatStamp(m.at)}
                          {m.plan === true && (
                            <span className="shrink-0 rounded bg-amber-500/15 px-1 py-px text-10 font-medium text-amber-300">
                              {t('tasks.convPlan')}
                            </span>
                          )}
                          {m.preQuestion === true && (
                            <span className="shrink-0 rounded bg-sky-500/15 px-1 py-px text-10 font-medium text-sky-300">
                              {t('tasks.convPreQuestion')}
                            </span>
                          )}
                          {m.narration === true && (
                            <span className="shrink-0 rounded bg-neutral-500/15 px-1 py-px text-10 font-medium text-neutral-400">
                              {t('tasks.convNarration')}
                            </span>
                          )}
                          {vizSegs && (
                            <span className="shrink-0 rounded bg-violet-500/15 px-1 py-px text-10 font-medium text-violet-300">
                              {t('tasks.convVisual')}
                              {vizCount > 1 ? ` ×${vizCount}` : ''}
                            </span>
                          )}
                          {m.rewound === true && (
                            <span className="shrink-0 rounded bg-red-500/15 px-1 py-px text-10 font-medium text-red-300">
                              {t('tasks.convRewound')}
                            </span>
                          )}
                          {m.tokens && (m.tokens.in > 0 || m.tokens.out > 0) && (
                            <Tooltip label={t('tasks.convTokens')} className="ml-auto shrink-0">
                              <span className="inline-flex shrink-0 items-center self-center rounded bg-neutral-500/10 px-1 leading-none text-9 tabular-nums text-neutral-500">
                                ↑{fmtTokens(m.tokens.in)} ↓{fmtTokens(m.tokens.out)}
                              </span>
                            </Tooltip>
                          )}
                          {/* raw 在富预览左侧：正文形态三态互斥（md/raw/rich），
                              无 tokens 徽标时由 raw 接手 ml-auto（按钮组第一个） */}
                          {active && (
                            <RawTextButton
                              active={mode === 'raw'}
                              onToggle={() => setMode(mode === 'raw' ? 'md' : 'raw')}
                              mlAuto={!(m.tokens && (m.tokens.in > 0 || m.tokens.out > 0))}
                            />
                          )}
                          {richable && (
                            <Tooltip label={t('tasks.convPathRich')} className="shrink-0">
                              <button
                                type="button"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  setMode(mode === 'rich' ? 'md' : 'rich');
                                }}
                                className={cn(
                                  'inline-flex shrink-0 items-center self-center rounded p-px transition-colors',
                                  mode === 'rich' ? 'text-sky-400' : 'text-neutral-600 hover:text-neutral-400',
                                )}
                              >
                                <FileCode className="h-3 w-3" />
                              </button>
                            </Tooltip>
                          )}
                        </span>
                        {/* 宿主报的错不是回答：不排 markdown（原文就是一行技术串），
                            一律红字——系统错误得和正文一眼分得开 */}
                        {m.failed ? (
                          <p className="flex items-start gap-1 whitespace-pre-wrap break-words text-xs leading-relaxed text-red-300">
                            <AlertTriangle className="mt-0.5 h-3 w-3 shrink-0" />
                            {m.text}
                          </p>
                        ) : (
                          <>
                            {active ? (
                          <Collapsible
                            text={m.text}
                            open={isOpen(m.key)}
                            onToggle={() => toggleOpen(m.key)}
                            disabled={selecting}
                          >
                            {/* markdown 段落里的单 \n（软换行）要显示成换行：
                                不加 pre-wrap 会被 HTML 空白折叠并成空格（与
                                user 气泡同款包装）。形态三态互斥：raw = 原样
                                文本（引用行/记号都按原文，不切段不排 md）；
                                md/rich 才按渲染块切段——rich 时路径出 chip。 */}
                            {mode === 'raw' ? (
                              <p className="whitespace-pre-wrap break-words font-mono text-11 leading-4 text-neutral-300">{m.text}</p>
                            ) : vizSegs ? (
                              <VizSegments
                                segments={vizSegs}
                                markdown={(text) => (
                                  <AssistantMarkdown text={text} pathSessionId={sessionId} richPaths={mode === 'rich'} />
                                )}
                              />
                            ) : (
                              <div className="[&_p]:whitespace-pre-wrap">
                                <AssistantMarkdown text={m.text} pathSessionId={sessionId} richPaths={mode === 'rich'} />
                              </div>
                            )}
                          </Collapsible>
                            ) : (
                              // 未激活（滚动中/未进视口）：纯文本占位，可选中可搜索，
                              // 不解析 markdown、不识别路径——重活等视口稳定再做。
                              <p className="whitespace-pre-wrap break-words text-xs leading-relaxed text-neutral-200">{m.text}</p>
                            )}
                          </>
                        )}
                        {/* MCP App widget 附着区（withWidgets 按时刻落轮）：该轮 MCP
                            工具调用带 App 界面的内嵌在这里。 */}
                        {m.widgets && m.widgets.length > 0 ? (
                          <div className="mt-1.5">
                            <WidgetBubbles
                              bindings={m.widgets.map((w) => ({ callId: w.callId, server: w.server, tool: w.tool, widget: w.widget }))}
                              sessionId={sessionId}
                              harness={capability.harness}
                              projectId={projectId}
                            />
                          </div>
                        ) : null}
                          </div>
                          {selecting && <CheckBox on={picked.has(m.key)} className="ml-1.5 mt-1" />}
                          </div>
                        );
                      }}
                    </ConvRowGate>
                  );
                }
                const pipe = m.pipe;
                // 命令 token：开头位全认；句中只认宿主 mention 得起的（能力面 inline）
                const cmdTokens = commandTokensOf(m.text, commandInfoOf);
                // 带图条目按 `[Image #N]` 占位记号把图内联回原位置；被内联的图
                // 不再进预览行（一张图只出现一次），记号比图少时多出来的图与
                // 全部文件行仍归预览行（老消息没有记号 → 图全留预览行）。
                // **web 发的（有投递行）优先按投递行原文的路径位置切段**：宿主
                // 粘贴处理把记号聚到消息开头，会话侧正文已丢位置；投递行存的
                // 用户原文里位置完好（占位胶囊原地展开），按它切才回得去。
                const inlineSegs =
                  m.role === 'user' && m.attachments?.some(isImageUpload)
                    ? (pipe && pipePathSegments(pipe.text, m.attachments.filter(isImageUpload))) ??
                      // 投递行已被回执销账（pipe 没了）且宿主没转记号（注入的路径
                      // 文本宿主不转换）：正文本身按路径匹配切段，路径位置内联成图
                      // ——气泡不再裸显路径（用户裁决 2026-12-04）。
                      pipePathSegments(m.text, m.attachments.filter(isImageUpload)) ??
                      imageMarkerSegments(m.text, m.attachments.filter(isImageUpload))
                    : null;
                const inlinedIds = new Set<string>();
                for (const s of inlineSegs ?? []) if (s.kind === 'image') inlinedIds.add(s.image.id);
                const previewAtts = (m.attachments ?? []).filter(
                  (a) => !isImageUpload(a) || !inlinedIds.has(a.id),
                );
                // 用户气泡同享富预览开关（路径在发送正文里同样常见——上传图路径、
                // 粘贴的报错路径）；只在识别到路径的气泡出图标。命令回显不参与。
                const userBodyText = cmdTokens.some((tok) => 'cmd' in tok) ? null : m.text;
                return (
                  <ConvRowGate key={m.key} bodyText={userBodyText} eager={eager} rootRef={threadRef}>
                  {({ rowRef, active, richable: userRichable, mode: userMode, setMode: setUserMode }) => (
                  <>
                  <div
                    ref={rowRef}
                    data-conv-anchor={m.key}
                    {...rowProps(m.key)}
                    className={cn(
                      // touch-manipulation：同助手气泡，双击开菜单不触发双击缩放
                      'weave-conv-row flex touch-manipulation items-end justify-end gap-1',
                      selecting && 'select-none',
                    )}
                  >
                    {selecting && <CheckBox on={picked.has(m.key)} className="mr-1.5 mt-1" />}
                    {/* 气泡色分两侧：**回复（左）走中性灰、发送（右）走蓝**，一眼分得开。
                        送端不再按投递来源分深浅（原先 pipe 深一档、手敲浅一档）：递送行
                        送达即删，下一拍同一条就落到「没有 pipe」那一档——新发的那条会比
                        历史亮/暗一下，看着像换了一条消息（用户两次报「色差」）。来源
                        改由 weave tag / 回执点交代，那两样才是「投递成功与否」。
                        会话间来的（别的会话 SendMessage / weave 投递）紫色调——与用户
                        手敲的蓝分开（2026-11-28 用户裁决）；bash 回显品红不变。 */}
                    <div
                      className={cn(
                        'min-w-0 max-w-[85%] overflow-x-auto rounded-lg border px-2 py-1.5',
                        // bash 命令回显（`!cmd`）：品红——与输入框的 bash 形态同色，
                        // 一眼看出这条是宿主本地执行的命令、不是发给模型的 prompt
                        m.commandSigil === '!'
                          ? BASH_ECHO_CLASS.bubble
                          // 定时任务触发的（turnOrigin=scheduled）：琥珀——自动来的
                          // prompt 与人发的（蓝）和会话间消息（紫）三色分清（2026-12-05）
                          : m.origin === 'scheduled'
                            ? 'border-amber-500/40 bg-amber-950'
                            : m.fromWeave || isRemotePrompt(m)
                              ? 'border-violet-500/40 bg-violet-950'
                              : 'border-blue-500/40 bg-blue-900',
                        // 被回退的段落：红虚线框 + 保留展示（与回复气泡同口径，不降不透明度）
                        m.rewound === true && 'border-dashed border-red-500/70',
                      )}
                    >
                      {/* 时刻与左侧回复气泡同布局：气泡上部、靠屏幕边缘那一侧
                          （这里右对齐），weave 来源 tag 与投递状态徽标和它并排 */}
                      <div className="mb-0.5 flex flex-wrap items-center gap-x-1.5 gap-y-0.5">
                        {m.rewound === true && (
                          <span className="shrink-0 rounded bg-red-500/15 px-1 py-px text-10 font-medium text-red-300">
                            {t('tasks.convRewound')}
                          </span>
                        )}
                        {m.answer === true && (
                          <span className="shrink-0 rounded bg-sky-500/15 px-1 py-px text-10 font-medium text-sky-300">
                            {t('tasks.convUserAnswer')}
                          </span>
                        )}
                        {m.fromWeave && (
                          <span className="shrink-0 rounded bg-blue-500/15 px-1 py-px text-10 font-medium text-blue-300">
                            weave
                          </span>
                        )}
                        {/* 定时任务触发的开轮（转录 turnOrigin 对齐）：琥珀 tag 与气泡同色系 */}
                        {m.origin === 'scheduled' && (
                          <span className="shrink-0 rounded bg-amber-500/15 px-1 py-px text-10 font-medium text-amber-300">
                            {t('tasks.convScheduled')}
                          </span>
                        )}
                        {/* 不是 weave 发的会话间消息（别的会话用 CC 自己的 SendMessage）：
                            挂发送方会话名，与终端里手敲的 prompt 区分开 */}
                        {isRemotePrompt(m) && (
                          <span className="shrink-0 rounded border border-edge/[0.12] px-1 py-px text-10 text-neutral-400">
                            {m.fromName}
                          </span>
                        )}
                        {pipe !== undefined && pipe.status !== 'delivered' && (
                          <Badge className={cn('shrink-0', STATUS_BADGE[pipe.status])}>
                            {t(STATUS_KEY[pipe.status])}
                          </Badge>
                        )}
                        {pipe?.stalled === true && (
                          <span className="shrink-0 text-10 text-amber-400">
                            {t('tasks.msgStalled')}
                          </span>
                        )}
                        {pipe?.stale === true && pipe.stalled !== true && (
                          <span className="shrink-0 text-10 text-amber-400">
                            {t('tasks.msgStale')}
                          </span>
                        )}
                        {/* 蓝底上 600 太暗（深色主题几乎看不见时间）；400 两套主题都读得出来 */}
                        <span className="ml-auto shrink-0 text-10 text-neutral-400">
                          {formatStamp(m.at)}
                        </span>
                        {active && (
                          <RawTextButton
                            active={userMode === 'raw'}
                            onToggle={() => setUserMode(userMode === 'raw' ? 'md' : 'raw')}
                          />
                        )}
                        {userRichable && (
                          <Tooltip label={t('tasks.convPathRich')} className="shrink-0">
                            <button
                              type="button"
                              onClick={(e) => {
                                e.stopPropagation();
                                setUserMode(userMode === 'rich' ? 'md' : 'rich');
                              }}
                              className={cn(
                                'inline-flex shrink-0 items-center self-center rounded p-px transition-colors',
                                userMode === 'rich' ? 'text-sky-400' : 'text-neutral-500 hover:text-neutral-300',
                              )}
                            >
                              <FileCode className="h-3 w-3" />
                            </button>
                          </Tooltip>
                        )}
                      </div>
                      {/* 随附文件：图出缩略图（点开大图），其余出可下载的文件行。
                          已按记号内联回正文的图不重复摆（见上方 inlineSegs）。 */}
                      {previewAtts.length ? (
                        <div className="mb-1 flex flex-wrap items-start gap-1.5">
                          {previewAtts.map((a) =>
                            isImageUpload(a) ? (
                              <Tooltip key={a.id} label={a.name} side="top">
                                <button
                                  type="button"
                                  onClick={(e) => {
                                  if (selecting) return;
                                  e.stopPropagation();
                                  setLightbox(a);
                                }}
                                className="block h-14 w-14 overflow-hidden rounded border border-edge/[0.12] bg-neutral-950"
                              >
                                <img
                                  // 走 API_BASE：dev 由 vite 代理剥离 /api，裸 /images 会被 SPA 回退成 index.html
                                  src={`${API_BASE}/images/${a.id}`}
                                  alt={a.name}
                                  className="h-full w-full object-cover"
                                  loading="lazy"
                                />
                                </button>
                              </Tooltip>
                            ) : (
                              <Tooltip key={a.id} label={[a.name, sizeLabel(a.size ?? 0)].filter(Boolean).join(' · ')} side="top" className="max-w-full">
                                <a
                                  href={`${API_BASE}/images/${a.id}`}
                                  download={a.name}
                                  onClick={(e) => {
                                    if (selecting) {
                                      e.preventDefault();
                                      return;
                                    }
                                    e.stopPropagation();
                                  }}
                                  className="inline-flex max-w-full items-center gap-1 rounded border border-edge/[0.12] bg-neutral-950 px-1.5 py-1 text-10 text-neutral-300 transition-colors hover:border-blue-500/40 hover:text-blue-300"
                                >
                                  <FileCode className="h-3 w-3 shrink-0" />
                                  <span className="min-w-0 truncate">{a.name}</span>
                                </a>
                              </Tooltip>
                            ),
                          )}
                        </div>
                      ) : null}
                      {/* 斜杠命令画成胶囊（skill 红 / 官方命令黄，参数照常当文字）；
                          其余走 markdown 预览（与左侧回复气泡同渲染器），
                          `pre-wrap` 保住段落里的软换行。带图条目按 `[Image #N]`
                          占位记号把图内联回去（内联了的不再进预览行）。记号位置
                          是宿主给的——恒聚在消息开头（粘贴处理器先插记号后插
                          剩余文本，都落在光标点），气泡照实渲染。 */}
                      {inlineSegs ? (
                        <div className="flex flex-col gap-1 [&_p]:whitespace-pre-wrap">
                          {inlineSegs.map((seg, i) =>
                            seg.kind === 'image' ? (
                              <Tooltip key={i} label={seg.image.name} side="top">
                                <button
                                  type="button"
                                  onClick={(e) => {
                                    if (selecting) return;
                                    e.stopPropagation();
                                    setLightbox(seg.image);
                                  }}
                                  className="block h-20 w-20 overflow-hidden rounded border border-edge/[0.12] bg-neutral-950"
                                >
                                  <img
                                    src={`${API_BASE}/images/${seg.image.id}`}
                                    alt={seg.image.name}
                                    className="h-full w-full object-cover"
                                    loading="lazy"
                                  />
                                </button>
                              </Tooltip>
                            ) : seg.text.trim() ? (
                              active ? (
                                userMode === 'raw' ? (
                                  <p key={i} className="whitespace-pre-wrap break-words font-mono text-11 leading-4 text-neutral-300">{seg.text}</p>
                                ) : (
                                  <AssistantMarkdown key={i} text={seg.text} pathSessionId={sessionId} richPaths={userMode === 'rich'} />
                                )
                              ) : (
                                <p key={i} className="whitespace-pre-wrap break-words text-xs leading-relaxed">{seg.text}</p>
                              )
                            ) : null,
                          )}
                        </div>
                      ) : cmdTokens.some((tok) => 'cmd' in tok) || m.commandOutput ? (
                        <div className="flex flex-col gap-1">
                          <p className="flex flex-wrap items-baseline whitespace-pre-wrap break-words text-xs leading-relaxed">
                            {cmdTokens.map((tok, i) =>
                              'cmd' in tok ? (
                                <span key={i} className={cmdChipClass(tok.source)}>
                                  {`${tok.sigil}${tok.cmd}`}
                                </span>
                              ) : (
                                <span key={i}>{tok.text}</span>
                              ),
                            )}
                          </p>
                          {/* 内建命令的宿主回显（转录里的 local-command-stdout） */}
                          {m.commandOutput && (
                            <pre className="max-h-40 overflow-auto whitespace-pre-wrap break-words rounded bg-neutral-950/70 px-1.5 py-1 font-mono text-10 leading-4 text-neutral-400">
                              {m.commandOutput}
                            </pre>
                          )}
                        </div>
                      ) : (
                        /* 长发送气泡与左侧回复同规收纳：超过六行收成三行 + 底部渐隐，
                            箭头是唯一收/展入口（缺省只展开最新那条）。带图分段与命令
                            回显两支不收——前者收了会把图藏进渐隐里，后者的 `<pre>`
                            自己封顶 max-h-40。 */
                        active ? (
                        <Collapsible
                          text={m.text}
                          open={isOpen(m.key)}
                          onToggle={() => toggleOpen(m.key)}
                          disabled={selecting}
                        >
                          {userMode === 'raw' ? (
                            <p className="whitespace-pre-wrap break-words font-mono text-11 leading-4 text-neutral-300">{m.text}</p>
                          ) : (
                            <div className="[&_p]:whitespace-pre-wrap">
                              <AssistantMarkdown text={m.text} pathSessionId={sessionId} richPaths={userMode === 'rich'} />
                            </div>
                          )}
                        </Collapsible>
                        ) : (
                          <p className="whitespace-pre-wrap break-words text-xs leading-relaxed">{m.text}</p>
                        )
                      )}
                      {/* 判死落定（会话进程不在）：说人话，别把英文技术串端上来 */}
                      {pipe?.reason === 'offline' ? (
                        <p className="mt-1 break-words text-11 text-amber-400">
                          {t('tasks.msgOffline')}
                        </p>
                      ) : (
                        pipe?.error && (
                          <p className="mt-1 break-words text-11 text-red-400">{pipe.error}</p>
                        )
                      )}
                      {/* 多选态里重发/删除不渲染——它们会跟「点气泡即勾选」抢点击。
                          这条已经落进对话了，按钮只对「还没成真」的状态有意义（已送达的
                          行要删去队列尾巴上删，这里的删除会留一条删不掉的气泡） */}
                      {!selecting &&
                        pipe &&
                        (pipe.status === 'failed' || pipe.status === 'pending' || pipe.stalled === true || pipe.stale === true) && (
                        <div className="mt-1 flex flex-wrap items-center gap-1.5">
                          {(pipe.status === 'failed' || pipe.stalled === true || pipe.stale === true) && (
                            <button
                              type="button"
                              disabled={fb.stateOf(`resend:${pipe.id}`) === 'loading'}
                              onClick={() =>
                                void fb.run(
                                  `resend:${pipe.id}`,
                                  async () => {
                                    await api.resendSessionMessage(sessionId, pipe.id);
                                    await refreshMessages();
                                  },
                                  { fail: (e) => t('tasks.msgResendFailed', { error: errorText(e) }) },
                                )
                              }
                              className="inline-flex items-center gap-1 rounded border border-amber-500/30 bg-amber-950/30 px-1.5 py-0.5 text-10 text-amber-300 transition-colors hover:border-amber-500/50 disabled:opacity-40"
                            >
                              <FeedbackIcon
                                state={fb.stateOf(`resend:${pipe.id}`)}
                                className="h-3 w-3"
                                icon={<RotateCcw className="h-3 w-3" />}
                              />
                              {t('tasks.msgResend')}
                            </button>
                          )}
                          {/* 删除：这条从对话里彻底消失（是暂停闸成因时一并解闸并续排空；
                              还在队列里的 pending 行则是取消发送） */}
                          <button
                            type="button"
                            disabled={fb.stateOf(`dismiss:${pipe.id}`) === 'loading'}
                            onClick={() =>
                              void fb.run(
                                `dismiss:${pipe.id}`,
                                async () => {
                                  await api.dismissSessionMessage(sessionId, pipe.id);
                                  await refreshMessages();
                                },
                                { fail: (e) => t('tasks.msgDismissFailed', { error: errorText(e) }) },
                              )
                            }
                            className="inline-flex items-center gap-1 rounded border border-edge/[0.1] px-1.5 py-0.5 text-10 text-neutral-400 transition-colors hover:border-edge/20 hover:text-neutral-200 disabled:opacity-40"
                          >
                            <FeedbackIcon
                              state={fb.stateOf(`dismiss:${pipe.id}`)}
                              className="h-3 w-3"
                              icon={<Trash2 className="h-3 w-3" />}
                            />
                            {t('tasks.msgDismiss')}
                          </button>
                        </div>
                      )}
                    </div>
                  </div>
                  </>
                  )}
                  </ConvRowGate>
                );
              })}
              {/* 发送队列 = 尾巴上的「最新几条」：还没落进事件流的行（排队/在飞/已发出
                  未回执/失败/被闸住）就摆在它将来会出现的位置上等。多条收进同一个气泡、
                  每行一句（点开看全文），操作纯图标常显在右。虚线边框标「还没落定」——
                  认领即退场，真气泡接手时位置不变。 */}
              {!selecting && outbox.length > 0 && (
                <div className="flex flex-col items-end gap-1">
                  {/* 模态框在场时层② 不盲注：这些行只能等作答完成（服务端判据同上）。 */}
                  {answerPending && (
                    <p className="max-w-[95%] text-right text-10 text-amber-300">
                      {t('tasks.outboxBlockedByQuestion')}
                    </p>
                  )}
                  <div
                    className={cn(
                      'min-w-0 max-w-[95%] overflow-x-auto rounded-lg border border-dashed px-2 py-1.5',
                      // bash 命令行（`!`）：品红——与输入框的 bash 形态同色（落定后的
                      // 回显气泡同款），发出那一刻就能看出这条是命令、不是普通 prompt
                      // 底色与落定后的发送气泡同档（blue-900）：它在队列里等、落定后
                      // 原地上位，深浅跟着变会像「换了一条消息」；虚线已足够标「未落定」
                      bashQueueIds.size > 0
                        ? BASH_ECHO_CLASS.queue
                        : 'border-blue-500/40 bg-blue-900',
                    )}
                  >
                    {outbox.map((m, i) => {
                      const open = outbox.length === 1 || openQueued === m.id;
                      const toggle = (): void => {
                        if (outbox.length > 1) setOpenQueued((id) => (id === m.id ? null : m.id));
                      };
                      return (
                        <div
                          key={`q:${m.id}`}
                          className={cn(
                            'flex gap-1.5',
                            open ? 'items-start' : 'items-center',
                            i > 0 &&
                              (bashQueueIds.has(m.id)
                                ? BASH_ECHO_CLASS.divider
                                : 'mt-1 border-t border-blue-500/10 pt-1'),
                          )}
                        >
                          <div className="min-w-0 flex-1">
                            {open ? (
                              <div
                                onClick={toggle}
                                className={cn(
                                  'mb-0.5 flex flex-wrap items-center gap-x-1.5 gap-y-0.5',
                                  outbox.length > 1 && 'cursor-pointer',
                                )}
                              >
                                <Badge className={cn('shrink-0', STATUS_BADGE[m.status])}>
                                  {t(queueStatusKey(m))}
                                </Badge>
                                {m.stalled === true && (
                                  <span className="shrink-0 text-10 text-amber-400">
                                    {t('tasks.msgStalled')}
                                  </span>
                                )}
                                {m.stale === true && m.stalled !== true && (
                                  <span className="shrink-0 text-10 text-amber-400">
                                    {t('tasks.msgStale')}
                                  </span>
                                )}
                                {/* 闸会自己放掉这条（服务端时刻），倒计时是给人看清还剩多久的 */}
                                {m.stalled === true && m.releaseAt != null && (
                                  <span className="shrink-0 text-10 text-neutral-500">
                                    {t('tasks.msgClearIn', {
                                      left: countdownLabel(m.releaseAt, now),
                                    })}
                                  </span>
                                )}
                                {m.attachments?.length ? (
                                  <Paperclip className="h-3 w-3 shrink-0 text-neutral-500" />
                                ) : null}
                                <span className="ml-auto shrink-0 text-10 text-neutral-400">
                                  {formatStamp(m.at)}
                                </span>
                              </div>
                            ) : (
                              <button
                                type="button"
                                onClick={toggle}
                                className="flex w-full min-w-0 items-center gap-1.5 text-left"
                              >
                                <Badge className={cn('shrink-0', STATUS_BADGE[m.status])}>
                                  {t(queueStatusKey(m))}
                                </Badge>
                                {m.stalled === true && (
                                  <AlertTriangle className="h-3 w-3 shrink-0 text-amber-400" />
                                )}
                                {m.attachments?.length ? (
                                  <Paperclip className="h-3 w-3 shrink-0 text-neutral-500" />
                                ) : null}
                                <span className="min-w-0 flex-1 truncate text-12 text-neutral-200">
                                  {m.text || m.attachments?.[0]?.name}
                                </span>
                                <span className="shrink-0 text-10 text-neutral-400">
                                  {formatStamp(m.at)}
                                </span>
                              </button>
                            )}
                            {open && (
                              <>
                                <div className="whitespace-pre-wrap break-words text-12 text-neutral-200">
                                  {m.text || m.attachments?.[0]?.name}
                                </div>
                                {m.attachments?.length ? (
                                  <div className="mt-1 flex flex-wrap gap-1">
                                    {m.attachments.map((a) => (
                                      <span
                                        key={a.id}
                                        className="inline-flex max-w-full items-center gap-1 rounded border border-edge/[0.12] px-1 py-0.5 text-10 text-neutral-400"
                                      >
                                        <Paperclip className="h-2.5 w-2.5 shrink-0" />
                                        <span className="min-w-0 truncate">{a.name}</span>
                                      </span>
                                    ))}
                                  </div>
                                ) : null}
                                {/* 判死落定（会话进程不在）：说人话，别把英文技术串端上来 */}
                                {m.reason === 'offline' ? (
                                  <p className="mt-1 break-words text-11 text-amber-400">
                                    {t('tasks.msgOffline')}
                                  </p>
                                ) : m.error ? (
                                  <p className="mt-1 break-words text-11 text-red-400">
                                    {m.error}
                                  </p>
                                ) : null}
                              </>
                            )}
                          </div>
                          <div className={cn('flex shrink-0 items-center gap-1', open && 'pt-0.5')}>
                            {queueActions(m)}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </div>
              )}

            </>
          )}
          </div>

        </div>

        {/* 「滚到最下」：上翻超过 240px 才显（onScroll 置态）。absolute 挂 relative
            壳（与状态条同层）右下角——点击贴底，跟随逻辑接管。 */}
        {showJump && (
          <button
            type="button"
            aria-label={t('tasks.convJumpBottom')}
            onClick={() => {
              const el = threadRef.current;
              if (!el) return;
              stick.current = true;
              userScrolled.current = false;
              cancelScrollRestore();
              el.scrollTop = el.scrollHeight;
              setShowJump(false);
            }}
            className={cn(
              'absolute right-3 z-20 flex h-8 w-8 items-center justify-center rounded-full border border-edge/[0.12] bg-neutral-900/90 text-neutral-400 shadow-mac transition-colors hover:text-neutral-200',
              (answerPending || generating || interrupted) ? 'bottom-12' : 'bottom-2',
            )}
          >
            <ChevronDown className="h-4 w-4" />
          </button>
        )}

        {/* 生成中/中断/待答状态条：悬浮在气泡区底部。absolute 挂在**外层 relative
            壳**（threadRef 是滚动容器，absolute 放它内部会随内容滚走——bottom-0
            相对整个内容高度，内容一长就出视口）——贴底恒可见、不被内容滚动带走
            （2026-11-24 用户裁决：就悬浮在气泡区域贴底）。 */}
        {(answerPending || generating || interrupted) && (
            <div className={cn(
              // absolute 自身就是展开面（bottom-full）的定位基准：从状态条顶边向上长出
              'absolute inset-x-0 bottom-0 z-20 flex flex-wrap items-center justify-start gap-1.5 bg-gradient-to-t from-neutral-950/85 via-neutral-950/60 to-transparent pb-1.5 pt-3',
              // 边框与气泡框区域对齐：嵌入右栏时滚动区自身描边（rounded border），
              // 状态条贴着它的底边线——左右同进退（inset 由外层 px 决定）；非嵌入
              // 不描边，状态条也不描。
              embedded ? 'px-1' : 'px-0.5',
            )}>
              {answerPending && (
                <button
                  type="button"
                  onClick={() => (pane ? setPaneAnswerOpen(true) : onOpenAnswer?.())}
                  className="flex items-center gap-1.5 rounded-lg border border-amber-400/40 bg-amber-500/10 px-2 py-1.5 text-10 font-medium text-amber-300 shadow-sm transition-colors hover:border-amber-400/60 hover:text-amber-200"
                >
                  <HelpCircle className="h-3 w-3" />
                  {t('tasks.convAnswer')}
                </button>
              )}
              {(generating || interrupted || failed) && (
                <div
                  data-live-panel
                  role={liveText ? 'button' : undefined}
                  tabIndex={liveText ? 0 : undefined}
                  onClick={liveText ? () => setLiveOpen((v) => !v) : undefined}
                  onKeyDown={
                    liveText
                      ? (e) => {
                          if (e.key === 'Enter' || e.key === ' ') {
                            e.preventDefault();
                            setLiveOpen((v) => !v);
                          }
                        }
                      : undefined
                  }
                  className={cn(
                    // 边框/圆角随气泡框区域：嵌入态气泡区有描边圆角，状态条同款对齐
                    // relative = 展开面（bottom-full）的定位基准：贴着胶囊顶边向上长
                    'relative flex min-w-0 grow basis-48 items-center gap-1.5 rounded-lg px-2 py-1.5 text-10 shadow-sm',
                    liveText && 'cursor-pointer hover:text-neutral-300',
                    failed
                      ? 'border border-red-500/30 bg-red-950/30 text-red-300'
                      : embedded
                        ? 'border border-edge/[0.1] bg-neutral-900/90 text-neutral-500'
                        : 'bg-neutral-900/90 text-neutral-500',
                  )}
                >
                  {interrupted ? (
                    <Ban className="h-3 w-3 shrink-0" />
                  ) : failed ? (
                    <AlertTriangle className="h-3 w-3 shrink-0" />
                  ) : (
                    <Loader2 className="h-3 w-3 shrink-0 animate-spin" />
                  )}
                  {interrupted ? (
                    t('tasks.msgInterrupted')
                  ) : failed ? (
                    <span className="min-w-0 truncate" title={failed.text}>
                      {failed.text}
                    </span>
                  ) : compacting ? (
                    t('tasks.msgCompacting')
                  ) : liveText ? (
                    <>
                      <EventTicker text={liveText} />
                      <ChevronUp
                        className={cn('h-3 w-3 shrink-0 text-neutral-600', liveOpen && 'rotate-180')}
                      />
                    </>
                  ) : (
                    t('tasks.msgGenerating')
                  )}
                  {/* 展开面：状态条胶囊原位向上长出（定位基准 = 胶囊自身）——**只摆
                      状态条当前那条 hook 事件的明细**（与滚动带同一句内容，展开看
                      命令/文件路径/Edit·Write 的 diff 等具体内容）。底边与胶囊零
                      间隙（inset-x-0 bottom-full 无 margin），限高走像素上限（vh
                      在根 zoom 下被二次放大，全站口径不用；px 随 zoom 等比、视觉
                      一致），内容区可滚；再点状态条即收；回合收尾自动关（见
                      liveOpen 的 effect）。点面板内部不冒泡关面。 */}
                  {liveOpen && liveEvent && (
                    <div
                      data-live-panel
                      className="absolute inset-x-0 bottom-full z-30 flex max-h-[420px] max-lg:max-h-[320px] flex-col overflow-hidden rounded-lg border border-edge/[0.12] bg-neutral-900/95 shadow-mac"
                      onClick={(e) => e.stopPropagation()}
                    >
                      <div className="min-h-0 flex-1 overflow-y-auto py-1">
                        <LiveEventItem event={liveEvent} />
                      </div>
                    </div>
                  )}
                </div>
              )}
            </div>
          )}
        </div>

        {/* 分界拖拽手柄：贴在**对话区的下边线**上（拖动 = 调对话区大小，输入区
            让位/收回），不再挂在输入编辑器顶边——两件事的语义在一条线上才对
            （2026-11-11 用户实测：拖动条应在上方气泡框的边线上）。负边距吃掉
            flex gap，常显不添空隙；pointer capture + touch-none，移动端同款
            （2026-11-15 用户反馈：移动端也缺大小调整）。 */}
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

        {/* 多选态：composer 换成工具条（投递与挑选是两件事，不并排摆）。窄屏放不下
            就整组折到第二行——按钮不等宽也不做横向滚动 */}
        {selecting ? (
          <div className="mt-1 flex shrink-0 flex-wrap items-center gap-x-1.5 gap-y-1">
            <span className="min-w-0 truncate text-11 text-neutral-400">
              {t('tasks.convSelected', { n: picked.size })}
            </span>
            <div className="ml-auto flex shrink-0 items-center gap-1.5">
              <button
                type="button"
                disabled={thread.length === 0}
                onClick={toggleAll}
                className={cn(
                  'inline-flex shrink-0 items-center gap-1 rounded border px-2 py-1 text-11 transition-colors disabled:opacity-40',
                  allPicked
                    ? 'border-blue-500/40 bg-blue-500/10 text-blue-300'
                    : 'border-edge/[0.1] text-neutral-200 hover:border-edge/20',
                )}
              >
                <CheckCheck className="h-3 w-3" />
                {t(allPicked ? 'tasks.convDeselectAll' : 'tasks.convSelectAll')}
              </button>
              <button
                type="button"
                disabled={picked.size === 0}
                onClick={openShareMenu}
                className="inline-flex shrink-0 items-center gap-1 rounded border border-edge/[0.1] px-2 py-1 text-11 text-neutral-200 transition-colors hover:border-edge/20 disabled:opacity-40"
              >
                <FeedbackIcon
                  state={fb.stateOf(`convImg:${sessionId}`)}
                  className="h-3 w-3"
                  icon={<ImageIcon className="h-3 w-3" />}
                />
                {t('tasks.convShare')}
                {/* 箭头指向菜单实际弹出方向：向下弹（select 常态）朝下、向上弹朝上 */}
                {menu?.kind === 'share' && menu.up ? (
                  <ChevronUp className="h-3 w-3 shrink-0 text-neutral-500" />
                ) : (
                  <ChevronDown className="h-3 w-3 shrink-0 text-neutral-500" />
                )}
              </button>
              <button
                type="button"
                onClick={() => {
                  setSelecting(false);
                  setPicked(new Set());
                }}
                className="inline-flex shrink-0 items-center gap-1 rounded border border-edge/[0.1] px-2 py-1 text-11 text-neutral-400 transition-colors hover:border-edge/20 hover:text-neutral-200"
              >
                {t('tasks.convCancel')}
              </button>
            </div>
          </div>
        ) : (
          /* Composer：无模式选择（服务端恒 prompt 通道全自动）；发送键旁的箭头
             只选**投递通道**（自动 / 强制终端），不是 inject/headless 那套模式。
             层①② 皆无的 harness 才置灰，理由取能力矩阵 unsupportedReasons.prompt。
             会话控制面（执行模式 / 模型）收在输入框正上方的**一条控制行**里——
             两者切换都不留 hook 痕迹（Shift+Tab 一个事件都不发、/model 不落盘），
             故标注是「最后已知」而非此刻。宿主只有「切一档」没有定点设模式，故
             模式做成按钮（点 = Shift+Tab 一档）；模型有 `/model <名>`，做成下拉。
             **图片上传对齐位**：附件钮 + 预览缩略图居左，模式/模型居右（`ml-auto`），
             放不下即折行；别占到输入行与发送键那两格去。 */
          <div
            className={cn(
              // 气泡区自己已有边框，这行不要再画分隔线（窄屏原先靠 border-t 分家，
              // 与边框叠成两条）；间距收到 4px，让输入区和气泡区读作一组
              'mt-1 flex shrink-0 flex-col gap-1.5 max-lg:gap-1',
              asking && 'pointer-events-none opacity-50',
            )}
          >
            {/* 控制行（一条）：图片居左、模式/模型居右，放不下即折行（不做横向滚动）。 */}
            <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
              {/* 附件钮（图片/文件两枚）+ 两个预览区（图片区 / 文件区各自一段，
                  <lg 各占一行、lg 起同行自适应折行）。粘贴/拖放也走同一份 staged
                  ——三条入口，一份状态；文件格不预览，只摆图标 + 上传进度。 */}
              {/* 不挂 flex-1：`flex: 1 1 0%` 的基准是 0，换行判定时它永远「放得下」→
                  右组从不折行，左组被压到 0 宽、里面的附件钮溢出去盖在模式/模型上。
                  让左组按内容占位，放不下时父级的 flex-wrap 才会把右组挪到下一行。 */}
              <div className="flex min-w-0 flex-wrap items-center gap-1.5 max-lg:contents">
                {/* 图片选择器：`accept` 收窄成相册（移动端相册直开）；文件选择器
                    显式 accept 星斜杠星——部分安卓内核（微信 X5 等）对不带 accept
                    的输入框只给「图片/相机」，写了才会弹系统文件管理器（任意类型）。 */}
                <input
                  ref={imageFileRef}
                  type="file"
                  accept={IMAGE_TYPES.join(',')}
                  multiple
                  className="hidden"
                  onChange={(e) => {
                    if (e.target.files?.length) stageFiles(e.target.files);
                    e.target.value = '';
                  }}
                />
                <input
                  ref={fileRef}
                  type="file"
                  accept="*/*"
                  multiple
                  className="hidden"
                  onChange={(e) => {
                    if (e.target.files?.length) stageFiles(e.target.files);
                    e.target.value = '';
                  }}
                />
                <Tooltip
                  label={
                    attachKinds.includes('image')
                      ? undefined
                      : (capability.unsupportedReasons?.prompt ?? t('tasks.msgAttachUnsupported'))
                  }
                  className="shrink-0"
                >
                  <button
                    type="button"
                    disabled={!attachKinds.includes('image') || staged.length >= ATTACH_MAX_COUNT}
                    aria-label={t('tasks.msgAttachImage')}
                    onClick={() => imageFileRef.current?.click()}
                    className="inline-flex shrink-0 items-center gap-1 rounded border border-edge/[0.1] px-1.5 py-0.5 text-11 text-neutral-300 transition-colors hover:border-blue-500/40 hover:text-blue-300 disabled:opacity-40 max-lg:h-6 max-lg:w-6 max-lg:justify-center max-lg:px-0"
                  >
                    <ImageIcon className="h-3 w-3" />
                    <span className="max-lg:hidden">{t('tasks.msgAttachImage')}</span>
                  </button>
                </Tooltip>
                <Tooltip
                  label={
                    attachKinds.includes('file')
                      ? undefined
                      : (capability.unsupportedReasons?.prompt ?? t('tasks.msgAttachUnsupported'))
                  }
                  className="shrink-0"
                >
                  <button
                    type="button"
                    disabled={!attachKinds.includes('file') || staged.length >= ATTACH_MAX_COUNT}
                    aria-label={t('tasks.msgAttachFile')}
                    onClick={() => fileRef.current?.click()}
                    className="inline-flex shrink-0 items-center gap-1 rounded border border-edge/[0.1] px-1.5 py-0.5 text-11 text-neutral-300 transition-colors hover:border-blue-500/40 hover:text-blue-300 disabled:opacity-40 max-lg:h-6 max-lg:w-6 max-lg:justify-center max-lg:px-0"
                  >
                    {staged.some((s) => !isImageUpload(s) && s.state === 'uploading') ? (
                      <Loader2 className="h-3 w-3 animate-spin" />
                    ) : (
                      <Paperclip className="h-3 w-3" />
                    )}
                    <span className="max-lg:hidden">{t('tasks.msgAttachFile')}</span>
                  </button>
                </Tooltip>
                {/* 引用文件（@ 路径引用选择器）：与上传是两扇门——它插的是项目内
                    文件的引用胶囊，不占附件格。 */}
                <Tooltip
                  label={
                    capability.pathRefs
                      ? undefined
                      : (capability.unsupportedReasons?.pathRefs ?? t('tasks.fileUnsupported'))
                  }
                  className="shrink-0"
                >
                  <button
                    type="button"
                    disabled={!capability.pathRefs}
                    aria-label={t('tasks.fileAttach')}
                    onClick={() => setPicker({ chip: null })}
                    className="inline-flex shrink-0 items-center gap-1 rounded border border-edge/[0.1] px-1.5 py-0.5 text-11 text-neutral-300 transition-colors hover:border-blue-500/40 hover:text-blue-300 disabled:opacity-40 max-lg:h-6 max-lg:w-6 max-lg:justify-center max-lg:px-0"
                  >
                    <FileCode className="h-3 w-3" />
                    <span className="max-lg:hidden">{t('tasks.fileAttach')}</span>
                  </button>
                </Tooltip>
                {/* 两个预览区：<lg 各占一行（basis-full），lg 起同行自适应折行。
                    没有暂存件时整块不渲染——空的 `basis-full` 照样占满一行，
                    会把右侧「模式/模型」挤到下一行去（移动端每多一行都是从气泡区挤的）。 */}
                {staged.length > 0 && (
                  <div className="flex min-w-0 basis-full flex-wrap items-center gap-1.5 lg:basis-auto">
                    <StagedRow label={t('tasks.msgAttachImage')} items={staged.filter(isImageUpload)}>
                      {staged
                        .filter(isImageUpload)
                        .map((item) => (
                          <StagedTile
                            key={item.key}
                            item={item}
                            onOpen={setLightbox}
                            onRemove={() => unstage(item)}
                            removeLabel={t('tasks.msgAttachRemove')}
                          />
                        ))}
                    </StagedRow>
                    <StagedRow label={t('tasks.msgAttachFile')} items={staged.filter((s) => !isImageUpload(s))}>
                      {staged
                        .filter((s) => !isImageUpload(s))
                        .map((item) => (
                          <StagedTile
                            key={item.key}
                            item={item}
                            onOpen={setLightbox}
                            onRemove={() => unstage(item)}
                            removeLabel={t('tasks.msgAttachRemove')}
                          />
                        ))}
                    </StagedRow>
                  </div>
                )}
              </div>
              {(modeNames.length > 0 || modelNames.length > 0) && (
                <div className="ml-auto flex max-w-full min-w-0 flex-wrap items-center gap-x-2 gap-y-1 max-lg:contents">
                  {modeNames.length > 0 && (
                    <button
                      type="button"
                      aria-label={t('tasks.modeCycle')}
                      onClick={() => setConfirmMode(true)}
                      className="inline-flex min-w-0 shrink-0 items-center gap-1 rounded border border-edge/[0.1] px-1.5 py-0.5 transition-colors hover:border-blue-500/40"
                    >
                      <FeedbackIcon
                        state={fb.stateOf(`cycleMode:${sessionId}`)}
                        className="h-3 w-3 text-neutral-500"
                        icon={<RotateCcw className="h-3 w-3" />}
                      />
                      <span className="shrink-0 text-10 text-neutral-500">
                        {t('tasks.modeLabel')}
                      </span>
                      <Tooltip
                        label={
                          modePending !== null
                            ? t('tasks.modeSwitching')
                            : (currentMode ?? t('tasks.modeLastKnown'))
                        }
                        className="min-w-0"
                      >
                        <span
                          style={{ color: modeTint ?? undefined }}
                          className={cn(
                            'block truncate font-mono text-11 max-lg:max-w-[6rem]',
                            !modeTint && 'text-neutral-400',
                          )}
                        >
                          {modePending !== null
                            ? t('tasks.modeSwitching')
                            : (currentMode ?? t('tasks.modeUnknown'))}
                        </span>
                      </Tooltip>
                    </button>
                  )}
                  {modelNames.length > 0 && (
                    <div className="flex min-w-0 items-center gap-1">
                      <span className="shrink-0 text-10 text-neutral-500">
                        {t('tasks.modelLabel')}
                      </span>
                      <div className="relative min-w-0">
                        <Combobox
                          value={modelValue}
                          onChange={(v) => {
                            if (v) applyModel(v);
                          }}
                          title={t('tasks.modelLastKnown')}
                          placeholder={t('tasks.modelUnknown')}
                          align="end"
                          className="max-w-[12rem] rounded border border-edge/[0.1] bg-neutral-950 py-0.5 font-mono text-11 max-lg:max-w-[7rem]"
                          options={[
                            ...modelOptions,
                            // 认不出别名的真名（别名表缺配）也得能显示成选中
                            ...(modelValue && !modelOptions.some((o) => o.value === modelValue)
                              ? [{ value: modelValue }]
                              : []),
                          ]}
                        />
                      </div>
                    </div>
                  )}
                  {effortLevels.length > 0 && (
                    <div className="flex min-w-0 items-center gap-1">
                      <span className="shrink-0 text-10 text-neutral-500">
                        {t('tasks.effortLabel')}
                      </span>
                      <EnumSlider
                        levels={effortLevels}
                        available={availableEffortLevels}
                        value={controlsRow?.effort ?? null}
                        disabled={controlsRow?.pidAlive === false}
                        title={t('tasks.effortLastKnown')}
                        onCommit={applyEffort}
                      />
                    </div>
                  )}
                  {contextLabel !== null && (
                    <Tooltip label={t('tasks.contextLastKnown')} className="shrink-0 max-lg:ml-auto">
                      <span className="flex shrink-0 items-center gap-1.5 font-mono text-11 text-neutral-400">
                      {contextLabel}
                      {/* 迷你进度条：同一读数按窗口档位折成的百分比（200k/1M 两档） */}
                      <span className="h-1 w-10 overflow-hidden rounded-full bg-neutral-800">
                        <span
                          className={`block h-full rounded-full ${
                            (contextPercent ?? 0) >= 80
                              ? 'bg-red-500/80'
                              : (contextPercent ?? 0) >= 60
                                ? 'bg-amber-500/80'
                                : 'bg-emerald-500/70'
                          }`}
                          style={{ width: `${Math.max(2, contextPercent ?? 0)}%` }}
                        />
                      </span>
                    </span>
                    </Tooltip>
                  )}
                </div>
              )}
            </div>
            {/* 顶边拖拽手柄：贴在两行之间，负边距吃掉 gap，免得常显多出一条空隙。
                触屏同样可用（pointer capture + touch-none；手柄自身不吃滚动，
                旁边的对话区照常滚）。 */}
            <div className="flex items-end gap-1.5">
              {/* 输入框是 contenteditable 而非 textarea：内联引用胶囊必须是
                  `contenteditable=false` 的原子块（退格整枚删、光标进不去），
                  textarea 里塞不了元素。高度仍按行数算（顶边可拖），换行靠自己
                  插——浏览器 Enter 那套会给出 `<div>`，序列化就不干净了。 */}
              <div className="relative min-w-0 flex-1 max-lg:basis-full">
                {draft === '' && (
                  /* 触发符提示拼在文案尾部，窄屏一行摆不下 ⇒ 移动端两行封顶换行
                     （line-clamp 自带省略号，真机字号/缩放偏大需要第三行时不会
                     被半行裁掉——truncate 的 overflow:hidden 是整行隐藏无示警），
                     桌面维持单行截断。top = 编辑器内边距位（py-1.5=6px）抬半档。 */
                  <span className="pointer-events-none absolute left-2 right-2 top-2.5 truncate text-xs text-neutral-600 max-lg:line-clamp-2 max-lg:whitespace-normal max-lg:break-words">
                    {asking
                      ? t('tasks.msgBlockedByQuestion')
                      : t('tasks.messagesPlaceholder', { send: sendCombo, newline: newlineCombo })}
                    {!asking && refHints.length > 0 && (
                      /* 比 600 再退半档用透明度而不是 700：浅色下 neutral≥700 已是底色侧（#d4d4d4），当文字色近乎隐形 */
                      <span className="text-neutral-600/70"> · {refHints.join(' · ')}</span>
                    )}
                  </span>
                )}
                {/* `/` 命令提示：候选归 harness 能力面，这里只筛与渲染 */}
                {cmdMenu && cmdMatches.length > 0 && (
                  <div
                    ref={cmdMenuRef}
                    data-cmd-menu
                    className="absolute bottom-full left-0 right-0 z-30 mb-1 max-h-56 overflow-y-auto overscroll-contain rounded-lg border border-edge/[0.1] bg-neutral-900 py-1 shadow-mac"
                  >
                    {cmdMatches.map((c, i) => (
                      <button
                        key={c.name}
                        type="button"
                        aria-selected={i === cmdMenu.active}
                        // 用 mousedown 落定：click 之前焦点已经离开 composer，光标就没了
                        onMouseDown={(e) => {
                          e.preventDefault();
                          insertCommand(c.name, c.sigil ?? '/');
                        }}
                        className={cn(
                          'flex w-full items-baseline gap-2 px-2 py-1 text-left',
                          i === cmdMenu.active ? 'bg-edge/[0.08]' : 'hover:bg-edge/[0.06]',
                        )}
                      >
                        <span className={cmdChipClass(c.source)}>{`${c.sigil ?? '/'}${c.name}`}</span>
                        {c.argsHint && (
                          <span className="shrink-0 font-mono text-10 text-neutral-500">{c.argsHint}</span>
                        )}
                        <span className="min-w-0 flex-1 truncate text-10 text-neutral-500">
                          {c.description}
                        </span>
                        <span className="shrink-0 text-9 text-neutral-600">
                          {t(`tasks.cmdSource_${c.source}` as 'tasks.cmdSource_builtin')}
                        </span>
                      </button>
                    ))}
                  </div>
                )}
                <div
                  ref={draftRef}
                  role="textbox"
                  aria-multiline="true"
                  aria-label={t('tasks.messagesPlaceholder')}
                  contentEditable={!asking}
                  tabIndex={asking ? -1 : undefined}
                  suppressContentEditableWarning
                  onInput={(e) => {
                    if (maybeOpenPicker(e.currentTarget, e.nativeEvent as InputEvent)) return;
                    if (maybeOpenSessionPicker(e.currentTarget, e.nativeEvent as InputEvent)) return;
                    setDraft(serializeDraft(e.currentTarget));
                    syncCmdMenu(e.currentTarget);
                    reconcilePlaced(e.currentTarget);
                  }}
                  onClick={(e) => {
                    // 点胶囊：引用 = 改这枚引用；附件占位 = 开大图预览
                    // （胶囊是原子块，点它不会落光标）
                    const target = e.target as HTMLElement | null;
                    const chip = target?.closest?.(`[${REF_ATTR}]`);
                    if (chip instanceof HTMLElement) {
                      openChip(chip);
                      return;
                    }
                    const att = target?.closest?.(`[${ATTACH_ATTR}]`);
                    if (att instanceof HTMLElement) {
                      const id = att.getAttribute(ATTACH_ATTR) ?? '';
                      const upload = staged.find((s) => s.upload?.id === id)?.upload;
                      if (upload) setLightbox(upload);
                    }
                  }}
                  onKeyDown={(e) => {
                    // 输入法组字中的 Enter 是「确认候选词」，不是发送
                    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                    // `/` 菜单开着时键盘归它：上下选、Enter/Tab 落定、ESC 收起
                    if (cmdMenu && cmdMatches.length > 0) {
                      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
                        e.preventDefault();
                        const step = e.key === 'ArrowDown' ? 1 : -1;
                        setCmdMenu((m) =>
                          m ? { ...m, active: (m.active + step + cmdMatches.length) % cmdMatches.length } : m,
                        );
                        return;
                      }
                      if (e.key === 'Enter' || e.key === 'Tab') {
                        e.preventDefault();
                        const pick = cmdMatches[cmdMenu.active] ?? cmdMatches[0]!;
                        insertCommand(pick.name, pick.sigil ?? '/');
                        return;
                      }
                      if (e.key === 'Escape') {
                        e.preventDefault();
                        e.stopPropagation();
                        setCmdMenu(null);
                        return;
                      }
                    }
                    // 发送/换行的键序随全局偏好（发送键旁那枚钮可交换）
                    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey) === (sendKey === 'ctrl-enter')) {
                      e.preventDefault();
                      submit();
                      return;
                    }
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      insertText('\n');
                    }
                  }}
                  onPaste={(e) => {
                    // 只在真取到文件时才压默认：粘贴文字走纯文本
                    const files = attachedFilesFrom(e.clipboardData);
                    if (files.length > 0) {
                      e.preventDefault();
                      stageFiles(files);
                      return;
                    }
                    // 一律走纯文本：粘进来的 HTML 会把样式和结构一起带进 DOM，
                    // 序列化就再也吐不回一句干净的话。文本里的引用表达式认得出
                    // 就落成胶囊（那本来就是它发出去时的样子）
                    const text = e.clipboardData.getData('text/plain');
                    if (text) {
                      e.preventDefault();
                      insertRichText(text);
                    }
                  }}
                  onDragOver={onChipDragOver}
                  onDrop={onChipDrop}
                  onDragEnd={onChipDragEnd}
                  onDragStart={onChipDragStart}
                  style={{ height: `calc(${inputRows * INPUT_ROW_PX}px + 0.75rem)` }}
                  className={cn(
                    'w-full overflow-y-auto overscroll-contain whitespace-pre-wrap break-words rounded border bg-neutral-950 px-2 py-1.5 text-xs leading-4 text-neutral-100 focus:outline-none',
                    draftMode
                      ? commandModeClass(draftMode)
                      : 'border-edge/[0.1] focus:border-blue-500/40',
                  )}
                />
              </div>
            </div>
            {/* 操作行（输入框下方，桌面与移动统一——2026-12-07 用户裁决）：引用 / 清空 /
                换行靠左，停止组与发送（+ 通道下拉）靠右。换行仍只在窄屏露面（桌面有
                Shift+Enter）；发送组不再 2×2（单独一行放得下，恒横排）。全部走
                ui/Button（不裸写原生 button），高度统一 h-6。 */}
            <div className="flex flex-wrap items-center gap-1.5">
              {/* 引用：气泡区有划选文字时点亮（点它 = 智能格式进输入框）；
                  pointerdown 压默认保选区不塌（同换行钮纪律）。无选区置灰。
                  Tooltip 提示带空格快捷（操作要领可以留）。 */}
              <Tooltip label={t('tasks.convQuoteHint')} side="top">
                <Button
                  type="button"
                  aria-label={t('tasks.convQuote')}
                  disabled={!quoteSel}
                  onPointerDown={(e) => e.preventDefault()}
                  onClick={quoteSelection}
                  className="h-6 shrink-0 gap-1 rounded border border-edge/[0.1] bg-transparent px-2 text-10 text-neutral-400 hover:border-blue-500/40 hover:bg-transparent hover:text-blue-300 disabled:opacity-40"
                >
                  <TextQuote className="h-3 w-3" />
                  {t('tasks.convQuote')}
                </Button>
              </Tooltip>
              {/* 清空输入框：引用钮右边一枚（有草稿才点亮）。draft 镜像只给按钮
                  置灰/占位读（真源是 DOM），发送链路同源判据。 */}
              <Button
                type="button"
                aria-label={t('tasks.convClearDraft')}
                disabled={draft === ''}
                onPointerDown={(e) => e.preventDefault()}
                onClick={() => {
                  const el = draftRef.current;
                  if (el) el.textContent = '';
                  setDraft('');
                  setCmdMenu(null);
                }}
                className="h-6 shrink-0 rounded border border-edge/[0.1] bg-transparent px-2 text-10 text-neutral-400 hover:border-red-500/40 hover:bg-transparent hover:text-red-300 disabled:opacity-40"
              >
                <Eraser className="h-3 w-3" />
                {t('tasks.convClearDraft')}
              </Button>
              {/* 换行：只在窄屏露面（桌面有 Shift+Enter）；触屏没有修饰键这一说。
                  图标用文本换入形（CornerDownLeft 与发送箭头同形——键序上它就是
                  那记 Enter，同形是事实不是混淆）。`pointerdown` 压掉默认 = 不把
                  焦点从输入框抢走（抢了软键盘会收）。 */}
              <Button
                type="button"
                aria-label={t('tasks.msgNewline')}
                onPointerDown={(e) => e.preventDefault()}
                onClick={insertNewline}
                className="h-6 shrink-0 rounded border border-edge/[0.1] bg-transparent px-2 text-10 text-neutral-400 hover:border-blue-500/40 hover:bg-transparent hover:text-blue-300"
              >
                <CornerDownLeft className="h-3 w-3" />
                {t('tasks.msgNewline')}
              </Button>
              {/* 停止 / 发送（+ 通道下拉）：靠右（操作行右端）；单行横排——独立
                  一行放得下，桌面 2×2 网格退役（2026-12-07 随操作行下移统一）。
                  停止与事件链组头同一判据与 fb 键。通道下拉贴着发送键。 */}
              <div
                ref={sendGroupRef}
                className="ml-auto flex shrink-0 flex-row items-center gap-1"
              >
                {/* 停止 = 一枚 ESC 键帽：位置恒在（进出会拉动旁边的发送键），尺寸恒方
                    （`h-6 w-6`、窄屏 `h-8 w-8`，与发送键和换行键同高）；**恒可点**
                    （宿主里 ESC 后面还要接 rewind，这一枚就是那记键），只在点完之后
                    冷却几秒——连发会把刚开的那层菜单也退掉。 */}
                <Button
                  type="button"
                  variant="ghost"
                  aria-label={t('tasks.stopTooltip')}
                  disabled={escCooldown > 0}
                  onClick={() => {
                    onInterrupt(sessionId);
                    setEscCooldown(ESC_COOLDOWN_S);
                  }}
                  className="h-6 w-6 shrink-0 rounded border border-edge/[0.1] text-neutral-400 hover:border-red-500/40 hover:bg-transparent hover:text-red-300 disabled:opacity-30 disabled:hover:border-edge/[0.1] disabled:hover:text-neutral-400"
                >
                  <FeedbackIcon
                    state={interruptStateOf(sessionId)}
                    className="h-3 w-3"
                    icon={
                      <span className="text-9 font-medium tracking-tight max-lg:text-10">
                        {escCooldown > 0 ? escCooldown : 'ESC'}
                      </span>
                    }
                  />
                </Button>
                {/* 硬中断 = 一枚 Ctrl+C 键帽：与 ESC 同格同冷却口径（连发没有意义）。
                    不落转录标记，「停没停」判不了，只报送出。 */}
                <Button
                  type="button"
                  variant="ghost"
                  aria-label={t('tasks.ctrlCTooltip')}
                  disabled={ctrlCCooldown > 0}
                  onClick={() => {
                    void fb.run(
                      `ctrlC:${sessionId}`,
                      async () => {
                        await api.pressSessionCtrlC(sessionId);
                      },
                      { fail: (e) => t('tasks.ctrlCFailed', { error: errorText(e) }) },
                    );
                    setCtrlCCooldown(ESC_COOLDOWN_S);
                  }}
                  className="h-6 shrink-0 rounded border border-edge/[0.1] px-2 text-neutral-400 hover:border-red-500/40 hover:bg-transparent hover:text-red-300 disabled:opacity-30 disabled:hover:border-edge/[0.1] disabled:hover:text-neutral-400"
                >
                  <FeedbackIcon
                    state={fb.stateOf(`ctrlC:${sessionId}`)}
                    className="h-3 w-3"
                    icon={
                      <span className="text-9 font-medium tracking-tight max-lg:text-10">
                        {ctrlCCooldown > 0 ? ctrlCCooldown : t('tasks.ctrlCKey')}
                      </span>
                    }
                  />
                </Button>
                {/* 手动提交 = 一枚 Enter 键帽：提交宿主输入框里现成的内容（层② 自动
                    补打的手动版）。盲打回车提交的是整个输入框——框里若有别的东西会
                    一起出去，tooltip 如实说明。 */}
                <Button
                  type="button"
                  variant="ghost"
                  aria-label={t('tasks.enterTooltip')}
                  disabled={!capability.prompt || fb.stateOf(`pressEnter:${sessionId}`) === 'loading'}
                  onClick={() => {
                    void fb.run(
                      `pressEnter:${sessionId}`,
                      async () => {
                        await api.pressSessionEnter(sessionId);
                      },
                      { fail: (e) => t('tasks.enterFailed', { error: errorText(e) }) },
                    );
                  }}
                  className="h-6 shrink-0 rounded border border-edge/[0.1] px-2 text-neutral-400 hover:border-blue-500/40 hover:bg-transparent hover:text-blue-300 disabled:opacity-30 disabled:hover:border-edge/[0.1] disabled:hover:text-neutral-400"
                >
                  <FeedbackIcon
                    state={fb.stateOf(`pressEnter:${sessionId}`)}
                    className="h-3 w-3"
                    icon={
                      <span className="text-9 font-medium tracking-tight max-lg:text-10">
                        {t('tasks.enterKey')}
                      </span>
                    }
                  />
                </Button>
                {/* 发送 = split button：主体发送；桌面端贴一枚下拉箭头展开键序菜单
                    （发送/换行键序切换，全局偏好 localStorage 记住，placeholder 文案
                    跟着走）。移动端只有发送钮本体——换行有专门的键帽，键序无从谈起。 */}
                <div className="flex shrink-0 items-stretch">
                  <Tooltip
                    label={
                      capability.prompt
                        ? undefined
                        : (capability.unsupportedReasons?.prompt ?? t('tasks.msgUnsupported'))
                    }
                    className="shrink-0"
                  >
                    <Button
                      type="button"
                      disabled={
                        !capability.prompt ||
                        (!draft.trim() && staged.length === 0) ||
                        // 附件还在传：此刻发出去等于把它悄悄丢掉
                        staged.some((s) => s.state === 'uploading') ||
                        fb.stateOf(`sendMsg:${sessionId}`) === 'loading'
                      }
                      aria-label={t('tasks.messagesSend')}
                      onClick={submit}
                      className="h-6 w-6 shrink-0 rounded rounded-r-none bg-blue-600/80 px-0 text-white hover:bg-blue-500 disabled:opacity-40"
                    >
                      <FeedbackIcon
                        state={fb.stateOf(`sendMsg:${sessionId}`)}
                        className="h-3 w-3"
                        icon={<Send className="h-3 w-3" />}
                      />
                    </Button>
                  </Tooltip>
                  {isDesktop && (
                    /* flex：这层若是 block，inline-flex 按钮落在文本行盒里，descender
                       会把层撑高 1px——整组随之错位（主钮上浮、与键帽不齐）。 */
                    <div className="relative flex" ref={sendKeyMenuRef}>
                      <Button
                        type="button"
                        aria-label={t('tasks.msgSendKeyToggle', { combo: sendCombo, other: newlineCombo })}
                        aria-expanded={sendKeyMenu}
                        onClick={() => setSendKeyMenu((v) => !v)}
                        className="h-6 w-4 shrink-0 rounded rounded-l-none border-l border-blue-400/40 bg-blue-600/80 px-0 text-white hover:bg-blue-500"
                      >
                        <ChevronDown className={cn('h-2.5 w-2.5', sendKeyMenu)} />
                      </Button>
                      {sendKeyMenu && (
                        <div
                          data-send-key-menu
                          className="absolute bottom-full right-0 z-30 mb-1 rounded-lg border border-edge/[0.1] bg-neutral-900 py-1 shadow-mac"
                        >
                          {(['ctrl-enter', 'enter'] as const).map((mode) => (
                            <button
                              key={mode}
                              type="button"
                              onClick={() => {
                                setSendKey(mode);
                                setSendKeyMenu(false);
                              }}
                              className={cn(
                                'flex w-full items-center gap-1.5 whitespace-nowrap px-2.5 py-1 text-left text-11',
                                sendKey === mode ? 'text-neutral-100' : 'text-neutral-400 hover:bg-edge/[0.06]',
                              )}
                            >
                              <Check
                                className={cn('h-3 w-3 shrink-0', sendKey === mode ? 'text-blue-400' : 'invisible')}
                              />
                              {mode === 'ctrl-enter'
                                ? t('tasks.sendKeyCtrlEnter')
                                : t('tasks.sendKeyEnter')}
                            </button>
                          ))}
                        </div>
                      )}
                    </div>
                  )}
                </div>
              </div>
            </div>
            {/* 超阈值不拦，但如实说一声：正文会整块粘贴投递（宿主折叠成 paste 块），
                不是一串逐字击键。按镜像 draft 判，与发送时服务端的判据同为按字数。 */}
            {promptLimits && !asking && draft.length > promptLimits.pasteThreshold && (
              <p className="px-1 text-11 text-neutral-500">{t('tasks.msgWillPaste')}</p>
            )}
          </div>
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
        </div>

        {/* 活动右列：横向 = 面板自身够宽（容器查询，非视口——浮窗拖窄即落底部）
            且非触屏，右侧（宽 = actW% 可拖，见分界手柄）；不够宽 = 底部块（高 =
            actH% 可拖）。分界线可拖 + 百分比记忆（横纵各一份，面板 resized 后
            占比仍成立）。触屏走下方 modal。终端开时让位（显隐走 activityShown
            ——activityOpen 不被终端改动，终端关掉列即回来）。 */}
        {!coarse && activityShown && activityPhase !== 'unsupported' && (
          <aside
            aria-label={t('tasks.activityTitle')}
            className="conv-activity-aside relative flex shrink-0 flex-col overflow-hidden rounded-lg border border-edge/[0.1] bg-neutral-900/60"
          >
            {/* 方向（横竖手柄显隐）由容器查询类接管——CSS 里定死，首帧无闪。
                panelWide 只剩拖拽轴向判据（RO 同步值，mount 一拍后恒可用）。 */}
            <div
              role="separator"
              aria-label={t('tasks.activityResize')}
              onPointerDown={onActGripDown}
              onPointerMove={onActGripMove}
              onPointerUp={onActGripUp}
              onPointerCancel={onActGripUp}
              className="conv-activity-grip-v group absolute inset-y-0 left-0 z-10 hidden w-1.5 cursor-ew-resize touch-none items-center justify-center"
            >
              <span className="h-8 w-0.5 rounded-full bg-edge/[0.12] transition-colors group-hover:bg-blue-500/50" />
            </div>
            <div
              role="separator"
              aria-label={t('tasks.activityResize')}
              onPointerDown={onActGripDown}
              onPointerMove={onActGripMove}
              onPointerUp={onActGripUp}
              onPointerCancel={onActGripUp}
              className="conv-activity-grip-h group absolute inset-x-0 top-0 z-10 hidden h-1.5 cursor-ns-resize touch-none items-center justify-center"
            >
              <span className="h-0.5 w-8 rounded-full bg-edge/[0.12] transition-colors group-hover:bg-blue-500/50" />
            </div>
            <ActivityPanel
              sessionId={sessionId}
              activity={sessionActivity}
              phase={activityPhase}
              variant="desktop"
              onClose={() => setActivityOpen(false)}
            />
          </aside>
        )}
        </div>

        {/* 活动面板（触屏）：全屏 modal，portal + 蒙层 + useBackPop（返回键先退它）；
            窄容器桌面走上方底部块、不弹 modal。 */}
        <Overlay
          open={coarse && activityShown}
          onClose={() => setActivityOpen(false)}
          dismissible={false}
          closeOnBackdrop
          zIndex={56}
          containerClassName="inset-0 z-[56] flex flex-col"
          backdrop="bg-black/60"
          className="contents"
        >
          <div className="relative m-2 flex min-h-0 flex-1 flex-col overflow-hidden rounded-xl border border-edge/[0.08] bg-neutral-900 shadow-mac">
            <ActivityPanel
              sessionId={sessionId}
              activity={sessionActivity}
              phase={activityPhase}
              variant="mobile"
              onClose={() => setActivityOpen(false)}
              mobileBackRef={activityMobileBackRef}
            />
          </div>
        </Overlay>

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

        {/* 弹出菜单：气泡右键一项「多选」／分享图片两项（复制 / 下载）。 */}
        {menu &&
          createPortal(
            <div
              data-conv-menu
              className="fixed z-[60] rounded-lg border border-edge/[0.1] bg-neutral-900 py-1 shadow-mac"
              style={
                menu.kind === 'share'
                  ? {
                      right: menu.right,
                      ...(menu.up ? { bottom: menu.bottom } : { top: menu.top }),
                    }
                  : {
                      // 全程 CSS 域（量纲纪律见 lib/font-scale.ts）。
                      ...menuPos(menu.x, menu.y, MENU_W, MENU_H),
                    }
              }
              onClick={(e) => e.stopPropagation()}
            >
              {menu.kind === 'bubble' ? (
                <>
                  <button
                    type="button"
                    onClick={() => enterSelect(menu.key)}
                    className="flex w-full items-center gap-1.5 px-2.5 py-1 text-left text-11 text-neutral-200 hover:bg-edge/[0.06]"
                  >
                    <Check className="h-3 w-3 text-neutral-500" />
                    {t('tasks.convSelect')}
                  </button>
                  {/* 汇总的是这一轮（锚所在轮：上一次回复 → 这一次回复）；「全部」在弹窗里切。
                      只对宿主回复的气泡出：我方发送的没有改动可言。 */}
                  {menuEntry?.role === 'assistant' && (
                    <button
                      type="button"
                      onClick={() => {
                        setMenu(null);
                        setEditsRange(editsWindowOf(thread, menu.key));
                        setEditsOpen(true);
                      }}
                      className="flex w-full items-center gap-1.5 px-2.5 py-1 text-left text-11 text-neutral-200 hover:bg-edge/[0.06]"
                    >
                      <FileDiff className="h-3 w-3 text-neutral-500" />
                      {t('tasks.editsTitle')}
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => {
                      setMenu(null);
                      setUsageRange(editsWindowOf(thread, menu.key));
                      setUsageOpen(true);
                    }}
                    className="flex w-full items-center gap-1.5 px-2.5 py-1 text-left text-11 text-neutral-200 hover:bg-edge/[0.06]"
                  >
                    <Gauge className="h-3 w-3 text-neutral-500" />
                    {t('tasks.usageTitle')}
                  </button>
                </>
              ) : (
                <>
                  {/* 复制文本居首（2026-11-18 用户标注排序 1–6）：高频操作放最上，与
                      「复制图片」同图标但语义不同——这是气泡文本（带时刻戳）。 */}
                  <button
                    type="button"
                    onClick={copyPicked}
                    className="flex w-full items-center gap-1.5 px-2.5 py-1 text-left text-11 text-neutral-200 hover:bg-edge/[0.06]"
                  >
                    <Copy className="h-3 w-3 text-neutral-500" />
                    {t('tasks.convCopy')}
                  </button>
                  <button
                    type="button"
                    onClick={() => shareImage('clipboard')}
                    className="flex w-full items-center gap-1.5 px-2.5 py-1 text-left text-11 text-neutral-200 hover:bg-edge/[0.06]"
                  >
                    <Copy className="h-3 w-3 text-neutral-500" />
                    {t('tasks.convShareCopy')}
                  </button>
                  <button
                    type="button"
                    onClick={() => shareImage('download')}
                    className="flex w-full items-center gap-1.5 px-2.5 py-1 text-left text-11 text-neutral-200 hover:bg-edge/[0.06]"
                  >
                    <Download className="h-3 w-3 text-neutral-500" />
                    {t('tasks.convShareDownload')}
                  </button>
                  <button
                    type="button"
                    onClick={() => exportMarkdown(pickedEntries())}
                    className="flex w-full items-center gap-1.5 px-2.5 py-1 text-left text-11 text-neutral-200 hover:bg-edge/[0.06]"
                  >
                    <FileText className="h-3 w-3 text-neutral-500" />
                    {t('tasks.convShareMd')}
                  </button>
                  <button
                    type="button"
                    onClick={exportHtml}
                    className="flex w-full items-center gap-1.5 px-2.5 py-1 text-left text-11 text-neutral-200 hover:bg-edge/[0.06]"
                  >
                    <FileCode className="h-3 w-3 text-neutral-500" />
                    {t('tasks.convShareHtml')}
                  </button>
                  {/* 系统分享面板（移动端把图发出去的正路）：有 Web Share 才出这项 */}
                  {shareViaSheet() && (
                    <button
                      type="button"
                      onClick={() => shareImage('share')}
                      className="flex w-full items-center gap-1.5 px-2.5 py-1 text-left text-11 text-neutral-200 hover:bg-edge/[0.06]"
                    >
                      <Share2 className="h-3 w-3 text-neutral-500" />
                      {t('tasks.convShareSheet')}
                    </button>
                  )}
                </>
              )}
            </div>,
            document.body,
          )}

        {/* 大图（缩略图点击）：滚轮/双指缩放 + 拖拽平移 + 重置按钮（ImageLightbox）；
            点空白/关钮即收；拖角/菜单同在 z-60 之上，别被压住 */}
        {lightbox && (
          <ImageLightbox
            src={`${API_BASE}/images/${lightbox.id}`}
            alt={lightbox.name}
            onClose={() => setLightbox(null)}
          />
        )}
        {/* 大图也是一层：返回键先收它（z-70 在一切之上，后挂的先退） */}
        <LightboxBackPop open={lightbox != null} onClose={() => setLightbox(null)} />

        {/* 关闭确认（非原生）：挂在面板内——面板自己 stopPropagation，
            点确认框的任何一处都不会被背后的遮罩当成「点外面即关」。 */}
        <ConfirmDialog
          open={confirming}
          title={t('tasks.msgCloseConfirmTitle')}
          message={t('tasks.msgCloseConfirm')}
          confirmLabel={t('tasks.messagesClose')}
          onConfirm={() => onClose?.()}
          onClose={() => setConfirming(false)}
        />

        {/* 切模式确认：同上一份弹窗范式（z-50 同层，后渲染的那扇在上）。 */}
        <ConfirmDialog
          open={confirmMode}
          title={t('tasks.modeConfirmTitle')}
          message={t('tasks.modeConfirm')}
          confirmLabel={t('tasks.modeConfirmAction')}
          onConfirm={cycleMode}
          onClose={() => setConfirmMode(false)}
        />

        {/* pane 形态的就地作答弹窗：与主窗（SessionList 挂的那扇）同一组件，
            数据与提交全走独立 API——作答完成重拉清单，待答面没了弹窗自关。 */}
        {pane && paneAnswerOpen && paneEntry && (
          <QuestionAnswer
            label={label}
            entry={paneEntry}
            busy={fb.stateOf(`answer:${sessionId}`) === 'loading'}
            onAnswer={(answers) => {
              void fb.run(
                `answer:${sessionId}`,
                async () => {
                  await api.answerQuestion(sessionId, answers);
                  await scope?.refreshRow();
                },
                { fail: (e) => t('tasks.answerFailed', { error: errorText(e) }) },
              );
            }}
            onClose={() => setPaneAnswerOpen(false)}
          />
        )}

        {/* 文件引用选择器：选中的表达式由服务端按 harness 文法算好，这里只管贴进输入框；
            带着 `chip` 来的那次是「改这枚胶囊」，落定就地替换 */}
        {picker && (
          <FilePicker
            sessionId={sessionId}
            projectId={projectId}
            rootLabel={projectLabel}
            linesSupported={capability.pathRefLines}
            dirSupported={capability.pathRefKinds.includes('dir')}
            initial={picker.initial}
            onPick={insertRefs}
            onClose={closePicker}
          />
        )}

        {/* 会话穿梭选择器（`#` 触发）：挑一个目标会话插成胶囊——发送仍是本会话的
            普通 prompt（胶囊序列化成 `#<名>` 收件人标注），由模型自己转发。候选 =
            全部会话，排除当前会话（自己引用自己没有意义）。 */}
        {sessionPickerOpen && (
          <SessionShuttlePicker
            sessions={shuttleCandidates}
            projects={shuttleProjects}
            statuses={statuses}
            currentProjectId={shuttleProjectId}
            federatedPeers={federatedPeers}
            onPick={handleShuttlePick}
            onPickBatch={handleShuttlePickBatch}
            onPickProject={handleShuttlePickProject}
            onPickProjectsBatch={handleShuttlePickProjectsBatch}
            superagentTitle={superagentTitle}
            onClose={closeSessionPicker}
          />
        )}

        {/* 改动汇总：默认这一轮的文件（取数归 harness 能力面，diff 在本页算） */}
        <SessionEditsDialog
          sessionId={sessionId}
          range={editsRange}
          open={editsOpen}
          onClose={() => setEditsOpen(false)}
        />

        {/* 会话用量：各轮 token 计量（取数归 harness 能力面，纯只读）；
            默认只看右键那一轮（与改动汇总同一条轮界），「全部」在弹窗里切。 */}
        <SessionUsageDialog
          sessionId={sessionId}
          open={usageOpen}
          onClose={() => setUsageOpen(false)}
          scope={usageRange}
        />

        {/* pane 形态的事件链弹窗：同一份 SessionChainPanel（数据自持），与主窗链弹窗同款 */}
        {pane && (
          <Overlay
            open={paneChainOpen}
            onClose={() => setPaneChainOpen(false)}
            zIndex={50}
            containerClassName="inset-0 flex items-center justify-center p-4"
            backdrop="bg-black/60"
          >
            <div className="flex h-[86%] w-full max-w-6xl flex-col overflow-hidden rounded-xl border border-edge/[0.08] bg-neutral-950 p-3 shadow-mac">
              <div className="flex shrink-0 items-center justify-end">
                <button
                  type="button"
                  aria-label={t('app.mobileDrawerClose')}
                  onClick={() => setPaneChainOpen(false)}
                  className="rounded-lg p-1.5 text-neutral-500 transition-colors hover:bg-neutral-800/60 hover:text-neutral-200"
                >
                  <X className="h-4 w-4" />
                </button>
              </div>
              <div className="flex min-h-0 flex-1 flex-col">
                <SessionChainPanel sessionId={sessionId} projectId={projectId} />
              </div>
            </div>
          </Overlay>
        )}

        {/* 扩展执行日志：生效绑定（叠加）+ 逐拍记录；SSE extension.execution 驱动刷新 */}
        <SessionExtensionExecutionsDialog
          sessionId={sessionId}
          projectId={projectId}
          open={extExecOpen}
          onClose={() => setExtExecOpen(false)}
        />

        {/* 只读分享：创建链接 + 一次性密码 / 管理已有分享 */}
        {shareOpen && <ShareDialog sessionId={sessionId} onClose={() => setShareOpen(false)} />}

        {/* 回退选择器（`/rewind`）：列表与范围都在这里选，服务端读屏驱动宿主面板 */}
        {rewindOpen && (
          <RewindPicker
            sessionId={sessionId}
            onClose={() => setRewindOpen(false)}
            onDone={onRewindDone}
          />
        )}

        {/* 旁路会话（claude = /btw）：问句只有 weave 自己记，回答由采集事件认领回来。
            关弹窗即知会服务端发 Esc 收掉 TUI 里的 btw 面板（读屏验证；没关掉/失败都
            明说——静默会让面板滞留无解）。 */}
        {sideOpen && (
          <SideQuestionDialog
            sessionId={sessionId}
            label={label}
            onClose={() => {
              setSideOpen(false);
              void api
                .closeSideQuestion(sessionId)
                .then((r) => {
                  if (r.confirmed === false) show('info', t('tasks.sideCloseUnconfirmed'));
                })
                .catch((err: unknown) => {
                  show('error', t('tasks.sideCloseFailed', { error: errorText(err) }));
                });
            }}
          />
        )}
      </div>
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
        {body}
      </Overlay>
    ) : (
      body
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
      {body}
    </Overlay>
  );
}
