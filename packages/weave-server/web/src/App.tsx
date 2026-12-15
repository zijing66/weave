import { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import {
  api,
  skillSourceRuntime,
  type AssetEntry,
  type AssetAgent,
  type AssetChangeEvent,
  type AssetScope,
  type McpRow,
  type ProjectRow,
  type StatuslineSource,
  type GlobalSkillGroup,
  type PluginRow,
  type PluginRuntime,
  type GlobalSkillSource,
  type InstallCapabilities,
  type MoveStatus,
  type Harness,
} from '@/lib/api';
import { ConfirmDialog } from '@/components/ConfirmDialog';
import { registerInvalidator, subscribeFrame, subscribeHook, sseConnected, subscribeSseConnection } from '@/lib/sse';
import { bootRequests } from '@/lib/boot-requests';
import { sessionLabel } from '@/lib/hook-payload';
import { notifyBrowser } from '@/lib/browser-notify';
import { useProjects } from '@/hooks/use-projects';
import { useProjectUpdates } from '@/hooks/use-project-updates';
import { useTerminalCounts } from '@/hooks/use-terminal-counts';
import { useLaunchLive } from '@/hooks/use-launch-live';
import { useCardCounts } from '@/hooks/use-card-counts';
import { useAssetMutations, pluginEffective } from '@/hooks/use-asset-mutations';
import { ProjectList } from '@/components/ProjectList';
import { useSessionStatus } from '@/components/tasks/session-status-store';
import { TerminalPanesOverlay } from '@/components/tasks/term-panes/TerminalPanes';
import { ScreenPane, type ScreenTarget } from '@/components/ScreenPane';
import { LocalPreviewPicker } from '@/components/LocalPreviewPicker';
import { RemotePreviewPicker } from '@/components/RemotePreviewPicker';
import { PaneFramePage } from '@/components/tasks/term-panes/PaneFramePage';
import { ShareView } from '@/components/share/ShareView';
import { closeExitedPanes, openPane } from '@/components/tasks/term-panes/term-pane-store';
import { draftSessionIds, subscribeDraftChanges } from '@/components/tasks/draft-editor';
import { CategoryBar, type MainCategory, type CategoryBarData } from '@/components/CategoryBar';
import { CategoryDetail, type Mode, type ResourceView } from '@/components/CategoryDetail';
import { Badge } from '@/components/ui/badge';
// G2.6 收尾硬项：rpg 域懒加载——weave 启动不载游戏场景元素，切到游戏视图才
// 拉独立 chunk（验收 = 主 chunk 不含 rpg 符号）。
const RpgView = lazy(() => import('@/rpg/RpgView').then((m) => ({ default: m.RpgView })));
import { DashboardOverview } from '@/components/DashboardOverview';
import { DanmakuOverlay } from '@/components/share/DanmakuOverlay';
import { SkillDetailDrawer } from '@/components/SkillDetailDrawer';
import { MarketModal } from '@/components/MarketModal';
import { FileViewer } from '@/components/FileViewer';
import { FileBrowserModal } from '@/components/FileBrowserModal';
import { DirectoryPickerModal } from '@/components/DirectoryPickerModal';
import { Resizer } from '@/components/Resizer';
import { Tooltip } from '@/components/ui/tooltip';
import { onboardingDismissed, onboardingStarted } from '@/lib/onboarding-flags';
import { SettingsModal } from '@/components/SettingsModal';
import { CommandPalette } from '@/components/CommandPalette';
import { cn } from '@/lib/utils';
import { countEffectiveSkills } from '@/lib/skill-stats';
import { navigate, parseRoute, useRoutePath } from '@/lib/route';
import { setThemePreference, useThemePreference } from '@/lib/theme';
import { useT } from '@/i18n/I18nProvider';
import { useMediaQuery } from '@/lib/use-media-query';
import { ChevronDown, FolderTree, Gamepad2, Github, Library, LogOut, Moon, PanelLeft, Search, Settings, Sparkles, Sun, SunMoon, X } from 'lucide-react';
import type { MessageKey } from '@/i18n/dict';
import { useToast } from '@/components/Toast';
import { CopyPathButton } from '@/components/ui/copy-button';
import { FeedbackIcon } from '@/components/FeedbackIcon';
import { errorText, useActionFeedback } from '@/lib/action-feedback';
import { InitHarnessDialog, pendingHarnessesOf } from '@/components/InitHarnessDialog';
import { HARNESS_ORDER } from '@/lib/harness-meta';
import { logout, refreshAuth, useAuthState } from '@/lib/auth';
import { WEAVE_REPO_URL, formatStars, useRepoStars } from '@/lib/github';
import { LoginPage } from '@/components/LoginPage';
import { BootSplash } from '@/components/BootSplash';
import { BackupOverlay } from '@/components/BackupOverlay';
import { MoveOverlay } from '@/components/MoveOverlay';
import { WeaveLogo } from '@/components/WeaveLogo';
import { AiAssistant } from '@/components/AiAssistant';
import { SkeletonMain, SkeletonRows } from '@/components/ui/skeleton';

/** 左栏宽（px 绝对值记忆）：项目卡是卡片不是文本流——窗口缩放时卡片栏宽度
 *  不跟变，语义同桌面应用导航栏。160–640 只是防拖没/拖飞的护栏（非旧钳制带
 *  复活，拖多少是多少）；读入带同时天然挡掉旧 ratio 遗留值。 */
const LEFT_DEFAULT_W = 224;
const LEFT_MIN_W = 160;
const LEFT_MAX_W = 640;

/** init 真落档的 harness（「已接入」事实；inferred 回落行不算）。 */
const integratedIdsOf = (p: ProjectRow): Harness[] =>
  p.harnesses?.filter((h) => !h.inferred).map((h) => h.id) ?? [];

/**
 * RPG chunk 下载期的全屏装载面（G2.6 收尾 + 参考首屏 BootSplash 口径）：此前
 * Suspense fallback 为 null——首次进 /rpg 那拍世界模块在下载、主区整屏空白，
 * 用户看到「没有任何加载指示」。与 BootSplash 分工：这里只盖 chunk 下载，
 * 模块挂载后交给 RpgView 内部的六格启动浮层（真实请求计数与失败重试在那边）。
 * 样式走 RPG 深底 + 像素格脉动（rpg-chunk-fallback），无 min-show——缓存命中
 * 时只是一闪，不做戏。
 */
function RpgChunkFallback() {
  const t = useT();
  return (
    <div className="rpg-chunk-fallback fixed inset-0 z-[80] flex flex-col items-center justify-center" role="status" aria-label={t('rpg.chunkLoading')}>
      <div className="rpg-chunk-cells" aria-hidden>
        {Array.from({ length: 6 }, (_, i) => (
          <span key={i} style={{ animationDelay: `${i * 120}ms` }} />
        ))}
      </div>
      <p className="mt-3 text-[11px] text-[var(--w-text-dim)]">{t('rpg.chunkLoading')}</p>
    </div>
  );
}

/** 启动页各路信号的兜底窗：某一路挂住也不能把启动页焊在屏上。 */
const BOOT_STAGE_FALLBACK_MS = 8_000;
/** 进度分母 = HTTP 计数器总额 + 实时通道一路（SSE 是流，单独当一格）。 */
const BOOT_LIVE_WEIGHT = 1;

/**
 * 启动进度 = bootRequests 计数器（每个真实 HTTP 请求发出即计、响应即清一格）
 * + 实时通道一路。兜底 8s：超时即封账（启动页不许焊死），阶段文案取第一个
 * 未就位组的功能描述。用 useSyncExternalStore 订阅计数器（请求一发出分母就动）。
 */
function useBootProgress(): { progress: number; done: number; total: number; stage: 'link' | 'projects' | 'sessions' | 'live' } {
  const auth = useAuthState();
  const [live, setLive] = useState(sseConnected());
  useEffect(() => subscribeSseConnection(() => setLive(sseConnected())), []);
  const { sessions, projectStats } = useSessionStatus();
  const req = useSyncExternalStore(bootRequests.subscribe, bootRequests.snapshot);
  const [fallback, setFallback] = useState(false);
  // 核心数据就位（projects 回来 → shellReady）即封账：此后 Dashboard 挂载发的
  // 尾部请求不进账——分母存的是「首屏真实请求数」，尾部请求涨分母会让存量
  // 只涨不落（2026-11-09 用户实测 65 → 60 后分母仍是 65）。8s 兜底同理。
  useEffect(() => {
    if (auth !== 'authenticated') return;
    const timer = setTimeout(() => {
      setFallback(true);
      bootRequests.seal();
    }, BOOT_STAGE_FALLBACK_MS);
    return () => clearTimeout(timer);
  }, [auth]);
  useEffect(() => {
    if (sessions !== null) bootRequests.seal();
  }, [sessions]);
  const total = req.total + BOOT_LIVE_WEIGHT;
  const done = req.done + (live || fallback ? 1 : 0);
  // 就位判据与「数据门」解耦：核心数据（shellReady 会调 onBootReady）+ 实时通道
  // 就位即算满——分母固化自上次启动，本次请求若比上次少，进度条到不了 1 是
  // 正常的（少的那格本就没发），不能反过来卡住进 dashboard。
  const stage = auth === 'unknown'
    ? 'link'
    : !fallback && sessions === null
      ? 'sessions'
      : (projectStats.size === 0 && !fallback)
        ? 'projects'
        : 'live';
  // min(1, …)：分母是上次固化值，本次请求数可少可多，进度夹在 [0,1]
  return { progress: Math.min(1, total === 0 ? 0 : done / total), done, total, stage };
}

/** 「n 个更新」展开面的一行。 */
interface UpdateRow {
  kind: MessageKey;
  name: string;
  scope: AssetScope | null;
  note: string | null;
}
const UPDATE_SCOPE_KEY = { project: 'skillGrid.scopeProject', local: 'skillGrid.scopeLocal', user: 'skillGrid.scopeUser' } as const;

/**
 * 认证门：未探测 → 启动页（不闪内容）；未登录 → **默认落登录页**（仅密码，
 * 无改密入口——改密只走 CLI）；已登录 → 原 dashboard 本体。
 * 任一 API 401 / SSE 被拒也会把状态打回 anonymous（见 lib/api.ts、lib/sse.ts）。
 */
export default function App() {
  const auth = useAuthState();
  const t = useT();
  useEffect(() => {
    void refreshAuth();
  }, []);
  // 启动页在认证探测期间就挂上（此时下面什么都还没渲染），一路活到「登录页出现」
  // 或「dashboard 首份数据就位」——换挂载点会让那段生长动画重头再来一遍。
  const [bootReady, setBootReady] = useState(false);
  const handleBootReady = useCallback(() => setBootReady(true), []);
  // useBootProgress 里 useSessionStatus 要 Provider 在——App 本就包在 SessionStatusProvider 内，直接调
  const { progress, done, total, stage } = useBootProgress();
  const anonymous = auth === 'anonymous';
  // 进 dashboard 的门 = 数据门（shellReady → onBootReady）一个，与进度条完全
  // 解耦——进度只是展示效果，绝不能反过来阻塞功能加载（2026-11-06 实测
  // 57/65 卡死：分母固化自上次启动，本次少发几个进度就到不了 1）。
  const dataReady = auth === 'authenticated' && bootReady;
  const stageLabel = t(`app.bootStage.${anonymous || auth === 'unknown' ? 'link' : stage}` as MessageKey);
  // 分屏框架页（独立路由 /pane-frame）：单独页面，不加载 dashboard 本体（分屏只拆
  // 终端/对话区域）；内容经 storage 队列传递，不进 URL。
  const route = parseRoute(location.pathname);
  const popoutMode = route.kind === 'pane-frame';
  // 只读分享访客页（/share/:id）：独立于 dashboard 登录门——凭据是 share cookie，
  // 主应用的 anonymous 门不得盖它（访客输的是分享密码，不是 dashboard 口令）。
  const shareMode = route.kind === 'share';
  return (
    <>
      {shareMode && <ShareView shareId={route.shareId} />}
      {!shareMode && anonymous && <LoginPage />}
      {!shareMode &&
        auth === 'authenticated' &&
        (popoutMode ? <PaneFramePage /> : <Dashboard onBootReady={handleBootReady} />)}
      {!shareMode && !popoutMode && <BackupOverlay />}
      {!shareMode && (
        <BootSplash
          ready={anonymous || dataReady || (popoutMode && auth === 'authenticated')}
          progress={anonymous || popoutMode ? 1 : progress}
          stageLabel={stageLabel}
          done={anonymous ? total : done}
          total={total}
        />
      )}
    </>
  );
}

function Dashboard({ onBootReady }: { onBootReady: () => void }) {
  const t = useT();
  // 项目列表 + 归档面（TanStack Query 缓存域）：fetch/缓存/失效归 useProjects，
  // 重拉统一走 refreshProjects()（= invalidateQueries——SSE 帧与变更后的落定都指它）。
  const { projects, archivedProjects, refreshProjects, shellReady, reorderProjects } =
    useProjects(onBootReady);
  /** 位置（`lib/route.ts`）：URL 是唯一真源，手势只写它，状态由下面那条 effect 落。 */
  const path = useRoutePath();
  // 顶栏 GitHub 链接的 star 数（浏览器直取 + localStorage 缓存；未知 = null）
  const stars = useRepoStars();
  const [selected, setSelected] = useState<ProjectRow | null>(null);
  const [globalMode, setGlobalMode] = useState(false);
  // RPG 游戏视图模式（/rpg/<scene>）：顶掉常规卡片面，整块主区交给 RpgView。
  const [rpgMode, setRpgMode] = useState(false);
  const [assets, setAssets] = useState<AssetEntry[]>([]);
  /** 用户家目录（资产路由随行）：文件树 tooltip 把 absPath 显示成 `~/…` 形。 */
  const [homeDir, setHomeDir] = useState<string | null>(null);
  // Machine-level harness files (~/.claude, ~/.codex) — fetched lazily, only
  // when the global 资源管理 page is opened.
  const [globalAssets, setGlobalAssets] = useState<AssetEntry[]>([]);
  // 会话与状态全部来自全局状态总线（Provider 挂在 main.tsx）——App 只读计数，
  // 不再自拉一份（与项目行徽标/任务视图同源，状态不会各页漂移）。
  const {
    sessions: allSessions,
    projectStats,
    shareStats,
    statuses: sessionStatuses,
    questions: sessionQuestions,
    inflight: inflightCounts,
    failedDeliveries,
  } = useSessionStatus();
  // 有未发送草稿的会话（真源在 sessionStorage，服务端一无所知）——与 SessionList
  // 同一套订阅（draft-editor 的变更事件），项目卡消息信号把草稿也折进同口径。
  const [draftIds, setDraftIds] = useState<Set<string>>(() => draftSessionIds());
  useEffect(() => {
    const sync = () => setDraftIds(draftSessionIds());
    sync();
    return subscribeDraftChanges(sync);
  }, []);
  /** projectId → 会话级消息信号汇总（会话行消息图标同款三态，一次只亮一档：
   *  失败红 > 在途 amber > 草稿 blue——跨会话按优先级取，不按遍历序覆盖）。 */
  const messageSignalByProject = useMemo(() => {
    const map = new Map<number, { kind: 'failed' | 'inflight' | 'draft'; n: number }>();
    const rank = { failed: 0, inflight: 1, draft: 2 } as const;
    for (const s of allSessions ?? []) {
      if (s.projectId == null) continue;
      // 最新回合报错（服务端派生 lastTurnFailed）与投递失败同走 failed 档——
      // 项目卡红框同一套样式、且压过待答/在途/草稿（2026-12-13 用户裁决）。
      const failed =
        (failedDeliveries.get(s.sessionId) ?? 0) + (s.lastTurnFailed === true ? 1 : 0);
      const inflight = inflightCounts.get(s.sessionId) ?? 0;
      const kind: 'failed' | 'inflight' | 'draft' | null =
        failed > 0 ? 'failed' : inflight > 0 ? 'inflight' : draftIds.has(s.sessionId) ? 'draft' : null;
      if (!kind) continue;
      const n = kind === 'draft' ? 1 : failed > 0 ? failed : inflight;
      const prev = map.get(s.projectId);
      if (prev && rank[prev.kind] <= rank[kind]) {
        // 同档累加计数（draft 恒 1 不加），低档不顶高档
        if (prev.kind !== kind || kind === 'draft') continue;
        map.set(s.projectId, { kind, n: prev.n + n });
        continue;
      }
      map.set(s.projectId, { kind, n });
    }
    return map;
  }, [allSessions, failedDeliveries, inflightCounts, draftIds]);
  /** projectId → 待答问题数（项目行边框预警用；与会话行问答图标同一份数据、
   *  同一个「不含收尾屏」口径）。 */
  const pendingQuestionsByProject = useMemo(() => {
    const counts = new Map<number, number>();
    for (const s of allSessions ?? []) {
      const question = sessionQuestions.get(s.sessionId);
      if (!question || s.projectId == null) continue;
      const n = question.questions.filter((q) => !q.submit).length;
      if (n > 0) counts.set(s.projectId, (counts.get(s.projectId) ?? 0) + n);
    }
    return counts;
  }, [allSessions, sessionQuestions]);
  // 全局总览跳进项目任务视图的初始选中会话（离开任务视图即失效）。
  const [initialSessionId, setInitialSessionId] = useState<string | null>(null);
  // 分类卡计数（hook 规则 / 编排定义）：变更经 window 事件回报，见 useCardCounts。
  const { hookRules, refreshHookRules, orchestrations } = useCardCounts();
  // MCP 工具行（每行一个 (harness, scope) 面；enable/effective 服务端算好）。
  const [mcpRows, setMcpRows] = useState<McpRow[]>([]);
  // 项目更新域（选中报告 + 行内计数缓存 + push 帧），见 useProjectUpdates。
  const { updates, setUpdates, updatesMap, setUpdatesMap, refreshUpdates, ensureUpdates } =
    useProjectUpdates();
  /** 「n 个更新」标签的展开态：点开看这批更新到底是谁。 */
  const [updatesOpen, setUpdatesOpen] = useState(false);
  const [globalSkillGroups, setGlobalSkillGroups] = useState<GlobalSkillGroup[]>([]);
  const [pluginRows, setPluginRows] = useState<PluginRow[]>([]);
  const [selectedFile, setSelectedFile] = useState<string | null>(null);
  // 统一消息提示：原先是顶栏下一行小红字（滚走就看不见）→ 一律走 toast。
  // setError 保留原名，全部既有调用点自动改道（一次改，处处统一）。
  const { show } = useToast();
  const setError = useCallback(
    (message: string | null) => {
      if (message) show('error', message);
    },
    [show],
  );
  /** 按钮反馈（loading → ✅ → 2s 复原），按 key 记状态。 */
  const fb = useActionFeedback();
  const [settingsOpen, setSettingsOpen] = useState(false);
  /** 全局搜索弹层（Ctrl/Cmd+K；顶栏按钮是移动端入口）。 */
  const [paletteOpen, setPaletteOpen] = useState(false);
  /** 资源市场弹层页（顶栏按钮唤起；开闭态不进 URL——先例裁决）。 */
  const [marketOpen, setMarketOpen] = useState(false);
  /** 首启引导卡显隐：完成判据看项目行（有 canStartSession 即收）；关闭记忆 localStorage。 */
  const [onboardingOff, setOnboardingOff] = useState(
    () => onboardingDismissed() && onboardingStarted(),
  );
  /** 项目文件浏览器（只读 modal）：全局搜索的文件结果与全项目浏览器共用。 */
  const [fileBrowser, setFileBrowser] = useState<{ projectId: number; path?: string } | null>(null);
  /** 添加项目（左栏「+」）：目录选择器 → POST /projects 注册（与引导卡同一链路）。 */
  const [addProjectPickerOpen, setAddProjectPickerOpen] = useState(false);
  /** 添加项目流程中待勾 harness 的新注册项目行（弹 InitHarnessDialog）。
   *  右键「初始化 harness」复用同一 state：existing 非空 = 补装形态。 */
  const [initHarnessFor, setInitHarnessFor] = useState<ProjectRow | null>(null);
  const openInitHarness = useCallback(
    (p: ProjectRow) => {
      const existing = integratedIdsOf(p);
      const pending = pendingHarnessesOf(HARNESS_ORDER, existing);
      if (pending.length === 0) {
        show('info', t('project.initHarnessNone'));
        return;
      }
      setInitHarnessFor(p);
    },
    [show, t],
  );

  // 添加项目 / 首接的静默 init（子进程跑 CLI，与「立即同步」的重跑同一端点）；
  // 跑完刷新 updates 拿真账。
  const runInitFor = useCallback(
    (p: ProjectRow, harnesses?: Harness[]) =>
      fb.run(
        `init-new:${p.id}`,
        async () => {
          await api.runProjectInit(p.id, harnesses);
          show('success', t('toast.initDone'));
          ensureUpdates(p.id, true);
          refreshProjects();
        },
        { fail: (e) => t('project.initFailed', { name: p.name, error: errorText(e) }) },
      ),
    [fb, show, t, ensureUpdates, refreshProjects],
  );
  /** 全项目文件浏览器（Ctrl+B / 顶栏按钮）：FileBrowserModal 的全项目模式。 */
  const [browserPickerOpen, setBrowserPickerOpen] = useState(false);
  const themePref = useThemePreference();
  // 移动端外壳（<1024px 单栏）：左栏改滑出抽屉。
  const isDesktop = useMediaQuery('(min-width: 1024px)');
  const [mobilePanel, setMobilePanel] = useState<'projects' | null>(null);

  // 焦点在 Web 终端里时不抢键：xterm 把 Ctrl+字母原样进 PTY（claude 的
  // Ctrl+K/Ctrl+B/Ctrl+P 是 TUI 快捷键），全局 capture 监听先于 xterm 触发，
  // 不让路宿主永远收不到（实测 Ctrl+B 被截走弹文件浏览器）。
  const inTerminalFocus = (e: KeyboardEvent): boolean => {
    const el = e.target as HTMLElement | null;
    return !!el?.closest?.('.xterm');
  };

  // 全局 Ctrl/Cmd+K 开搜索：capture 阶段拦（输入框里的 Ctrl+K 也要归我们——
  // 浏览器默认没有占用它，preventDefault 只是防未来冲突）。
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
        if (inTerminalFocus(e)) return;
        e.preventDefault();
        setPaletteOpen((v) => !v);
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, []);

  // 全局 Ctrl/Cmd+P 开资源市场（浏览器默认打印在 dashboard 无意义，拦掉）。
  // 整页路由：/market ⇄ 回主视图（effect 在下方 mainCategory 声明之后，TDZ 安全）。
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'b') {
        if (inTerminalFocus(e)) return;
        e.preventDefault();
        setBrowserPickerOpen((v) => !v);
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, []);

  // Main area
  const [mainCategory, setMainCategory] = useState<MainCategory>('tasks');

  // Ctrl/Cmd+P：/market ⇄ 回主视图（要读 mainCategory，故在声明之后挂）。
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'p') {
        if (inTerminalFocus(e)) return;
        e.preventDefault();
        if (parseRoute(path).kind === 'market') navigate({ kind: 'global', category: mainCategory });
        else navigate({ kind: 'market' });
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [path, mainCategory]);
  // Files-page asset tab: lifted here so it survives category switches
  // (leaving files and coming back keeps the tab; starts on config).
  // 资源管理页视图（提升到此，切分类来回不丢）：'config' = 配置；'packs' = 以插件包为主；'files' = 只读文件视图
  const [resourceView, setResourceView] = useState<ResourceView>('config');
  const [statuslineNonce, setStatuslineNonce] = useState(0);
  const [statuslineSource, setStatuslineSource] = useState<StatuslineSource | null>(null);
  const [drawerSkill, setDrawerSkill] = useState<{
    name: string;
    scope: AssetScope;
    source?: GlobalSkillSource;
    pluginKey?: string;
    agent?: AssetAgent;
  } | null>(null);

  const [leftW, setLeftW] = useState<number>(() => {
    const v = Number(localStorage.getItem('weave:col-left'));
    return Number.isFinite(v) && v >= LEFT_MIN_W && v <= LEFT_MAX_W ? v : LEFT_DEFAULT_W;
  });
  useEffect(() => localStorage.setItem('weave:col-left', String(leftW)), [leftW]);

  // 安装属性矩阵（静态）：启动拉一次，下发市场弹层（目标选择器 canInstall 用）。
  const [installCaps, setInstallCaps] = useState<InstallCapabilities | null>(null);
  useEffect(() => {
    api.capabilities().then(setInstallCaps).catch(() => {});
  }, []);

  // 归档面与 SSE/变更刷新的说明见顶部查询块（['projects'] 前缀两面齐刷）。

  // 项目卡终端角标 + 开终端放行闸（push 帧驱动），见 useTerminalCounts。
  const { terminalCounts, hiddenCounts, countsRef, terminalGate } = useTerminalCounts();
  // 项目卡启动进程（火箭）角标：launch 实例活数 + 失败标（launchLive push 帧）。
  const { liveCounts: launchLiveCounts } = useLaunchLive();

  const refreshAssets = useCallback((p: ProjectRow) => {
    api.listAssets(p.path).then((r) => {
      setAssets(r.assets);
      setHomeDir(r.home);
    }).catch(() => {});
  }, []);

  const refreshMcp = useCallback((projectId: number) => {
    api.listMcp(projectId).then(setMcpRows).catch(() => {});
  }, []);

  // 选中项目的既有 updates 刷新结果回填行计数缓存 —— 顶栏/任务页与行内按钮
  // 共用同一份取数，不为行列表单独再拉。
  useEffect(() => {
    if (selected && updates) {
      setUpdatesMap((prev) => ({
        ...prev,
        [selected.id]: {
          available: updates.available,
          needsInit: updates.needsInit,
          initVersionBehind: updates.initVersionBehind,
        },
      }));
    }
  }, [updates, selected]);

  // 「n 个更新」点开的明细：与 available 同一口径（可代写的过期项），逐项一句话。
  // 换项目/更新清零时收起，免得展开的面指向别处。
  useEffect(() => setUpdatesOpen(false), [selected?.id, updates?.available]);

  const updateRows = useMemo<UpdateRow[]>(() => {
    if (!updates) return [];
    return [
      ...updates.skills
        .filter((u) => !u.custom && u.outdated)
        .map((u): UpdateRow => ({ kind: 'app.updateKindSkill', name: u.name, scope: u.scope, note: null })),
      ...updates.mcp
        .filter((u) => !u.custom && u.outdated)
        .map((u): UpdateRow => ({ kind: 'app.updateKindMcp', name: u.name, scope: u.scope, note: null })),
      ...updates.files
        .filter((u) => !u.custom && u.outdated)
        .map((u): UpdateRow => ({ kind: 'app.updateKindFile', name: u.name, scope: u.scope, note: null })),
      ...(updates.pluginTemplates ?? [])
        .filter((u) => u.outdated)
        .map((u): UpdateRow => ({ kind: 'app.updateKindTemplate', name: u.name, scope: null, note: u.pluginId })),
      ...(updates.initFiles ?? [])
        .filter((u) => u.outdated && u.syncClass === 'auto')
        .map((u): UpdateRow => ({ kind: 'app.updateKindInit', name: u.relPath, scope: null, note: null })),
      // init 版本滞后：不是可同步项，是「请去终端重跑 weave init」的提醒行。
      ...(updates.initVersionBehind
        ? [{
            kind: 'app.updateKindInitVersion' as MessageKey,
            name: `${updates.initVersion ?? '—'} → ${updates.weaveVersion}`,
            scope: null,
            note: null,
          }]
        : []),
    ];
  }, [updates]);

  const refreshGlobalSkills = useCallback((projectId: number) => {
    api.listGlobalSkills(projectId).then(setGlobalSkillGroups).catch(() => {});
  }, []);
  const refreshPluginRows = useCallback((projectId: number) => {
    api.listPluginState(projectId).then(setPluginRows).catch(() => {});
  }, []);
  const loadProject = useCallback(
    (p: ProjectRow) => {
      setSelected(p);
      setGlobalMode(false);
      setAssets([]);
      setMcpRows([]);
      setUpdates(null);
      setGlobalSkillGroups([]);
      setPluginRows([]);
      setSelectedFile(null);
      setDrawerSkill(null);
      setMainCategory('tasks');
      setInitialSessionId(null);
      setStatuslineSource(null);
      setError(null);
      api
        .listAssets(p.path)
        .then((r) => {
          setAssets(r.assets);
          setHomeDir(r.home);
        })
        .catch((e) => setError(String(e)));
      refreshMcp(p.id);
      refreshUpdates(p.id);
      refreshGlobalSkills(p.id);
      refreshPluginRows(p.id);
      api
        .getStatusline(p.id)
        .then((r) => setStatuslineSource(r.config.source))
        .catch(() => {});
    },
    [refreshMcp, refreshUpdates, refreshGlobalSkills, refreshPluginRows],
  );

  /** 进入全局伪项目。全局数据是机器级的，任何一个已注册项目都能当读锚点；
   *  一个项目都没有时也要进得去——机器级的那几面（任务 / 资源市场 / 全局技能）
   *  本就不认锚点，认锚点的那几面由各自面板落空态。 */
  const selectGlobal = useCallback(() => {
    const anchor = selected ?? projects[0];
    setGlobalMode(true);
    setSelectedFile(null);
    setDrawerSkill(null);
    setMainCategory('tasks');
    setInitialSessionId(null);
    setStatuslineSource(null); // no source badge/sub-text in the template view
    setError(null);
    // One bounded whitelist walk of ~/.claude + ~/.codex — cheap enough to
    // run on every entry, and it keeps the 资源管理 card count honest.
    api
      .listGlobalFileAssets()
      .then((r) => {
        setGlobalAssets(r.assets);
        setHomeDir(r.home);
      })
      .catch((e) => setError(String(e)));
    // 全局装面也走项目路由，但服务端对这几个 id 只当占位：技能面板不认它
    // （无项目时 0 号照取），插件/MCP/更新认（404 → 空态），无锚点时用 0。
    const projectId = anchor?.id ?? 0;
    refreshGlobalSkills(projectId);
    refreshPluginRows(projectId);
    refreshMcp(projectId);
    refreshUpdates(projectId);
  }, [selected, projects, refreshGlobalSkills, refreshPluginRows, refreshMcp, refreshUpdates]);

  // 开机落在全局伪项目——项目列表空着也照落（全局面不认锚点，一个项目都没有时
  // 它就是唯一站得住的地方）。「还没选中任何东西」（无项目且非全局）只可能是开机
  // 这一瞬——其余每条导航路径都会把两者之一置上——所以导航之后这里不会复发。
  useEffect(() => {
    // 等列表落了定再落点：有项目时锚点要用它（0 号占位取不到插件/MCP/更新）
    if (globalMode || selected || !shellReady) return;
    // 深链还在落（地址已经指明去哪）就别抢，否则刷新 /p/3/tasks 会被拽回全局
    if (parseRoute(path).kind !== 'none') return;
    selectGlobal();
    navigate({ kind: 'global', category: mainCategory }, { replace: true });
  }, [globalMode, selected, shellReady, selectGlobal, path, mainCategory]);

  // URL → 状态（唯一落点）：手势与后退/前进都只改地址，再由这里落成 state。
  // 反过来「状态 → URL」只有手势那几处 navigate，两向不互相触发。
  useEffect(() => {
    if (!shellReady) return;
    const route = parseRoute(path);
    if (route.kind === 'none' || route.kind === 'pane-frame') return;
    if (route.kind === 'rpg') {
      setRpgMode(true);
      setGlobalMode(false);
      setInitialSessionId(null);
      return;
    }
    setRpgMode(false);
    if (route.kind === 'market') {
      setGlobalMode(false);
      setMarketOpen(true);
      return;
    }
    // 非 /market 路由 = 市场页退场（rpg/global/project 三分支共用这一拍）
    setMarketOpen(false);
    if (route.kind === 'global') {
      if (!globalMode) selectGlobal();
      setMainCategory(route.category);
      setInitialSessionId(null);
      return;
    }
    if (route.kind !== 'project') return;
    const target = projects.find((p: ProjectRow) => p.id === route.projectId);
    if (!target) {
      // 项目没了（归档/删除）的旧链接：落到全局，别留一个指不到项目的地址
      navigate({ kind: 'global', category: 'tasks' }, { replace: true });
      return;
    }
    if (globalMode || selected?.id !== target.id) loadProject(target);
    setMainCategory(route.category);
    setInitialSessionId(route.sessionId);
  }, [path, shellReady, projects, globalMode, selected, loadProject, selectGlobal]);

  const assetCounts = useMemo(() => {
    const skillNames = new Set<string>();
    for (const a of assets) {
      if (a.category === 'skill') {
        const n = a.relPath.match(/^[^/]+\/skills\/([^/]+)\//)?.[1];
        if (n) skillNames.add(n);
      }
    }
    // 项目档计数 = 行随身判据（installScopes 含 project 的行才有项目档启停面，
    // 与 categoryData 的 machineMcp 同一条 §4 收编口径，不点名 harness）。
    const mcp = mcpRows.filter((r) => r.installScopes.includes('project')).length;
    return { skill: skillNames.size, mcp };
  }, [assets, mcpRows]);

  // Machine-wide skills actually in effect: a plugin group that is switched
  // off contributes nothing. The enable state is re-derived from the live map
  // (same rule as the section pills in CategoryDetail) rather than trusting
  // the group's own `enabled`, which the server can have stale.
  const effectiveGlobalSkills = useMemo(
    () =>
      countEffectiveSkills(
        globalSkillGroups.map((g) => {
          const runtime: PluginRuntime | null = skillSourceRuntime(g.source);
          const enabled =
            g.pluginKey && runtime
              ? pluginEffective(pluginRows, runtime, g.pluginKey)
              : undefined;
          return { enabled, skills: g.skills };
        }),
      ).effective,
    [globalSkillGroups, pluginRows],
  );

  const categoryData = useMemo<CategoryBarData>(() => {
    // 无 project 档的 harness（codex）MCP 行属机器级，两个视图都计数（其页签
    // 两视图可见）；判据 = 行随身带的 installScopes（§4 收编：不再点名 harness）。
    const machineMcp = mcpRows.filter((r) => !r.installScopes.includes('project')).length;
    const scopedMcp = (s: AssetScope) =>
      mcpRows.filter((r) => r.installScopes.includes('project') && r.scope === s).length;
    if (globalMode) {
      const outdatedSkills = (updates?.skills ?? []).filter(
        (u) => u.scope === 'user' && u.outdated,
      ).length;
      const outdatedMcp = (updates?.mcp ?? []).filter(
        (u) => u.scope === 'user' && u.outdated,
      ).length;
      return {
        // machine-wide skills in effect + MCP servers + the global file tree
        // (~/.claude, ~/.codex) — the merged 资源管理 card count
        files:
          effectiveGlobalSkills +
          scopedMcp('user') +
          machineMcp +
          globalAssets.length,
        outdated: outdatedSkills + outdatedMcp,
        // The global view IS the template — a 跟随全局 badge would be noise.
        statuslineSource: null,
        hooksRules: hookRules.length,
        sessions: allSessions?.length ?? 0,
        orchestrations: orchestrations.length,
      };
    }
    const otherCount = assets.filter((a) => a.category !== 'skill' && a.category !== 'mcp').length;
    return {
      // project skills + machine-wide skills in effect + this view's MCP
      // servers + every other file asset — the page shows them together under
      // the 资源管理 card
      files:
        assetCounts.skill +
        effectiveGlobalSkills +
        scopedMcp('project') +
        machineMcp +
        otherCount,
      outdated:
        (updates?.skills ?? []).filter((u) => u.outdated).length +
        (updates?.mcp ?? []).filter((u) => u.outdated).length,
      statuslineSource,
      // same rule as the server's ?projectId= filter: global rules + own rules
      hooksRules: hookRules.filter(
        (r) => r.projectId === null || r.projectId === selected?.id,
      ).length,
      sessions: (allSessions ?? []).filter((s) => s.projectId === selected?.id).length,
      // 项目编排 = 起点在该项目的那些（与画布的服务端过滤同口径）。
      orchestrations: orchestrations.filter((o) => o.projectId === selected?.id).length,
    };
  }, [globalMode, globalSkillGroups, mcpRows, updates, assets, globalAssets, assetCounts, pluginRows, effectiveGlobalSkills, statuslineSource, hookRules, selected, allSessions, orchestrations]);

  // Asset entry backing the open file preview — supplies the agent badge in
  // the drawer header. Missing rows (cache lag) fall back to plain Claude.
  const selectedAsset = useMemo<AssetEntry | null>(() => {
    if (!selectedFile) return null;
    const pool = globalMode ? globalAssets : assets;
    return pool.find((a) => a.relPath === selectedFile) ?? null;
  }, [globalMode, globalAssets, assets, selectedFile]);


  // 全站唯一 SSE 连接（lib/sse）：资产 / 项目 / hook / 数据帧都从这一条来。
  // selected 走 ref 读、不进依赖数组——否则每切一次项目就断线重连。
  const selectedRef = useRef(selected);
  useEffect(() => {
    selectedRef.current = selected;
  }, [selected]);

  // 服务端写操作后推 invalidate('projects')（如 PUT /projects/order 排序落定），
  // 接到既有的重拉函数上——不再写「成功后手动 refresh」的胶水。
  useEffect(() => registerInvalidator('projects', refreshProjects), [refreshProjects]);

  // 插件启停/安装域变化（invalidate('toolkit')：toolkit 路由 + /plugins/state 与
  // plugin 安装路由）→ 重拉工具行——SkillGrid 徽标与计数同源刷新。
  useEffect(
    () =>
      registerInvalidator('toolkit', () => {
        const target = selected ?? projects[0];
        if (target) refreshPluginRows(target.id);
      }),
    [selected, projects, refreshPluginRows],
  );

  // 项目注册表变更帧：整表重拉后 ProjectList 自然出现新项目。
  useEffect(() => subscribeFrame('project', refreshProjects), [refreshProjects]);

  // 空闲订阅落定（批 2）：dashboard 订阅 toast 提醒——会话订阅的通知已由服务端
  // 注入其线程（message.* 帧走面板弹窗），这里不重复打扰。新挂起待答（AskUserQuestion /
  // 计划 / 权限确认）同样只提醒——刻意不自动弹作答框，作答入口恒为手动点会话行的提问图标
  // （问题面另拉，帧只带计数）。
  useEffect(
    () =>
      subscribeHook(
        (frame) => {
          if (frame.kind === 'watch.fired') {
            if (frame.watcherSessionId != null || typeof frame.targetSessionId !== 'string') return;
            const row = allSessions?.find((s) => s.sessionId === frame.targetSessionId);
            const label = sessionLabel(row?.title ?? null, frame.targetSessionId);
            // 正文按命中的触发类型措辞（session_watches.onEvents 的那一项）
            const body = t(
              frame.reason === 'turnEnd'
                ? 'tasks.watchTurnEnd'
                : frame.reason === 'messageFailed'
                  ? 'tasks.watchMsgFailed'
                  : 'tasks.watchOn',
              { label },
            );
            show('info', body);
            // toast 之外补系统通知：标签页切走/最小化时 toast 看不见，通知才叫「提醒」
            // （tag 与 Web Push 载荷同值——页面开/关两条通道先后到达只显示一条）
            void notifyBrowser(t('tasks.watchNotifyTitle'), body, `weave-watch-${frame.targetSessionId}`);
            return;
          }
          if (typeof frame.sessionId !== 'string') return;
          const row = allSessions?.find((s) => s.sessionId === frame.sessionId);
          const label = sessionLabel(row?.title ?? null, frame.sessionId);
          const body = t('tasks.questionPending', { label });
          show('info', body);
          void notifyBrowser(t('tasks.questionPendingTitle'), body, `weave-question-${frame.sessionId}`);
        },
        ['watch.fired', 'question.pending'],
      ),
    // 旧巨型 handler 的依赖数组漏了 allSessions/t（toast 找会话名用挂载时的旧表）——
    // 拆开后各自补齐，陈旧闭包随之消掉。
    [allSessions, show, t],
  );

  // asset 变更帧：只 patch 命中当前项目的行（selected 走 ref 读、不进依赖数组，
  // 否则每切一次项目就断线重连）。
  useEffect(
    () =>
      subscribeFrame<AssetChangeEvent>('asset', (change) => {
        const sel = selectedRef.current;
        if (!sel || change.projectPath !== sel.path) return;
        setAssets((prev) => {
          if (change.kind === 'unlink') return prev.filter((a) => a.relPath !== change.relPath);
          const entry: AssetEntry = {
            absPath: change.absPath,
            relPath: change.relPath,
            category: change.category,
            mtimeMs: Date.now(),
            agent: change.agent,
            ...(change.isSymlink ? { isSymlink: true } : {}),
          };
          const idx = prev.findIndex((a) => a.relPath === change.relPath);
          if (idx >= 0) {
            const next = [...prev];
            next[idx] = entry;
            return next;
          }
          return [...prev, entry];
        });
        if (change.category === 'mcp') refreshMcp(sel.id);
        if (change.category === 'skill') refreshGlobalSkills(sel.id);
        // any asset change may affect update availability
        refreshUpdates(sel.id);
      }),
    [refreshMcp, refreshUpdates, refreshGlobalSkills],
  );

  /** 项目级 Web 终端（Web 预设下「在终端中打开」= Runtime Host 的 headless shell
   *  实例）：全屏弹层 = 终端 pane 的 overlay 面（可分屏/可弹出独立窗口），pane 头
   *  「—」把这块视图移出弹层，shell 进程照跑。pane 账在窗口级 store 里。 */
  const [overlayOpen, setOverlayOpen] = useState(false);
  /** 实时画面 pane（launch 实例行「预览」）：桌面任务视图嵌右栏，其余全屏层，关 = 断流。 */
  const [screenTarget, setScreenTarget] = useState<ScreenTarget | null>(null);
  /** 右栏内嵌态被用户点成全屏（换目标即复位回内嵌）。 */
  const [screenFull, setScreenFull] = useState(false);
  useEffect(() => setScreenFull(false), [screenTarget]);
  /** 桌面项目任务视图 = 预览嵌右栏（与对话互斥）；其余形态仍是全屏层。 */
  const screenInlineEligible = isDesktop && !globalMode && mainCategory === 'tasks';
  const screenInline = screenInlineEligible && screenTarget !== null && !screenFull;
  const [remotePreviewOpen, setRemotePreviewOpen] = useState(false);
  /** 本机预览选择器（现扫进程树；选中才开画面）。 */
  const [previewPickerFor, setPreviewPickerFor] = useState<{ projectId: number; label: string } | null>(null);
  const openOverlayPane = useCallback(
    (instanceId: string, label: string, autoCommand?: string, viewExit?: boolean) => {
      openPane({ instanceId, label, slot: 'overlay', initialCommand: autoCommand, viewExit });
      setOverlayOpen(true);
    },
    [],
  );

  /** 开目录/终端条按钮：explorer/terminal 各一把 fb 键（行内三态 + 吞连点），
      失败 toast；成功无 toast——窗口弹出本身就是反馈。
      **终端那把 loading 挂到角标上涨为止**（同「打开会话」「新建会话」口径：窗口
      真起来才收圈）；explorer 没有可观测的落点，仍以请求返回为准。
      Web 预设下服务端回 instanceId（headless shell 已计入角标）→ 直接弹 Web 终端，
      不等外部窗口。 */
  const openProjectWithFeedback = useCallback(
    (p: ProjectRow, target: 'explorer' | 'terminal') =>
      void fb.run(
        `open-${target}:${p.id}`,
        async () => {
          // 开终端后的角标对账在服务端做（新窗 cwd 上报有一拍延迟，600ms 后探
          // 一次、差量走 push 帧）——前端不再拉 /terminals/counts。
          const before = countsRef.current[p.id] ?? 0;
          const opened = await api.openProject(p.id, target);
          if (target !== 'terminal') return;
          if (opened.instanceId) {
            openOverlayPane(opened.instanceId, p.name);
            return;
          }
          await terminalGate.current.wait(
            `count:${p.id}`,
            () => (countsRef.current[p.id] ?? 0) > before,
          );
        },
        { fail: (e) => t('errors.openFailed', { error: errorText(e) }) },
      ),
    [fb, t],
  );
  const openExplorerStateOf = useCallback((id: number) => fb.stateOf(`open-explorer:${id}`), [fb]);
  const openTerminalProjectStateOf = useCallback(
    (id: number) => fb.stateOf(`open-terminal:${id}`),
    [fb],
  );

  /** 关闭终端条按钮：关掉多选弹窗勾中的那些 pane（cwd 恰为本项目目录，窗口里别
      的目录的 pane 不动）。loading 挂到角标掉下来为止（同开终端口径——窗口真没了
      才收圈）；有 pane 关不掉（wt 只数不关）服务端如实报，toast 带修法，不静默。 */
  const closeProjectTerminal = useCallback(
    (p: ProjectRow, paneIds: string[]) =>
      void fb.run(
        `close-terminal:${p.id}`,
        async () => {
          const before = countsRef.current[p.id] ?? 0;
          const res = await api.closeProjectTerminal(p.id, paneIds);
          await terminalGate.current.wait(
            `close:${p.id}`,
            () => (countsRef.current[p.id] ?? 0) < before,
          );
          show('success', t('toast.terminalsClosed', { n: res.closed }));
        },
        { fail: (e) => t('errors.closeTerminalFailed', { error: errorText(e) }) },
      ),
    [fb, show, t],
  );
  /** 归档：确认在 ProjectList（右键菜单）；此处只跑动作 + 汇报清空规模。
   *  被归档的是当前选中项目时切到下一个活跃项目——不留幽灵详情。 */
  const handleArchiveProject = useCallback(
    (p: ProjectRow) =>
      void fb.run(
        `archive:${p.id}`,
        async () => {
          const { purged } = await api.archiveProject(p.id);
          show(
            'success',
            t('toast.projectArchived', {
              name: p.name,
              sessions: purged.sessions,
              events: purged.events,
            }),
          );
          if (selected?.id === p.id) {
            const next = projects.find((x: ProjectRow) => x.id !== p.id);
            navigate(
              next
                ? { kind: 'project', projectId: next.id, category: 'tasks', sessionId: null }
                : { kind: 'global', category: 'tasks' },
              { replace: true },
            );
          }
          refreshProjects();
        },
        { fail: (e) => t('errors.archiveFailed', { error: errorText(e) }) },
      ),
    [fb, selected, projects, show, t, refreshProjects],
  );

  // 项目迁移：确认弹窗在 ProjectList，这里只串「选目标目录 → 起约」。
  // 起约成功后进度/取消/完成弹窗全归 MoveOverlay（App 层常挂轮询）。
  const [movePickerFor, setMovePickerFor] = useState<ProjectRow | null>(null);
  const handleMigrateProject = useCallback((p: ProjectRow) => setMovePickerFor(p), []);
  const [moveSettledOldDir, setMoveSettledOldDir] = useState<{ name: string; path: string } | null>(
    null,
  );
  const handleMoveSettled = useCallback(
    (s: MoveStatus) => {
      refreshProjects();
      if (s.done && s.fromPath) setMoveSettledOldDir({ name: s.projectName ?? '', path: s.fromPath });
    },
    [refreshProjects],
  );

  const handleRestoreProject = useCallback(
    (p: ProjectRow) =>
      void fb.run(
        `restore:${p.id}`,
        async () => {
          await api.restoreProject(p.id);
          show('success', t('toast.projectRestored', { name: p.name }));
          refreshProjects();
        },
        { fail: (e) => t('errors.restoreFailed', { error: errorText(e) }) },
      ),
    [fb, show, t, refreshProjects],
  );
  const restoreActionStateOf = useCallback((id: number) => fb.stateOf(`restore:${id}`), [fb]);
  const archiveActionStateOf = useCallback((id: number) => fb.stateOf(`archive:${id}`), [fb]);
  const handleDeleteProject = useCallback(
    (p: ProjectRow) =>
      void fb.run(
        `delete:${p.id}`,
        async () => {
          await api.deleteProject(p.id);
          show('success', t('toast.projectDeleted', { name: p.name }));
          refreshProjects();
        },
        { fail: (e) => t('errors.deleteFailed', { error: errorText(e) }) },
      ),
    [fb, show, t, refreshProjects],
  );
  const handleDeleteProjects = useCallback(
    (ps: ProjectRow[]) =>
      void fb.run(
        'delete-batch',
        async () => {
          const r = await api.deleteProjectsBatch(ps.map((p) => p.id));
          show('success', t('toast.projectDeletedBatch', { n: r.deleted }));
          refreshProjects();
        },
        { fail: (e) => t('errors.deleteFailed', { error: errorText(e) }) },
      ),
    [fb, show, t, refreshProjects],
  );

  // 超级代理仓出厂内容：daemon 启动会自动更新，按钮只在没更新成功时出现（手动重试）。
  // 待更新态只在挂载时查一次——查的时候有更新正在进行，服务端会等它结束再答。
  const [factoryOutdated, setFactoryOutdated] = useState(false);
  useEffect(() => {
    let cancelled = false;
    api
      .factoryStatus()
      .then((s) => {
        if (!cancelled) setFactoryOutdated(s.factoryOutdated);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, []);
  const factoryStateOf = useCallback((id: number) => fb.stateOf(`factory:${id}`), [fb]);
  const refreshFactoryWithFeedback = useCallback(
    (p: ProjectRow) =>
      fb.run(
        `factory:${p.id}`,
        async () => {
          await api.refreshFactory();
          // 以服务端状态为准：重试后仍没写成就让按钮留着，不报成功。
          const outdated = (await api.factoryStatus()).factoryOutdated;
          setFactoryOutdated(outdated);
          if (outdated) throw new Error(t('errors.factoryStillOutdated'));
          show('success', t('toast.factoryRefreshed'));
        },
        { fail: (e) => t('errors.factoryRefreshFailed', { error: errorText(e) }) },
      ),
    [fb, show, t],
  );

  // 资产装卸 handler 域（安装/卸载/启停/同步），见 useAssetMutations。
  const {
    handleInstallSkill, handleInstallFileAsset, handleInstallMcp, handleInstallPlugin,
    handleUninstallSkill, handleUninstallFileAsset, handleUninstallMcp, handleUninstallPluginMarket,
    handleCycleMcpEnable, handleSyncAll, handleCyclePluginState, handleUninstallPlugin,
    uninstallSkillSafely,
  } = useAssetMutations({
    t, show, selected, projects, globalMode, installCaps,
    refreshAssets, refreshMcp, refreshGlobalSkills, refreshPluginRows, refreshUpdates, ensureUpdates,
  });

  // 行内与顶栏共用的反馈包装：state 按 key 记（行内按项目 id，顶栏用 current/all）。
  const syncActionStateOf = useCallback((id: number) => fb.stateOf(`sync:${id}`), [fb]);
  const syncNowWithFeedback = useCallback(
    (p: ProjectRow) =>
      fb.run(
        `sync:${p.id}`,
        async () => {
          const { updated } = await handleSyncAll(p);
          // 一键都触发：init 落后或生成物漂移时，同步完顺带重跑 init（同步不代写
          // init 生成物，这两条路在同一个按钮里串行收口）。「没有需要同步的项」
          // 只在文件面真空且 init 也不需要时才说——init 需要时那不是「没有」。
          const summary = updatesMap[p.id];
          const initNeeded = summary?.initVersionBehind === true || summary?.needsInit === true;
          if (updated > 0) show('success', t('toast.synced', { n: updated }));
          else if (!initNeeded) show('info', t('toast.nothingToSync'));
          if (initNeeded) {
            await api.runProjectInit(p.id);
            show('success', t('toast.initDone'));
            ensureUpdates(p.id, true);
          }
        },
        { fail: (e) => t('errors.syncFailed', { error: errorText(e) }) },
      ),
    [fb, handleSyncAll, show, t, updatesMap, ensureUpdates],
  );

  // 重跑 init（dashboard 触发）：initVersionBehind / needsInit 的自愈入口——
  // 子进程跑 CLI（与终端里那条命令同一层），跑完刷新 updates 拿真账。
  const runInitWithFeedback = useCallback(
    (p: ProjectRow) =>
      fb.run(
        `init:${p.id}`,
        async () => {
          await api.runProjectInit(p.id);
          show('success', t('toast.initDone'));
          ensureUpdates(p.id, true);
        },
        { fail: (e) => t('errors.initFailed', { error: errorText(e) }) },
      ),
    [fb, ensureUpdates, show, t],
  );

  const selectCategory = useCallback(
    (c: MainCategory) => {
      // 换卡即离开会话级（URL 里不再带 sid），由 route effect 落 state
      navigate(
        globalMode || !selected
          ? { kind: 'global', category: c }
          : { kind: 'project', projectId: selected.id, category: c, sessionId: null },
      );
      if (c === 'personalization') setStatuslineNonce((n) => n + 1);
      // reopen → pick up rule changes made elsewhere before the card count shows
      if (c === 'weave') refreshHookRules();
    },
    [globalMode, selected, refreshHookRules],
  );

  /** 全局任务总览行点击：退出全局 → 载入对应项目 → 任务视图选中该会话。 */
  const openSessionInProject = useCallback(
    (projectId: number, sessionId: string) => {
      if (!projects.some((p: ProjectRow) => p.id === projectId)) return;
      navigate({ kind: 'project', projectId, category: 'tasks', sessionId });
    },
    [projects],
  );

  /** 任务视图里选中/取消选中会话 → 写 URL（三级位置）。 */
  const selectTaskSession = useCallback(
    (sessionId: string | null) => {
      const projectId = selected?.id ?? projects[0]?.id;
      if (projectId === undefined) return;
      navigate({ kind: 'project', projectId, category: 'tasks', sessionId });
    },
    [selected, projects],
  );

  // Drawer data for the open skill (project-scope files; global rows have none).
  // Files match by skill-dir name + the skill's server-set agent — no harness
  // path is written into the client.
  const drawerFiles = useMemo(() => {
    if (!drawerSkill || drawerSkill.scope === 'user') return [];
    const { name, agent } = drawerSkill;
    return assets.filter((a) => {
      const skillName = a.relPath.match(/^[^/]+\/skills\/([^/]+)\//)?.[1];
      return skillName === name && (!agent || a.agent === agent);
    });
  }, [drawerSkill, assets]);

  const drawerUpdate = useMemo(
    () =>
      drawerSkill
        ? updates?.skills.find((u) => u.name === drawerSkill.name && u.scope === drawerSkill.scope)
        : undefined,
    [drawerSkill, updates],
  );

  const mode: Mode = globalMode ? 'global' : 'project';
  const activeProject = selected ?? projects[0];
  // 全局模式没有锚定项目时内容照渲染：机器级的面认参数语义不认这个 id，认 id 的
  // 那几面（插件 / MCP / 更新）路由会 404、面板落空态。0 = 无项目的占位。
  const anchorId = activeProject?.id ?? 0;
  const showMain = !!activeProject || globalMode;

  // 左右两栏各只挂载一份：桌面 inline 栏与移动滑出抽屉复用同一 JSX（isDesktop
  // 互斥渲染，不会双挂载）。移动端选中项目顺手收抽屉（setMobilePanel(null)
  // 在桌面是空操作）。
  const projectListEl = shellReady ? (
    <ProjectList
      projects={projects}
      selectedId={selected?.id}
      globalActive={globalMode}
      onSelect={(p) => {
        navigate({ kind: 'project', projectId: p.id, category: 'tasks', sessionId: null });
        setMobilePanel(null);
      }}
      onSelectGlobal={() => {
        navigate({ kind: 'global', category: 'tasks' });
        setMobilePanel(null);
      }}
      onOpenExplorer={(p) => openProjectWithFeedback(p, 'explorer')}
      onOpenTerminal={(p) => openProjectWithFeedback(p, 'terminal')}
      onOpenWebTerminal={(p, instance) => openOverlayPane(instance.id, p.name)}
      onOpenLaunchTerminal={(instanceId, label, viewExit) => openOverlayPane(instanceId, label, undefined, viewExit)}
      onOpenLaunchPreview={(instanceId, label, transport, source) =>
        setScreenTarget({ instanceId, label, transport, source })
      }
      onOpenRemotePreview={() => setRemotePreviewOpen(true)}
      onOpenLocalPreview={(p) => setPreviewPickerFor({ projectId: p.id, label: p.name })}
      openExplorerStateOf={openExplorerStateOf}
      openTerminalStateOf={openTerminalProjectStateOf}
      onCloseTerminal={closeProjectTerminal}
      onHoverProject={ensureUpdates}
      updateSummaryOf={(id) => updatesMap[id]}
      syncStateOf={syncActionStateOf}
      onSyncNow={(p) => void syncNowWithFeedback(p)}
      sessionStatsOf={(id) => projectStats.get(id)}
      shareStatsOf={(id) => shareStats.get(id)}
      pendingQuestionsOf={(id) => pendingQuestionsByProject.get(id) ?? 0}
      messageSignalOf={(id) => messageSignalByProject.get(id) ?? null}
      terminalsOf={(id) => terminalCounts[id] ?? 0}
      terminalsHiddenOf={(id) => hiddenCounts[id] ?? 0}
      launchLiveOf={(id) => launchLiveCounts[id] ?? 0}
      onReorder={reorderProjects}
      archivedProjects={archivedProjects}
      onArchive={handleArchiveProject}
      archiveStateOf={archiveActionStateOf}
      onMigrate={handleMigrateProject}
      onInitHarness={openInitHarness}
      onRestore={handleRestoreProject}
      onDelete={handleDeleteProject}
      onDeleteMany={handleDeleteProjects}
      restoreStateOf={restoreActionStateOf}
      factoryOutdated={factoryOutdated}
      onRefreshFactory={(p) => void refreshFactoryWithFeedback(p)}
      factoryStateOf={factoryStateOf}
      onAddProject={() => setAddProjectPickerOpen(true)}
    />
  ) : (
    <SkeletonRows rows={7} />
  );

  return (
    <>
      {/* h-full 不用 h-dvh：根 zoom 下视口单位被二次放大（125% 时整页溢出
          25%），html/body/#root 已钉 100%（index.css），百分比链不溢出。 */}
      <div className="h-full p-0 lg:p-4 bg-neutral-950">
        <div className="h-full flex flex-col rounded-none lg:rounded-2xl border border-edge/[0.08] bg-neutral-900/40 shadow-mac overflow-hidden">
          {/* E4 验收③：游戏视图进入即全屏——顶栏与左侧项目栏隐藏，唯一退出在视图内。 */}
          {!rpgMode && (
          <div className="h-11 shrink-0 flex items-center gap-2 lg:gap-3 px-4 border-b border-edge/[0.06] frosted">
            {/* <lg：左右栏收进滑出抽屉，顶栏放两个入口 */}
            <Tooltip label={t('app.mobileProjects')} side="top">
              <button
                onClick={() => setMobilePanel('projects')}
                className={cn(
                  'rounded-lg p-1.5 text-neutral-500 hover:text-neutral-200 hover:bg-neutral-800/60 transition-colors',
                  isDesktop && 'hidden',
                )}
              >
                <PanelLeft className="h-4 w-4" />
              </button>
            </Tooltip>
            <TrafficLight />
            {/* 组合标（图形 + 手写 WEAVE 单词）：图形部分固定品牌色，单词吃 currentColor。 */}
            <WeaveLogo className="h-[18px] w-auto text-neutral-200" />
            {/* 资源市场（整页路由 /market，Ctrl/Cmd+P）：安装落点在页内选定，不跟随锚定项目。 */}
            <Tooltip label={`${t('app.openMarket')} (Ctrl+P)`} side="top">
              <button
                onClick={() => navigate({ kind: 'market' })}
                className="rounded-lg p-1.5 text-neutral-500 hover:text-neutral-200 hover:bg-neutral-800/60 transition-colors"
              >
                <Library className="h-4 w-4" />
              </button>
            </Tooltip>
            {/* 全项目文件浏览器（Ctrl/Cmd+B）：进入即文件选择器，中栏第一屏列项目。 */}
            <Tooltip label={`${t('app.openFileBrowser')} (Ctrl+B)`} side="top">
              <button
                onClick={() => setBrowserPickerOpen(true)}
                className="rounded-lg p-1.5 text-neutral-500 hover:text-neutral-200 hover:bg-neutral-800/60 transition-colors"
                aria-label={t('app.openFileBrowser')}
              >
                <FolderTree className="h-4 w-4" />
              </button>
            </Tooltip>
            {/* 全局搜索（Ctrl/Cmd+K；顶栏按钮兼作移动端入口）。 */}
            <Tooltip label={t('search.open')} side="top" className="ml-auto">
              <button
                onClick={() => setPaletteOpen(true)}
                className="p-1.5 rounded-lg text-neutral-500 hover:text-neutral-200 hover:bg-neutral-800/60 transition-colors"
                aria-label={t('search.open')}
              >
                <Search className="h-4 w-4" />
              </button>
            </Tooltip>
            {/* RPG 游戏视图（D1/E4）：路由化入口，/rpg 默认落 Home 准备视图。 */}
            <Tooltip label={t('rpg.entry')} side="top">
              <button
                onClick={() => navigate({ kind: 'rpg', scene: 'home' })}
                className="p-1.5 rounded-lg text-neutral-500 hover:text-neutral-200 hover:bg-neutral-800/60 transition-colors"
                aria-label={t('rpg.entry')}
              >
                <Gamepad2 className="h-4 w-4" />
              </button>
            </Tooltip>
            {/* GitHub 访问链接（含 star 数；取不到就只显示图标）——设置按钮左边。
                不挂 title：图标语义自明，悬停提示属噪音（保留 aria-label 供读屏）。 */}
            <a
              href={WEAVE_REPO_URL}
              target="_blank"
              rel="noreferrer"
              aria-label="GitHub"
              className="inline-flex items-center gap-1 rounded-lg px-1.5 py-1 text-neutral-500 hover:text-neutral-200 hover:bg-neutral-800/60 transition-colors"
            >
              <Github className="h-4 w-4" />
              {stars !== null && (
                <span className="text-11 tabular-nums">{formatStars(stars)}</span>
              )}
            </a>
            {/* 主题三态循环：dark → light → auto(跟系统) → dark。图标画**当前态**
                （auto 恒 SunMoon 半日半月）——三态图标互不相同，每点一次必变；
                「按下去变成哪个」的画法在 auto+系统深色时会与钉死深色长得一样，
                点一下界面还不变，分不清自己处在哪个态。 */}
            <Tooltip
              label={
                themePref === 'dark'
                  ? t('app.themeDark')
                  : themePref === 'light'
                    ? t('app.themeLight')
                    : t('app.themeAuto')
              }
              side="top"
            >
              <button
                onClick={() =>
                  setThemePreference(
                    themePref === 'dark' ? 'light' : themePref === 'light' ? 'auto' : 'dark',
                  )
                }
                className="p-1.5 rounded-lg text-neutral-500 hover:text-neutral-200 hover:bg-neutral-800/60 transition-colors"
                aria-label={
                  themePref === 'dark'
                    ? t('app.themeDark')
                    : themePref === 'light'
                      ? t('app.themeLight')
                      : t('app.themeAuto')
                }
              >
                {themePref === 'dark' ? (
                  <Moon className="h-4 w-4" />
                ) : themePref === 'light' ? (
                  <Sun className="h-4 w-4" />
                ) : (
                  <SunMoon className="h-4 w-4" />
                )}
              </button>
            </Tooltip>
            <Tooltip label={t('app.settingsTooltip')} side="top">
              <button
                onClick={() => setSettingsOpen(true)}
                className="p-1.5 rounded-lg text-neutral-500 hover:text-neutral-200 hover:bg-neutral-800/60 transition-colors"
              >
                <Settings className="h-4 w-4" />
              </button>
            </Tooltip>
            <Tooltip label={t('auth.logout')} side="top">
              <button
                onClick={() => void logout()}
                className="p-1.5 rounded-lg text-neutral-500 hover:text-neutral-200 hover:bg-neutral-800/60 transition-colors"
              >
                <LogOut className="h-4 w-4" />
              </button>
            </Tooltip>
          </div>
          )}

          <div className="flex flex-1 overflow-hidden">
            {/* Level 1 — global config (pseudo-project) + projects。
                <lg 收进滑出抽屉（见底部 mobilePanel overlay）。rpgMode / 资源市场整页接管时隐藏。 */}
            {!rpgMode && !marketOpen && isDesktop && (
              <>
                <aside
                  style={{ width: leftW }}
                  className="shrink-0 border-r border-edge/[0.06] frosted overflow-y-auto"
                >
                  {projectListEl}
                </aside>
                <Resizer onResize={(d) => setLeftW((w) => Math.min(LEFT_MAX_W, Math.max(LEFT_MIN_W, w + d)))} title={t('app.resizeLeft')} />
              </>
            )}

            {/* Level 2 + 3 — categories + detail */}
            <main className="flex-1 flex flex-col overflow-hidden relative">
              {marketOpen ? (
                // 资源市场整页：主区 100% 交给 MarketModal（弹层壳改页面壳），返回走顶栏按钮/Ctrl+P。
                <MarketModal
                  onClose={() => navigate({ kind: 'global', category: mainCategory })}
                  projectId={anchorId}
                  projects={projects}
                  capabilities={installCaps}
                  onInstallSkill={(skill, scope, agent, target) => handleInstallSkill(skill, scope, agent, target)}
                  onInstallMcp={(name, config, scope, agent, target) => handleInstallMcp(name, config, scope, agent, target)}
                  onInstallFileAsset={(file, scope, target) => handleInstallFileAsset(file, scope, target)}
                  onInstallPlugin={(plugin, target) => handleInstallPlugin(plugin, target)}
                  onUninstallSkill={(name, scope, agent, target) => handleUninstallSkill(name, scope, agent, target)}
                  onUninstallMcp={(name, scope, agent, target) => handleUninstallMcp(name, scope, agent, target)}
                  onUninstallFileAsset={(file, scope, target) => handleUninstallFileAsset(file, scope, target)}
                  onUninstallPlugin={(plugin, target) => handleUninstallPluginMarket(plugin, target)}
                  onJumpToProject={(projectId) => {
                    // null = 全局伪项目；行点击即跳对应项目的资源管理卡（'files' = 资源管理）
                    if (projectId === null) navigate({ kind: 'global', category: 'files' });
                    else navigate({ kind: 'project', projectId, category: 'files', sessionId: null });
                  }}
                />
              ) : rpgMode ? (
                // RPG 游戏视图整屏接管（E4 验收③ + G2.5 全屏化）：顶栏/左栏/rpg
                // 头部行全部退场，主区 100% 给满屏世界；返回项目视图收进 HUD
                // 左上角徽章（RpgView 内部浮层，onBack 回 App 既有的选中项目出口）。
                <div className="flex min-h-0 flex-1 flex-col">
                  <Suspense fallback={<RpgChunkFallback />}>
                    <RpgView
                    sceneKey={(() => {
                      const r = parseRoute(path);
                      return r.kind === 'rpg' ? r.scene : 'home';
                    })()}
                    onOpenSession={openSessionInProject}
                    projects={projects}
                    onBack={() =>
                      selected
                        ? navigate({ kind: 'project', projectId: selected.id, category: 'tasks', sessionId: null })
                        : navigate({ kind: 'global', category: 'tasks' })
                    }
                    />
                  </Suspense>
                </div>
              ) : showMain ? (
                <>
                  <div className="relative px-4 py-2 border-b border-edge/[0.06] flex flex-wrap items-center gap-x-3 gap-y-1">
                    <div className="min-w-0 flex-1">
                      <h2 className="flex min-w-0 items-center gap-1.5 text-sm font-semibold">
                        <span className="min-w-0 truncate">
                          {globalMode ? t('app.globalTitle') : (selected?.name ?? '')}
                        </span>
                        {!globalMode && selected?.superagent && (
                          <Badge variant="superagent">superagent</Badge>
                        )}
                      </h2>
                      <p className="flex min-w-0 items-center gap-0.5 text-11 text-neutral-500">
                        <span className="min-w-0 truncate">
                          {globalMode ? t('app.globalSubtitle') : (selected?.path ?? '')}
                        </span>
                        {!globalMode && selected && <CopyPathButton path={selected.path} />}
                      </p>
                    </div>
                    {!globalMode && updates && (updates.available > 0 || updates.initVersionBehind) && (
                      // 窄屏外层 display:contents（无盒子，面板退回按表头定位于整行宽），
                      // 桌面才成为定位盒让面板挂在这枚标签上。
                      <span className="contents lg:relative lg:inline-block lg:shrink-0">
                        <Tooltip label={t('app.updateListTip')} side="top">
                          <button
                            onClick={() => setUpdatesOpen((v) => !v)}
                            aria-expanded={updatesOpen}
                            className={cn(
                            'shrink-0 inline-flex items-center gap-1 rounded-full border border-orange-500/40 bg-orange-900/40 text-orange-300 px-2.5 py-1 text-xs font-medium hover:bg-orange-900/60',
                            updatesOpen && 'ring-1 ring-orange-500/50',
                          )}
                        >
                          {updates.available > 0
                            ? updates.available === 1
                              ? t('app.updateCountOne')
                              : t('app.updateCount', { n: updates.available })
                            : t('app.updateInitLagOnly')}
                          <ChevronDown
                            className={cn('h-3 w-3 transition-transform', updatesOpen && 'rotate-180')}
                          />
                          </button>
                        </Tooltip>
                        {updatesOpen && (
                          <>
                            <div className="fixed inset-0 z-20" onClick={() => setUpdatesOpen(false)} />
                            <div className="absolute left-4 right-4 top-full z-30 mt-1 overflow-hidden rounded-xl border border-edge/[0.08] bg-neutral-900 shadow-mac lg:left-auto lg:right-0 lg:w-[320px]">
                              <p className="border-b border-edge/[0.06] px-3 py-2 text-11 text-neutral-500">
                                {t('app.updateListTitle', { n: updateRows.length })}
                              </p>
                              <ul className="max-h-[320px] overflow-y-auto py-1">
                                {updateRows.map((row) => (
                                  <li key={`${row.kind}:${row.name}`} className="flex items-baseline gap-2 px-3 py-1">
                                    <span className="shrink-0 rounded bg-neutral-800 px-1.5 py-0.5 text-10 text-neutral-400">
                                      {t(row.kind)}
                                    </span>
                                    <span className="min-w-0 flex-1 truncate text-xs text-neutral-200" title={row.name}>
                                      {row.name}
                                    </span>
                                    {row.scope && (
                                      <span className="shrink-0 text-10 text-neutral-500">
                                        {t(UPDATE_SCOPE_KEY[row.scope])}
                                      </span>
                                    )}
                                    {row.note && (
                                      <span className="shrink-0 text-10 text-neutral-500">{row.note}</span>
                                    )}
                                  </li>
                                ))}
                              </ul>
                            </div>
                          </>
                        )}
                      </span>
                    )}
                    {!globalMode && updates && updates.available > 0 && (
                      <Tooltip
                        label={`${t('app.syncAllTooltip', { n: updates.available })}\n\n${t('app.scopeCoverageTooltip')}`}
                        side="top"
                      >
                        <button
                          onClick={() =>
                            void fb.run(
                              'sync:all',
                              async () => {
                                const { updated } = await handleSyncAll();
                                if (updated > 0) show('success', t('toast.synced', { n: updated }));
                                else show('info', t('toast.nothingToSync'));
                              },
                              { fail: (e) => t('errors.syncFailed', { error: errorText(e) }) },
                            )
                          }
                          className="shrink-0 inline-flex items-center gap-1 rounded-full border border-blue-500/40 bg-blue-900/40 text-blue-300 px-2.5 py-1 text-xs font-medium hover:bg-blue-900/60"
                        >
                          <FeedbackIcon state={fb.stateOf('sync:all')} className="h-3 w-3" />
                          {t('app.syncAll')}
                        </button>
                      </Tooltip>
                    )}
                    {/* 会进 git 的 init 文件漂移了：第二更新入口（点击即重跑 init，
                        与「全部同步」并列、各管各的——同步不代写 init 生成物）。 */}
                    {!globalMode && updates?.needsInit && (
                      <Tooltip label={t('project.needsInitTip')} side="top">
                        <button
                          onClick={() => selected && void runInitWithFeedback(selected)}
                          className="shrink-0 inline-flex items-center gap-1 rounded-full border border-amber-500/40 bg-amber-900/40 text-amber-300 px-2.5 py-1 text-xs font-medium hover:bg-amber-900/60"
                        >
                          <FeedbackIcon
                            state={fb.stateOf(`init:${selected?.id}`)}
                            className="h-3 w-3"
                          />
                          {t('project.needsInit')}
                        </button>
                      </Tooltip>
                    )}
                    {/* init 版本落后于当前 weave（托管块等只在升级后变的内容，漂移检测
                        看不见版本差异）：同上，点击即重跑。 */}
                    {!globalMode && updates?.initVersionBehind && (
                      <Tooltip
                        label={`${t('project.initVersionLagDetail', {
                          from: updates.initVersion ?? '—',
                          to: updates.weaveVersion,
                        })}\n\n${t('project.runInit')}`}
                        side="top"
                      >
                        <button
                          onClick={() => selected && void runInitWithFeedback(selected)}
                          className="shrink-0 inline-flex items-center gap-1 rounded-full border border-amber-500/40 bg-amber-900/40 text-amber-300 px-2.5 py-1 text-xs font-medium hover:bg-amber-900/60"
                        >
                          <FeedbackIcon
                            state={fb.stateOf(`init:${selected?.id}`)}
                            className="h-3 w-3"
                          />
                          {t('project.initVersionLag')}
                        </button>
                      </Tooltip>
                    )}
                    {!globalMode && selected && (
                      <span
                        className="shrink-0 hidden lg:inline-flex rounded-full bg-neutral-800/60 text-neutral-500 px-2.5 py-1 text-11"
                        title={t('app.scopeCoverageTooltip')}
                      >
                        {t('app.scopeCoverageChip')}
                      </span>
                    )}
                  </div>

                  <CategoryBar
                    category={mainCategory}
                    onSelect={selectCategory}
                    data={categoryData}
                  />

                  {/* 任务视图自管两栏内部滚动（全高），其余分类沿用外层滚动 */}
                  <div
                    className={cn(
                      'flex-1 relative',
                      mainCategory === 'tasks' && !globalMode
                        ? 'overflow-hidden !p-0'
                        : 'overflow-y-auto p-3',
                    )}
                  >
                    {!shellReady ? (
                      // 首次访问：主区（分类栏 + 技能/资产列表）用骨架顶住
                      <SkeletonMain />
                    ) : (
                      <>
                        {/* 首启引导行：用户从没跑过 weave init（无 source='init' 的
                            普通项目）时置顶一行——三步卡退役（2026-12-07 用户裁决：
                            初始化职责已收进资源管理页的配置视图步骤条），这里只给
                            「去资源管理界面初始化」直达入口；完成 init 或点过关闭
                            （localStorage）即消失。 */}
                        {(() => {
                          const normal = projects.filter((p) => !p.hidden && !p.archivedAt);
                          const started = normal.some((p) => p.source === 'init');
                          if (started || onboardingOff) return null;
                          return (
                            <div className="pb-3">
                              <div className="mx-auto max-w-2xl flex items-center gap-2 rounded-xl border border-mac-accent/20 bg-neutral-900/40 px-3 py-2">
                                <Sparkles className="size-4 shrink-0 text-mac-accent" />
                                <span className="min-w-0 flex-1 truncate text-xs text-neutral-300">
                                  {t('onboard.goSetup')}
                                </span>
                                <button
                                  onClick={() => {
                                    setOnboardingOff(true);
                                    navigate({ kind: 'global', category: 'files' });
                                  }}
                                  className="shrink-0 rounded-md bg-mac-accent px-2.5 py-1 text-xs font-medium text-white hover:opacity-90"
                                >
                                  {t('onboard.goSetupCta')}
                                </button>
                                <Tooltip label={t('onboard.dismiss')}>
                                  <button
                                    onClick={() => setOnboardingOff(true)}
                                    className="rounded-md p-1 text-neutral-500 transition-colors hover:bg-edge/[0.06] hover:text-neutral-200"
                                  >
                                    <X className="size-3.5" />
                                  </button>
                                </Tooltip>
                              </div>
                            </div>
                          );
                        })()}
                        {/* 首页仪表盘：只在全局总览的默认（任务）页摆，切到别的分类不跟 */}
                        {globalMode && mainCategory === 'tasks' && (
                          <DashboardOverview sessions={allSessions} statuses={sessionStatuses} />
                        )}
                        <CategoryDetail
                        projectId={anchorId}
                        mode={mode}
                        category={mainCategory}
                        resourceView={resourceView}
                        onResourceViewChange={setResourceView}
                        statuslineNonce={statuslineNonce}
                        assets={assets}
                        globalAssets={globalAssets}
                        homeDir={homeDir}
                        mcpRows={mcpRows}
                        updates={updates}
                        globalSkillGroups={globalSkillGroups}
                        pluginRows={pluginRows}
                        statuslineSource={statuslineSource}
                        installCaps={installCaps}
                        onUninstallSkill={handleUninstallSkill}
                        onUninstallMcp={handleUninstallMcp}
                        onCycleMcpEnable={handleCycleMcpEnable}
                        onCyclePluginState={handleCyclePluginState}
                        onUninstallPlugin={handleUninstallPlugin}
                        onOpenFile={(relPath) => {
                          setSelectedFile(relPath);
                          setDrawerSkill(null);
                        }}
                        onOpenSkillDetail={(name, sc, source, pluginKey, agent) => {
                          setSelectedFile(null);
                          setDrawerSkill({ name, scope: sc, source, pluginKey, agent });
                        }}
                        projects={projects}
                        onOpenSession={openSessionInProject}
                        onSelectSession={selectTaskSession}
                        onOpenLaunchPreview={(instanceId, label, transport, source) =>
                          setScreenTarget({ instanceId, label, transport, source })
                        }
                        onOpenLocalPreview={(projectId, label) => setPreviewPickerFor({ projectId, label })}
                        onOpenPreviewTarget={(pick) =>
                          setScreenTarget({
                            instanceId: pick.target,
                            target: pick.target,
                            projectId: pick.projectId,
                            label: pick.label,
                            source: pick.source,
                            transport: pick.source === 'browser' ? undefined : 'jpeg',
                          })
                        }
                        initialSessionId={initialSessionId ?? undefined}
                        screen={
                          screenInline
                            ? {
                                target: screenTarget!,
                                onClose: () => setScreenTarget(null),
                                onToggleFull: () => setScreenFull(true),
                              }
                            : null
                        }
                      />
                      </>
                    )}
                  </div>
                </>
              ) : shellReady ? (
                // 真·没有项目（列表已回、确实为空）才落这句；首拉未回时用骨架顶着，
                // 免得启动页刚退就闪一下「请选择一个项目」。
                <div className="flex-1 flex items-center justify-center text-neutral-500 text-sm">
                  {t('app.selectProject')}
                </div>
              ) : (
                <SkeletonMain />
              )}

              {/* File preview drawer — same right-side slot as the skill drawer */}
              {selectedFile && activeProject && (
                <FileViewer
                  projectId={activeProject.id}
                  relPath={selectedFile}
                  global={globalMode}
                  agent={selectedAsset?.agent}
                  onClose={() => setSelectedFile(null)}
                />
              )}

              {/* Skill detail drawer overlays the main column */}
              {drawerSkill && (
                <SkillDetailDrawer
                  key={`${drawerSkill.scope}-${drawerSkill.name}`}
                  projectId={activeProject?.id ?? 0}
                  name={drawerSkill.name}
                  scope={drawerSkill.scope}
                  source={drawerSkill.source}
                  pluginKey={drawerSkill.pluginKey}
                  agent={drawerSkill.agent}
                  files={drawerFiles}
                  readOnly={!globalMode && drawerSkill.scope === 'user'}
                  outdated={drawerUpdate?.outdated ?? false}
                  custom={drawerUpdate?.custom ?? false}
                  onUninstall={() => {
                    uninstallSkillSafely(drawerSkill.name, drawerSkill.scope, drawerSkill.agent);
                    setDrawerSkill(null);
                  }}
                  onClose={() => setDrawerSkill(null)}
                  home={homeDir}
                />
              )}
            </main>
          </div>
        </div>
      </div>

      {/* <lg：左栏滑出抽屉——与桌面栏复用同一 JSX 常量（isDesktop 互斥，不双挂载） */}
      {!isDesktop && mobilePanel !== null && (
        <div className="fixed inset-0 z-40">
          <button
            aria-label={t('app.mobileDrawerClose')}
            onClick={() => setMobilePanel(null)}
            className="absolute inset-0 bg-black/60 drawer-fade"
          />
          <aside className="absolute top-0 bottom-0 left-0 w-[min(88vw,360px)] bg-neutral-900 border-r border-edge/[0.08] shadow-mac flex flex-col drawer-left">
            <div className="h-11 shrink-0 flex items-center gap-2 px-4 border-b border-edge/[0.06] frosted">
              <span className="text-sm font-semibold tracking-tight text-neutral-200">
                {t('app.mobileProjects')}
              </span>
              <Tooltip label={t('app.mobileDrawerClose')} className="ml-auto" side="top">
                <button
                  onClick={() => setMobilePanel(null)}
                  className="rounded-lg p-1.5 text-neutral-500 hover:text-neutral-200 hover:bg-neutral-800/60 transition-colors"
                >
                  <X className="h-4 w-4" />
                </button>
              </Tooltip>
            </div>
            <div className="flex-1 overflow-y-auto">{projectListEl}</div>
          </aside>
        </div>
      )}

      <SettingsModal open={settingsOpen} onClose={() => setSettingsOpen(false)} />
      <CommandPalette
        open={paletteOpen}
        onClose={() => setPaletteOpen(false)}
        onOpenFile={({ projectId, path }) => setFileBrowser({ projectId, path })}
      />
      {/* 项目文件浏览器（只读）：定位信息随打开时的项目名现查（projects 已在手） */}
      {fileBrowser && (
        <FileBrowserModal
          projectId={fileBrowser.projectId}
          projectName={projects.find((p) => p.id === fileBrowser.projectId)?.name ?? ''}
          path={fileBrowser.path}
          onClose={() => setFileBrowser(null)}
        />
      )}
      {/* 全项目文件浏览器：FileBrowserModal 的全项目模式——中栏第一屏列项目
          （顺序与左栏一致），点项目就地切进；归档的不列（浏览的是工作区文件）。
          初始聚焦 = 打开时所在的项目页面（从哪进聚焦谁），全局视图无选中才回落
          第一个活跃项目。 */}
      {browserPickerOpen && (
        <FileBrowserModal
          projectId={selected?.id ?? projects.find((p) => !p.archivedAt)?.id ?? 0}
          projectName={selected?.name ?? projects.find((p) => !p.archivedAt)?.name ?? ''}
          projects={projects.filter((p) => !p.archivedAt)}
          onClose={() => setBrowserPickerOpen(false)}
        />
      )}
      {/* 项目级 Web 终端（Web 预设的「在终端中打开」）与启动条目的终端：全屏弹层 =
          overlay pane 面（主窗内可分屏），里面只有终端。这一层只隐藏、不结束进程，
          按钮一律「—」：pane 头「—」把这块终端移出这一层（进程照跑，再看它走启动
          菜单 / 终端卡片列表），弹层右上角「—」收起整个弹层（在跑的 pane 账保留，
          再点终端按钮即恢复）。实例一退出 pane 即移除（「查看退出现场」打开的除外
          ——那些已退出，pane 头是 X，弹层收起时清掉）。真正停掉进程在启动菜单的
          「停止」/ 终端卡片列表的 X。 */}
      <TerminalPanesOverlay
        open={overlayOpen}
        onClose={() => {
          closeExitedPanes('overlay');
          setOverlayOpen(false);
        }}
      />
      {!screenInline && (
        <ScreenPane
          target={screenTarget}
          onClose={() => setScreenTarget(null)}
          onToggleFull={screenInlineEligible ? () => setScreenFull(false) : undefined}
        />
      )}
      <LocalPreviewPicker
        open={previewPickerFor !== null}
        projectId={previewPickerFor?.projectId ?? 0}
        projectLabel={previewPickerFor?.label ?? ''}
        onPick={(pick) => {
          const projectId = previewPickerFor?.projectId;
          setPreviewPickerFor(null);
          if (!projectId) return;
          setScreenTarget({
            instanceId: pick.target,
            target: pick.target,
            projectId,
            label: pick.label,
            source: pick.source,
            transport: pick.source === 'browser' ? undefined : 'jpeg',
          });
        }}
        onClose={() => setPreviewPickerFor(null)}
      />
      <RemotePreviewPicker
        open={remotePreviewOpen}
        onPick={(pick) => {
          setRemotePreviewOpen(false);
          setScreenTarget({
            instanceId: pick.instanceId,
            label: pick.label,
            transport: pick.transport,
            source: pick.source,
            peerId: pick.peerId,
          });
        }}
        onClose={() => setRemotePreviewOpen(false)}
      />
      {/* 右下角 AI 助手（配置齐才显示按钮；系统上下文由服务端注入） */}
      <AiAssistant />
      {/* 全屏弹幕层（B 站式氛围件）：分享弹幕全网可见，随机轨道横飞不挡操作 */}
      <DanmakuOverlay />

      {/* 添加项目：目录选择器 → harness 勾选 → 静默跑 `weave init`（子进程，与
          「立即同步」同一链路；不再开终端敲命令）。已注册项目跳过勾选直接重跑
          init（重跑是覆盖式刷新）。多选时只对最后落点起跑。 */}
      <DirectoryPickerModal
        open={addProjectPickerOpen}
        existingPaths={projects.map((p) => p.path)}
        onClose={() => setAddProjectPickerOpen(false)}
        onConfirm={(paths) => {
          setAddProjectPickerOpen(false);
          const dir = paths[paths.length - 1];
          if (!dir) return;
          void (async () => {
            const known = projects.find((p) => p.path === dir);
            if (known) {
              void runInitFor(known);
              return;
            }
            // 未注册：先注册占位再勾 harness（注册只建行 + 落 token，init
            // 成功会把 source 落成 'init'）。
            const row = (await api.registerProject(dir).catch(() => null))?.project;
            refreshProjects();
            if (!row) {
              show('error', t('onboard.registerFailed', { error: dir }));
              return;
            }
            navigate({ kind: 'project', projectId: row.id, category: 'tasks', sessionId: null });
            setInitHarnessFor(row);
          })();
        }}
      />
      {initHarnessFor && (
        <InitHarnessDialog
          projectName={initHarnessFor.name}
          existing={integratedIdsOf(initHarnessFor)}
          initial={pendingHarnessesOf(HARNESS_ORDER, integratedIdsOf(initHarnessFor))}
          onClose={() => setInitHarnessFor(null)}
          onConfirm={(harnesses) => {
            // 服务端 body.harnesses 是整份替换清单（executor 重写 config.yaml）——
            // 补装须传「已接入 ∪ 新增」并集，只传新项会把已接入的从落档挤掉。
            const merged = [...new Set([...integratedIdsOf(initHarnessFor), ...harnesses])];
            void runInitFor(initHarnessFor, merged);
          }}
        />
      )}

      {/* 迁移目录：目标目录选择器（单选 = paths[0]）→ 起约；遮罩由 MoveOverlay 接管 */}
      <DirectoryPickerModal
        open={movePickerFor !== null}
        existingPaths={projects.map((p) => p.path)}
        onClose={() => setMovePickerFor(null)}
        onConfirm={(paths) => {
          const p = movePickerFor;
          setMovePickerFor(null);
          const dir = paths[0];
          if (!p || !dir) return;
          void api
            .moveProject(p.id, dir)
            .then(() => show('success', t('project.moveStarted', { name: p.name })))
            .catch((e) => show('error', t('project.moveFailed', { error: errorText(e) })));
        }}
      />

      {/* 迁移进度遮罩（App 层常挂，轮询自动显隐；可退出三层在其内部） */}
      <MoveOverlay onSettled={handleMoveSettled} />

      {/* 迁移完成后的旧目录清理确认（用户裁决：二次确认，不删就关掉） */}
      <ConfirmDialog
        open={moveSettledOldDir !== null}
        title={t('project.moveOldDirTitle')}
        message={
          moveSettledOldDir
            ? t('project.moveOldDirConfirm', {
                name: moveSettledOldDir.name,
                path: moveSettledOldDir.path,
              })
            : ''
        }
        confirmLabel={t('project.moveOldDirDelete')}
        onConfirm={() => {
          const old = moveSettledOldDir;
          setMoveSettledOldDir(null);
          if (!old) return;
          void api
            .discardOldProjectDir(old.path)
            .then(() => show('success', t('project.moveOldDirDeleted', { path: old.path })))
            .catch((e) => show('error', t('project.moveOldDirFailed', { error: errorText(e) })));
        }}
        onClose={() => setMoveSettledOldDir(null)}
      />
    </>
  );
}

function TrafficLight() {
  return (
    <div className="hidden sm:flex gap-1.5 shrink-0">
      <span className="h-3 w-3 rounded-full bg-mac-red" />
      <span className="h-3 w-3 rounded-full bg-mac-yellow" />
      <span className="h-3 w-3 rounded-full bg-mac-green" />
    </div>
  );
}
