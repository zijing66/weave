import { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useQuery } from '@tanstack/react-query';
import {
  DndContext,
  PointerSensor,
  TouchSensor,
  useSensor,
  useSensors,
  type DragEndEvent,
} from '@dnd-kit/core';
import {
  SortableContext,
  arrayMove,
  useSortable,
  verticalListSortingStrategy,
} from '@dnd-kit/sortable';
import { api, type HarnessCheck, type ProjectRow, type TerminalTarget, type AgentInstanceRow, type RpgExpeditionView, type RpgRoleView, type NotifyChannelRow, type NotifyTargets } from '@/lib/api';
import { AgentBadge } from '@/components/AgentBadge';
import { Badge } from '@/components/ui/badge';
import { useMediaQuery } from '@/lib/use-media-query';
import { menuPos } from '@/lib/font-scale';
import { useBackPop } from '@/lib/back-pop';
import { cn } from '@/lib/utils';
import { useT } from '@/i18n/I18nProvider';
import type { MessageKey } from '@/i18n/dict';
import { HarnessIcon } from '@/components/tasks/HarnessIcon';
import { useSessionStatus } from '@/components/tasks/session-status-store';
import { useMetrics } from '@/hooks/use-metrics';
import { FeedbackIcon } from '@/components/FeedbackIcon';
import { NotifyChannelSelect } from '@/components/tasks/notify-channel-select';
import { ConfirmDialog } from '@/components/ConfirmDialog';
import { Tooltip } from '@/components/ui/tooltip';
import { AnchorPopover } from '@/components/ui/anchor-popover';
import { StorageSettingsModal } from '@/components/StorageSettingsModal';
import { LaunchMenu, type LaunchMenuState, type OpenLaunchTerminal } from '@/components/LaunchMenu';
import { openPreviewWall } from '@/components/preview-wall-store';
import { usePreviewTargets } from '@/lib/preview-targets-store';
import { PopupWindowsPanel } from '@/components/popup/compose/PopupWindowsPanel';
import { useLaunchState } from '@/hooks/use-launch-state';
import { useToast } from '@/components/Toast';
import { CopyPathButton } from '@/components/ui/copy-button';
import { errorText, type ActionState } from '@/lib/action-feedback';
import type { ProjectUpdateSummary } from '@/lib/api';
import type { HarnessSessionCounts } from '@/components/tasks/session-status';
import {
  Archive,
  ArchiveRestore,
  ArrowUpRight,
  Bell,
  Check,
  Eye,
  EyeOff,
  Rocket,
  Cpu,
  HardDrive,
  MemoryStick,
  FolderOpen,
  FolderInput,
  Globe,
  GripVertical,
  Loader2,
  Monitor,
  Plus,
  Power,
  RefreshCw,
  Share2,
  Sparkles,
  Wrench,
  Settings,
  Terminal,
  Trash2,
  TriangleAlert,
  Users,
  X,
  Bot,
} from 'lucide-react';

/** 列表卡片（项目卡 / 全局管理卡共用）：选中与悬停边框同一套表面。 */
function cardSurfaceClass(active: boolean): string {
  return cn(
    'rounded-xl border transition-colors duration-200',
    active
      ? 'border-edge/[0.14] bg-neutral-800/60'
      : 'border-edge/[0.06] bg-neutral-900/50 hover:border-edge/[0.10]',
  );
}

interface ProjectListProps {
  projects: ProjectRow[];
  selectedId?: number;
  /** Whether the global-config pseudo-project is currently active. */
  globalActive: boolean;
  onSelect: (p: ProjectRow) => void;
  onSelectGlobal: () => void;
  /** Context-menu action: open the project folder in the OS file manager. */
  onOpenExplorer: (p: ProjectRow) => void;
  /** Context-menu action: open a terminal at the project folder. */
  onOpenTerminal: (p: ProjectRow) => void;
  /** Row hover → lazily fetch + cache that project's pending-update count. */
  onHoverProject?: (projectId: number) => void;
  /** Row quick action: full update summary (undefined until hover-loaded) —
   *  badge + rich tooltip on the sync button all read from this one source. */
  updateSummaryOf?: (projectId: number) => ProjectUpdateSummary | undefined;
  /** Row quick action: run one sync for the row's project. */
  onSyncNow?: (p: ProjectRow) => void;
  /** 行内按钮反馈态（loading → ✅ → 2s 复原），由 App 的 useActionFeedback 供。 */
  syncStateOf?: (projectId: number) => ActionState;
  /** 开目录/终端按钮的反馈态（同源 useActionFeedback，键与回调成对）。 */
  openExplorerStateOf?: (projectId: number) => ActionState;
  openTerminalStateOf?: (projectId: number) => ActionState;
  /** 关掉该项目的已开终端：只关清单里的 pane（终端弹层里勾选 / 单卡关闭的结果）。 */
  onCloseTerminal?: (p: ProjectRow, paneIds: string[]) => void;
  /** 打开 Runtime Host 托管的 Web Terminal 实例。 */
  onOpenWebTerminal?: (project: ProjectRow, instance: AgentInstanceRow) => void;
  /** Row badges: 该项目各 harness 的「运行中/就绪」会话计数（全局状态总线供给）。 */
  sessionStatsOf?: (projectId: number) => HarnessSessionCounts[] | undefined;
  /** 该项目的只读分享数 / 观看数（全局状态总线派生，会话行字段求和）：有则亮徽标。 */
  shareStatsOf?: (projectId: number) => { shares: number; viewers: number } | undefined;
  /** 该项目下待答的阻塞问题数：有则卡片边框换成与会话行问答图标同一档 amber。 */
  pendingQuestionsOf?: (projectId: number) => number;
  /** 该项目下会话的消息信号（会话行消息图标同款三态汇总）：失败红 > 在途 amber
   *  > 草稿 blue，一次只亮一档；null = 无信号不占位。 */
  messageSignalOf?: (projectId: number) => { kind: 'failed' | 'inflight' | 'draft'; n: number } | null;
  /** 该项目下有「有更新」的会话（服务端已读位置早于最新助手回复）：卡片青色呼吸边框。 */
  hasUpdateOf?: (projectId: number) => boolean;
  /** Row 快速操作：该项目已打开的终端数（可见屏幕，后端自定单位；0 = 无角标）。 */
  terminalsOf?: (projectId: number) => number;
  /** 该项目处于系统级隐藏态的终端窗数（角标的隐藏小标；0/探不到不摆）。 */
  terminalsHiddenOf?: (projectId: number) => number;
  /** 该项目运行中的 launch 实例数（火箭按钮角标；0 = 不摆）。 */
  launchLiveOf?: (projectId: number) => number;
  /** 拖拽落定后的目标顺序（id 全量列表）——持久化与失败回滚都归 App。 */
  onReorder?: (ids: number[]) => void;
  /** 归档项目（仅基础信息；非空时「项目」标题旁出现查看入口）。 */
  archivedProjects?: ProjectRow[];
  /** 右键菜单「归档项目」：确认在组件内，动作（API + 刷新）归 App。 */
  onArchive?: (p: ProjectRow) => void;
  /** 归档在途反馈态（同源 useActionFeedback，键 `archive:<id>`）：卡片禁用 loading。 */
  archiveStateOf?: (projectId: number) => ActionState;
  /** 右键菜单「迁移目录」：确认在组件内（复制语义 + 旧目录保留说明），动作归 App。 */
  onMigrate?: (p: ProjectRow) => void;
  /** 右键菜单「初始化 harness」：补装未接入的 harness（勾选弹窗即确认面，动作归 App）。 */
  onInitHarness?: (p: ProjectRow) => void;
  /** 启动条目实例进终端（App 的 openOverlayPane 链——launch 实例无 sessionId 走 overlay 面）。 */
  onOpenLaunchTerminal?: OpenLaunchTerminal;
  /** 启动条目实例开实时预览（App 的 preview pane 链）。 */
  onOpenLaunchPreview?: (
    instanceId: string,
    label: string,
    transport?: 'webrtc' | 'jpeg',
    source?: 'browser' | 'desktop',
  ) => void;
  /** 打开远程预览选择器（App 层）。 */
  onOpenRemotePreview?: () => void;
  /** 归档面「恢复」按钮动作。 */
  onRestore?: (p: ProjectRow) => void;
  /** 归档面「永久删除」按钮动作（确认在组件内，动作归 App）。 */
  onDelete?: (p: ProjectRow) => void;
  /** 归档面批量删除（勾选多张卡后确认）：逐条删除归 App。 */
  onDeleteMany?: (ps: ProjectRow[]) => void;
  /** 恢复按钮三态（键 = 项目 id）。 */
  restoreStateOf?: (projectId: number) => ActionState;
  /** 超级代理仓出厂内容没更新成功：true 时项目卡出「更新出厂内容」胶囊（手动重试）。 */
  factoryOutdated?: boolean;
  /** 手动更新出厂内容（force 重物化 + 补 git 提交）。 */
  onRefreshFactory?: (p: ProjectRow) => void;
  /** 更新出厂内容按钮三态（键 = 项目 id）。 */
  factoryStateOf?: (projectId: number) => ActionState;
  /** 「项目」标题旁的添加按钮：弹目录选择器注册新项目（App 执行）。 */
  onAddProject?: () => void;
  /** 打开功能设置弹窗（全局管理卡配置入口）。 */
  onOpenFeatureSettings?: () => void;
}

/** One open context-menu instance: screen position + target project. */
interface ProjectMenu {
  x: number;
  y: number;
  project: ProjectRow;
}

/** 触屏长按开菜单的门槛（位移超过它算滑动，不算长按）。 */
const LONG_PRESS_MS = 450;
const LONG_PRESS_SLOP = 8;

/**
 * 侧栏可见项目（隐藏过滤的唯一判据，纯函数供单测）：内建仓库（RPG 角色仓/
 * 协调者仓，`hidden:true`）不进列表——过滤在渲染层，缓存仍全量（use-projects 注）。
 */
export function visibleProjectsOf(projects: readonly ProjectRow[]): ProjectRow[] {
  return projects.filter((p) => !p.hidden);
}

/* ---- G6 角色可见桥（RPG 稿 §八）派生纯函数：项目行徽章 + 关联角色折叠区 ----
 * 事实基线：出征会话经 projectOfCwd 归一落「目标项目」名下（expeditions.project_id
 * 就是目标项目）；驻家修炼会话在隐藏仓刻意不进列表。此处只做渲染层聚合（零新表），
 * 派生不出的态（修炼中）如实不摆，不猜。 */

/** 项目行出征徽章数 = active 出征指向该项目的会话数（>0 才摆）。 */
export function expeditionBadgeCountOf(
  expeditions: readonly { projectId: number; status: string }[],
  projectId: number,
): number {
  return expeditions.filter((e) => e.projectId === projectId && e.status === 'active').length;
}

/** 关联角色折叠区行：该 house 的 kind:'role' 成员 + 出征态（active 出征 = 出征·目标）。 */
export interface RoleBridgeRow {
  roleId: number;
  name: string;
  /** active 出征的目标项目名（常态至多一支；无 active = null 待命）。 */
  expedition: { target: string } | null;
}

/** 项目行点开的折叠区行（null = 该项目没建房，不摆折叠入口）。 */
export function houseRoleBridgeRowsOf(input: {
  houses: readonly { coreProjectId: number; members: readonly { kind: string; roleId: number | null }[] }[];
  roles: ReadonlyMap<number, { id: number; name: string }>;
  expeditions: readonly { roleId: number; projectId: number; status: string }[];
  projectNames: ReadonlyMap<number, string>;
}, projectId: number): RoleBridgeRow[] | null {
  const house = input.houses.find((h) => h.coreProjectId === projectId);
  if (!house) return null;
  const out: RoleBridgeRow[] = [];
  for (const m of house.members) {
    if (m.kind !== 'role') continue;
    const role = m.roleId != null ? input.roles.get(m.roleId) : undefined;
    if (!role) continue;
    const target = input.expeditions.find(
      (e) => e.roleId === role.id && e.status === 'active' && input.projectNames.has(e.projectId),
    );
    out.push({
      roleId: role.id,
      name: role.name,
      expedition: target ? { target: input.projectNames.get(target.projectId)! } : null,
    });
  }
  return out;
}

/** G6 角色版双路提醒（第二路 = 折叠区角标）：挂在角色头上的待裁态——
 *  goal 停摆（paused/budget_out = 预算续期/降级等上帝）或信箱 pending 且其
 *  input 指到该角色的 goal。返回 true 才摆角标（amber）。 */
export function roleAttentionOf(
  roleId: number,
  input: {
    goals: readonly { id: number; roleId: number; status: string }[];
    pendingDecisions: readonly { action: string; input: string | null }[];
  },
): boolean {
  if (input.goals.some((g) => g.roleId === roleId && (g.status === 'paused' || g.status === 'budget_out'))) {
    return true;
  }
  return input.pendingDecisions.some((d) => {
    if (d.action !== 'budget-renew' && d.action !== 'downgrade' && d.action !== 'goal-change') return false;
    try {
      const parsed = d.input ? (JSON.parse(d.input) as { goalId?: unknown }) : null;
      return parsed != null && parsed.goalId != null && goalHasRole(Number(parsed.goalId), roleId, input.goals);
    } catch {
      return false;
    }
  });
}

function goalHasRole(goalId: number, roleId: number, goals: readonly { id: number; roleId: number }[]): boolean {
  return goals.some((g) => g.id === goalId && g.roleId === roleId);
}

export function ProjectList({
  projects,
  selectedId,
  globalActive,
  onSelect,
  onSelectGlobal,
  onOpenExplorer,
  onOpenTerminal,
  onOpenWebTerminal,
  onHoverProject,
  updateSummaryOf,
  onSyncNow,
  syncStateOf,
  openExplorerStateOf,
  openTerminalStateOf,
  onCloseTerminal,
  sessionStatsOf,
  shareStatsOf,
  pendingQuestionsOf,
  messageSignalOf,
  hasUpdateOf,
  terminalsOf,
  terminalsHiddenOf,
  launchLiveOf,
  onReorder,
  archivedProjects = [],
  onArchive,
  archiveStateOf,
  onMigrate,
  onInitHarness,
  onOpenLaunchTerminal,
  onOpenLaunchPreview,
  onOpenRemotePreview,
  onRestore,
  onDelete,
  onDeleteMany,
  restoreStateOf,
  factoryOutdated,
  onRefreshFactory,
  factoryStateOf,
  onAddProject,
  onOpenFeatureSettings,
}: ProjectListProps) {
  const t = useT();
  const { show } = useToast();
  const { targets: previewTargets } = usePreviewTargets();
  const previewCount = previewTargets?.length ?? 0;
  const visibleProjects = visibleProjectsOf(projects);
  // 传感器按指针能力分流（同 App）：鼠标 5px 位移激活；触屏 200ms 长按激活
  // （容差 8px——长按期间手指微动不误触、不吞列表滚动）。
  const finePointer = useMediaQuery('(pointer: fine)');
  const mouseSensor = useSensor(PointerSensor, { activationConstraint: { distance: 5 } });
  const touchSensor = useSensor(TouchSensor, { activationConstraint: { delay: 200, tolerance: 8 } });
  const sortSensors = useSensors(finePointer ? mouseSensor : touchSensor);
  // 归档弹窗开合：本地 UI 态；入口按钮只在有归档项目时出现
  const [archivedOpen, setArchivedOpen] = useState(false);
  // 待确认归档的项目：右键菜单设入，应用内 ConfirmDialog 确认后交 App 执行
  const [confirmTarget, setConfirmTarget] = useState<ProjectRow | null>(null);
  // 待确认迁移目录的项目（同上形）；确认后由 App 弹目录选择器
  const [migrateTarget, setMigrateTarget] = useState<ProjectRow | null>(null);
  // 待确认永久删除的归档项目（删除确认弹窗复用同一 ConfirmDialog 形）
  const [deleteTarget, setDeleteTarget] = useState<ProjectRow | null>(null);
  // 批量删除确认弹窗开合
  const [batchDeleteOpen, setBatchDeleteOpen] = useState(false);
  // 归档弹窗勾选集（批量删除）：卡片点击切换勾选；勾选态下点恢复/单删不动勾选
  const [checkedIds, setCheckedIds] = useState<Set<number>>(new Set());
  const toggleChecked = (id: number): void =>
    setCheckedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  const allChecked = archivedProjects.length > 0 && archivedProjects.every((p) => checkedIds.has(p.id));
  // 存储路径设置弹窗（项目卡设置按钮）：图片/文件落盘目录
  const [storageTarget, setStorageTarget] = useState<ProjectRow | null>(null);
  const [notifyDialogFor, setNotifyDialogFor] = useState<ProjectRow | null>(null);
  // 启动进程弹层（2026-12-10 计划）：数据面 = useLaunchState（optimistic 账 +
  // sessions 失效帧），动作面板 = LaunchMenu（portal popover）。
  const [launchMenu, setLaunchMenu] = useState<LaunchMenuState | null>(null);
  const launchState = useLaunchState(launchMenu?.project.id ?? null);
  const openLaunchMenu = (p: ProjectRow, anchor: HTMLElement): void => {
    if (launchMenu?.project.id === p.id) {
      setLaunchMenu(null);
      return;
    }
    setLaunchMenu({ project: p, anchor });
  };
  // 恢复最后一个归档项目后列表空 → 自动收弹窗（不留死态）；弹窗开合顺手清勾选
  useEffect(() => {
    if (archivedOpen && archivedProjects.length === 0) setArchivedOpen(false);
  }, [archivedOpen, archivedProjects.length]);
  useEffect(() => {
    if (!archivedOpen) setCheckedIds(new Set());
  }, [archivedOpen]);

  // G6 角色可见桥：三份 RPG 端点数据（RPG 未启用 → 503 → 徽章与折叠区如实缺席，
  // retry:false 不空转）。折叠区 = house 成员的出征态；徽章 = active 出征数。
  const rpgHouses = useQuery({
    queryKey: ['rpg-houses'],
    queryFn: () => api.listHouses(),
    staleTime: 60_000,
    retry: false,
  });
  const rpgRoles = useQuery({
    queryKey: ['rpg-roles'],
    queryFn: () => api.listRoles(),
    staleTime: 60_000,
    retry: false,
  });
  const rpgExpeditions = useQuery({
    queryKey: ['rpg-expeditions-bridge'],
    queryFn: () => api.listExpeditions(),
    staleTime: 30_000,
    retry: false,
  });
  // G6 角色版双路提醒第二路：goal（交叉表态——budget_out/paused 的待裁角色）
  // 与信箱 pending（goal 三岔口上报：预算续期/降级呈批）——落在角色头上的
  // 事件在折叠区角标显形；游戏视图信箱是第一路（同一份 routing 账）。
  const rpgGoals = useQuery({
    queryKey: ['rpg-goals'],
    queryFn: () => api.listGoals(),
    staleTime: 30_000,
    retry: false,
  });
  const rpgRouting = useQuery({
    queryKey: ['rpg-routing'],
    queryFn: () => api.listRoutingDecisions({ limit: 30 }),
    staleTime: 15_000,
    retry: false,
  });
  const bridgeRoles = useMemo(() => {
    const map = new Map<number, RpgRoleView>();
    for (const r of rpgRoles.data?.roles ?? []) map.set(r.id, r);
    return map;
  }, [rpgRoles.data]);
  const bridgeExpeditions: RpgExpeditionView[] = rpgExpeditions.data?.expeditions ?? [];
  const bridgeProjectNames = useMemo(() => {
    const map = new Map<number, string>();
    for (const p of projects) map.set(p.id, p.name);
    return map;
  }, [projects]);
  const [bridgeOpenId, setBridgeOpenId] = useState<number | null>(null);

  // 项目行的终端弹层：点终端按钮不再直接开窗，而是先摆出本项目已开的终端卡片
  // （点卡片 = 勾选，右上角图标切到前台 / 关掉这一张），末尾常驻一张「+」开新
  // 终端——没有终端时只剩那张「+」。卡片数据每次现拉（实时枚举，缓存会把刚关掉
  // 的终端列出来）。
  const { terminalVisibility } = useSessionStatus();
  const [termMenu, setTermMenu] = useState<{
    project: ProjectRow;
    anchor: HTMLElement;
    /** null = 还在拉；[] = 拉回来了，一个终端都没有 */
    targets: TerminalTarget[] | null;
    instances: AgentInstanceRow[];
    /** 勾选的卡片 id（只收可关的那些）——顶部批量关闭按钮按它算。 */
    selected: string[];
    /** 各目标所在 OS 窗口的可见性（targetId → visible/hidden/null；null = 探不到不摆态）。 */
    visibility: Record<string, 'visible' | 'hidden' | null>;
    /** 正在切可见性的目标（loading 态；防重复点——Win32 那枪要一两秒）。 */
    visBusy: string | null;
    /** 正在关的目标（关闭请求在途：卡片还在、Power 钮转圈——窗口真没了卡片才摘）。 */
    closeBusy: string[];
  } | null>(null);

  const openTermMenu = (p: ProjectRow, anchor: HTMLElement): void => {
    if (termMenu?.project.id === p.id) {
      setTermMenu(null);
      return;
    }
    setTermMenu({
      project: p,
      anchor,
      targets: null,
      instances: [],
      selected: [],
      visibility: {},
      visBusy: null,
      closeBusy: [],
    });
    Promise.all([api.listProjectTerminals(p.id), api.listAgentInstances(p.id)])
      .then(([targets, rows]) => {
        const instances = rows.filter((r) => r.status === 'running' || r.status === 'starting');
        setTermMenu((cur) => (cur && cur.project.id === p.id ? { ...cur, targets, instances } : cur));
        // 逐目标查窗口可见性（火力全开也只是一枪 powershell/目标；失败项留 null 不摆态）。
        for (const target of targets) {
          api
            .getProjectTerminalVisibility(p.id, target.id)
            .then((r) =>
              setTermMenu((cur) =>
                cur && cur.project.id === p.id
                  ? { ...cur, visibility: { ...cur.visibility, [target.id]: r.visibility } }
                  : cur,
              ),
            )
            .catch(() => {});
        }
      })
      .catch((e: unknown) => {
        setTermMenu(null);
        show('error', t('errors.listTerminalsFailed', { error: errorText(e) }));
      });
  };

  /** 卡片上的「隐藏/显示」系统级窗口切换；回实况就地摆态，失败如实报因。
   *  切换期间该卡按钮转圈（visBusy）：Win32 那枪 powershell 要一两秒，不挡重复点。 */
  const toggleTerminalVisibility = (project: ProjectRow, targetId: string): void => {
    if (termMenu?.visBusy === targetId) return;
    const cur = termMenu?.visibility[targetId];
    const next = cur === 'hidden' ? 'show' : 'hide';
    setTermMenu((c) => (c ? { ...c, visBusy: targetId } : c));
    api
      .setProjectTerminalVisibility(project.id, targetId, next)
      .then((r) =>
        setTermMenu((c) =>
          c && c.project.id === project.id
            ? {
                ...c,
                visibility: { ...c.visibility, [targetId]: r.visibility },
                visBusy: null,
              }
            : c,
        ),
      )
      .catch((e: unknown) => {
        setTermMenu((c) => (c && c.project.id === project.id ? { ...c, visBusy: null } : c));
        show('error', t('errors.terminalVisibilityFailed', { error: errorText(e) }));
      });
  };

  /** 卡片上的「切到前台」；失败（终端已关 / preset 没这条通道）如实报因，不假装唤出了。 */
  const focusTerminal = (project: ProjectRow, targetId: string): void => {
    setTermMenu(null);
    api
      .focusProjectTerminal(project.id, targetId)
      .catch((e: unknown) =>
        show('error', t('errors.focusTerminalFailed', { error: errorText(e) })),
      );
  };

  /** Runtime Host 实例卡右上角的 X：温和关掉用户点名的这一实例（宿主 PTY kill，
   *  落库走 daemon 事件泵）；后端只认本项目还活的实例，不活 409 如实报因。 */
  const closeInstance = (project: ProjectRow, instanceId: string): void => {
    setTermMenu((cur) =>
      cur && cur.project.id === project.id
        ? { ...cur, closeBusy: [...new Set([...cur.closeBusy, instanceId])] }
        : cur,
    );
    api
      .closeAgentInstances(project.id, [instanceId])
      .then(() => {
        setTermMenu((cur) =>
          cur && cur.project.id === project.id
            ? {
                ...cur,
                instances: cur.instances.filter((i) => i.id !== instanceId),
                closeBusy: cur.closeBusy.filter((id) => id !== instanceId),
              }
            : cur,
        );
      })
      .catch((e: unknown) => {
        setTermMenu((cur) =>
          cur && cur.project.id === project.id
            ? { ...cur, closeBusy: cur.closeBusy.filter((id) => id !== instanceId) }
            : cur,
        );
        show('error', t('errors.closeTerminalFailed', { error: errorText(e) }));
      });
  };

  /** 点卡片 = 勾选/取消（只收可关的卡：后端给不出 pane 的卡片勾了也关不掉）。 */
  const toggleTarget = (id: string): void => {
    setTermMenu((cur) => {
      if (!cur) return cur;
      const selected = cur.selected.includes(id)
        ? cur.selected.filter((x) => x !== id)
        : [...cur.selected, id];
      return { ...cur, selected };
    });
  };

  /** 关掉这些卡片上属于本项目的 pane（loading / 角标对账 / toast 都归 App）；
   *  卡片在关闭完成（后端 killed 回来）后才摘——关闭中转圈置灰，窗口真消失与
   *  卡片消失同拍，不再「点了按钮卡片先没、窗还挂着」。 */
  const closeTargets = (project: ProjectRow, targets: TerminalTarget[]): void => {
    const paneIds = targets.flatMap((target) => target.paneIds ?? []);
    if (paneIds.length === 0) return;
    const busyIds = targets.map((target) => target.id);
    setTermMenu((cur) =>
      cur && cur.project.id === project.id
        ? {
            ...cur,
            closeBusy: [...new Set([...cur.closeBusy, ...busyIds])],
            selected: cur.selected.filter((id) => !busyIds.includes(id)),
          }
        : cur,
    );
    api
      .closeProjectTerminal(project.id, paneIds)
      .then(() => {
        const gone = new Set(busyIds);
        setTermMenu((cur) =>
          cur && cur.project.id === project.id
            ? {
                ...cur,
                targets: (cur.targets ?? []).filter((t) => !gone.has(t.id)),
                closeBusy: cur.closeBusy.filter((id) => !gone.has(id)),
              }
            : cur,
        );
      })
      .catch((e: unknown) => {
        setTermMenu((cur) =>
          cur && cur.project.id === project.id
            ? { ...cur, closeBusy: cur.closeBusy.filter((id) => !busyIds.includes(id)) }
            : cur,
        );
        show('error', t('errors.closeTerminalFailed', { error: errorText(e) }));
      });
  };

  // 项目行拖拽排序：内嵌 DndContext 与 App 级资产拖拽完全隔离（draggable
  // 只绑最近 context）；落定只算目标顺序，持久化/失败回滚都归 App。
  // 超级代理项目恒置顶（server list() 口径）：端点任一为它即无操作——
  // 拖拽别行到它上面也不会改变它的位置（setOrder 服务端同样忽略它）。
  const onSortEnd = (e: DragEndEvent): void => {
    const { active, over } = e;
    if (!over || active.id === over.id) return;
    const from = projects.findIndex((p) => p.id === Number(active.id));
    const to = projects.findIndex((p) => p.id === Number(over.id));
    if (from < 0 || to < 0) return;
    if (projects[from]!.superagent || projects[to]!.superagent) return;
    onReorder?.(arrayMove(projects, from, to).map((p) => p.id));
  };
  const [menu, setMenu] = useState<ProjectMenu | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);

  // Any interaction outside the menu closes it (press, another right-click,
  // scroll, Esc). Events INSIDE the menu are left to the item buttons' own
  // onClick (which closes the menu itself): closing here first would flush
  // synchronously mid-dispatch, unmount the button before the delegated
  // listener on <body> runs, and React drops the click on the detached target.
  // 触发用 pointerdown 而非 click：触屏长按开菜单后，抬手还会补一个 click，
  // 那一击会当场把刚开的菜单关掉（pointerdown 不会被补发）。
  useEffect(() => {
    if (!menu) return;
    const close = (e: Event): void => {
      if (menuRef.current?.contains(e.target as Node)) return;
      setMenu(null);
    };
    window.addEventListener('pointerdown', close, true);
    window.addEventListener('contextmenu', close, true);
    window.addEventListener('scroll', close, { capture: true, passive: true });
    window.addEventListener('keydown', close);
    return () => {
      window.removeEventListener('pointerdown', close, true);
      window.removeEventListener('contextmenu', close, true);
      window.removeEventListener('scroll', close, true);
      window.removeEventListener('keydown', close);
    };
  }, [menu]);

  // 移动端返回键/侧滑逐层退：终端弹层 → 右键菜单 → 归档弹窗（后挂的先退）
  useBackPop(!!termMenu, () => {
    setTermMenu(null);
    return true;
  });
  useBackPop(!!menu, () => {
    setMenu(null);
    return true;
  });
  useBackPop(archivedOpen, () => {
    setArchivedOpen(false);
    return true;
  });
  useBackPop(!!storageTarget, () => {
    setStorageTarget(null);
    return true;
  });
  useBackPop(!!launchMenu, () => {
    setLaunchMenu(null);
    return true;
  });

  /** 触屏长按 = 右键的等价动作（移动端没有右键这回事）；抬手补的那个 click
   *  要吞掉，否则它顺带点选这个项目（用户要的是菜单里那一项）。 */
  const suppressClick = useRef(false);
  const press = useRef<{ x: number; y: number; timer: number } | null>(null);
  const clearPress = (): void => {
    if (!press.current) return;
    window.clearTimeout(press.current.timer);
    press.current = null;
  };
  const onPressDown = (project: ProjectRow) => (e: React.PointerEvent): void => {
    // 上一轮长按若没等到补发的那个 click，别把这一次的点击也吞了
    suppressClick.current = false;
    if (finePointer || e.button !== 0) return;
    const { clientX: x, clientY: y } = e;
    const timer = window.setTimeout(() => {
      press.current = null;
      suppressClick.current = true;
      setMenu({ x, y, project });
    }, LONG_PRESS_MS);
    press.current = { x, y, timer };
  };
  const onPressMove = (e: React.PointerEvent): void => {
    const p = press.current;
    if (!p) return;
    // 位移即取消：滑动列表 / 拖拽手柄都不是长按
    if (Math.abs(e.clientX - p.x) > LONG_PRESS_SLOP || Math.abs(e.clientY - p.y) > LONG_PRESS_SLOP) {
      clearPress();
    }
  };

  // 弹层里勾中的卡片 → 要关的 pane 数（批量关闭按钮的文案）。
  const pickedTargets = termMenu?.targets?.filter((x) => termMenu.selected.includes(x.id)) ?? [];
  const pickedPaneCount = pickedTargets.reduce((n, x) => n + (x.paneIds?.length ?? 0), 0);

  return (
    <div className="flex flex-col">
      {/* 全局配置 */}
      <p className="px-4 pt-2 pb-1 text-11 text-neutral-500 uppercase tracking-wide">
        {t('project.globalConfig')}
      </p>
      <div className="px-2">
        <div className={cardSurfaceClass(globalActive)}>
          <button
            onClick={onSelectGlobal}
            className="w-full flex items-center gap-2 rounded-t-xl px-2 py-2 text-left transition-colors duration-200 hover:bg-edge/[0.04]"
          >
            <Globe
              className={cn(
                'h-3.5 w-3.5 shrink-0',
                globalActive ? 'text-emerald-400' : 'text-neutral-500',
              )}
            />
            <span className="min-w-0 flex-1">
              <span className="block truncate text-sm">{t('project.globalConfig')}</span>
              <span className="block text-11 text-neutral-500">
                {t('project.globalSubtitle')}
              </span>
            </span>
          </button>
          <div className="flex items-center gap-1 px-2 pb-1 pl-9">
            <span className="relative inline-flex">
              <QuickButton
                tooltip={previewCount > 0 ? t('preview.openCount', { n: previewCount }) : t('preview.open')}
                onClick={() => openPreviewWall()}
              >
                <Monitor className={cn('h-3.5 w-3.5', previewCount > 0 && 'text-emerald-400')} />
              </QuickButton>
              {previewCount > 0 && (
                <span className="pointer-events-none absolute -top-1 -right-1.5 rounded-full bg-emerald-900/80 px-1 text-9 leading-3 text-emerald-300">
                  {previewCount}
                </span>
              )}
            </span>
            <QuickButton tooltip={t('processInject.open')} onClick={() => onOpenFeatureSettings?.()}>
              <Settings className="h-3.5 w-3.5" />
            </QuickButton>
          </div>
        </div>
      </div>
      <PopupWindowsPanel />

      {/* 项目 */}
      <div className="flex items-center gap-1 px-4 pt-3 pb-1">
        <p className="flex-1 text-11 text-neutral-500 uppercase tracking-wide">
          {t('project.sectionHeader')}
        </p>
        {/* 查看归档入口：有归档项目才出现，点击弹 3 列卡片弹窗 */}
        {archivedProjects.length > 0 && (
          <Tooltip label={t('project.archivedCount', { n: archivedProjects.length })} side="top">
            <button
              type="button"
              aria-label={t('project.archivedCount', { n: archivedProjects.length })}
              onClick={() => setArchivedOpen(true)}
              className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-11 text-neutral-500 transition-colors hover:text-neutral-200 hover:bg-neutral-800/50"
            >
              <Archive className="h-3 w-3" />
              {archivedProjects.length}
            </button>
          </Tooltip>
        )}
        {/* 添加项目：弹目录选择器注册（与资源市场选库路径同一个选择器） */}
        {onAddProject && (
          <Tooltip label={t('project.addProject')} side="top">
            <button
              type="button"
              aria-label={t('project.addProject')}
              onClick={onAddProject}
              className="inline-flex items-center rounded px-1.5 py-0.5 text-11 text-neutral-500 transition-colors hover:text-neutral-200 hover:bg-neutral-800/50"
            >
              <Plus className="h-3.5 w-3.5" />
            </button>
          </Tooltip>
        )}
      </div>
      {visibleProjects.length === 0 && (
        <p className="p-3 text-xs text-neutral-500">{t('project.noneRegistered')}</p>
      )}
      <ul className="p-2 space-y-1">
        <DndContext sensors={sortSensors} onDragEnd={onSortEnd}>
          <SortableContext items={visibleProjects.map((p) => p.id)} strategy={verticalListSortingStrategy}>
        {visibleProjects.map((p) => {
          const summary = updateSummaryOf?.(p.id);
          const pending = summary?.available;
          const initVersionLag = summary?.initVersionBehind;
          const stats = sessionStatsOf?.(p.id) ?? [];
          const shareStats = shareStatsOf?.(p.id);
          const terminals = terminalsOf?.(p.id) ?? 0;
          const terminalsHidden = terminalsHiddenOf?.(p.id) ?? 0;
          const terminalsVisible = Math.max(0, terminals - terminalsHidden);
          const launchLive = launchLiveOf?.(p.id) ?? 0;
          // 有待答问题 → 边框换成与会话行问答图标同一档 amber（扫一眼就知道哪张卡要人答）
          const pendingQuestions = pendingQuestionsOf?.(p.id) ?? 0;
          // 归档在途：整卡禁用（点选/右键/拖拽/行内按钮全关），右上角转圈
          const archiving = archiveStateOf?.(p.id) === 'loading';
          // 该项目下的消息信号（App 汇总；null = 无信号）
          const messageSignal = messageSignalOf?.(p.id) ?? null;
          const hasUpdate = hasUpdateOf?.(p.id) ?? false;
          // G6 角色可见桥：出征徽章数（active 出征指向本项目）+ 该 house 成员折叠行。
          const expeditionBadge = expeditionBadgeCountOf(bridgeExpeditions, p.id);
          const bridgeRows =
            (rpgHouses.data?.houses ?? null) != null
              ? houseRoleBridgeRowsOf(
                  {
                    houses: rpgHouses.data?.houses ?? [],
                    roles: bridgeRoles,
                    expeditions: bridgeExpeditions,
                    projectNames: bridgeProjectNames,
                  },
                  p.id,
                )
              : null;
          // G6 角色版双路提醒第二路：折叠区行角标（goal 停摆 / 信箱 pending 指到
          // 该角色的 goal）——信箱先批（信箱 approve 会清 pending，角标随 invalidate 退场）。
          const bridgeAttention = (roleId: number): boolean =>
            roleAttentionOf(roleId, {
              goals: rpgGoals.data?.goals ?? [],
              pendingDecisions: (rpgRouting.data?.decisions ?? []).filter((d) => d.result === 'pending'),
            });
          return (
            <SortableProjectLi key={p.id} id={p.id}>
              {({ setNodeRef, style, attributes, listeners, isDragging }) => (
            <li
              ref={setNodeRef}
              style={style}
              className={cn(
                'group relative',
                cardSurfaceClass(!globalActive && selectedId === p.id),
                // 归档在途：整卡置灰 + 手势全关（加载态蒙版同款「看得见拦不住」口径，
                // 不拦就不算禁用）；转圈盖角标列右上，不挪动既有布局
                archiving && 'pointer-events-none opacity-50',
                // 消息信号（会话行消息图标同款三态提到项目维度，一次只亮一档）：
                // 与待答同款高亮框——边框换色 + 呼吸，色板与优先级与会话行气泡
                // 完全一致；呼吸色经 --breath-color 档位类覆写（默认 amber）。
                messageSignal?.kind === 'draft' &&
                  'border-blue-400/40 hover:border-blue-400/50 weave-question-breath weave-breath-blue',
                messageSignal?.kind === 'inflight' &&
                  'border-amber-400/40 hover:border-amber-400/50 weave-question-breath',
                // 待答：amber 打底 + 呼吸动效（只闪边框与光晕，内容不跟着闪）
                pendingQuestions > 0 && 'border-amber-400/60 hover:border-amber-400/70 weave-question-breath',
                // 「有更新」：青色呼吸边框；优先级在错误（failed）之后、待答之前
                hasUpdate &&
                  'border-cyan-400/40 hover:border-cyan-400/50 weave-question-breath weave-breath-cyan',
                messageSignal?.kind === 'failed' &&
                  'border-red-500/40 hover:border-red-500/50 weave-question-breath weave-breath-red',
                isDragging && 'z-10 opacity-80',
              )}
              onMouseEnter={() => onHoverProject?.(p.id)}
            >
              <div className="flex items-start">
                {/* 拖拽手柄：「这张卡可拖」的显式 affordance；listeners 只挂它，
                    行点选/右键不误触（PointerSensor 5px 位移阈值激活）。
                    超级代理项目（置顶锁定）不挂 listeners——不可拖。 */}
                <Tooltip label={t('project.dragToReorder')}>
                  <span
                    {...(p.superagent ? {} : { ...attributes, ...listeners })}
                    className={
                      'ml-1 mt-2 shrink-0 touch-none rounded p-0.5 transition-colors ' +
                      (p.superagent
                        ? 'text-neutral-700'
                        : 'cursor-grab text-neutral-600 hover:text-neutral-300 active:cursor-grabbing')
                    }
                  >
                    <GripVertical className="h-3.5 w-3.5" />
                  </span>
                </Tooltip>
              <button
                onClick={() => {
                  // 长按刚开的菜单：这一击是抬手补的，不当点选
                  if (suppressClick.current) {
                    suppressClick.current = false;
                    return;
                  }
                  onSelect(p);
                }}
                onPointerDown={onPressDown(p)}
                onPointerMove={onPressMove}
                onPointerUp={clearPress}
                onPointerCancel={clearPress}
                onContextMenu={(e) => {
                  // 触屏长按也会弹原生菜单：一律压掉，但那条路走长按
                  e.preventDefault();
                  e.stopPropagation();
                  if (!finePointer) return;
                  setMenu({ x: e.clientX, y: e.clientY, project: p });
                }}
                className={cn(
                  'min-w-0 flex-1 flex flex-col gap-0.5 rounded-lg px-1.5 py-1.5 text-left transition-colors duration-200',
                  'hover:bg-edge/[0.04]',
                )}
              >
                {/* 第一行：名字占满可伸缩宽度，统计徽标贴右不收缩 */}
                <span className="flex w-full min-w-0 items-center gap-2">
                  <span className="flex min-w-0 flex-1 items-center gap-1.5">
                    <Tooltip
                      label={
                        pendingQuestions > 0
                          ? t('project.questionsPending', { n: pendingQuestions })
                          : messageSignal?.kind === 'failed'
                            ? t('tasks.messageFailed', { n: messageSignal.n })
                            : messageSignal?.kind === 'inflight'
                              ? t('tasks.messageInflight', { n: messageSignal.n })
                              : messageSignal?.kind === 'draft'
                                ? t('tasks.draftUnsent')
                                : p.name
                      }
                      className="min-w-0 flex-1"
                    >
                      <span className="block min-w-0 truncate text-12">{p.name}</span>
                    </Tooltip>
                    {p.superagent && <Badge variant="superagent">superagent</Badge>}
                  </span>
                  <span className="ml-auto flex shrink-0 items-center gap-1.5">
                    {shareStats && (shareStats.viewers > 0 || shareStats.shares > 0) && (
                      <Tooltip
                        label={
                          shareStats.viewers > 0
                            ? t('share.viewing', { n: shareStats.viewers })
                            : t('share.sharedBadge', { n: shareStats.shares })
                        }
                      >
                        <span
                          className={cn(
                            'inline-flex items-center gap-0.5 rounded-full px-1.5 text-10 leading-4',
                            shareStats.viewers > 0
                              ? 'bg-sky-900/40 text-sky-300'
                              : 'bg-edge/[0.06] text-neutral-400',
                          )}
                        >
                          <Share2 className="h-3 w-3" />
                          {shareStats.viewers > 0 ? shareStats.viewers : shareStats.shares}
                        </span>
                      </Tooltip>
                    )}
                    <SessionBadges counts={stats} />
                    <HealthBadge projectId={p.id} />
                    {expeditionBadge > 0 && (
                      <Tooltip label={t('project.expeditionsTip', { n: String(expeditionBadge) })}>
                        <span className="rounded-full bg-orange-900/40 px-1.5 text-10 leading-4 text-orange-300">
                          ⚔ {expeditionBadge}
                        </span>
                      </Tooltip>
                    )}
                    {archiving && (
                      <Tooltip label={t('project.archive')}>
                        <span className="inline-flex shrink-0 items-center">
                          <Loader2 className="h-3.5 w-3.5 animate-spin text-neutral-300" />
                        </span>
                      </Tooltip>
                    )}
                  </span>
                </span>
                {/* 路径与 harness 徽标各占整卡宽度：挤在文字列里会被右侧统计列
                    压窄——路径过度截断、两枚徽标还没满行就折行 */}
                <span className="flex w-full min-w-0 items-center gap-0.5">
                  <Tooltip label={p.path} className="min-w-0 flex-1">
                    <span className="block min-w-0 truncate text-11 text-neutral-500">{p.path}</span>
                  </Tooltip>
                  <CopyPathButton path={p.path} asSpan />
                </span>
                {/* 已接入 harness（init 选择结果，服务端派生）：起会话的 harness
                    选项同一份事实。 */}
                {(p.harnesses?.some((h) => !h.inferred) ?? false) && (
                  <Tooltip label={t('project.harnessesTip')} className="w-full">
                    <span className="flex w-full flex-wrap items-center gap-1">
                      {p.harnesses!.filter((h) => !h.inferred).map((h) => (
                        <AgentBadge key={h.id} agent={h.id} />
                      ))}
                    </span>
                  </Tooltip>
                )}
              </button>
              </div>
              {/* 快捷操作簇（批 8）：卡内独立一行换行展示，不与文字同行重叠。
                  stopPropagation 在 QuickButton 内双保险。提醒全收在同步图标的
                  角标与 tooltip 上（用户裁决）：待同步 = 橙色脉动点（既有）、
                  init 落后 = 琥珀色常亮点，两者并存并排；胶囊退役。 */}
              <div className="flex items-center gap-1 px-2 pb-1 pl-9">
                <span className="relative inline-flex">
                  <QuickButton tooltip={syncTooltipOf(t, summary)} onClick={() => onSyncNow?.(p)}>
                    <FeedbackIcon
                      state={syncStateOf?.(p.id) ?? 'idle'}
                      className="h-3.5 w-3.5"
                      icon={
                        <RefreshCw
                          className={cn(
                            'h-3.5 w-3.5',
                            initVersionLag
                              ? 'text-amber-300'
                              : pending
                                ? 'text-orange-300'
                                : 'text-neutral-400',
                          )}
                        />
                      }
                    />
                  </QuickButton>
                  {Boolean(pending) && (
                    <span className="pointer-events-none absolute -right-0.5 -top-0.5 h-1.5 w-1.5 animate-pulse rounded-full bg-orange-500" />
                  )}
                  {initVersionLag && (
                    <span
                      className={cn(
                        'pointer-events-none absolute h-1.5 w-1.5 rounded-full bg-amber-400',
                        Boolean(pending) ? '-left-0.5 -top-0.5' : '-right-0.5 -top-0.5',
                      )}
                    />
                  )}
                </span>
                {/* 超级代理仓出厂内容没更新成功：点击手动重试 */}
                {p.superagent && factoryOutdated && (
                  <QuickButton
                    tooltip={t('project.refreshFactoryTip')}
                    onClick={() => onRefreshFactory?.(p)}
                  >
                    <FeedbackIcon
                      state={factoryStateOf?.(p.id) ?? 'idle'}
                      className="h-3.5 w-3.5"
                      icon={<Wrench className="h-3.5 w-3.5 text-amber-400" />}
                    />
                  </QuickButton>
                )}
                <QuickButton tooltip={t('project.openInExplorer')} onClick={() => onOpenExplorer(p)}>
                  <FeedbackIcon
                    state={openExplorerStateOf?.(p.id) ?? 'idle'}
                    className="h-3.5 w-3.5"
                    icon={<FolderOpen className="h-3.5 w-3.5" />}
                  />
                </QuickButton>
                {/* 终端：点开是一张卡片列表（本项目已开的终端 + 末尾一枚「+」），
                    点卡片 = 把那个终端切到前台，点「+」= 照旧开新终端；没有终端时
                    列表里只剩那张「+」。图标转绿 + 角标示数仍是窗口级口径（分屏
                    pane 与会话都不计）。 */}
                <span className="relative inline-flex">
                  <QuickButton
                    tooltip={
                      terminals > 0
                        ? `${t('project.terminalsSplit', { visible: terminalsVisible, hidden: terminalsHidden })}\n\n${t('project.terminalMenu')}`
                        : t('project.openInTerminal')
                    }
                    onClick={(e) => openTermMenu(p, e.currentTarget)}
                  >
                    <FeedbackIcon
                      state={openTerminalStateOf?.(p.id) ?? 'idle'}
                      className="h-3.5 w-3.5"
                      icon={
                        <Terminal
                          className={cn('h-3.5 w-3.5', terminals > 0 && 'text-emerald-400')}
                        />
                      }
                    />
                  </QuickButton>
                  {terminalsVisible > 0 && (
                    <span className="pointer-events-none absolute -top-1 -right-1.5 rounded-full bg-emerald-900/80 px-1 text-9 leading-3 text-emerald-300">
                      {terminalsVisible}
                    </span>
                  )}
                  {terminalsHidden > 0 && (
                    <span className="pointer-events-none absolute -bottom-1 -right-1.5 rounded-full bg-neutral-700/80 px-1 text-9 leading-3 text-neutral-300">
                      {terminalsHidden}
                    </span>
                  )}
                </span>
                {/* 启动进程（2026-12-10 计划）：点开条目列表弹层。角标 = 运行中
                    实例数（绿，与终端按钮同形）；空闲态与其他按钮同色。 */}
                <span className="relative inline-flex">
                  <QuickButton tooltip={t('launch.menuButton')} onClick={(e) => openLaunchMenu(p, e.currentTarget)}>
                    <Rocket className={cn('h-3.5 w-3.5', launchLive > 0 && 'text-emerald-400')} />
                  </QuickButton>
                  {launchLive > 0 && (
                    <span className="pointer-events-none absolute -top-1 -right-1.5 rounded-full bg-emerald-900/80 px-1 text-9 leading-3 text-emerald-300">
                      {launchLive}
                    </span>
                  )}
                </span>
                <QuickButton
                  tooltip={t('project.storageButton')}
                  onClick={() => setStorageTarget(p)}
                >
                  <Settings className="h-3.5 w-3.5" />
                </QuickButton>
                {/* G6 角色可见桥：有房才摆（badge = 出征中的成员数；点击开折叠区）。 */}
                {bridgeRows != null && (
                  <QuickButton
                    tooltip={t('project.bridgeTip', { n: String(bridgeRows.filter((r) => r.expedition).length) })}
                    onClick={() => setBridgeOpenId((cur) => (cur === p.id ? null : p.id))}
                  >
                    <Users
                      className={cn(
                        'h-3.5 w-3.5',
                        bridgeRows.some((r) => r.expedition) ? 'text-orange-300' : 'text-neutral-400',
                        bridgeOpenId === p.id && 'bg-edge/10 rounded',
                      )}
                    />
                  </QuickButton>
                )}
              </div>
              {/* G6 关联角色折叠区：house 成员一行一位（出征·目标 / 待命——派生不出
                  的态不摆，goal 域收获后补三岔口上报）。 */}
              {bridgeRows != null && bridgeOpenId === p.id && (
                <div className="flex flex-col gap-0.5 px-2 pb-1 pl-9">
                  {bridgeRows.length === 0 ? (
                    <p className="text-10 text-neutral-500">{t('project.bridgeNoRoles')}</p>
                  ) : (
                    bridgeRows.map(({ roleId, name, expedition }) => {
                      const attention = bridgeAttention(roleId);
                      return (
                      <div key={roleId} className="flex items-center gap-2 text-11 py-0.5">
                        <span
                          className={
                            'h-1.5 w-1.5 shrink-0 rounded-full ' +
                            (attention ? 'animate-pulse bg-amber-400' : expedition ? 'animate-pulse bg-orange-400' : 'bg-neutral-600')
                          }
                        />
                        <span className="min-w-0 flex-1 truncate text-neutral-300">{name}</span>
                        {attention ? (
                          <span className="shrink-0 text-10 text-amber-300">{t('project.bridgeAttention')}</span>
                        ) : expedition ? (
                          <span className="shrink-0 text-10 text-orange-300">
                            {t('project.bridgeExpedition', { target: expedition.target })}
                          </span>
                        ) : (
                          <span className="shrink-0 text-10 text-neutral-500">{t('project.bridgeStandby')}</span>
                        )}
                      </div>
                      );
                    })
                  )}
                </div>
              )}
              {/* 资源徽标：卡内独立一行贴右下角，不与按钮簇同行挤 */}
              <ProjectResourceBadge projectId={p.id} />
            </li>
              )}
            </SortableProjectLi>
          );
        })}
          </SortableContext>
        </DndContext>
      </ul>

      {/* 归档弹窗 — portal 到 body（同右键菜单：侧栏 .frosted 会裁剪 fixed 后代）。
          3 列卡片网格；恢复最后一个后列表空 → 效果里自动收弹窗。 */}
      {archivedOpen &&
        createPortal(
          <div className="fixed inset-0 z-50 flex items-center justify-center p-3 lg:p-6">
            <div className="absolute inset-0 bg-black/60" onClick={() => setArchivedOpen(false)} />
            <div className="relative w-[680px] max-w-full max-h-full rounded-2xl border border-edge/[0.08] bg-neutral-900 shadow-mac overflow-hidden flex flex-col">
              <header className="h-11 shrink-0 flex items-center gap-2 px-4 border-b border-edge/[0.06] frosted">
                <Archive className="h-4 w-4 text-neutral-400" />
                <span className="text-sm font-semibold text-neutral-200">
                  {t('project.archivedSection')}
                </span>
                <span className="text-xs text-neutral-500">{archivedProjects.length}</span>
                <label className="ml-4 inline-flex cursor-pointer items-center gap-1.5 text-11 text-neutral-400 select-none">
                  <input
                    type="checkbox"
                    checked={allChecked}
                    onChange={() =>
                      setCheckedIds(allChecked ? new Set() : new Set(archivedProjects.map((p) => p.id)))
                    }
                    className="h-3 w-3 accent-blue-500"
                  />
                  {t('project.selectAll')}
                </label>
                {checkedIds.size > 0 && (
                  <button
                    type="button"
                    onClick={() => setBatchDeleteOpen(true)}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-red-500/30 bg-red-500/10 px-2.5 py-1 text-11 text-red-400 transition-colors hover:border-red-500/50 hover:bg-red-500/20"
                  >
                    <Trash2 className="h-3 w-3" />
                    {t('project.delete')} ({checkedIds.size})
                  </button>
                )}
                <Tooltip label={t('common.close')} className="ml-auto" side="top">
                  <button
                    onClick={() => setArchivedOpen(false)}
                    className="p-1 rounded text-neutral-500 hover:text-neutral-200 hover:bg-neutral-800"
                  >
                    <X className="h-4 w-4" />
                  </button>
                </Tooltip>
              </header>
              {/* 卡片 max-h-full 钉在 fixed 定高遮罩内，滚动区 flex-1 min-h-0 吃剩余高度
                  ——高度随视口，项目再多也只内部滚（原先 max-h-[60%] 对 auto 父级解析不了）。 */}
              <div className="p-4 flex-1 min-h-0 overflow-y-auto">
                <div className="grid grid-cols-3 gap-3">
                  {archivedProjects.map((p) => (
                    <div
                      key={p.id}
                      role="checkbox"
                      aria-checked={checkedIds.has(p.id)}
                      onClick={() => toggleChecked(p.id)}
                      className={`flex cursor-pointer flex-col gap-2 rounded-xl border p-3 transition-colors ${
                        checkedIds.has(p.id)
                          ? 'border-blue-500/50 bg-blue-500/[0.06]'
                          : 'border-edge/[0.06] bg-neutral-900/50 hover:border-edge/[0.16]'
                      }`}
                    >
                      <div className="flex items-center gap-2">
                        <span
                          className={`inline-flex h-3.5 w-3.5 shrink-0 items-center justify-center rounded border transition-colors ${
                            checkedIds.has(p.id)
                              ? 'border-blue-500 bg-blue-500 text-white'
                              : 'border-neutral-600'
                          }`}
                        >
                          {checkedIds.has(p.id) && <Check className="h-2.5 w-2.5" />}
                        </span>
                        <Tooltip label={p.name} className="min-w-0">
                          <span className="block truncate text-sm text-neutral-200">{p.name}</span>
                        </Tooltip>
                      </div>
                      <Tooltip label={p.path} className="min-w-0">
                        <p className="truncate text-11 text-neutral-500">{p.path}</p>
                      </Tooltip>
                      {p.archivedAt && (
                        <p className="text-11 text-neutral-600">
                          {t('project.archivedOn', { date: new Date(p.archivedAt).toLocaleString() })}
                        </p>
                      )}
                      <div className="mt-auto flex gap-2">
                        <Tooltip label={t('project.restoreTooltip')} className="flex-1 min-w-0">
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              onRestore?.(p);
                            }}
                            className="w-full inline-flex items-center justify-center gap-1.5 rounded-lg border border-edge/[0.08] bg-edge/[0.03] px-2.5 py-1.5 text-xs text-neutral-300 transition-colors hover:border-edge/[0.16] hover:bg-edge/[0.08] hover:text-neutral-100"
                          >
                            <FeedbackIcon
                              state={restoreStateOf?.(p.id) ?? 'idle'}
                              className="h-3.5 w-3.5"
                              icon={<ArchiveRestore className="h-3.5 w-3.5" />}
                            />
                            {t('project.restore')}
                          </button>
                        </Tooltip>
                        <Tooltip label={t('project.delete')}>
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              setDeleteTarget(p);
                            }}
                            aria-label={t('project.delete')}
                            className="inline-flex items-center justify-center rounded-lg border border-edge/[0.08] bg-edge/[0.03] px-2.5 py-1.5 text-xs text-neutral-500 transition-colors hover:border-red-500/40 hover:bg-red-500/10 hover:text-red-400"
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                          </button>
                        </Tooltip>
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            </div>
          </div>,
          document.body,
        )}

      {/* 归档确认弹窗：替代原生 window.confirm */}
      <ConfirmDialog
        open={confirmTarget !== null}
        title={t('project.archive')}
        message={confirmTarget ? t('project.archiveConfirm', { name: confirmTarget.name }) : ''}
        confirmLabel={t('common.confirm')}
        onConfirm={() => {
          if (confirmTarget) onArchive?.(confirmTarget);
        }}
        onClose={() => setConfirmTarget(null)}
      />

      {/* 迁移目录确认弹窗：复制语义 + 完成后可删旧目录 + hooks 自洽说明 */}
      <ConfirmDialog
        open={migrateTarget !== null}
        title={t('project.move')}
        message={
          migrateTarget
            ? t('project.moveConfirm', { name: migrateTarget.name, path: migrateTarget.path })
            : ''
        }
        confirmLabel={t('common.confirm')}
        onConfirm={() => {
          if (migrateTarget) onMigrate?.(migrateTarget);
        }}
        onClose={() => setMigrateTarget(null)}
      />

      {/* 永久删除确认弹窗：不可逆，文案明示 */}
      <ConfirmDialog
        open={deleteTarget !== null}
        title={t('project.delete')}
        message={deleteTarget ? t('project.deleteConfirm', { name: deleteTarget.name }) : ''}
        confirmLabel={t('project.delete')}
        onConfirm={() => {
          if (deleteTarget) onDelete?.(deleteTarget);
        }}
        onClose={() => setDeleteTarget(null)}
      />

      {/* 批量删除确认弹窗 */}
      <ConfirmDialog
        open={batchDeleteOpen}
        title={t('project.delete')}
        message={t('project.deleteBatchConfirm', { n: checkedIds.size })}
        confirmLabel={`${t('project.delete')} (${checkedIds.size})`}
        onConfirm={() => {
          const targets = archivedProjects.filter((p) => checkedIds.has(p.id));
          setBatchDeleteOpen(false);
          if (targets.length > 0) onDeleteMany?.(targets);
        }}
        onClose={() => setBatchDeleteOpen(false)}
      />

      {/* 存储路径设置弹窗（项目卡设置按钮）：图片/文件落盘目录，空 = 全局默认 */}
      <StorageSettingsModal project={storageTarget} onClose={() => setStorageTarget(null)} />

      {/* 项目级通知通道弹层（右键菜单）：null = 全部启用通道，[] = 不发，[id…] = 指定 */}
      {notifyDialogFor && (
        <NotifyChannelsDialog project={notifyDialogFor} onClose={() => setNotifyDialogFor(null)} />
      )}

      {/* 启动进程弹层（portal popover）：数据面 useLaunchState；run/stop/CRUD 全在这里，
          进终端经 onOpenLaunchTerminal 回调链（App 的 openOverlayPane）。 */}
      {launchMenu && (
        <LaunchMenu
          menu={launchMenu}
          entries={launchState.entries}
          failedEntryIds={launchState.failedEntryIds}
          onRefresh={launchState.refresh}
          onRunLaunched={(instanceId, label, target, viewExit) => {
            if (target === 'web') onOpenLaunchTerminal?.(instanceId, `${launchMenu.project.name} · ${label}`, viewExit);
          }}
          onPreview={(instanceId, label, transport, source) =>
            onOpenLaunchPreview?.(instanceId, `${launchMenu.project.name} · ${label}`, transport, source)
          }
          onRemotePreview={() => {
            setLaunchMenu(null);
            onOpenRemotePreview?.();
          }}
          onClose={() => setLaunchMenu(null)}
        />
      )}

      {/* 右键菜单 — portal 到 body：侧栏的 .frosted（backdrop-filter）会成为
          fixed 后代的 containing block，留在组件树里会被裁剪在侧栏内。 */}
      {menu &&
        createPortal(
          <div
            ref={menuRef}
            style={{
              // 全程 CSS 域（量纲纪律见 lib/font-scale.ts）——与 termMenu 同一口径。
              ...menuPos(menu.x, menu.y, 208, 168),
            }}
            className="fixed z-50 w-48 rounded-lg border border-edge/[0.08] bg-neutral-900 shadow-mac py-1"
            onContextMenu={(e) => e.preventDefault()}
          >
            <Tooltip label={menu.project.path} className="block px-3 pb-1 pt-0.5">
              <p className="truncate text-10 text-neutral-500">{menu.project.name}</p>
            </Tooltip>
            {/* 右键只留归档：开目录/开终端与行内按钮簇重复，行内是快捷路径。
                破坏性动作（历史会话即清空）：应用内 ConfirmDialog 确认再交 App 执行。
                超级代理项目（上帝）不参与归档（server 409，入口同步收掉）。
                「初始化 harness」是配置/装接类中性动作，垫底不改变既有两项的序。 */}
            {!menu.project.superagent && (
              <MenuButton
                icon={<Archive className="h-3.5 w-3.5" />}
                label={t('project.archive')}
                onClick={() => {
                  setConfirmTarget(menu.project);
                  setMenu(null);
                }}
              />
            )}
            <MenuButton
              icon={<Bell className="h-3.5 w-3.5" />}
              label={t('project.notifyChannelsMenu')}
              onClick={() => {
                setNotifyDialogFor(menu.project);
                setMenu(null);
              }}
            />
            <MenuButton
              icon={<FolderInput className="h-3.5 w-3.5" />}
              label={t('project.move')}
              onClick={() => {
                setMigrateTarget(menu.project);
                setMenu(null);
              }}
            />
            <MenuButton
              icon={<Sparkles className="h-3.5 w-3.5" />}
              label={t('project.initHarnessMenu')}
              onClick={() => {
                onInitHarness?.(menu.project);
                setMenu(null);
              }}
            />
            {menu.project.superagent && (
              <p className="px-3 py-1 text-10 text-neutral-500">{t('project.superagentProtected')}</p>
            )}
          </div>,
          document.body,
        )}

      {/* 终端弹层 — 同样 portal 到 body（同上：侧栏的 backdrop-filter 会裁剪）。
          卡片 = 本项目已开的终端：点卡片 = 勾选（蓝框），角上两枚图标分别「切到
          前台」与「关掉这一张」；勾中后标题行右侧冒出批量关闭。末尾「+」= 新开
          一个；列不出来（角标说有、列表空 = 该 preset 不能枚举已开窗口）如实说
          一句，不装作没有。 */}
      {termMenu && (
        <AnchorPopover anchor={termMenu.anchor} onClose={() => setTermMenu(null)}>
          <div className="flex items-center gap-1.5 px-2 pb-1 pt-0.5">
            <Tooltip label={termMenu.project.path} className="min-w-0 flex-1">
              <p className="truncate text-10 text-neutral-500">{termMenu.project.name}</p>
            </Tooltip>
            {pickedPaneCount > 0 && onCloseTerminal && (
              <button
                type="button"
                disabled={termMenu.closeBusy.length > 0}
                onClick={() => {
                  closeTargets(termMenu.project, pickedTargets);
                  setTermMenu(null);
                }}
                className="flex shrink-0 items-center gap-1 rounded-lg bg-red-600 px-2 py-1 text-xs text-white transition-colors hover:bg-red-500 disabled:opacity-60"
              >
                {termMenu.closeBusy.length > 0 ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <Power className="h-3.5 w-3.5" />
                )}
                {t('tasks.closeTerminalConfirmLabel', { n: pickedPaneCount })}
              </button>
            )}
          </div>
          {termMenu.instances.length > 0 && (
            <ul className="space-y-1 pb-1">
              {termMenu.instances.map((instance) => (
                <li key={instance.id}>
                  <div
                    className={cn(
                      'flex w-full min-w-0 items-center gap-2 rounded-lg border px-2 py-2',
                      instance.harnessSessionId
                        ? 'border-blue-500/30 bg-blue-500/[0.06]'
                        : 'border-edge/[0.08]',
                    )}
                  >
                    <button
                      type="button"
                      onClick={() => {
                        onOpenWebTerminal?.(termMenu.project, instance);
                        setTermMenu(null);
                      }}
                      className="flex min-w-0 flex-1 items-center gap-2 text-left"
                    >
                      {instance.harnessSessionId ? (
                        <Bot className="h-3.5 w-3.5 shrink-0 text-blue-300" />
                      ) : (
                        <Terminal className="h-3.5 w-3.5 shrink-0 text-emerald-400" />
                      )}
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-xs text-neutral-200">{instance.command}</span>
                        <span className="block truncate text-10 text-neutral-500">{instance.harnessSessionId ?? instance.id}</span>
                      </span>
                      <ArrowUpRight className="h-3.5 w-3.5 shrink-0" />
                    </button>
                    <QuickButton
                      tooltip={t('tasks.terminalTargetClose')}
                      disabled={termMenu.closeBusy.includes(instance.id)}
                      onClick={() => closeInstance(termMenu.project, instance.id)}
                    >
                      {termMenu.closeBusy.includes(instance.id) ? (
                        <Loader2 className="h-3 w-3 animate-spin" />
                      ) : (
                        <X className="h-3 w-3" />
                      )}
                    </QuickButton>
                  </div>
                </li>
              ))}
            </ul>
          )}
          {termMenu.targets === null ? (
            <p className="px-2 py-2 text-11 text-neutral-500">{t('common.loading')}</p>
          ) : termMenu.targets.length === 0 ? (
            termMenu.instances.length === 0 && (terminalsOf?.(termMenu.project.id) ?? 0) > 0 && (
              <p className="px-2 pb-1 text-11 text-neutral-500">
                {t('project.terminalListUnavailable')}
              </p>
            )
          ) : (
            <ul className="space-y-1 pb-1">
              {termMenu.targets.map((target) => {
                const picked = termMenu.selected.includes(target.id);
                const closable = (target.paneIds?.length ?? 0) > 0 && onCloseTerminal !== undefined;
                return (
                  <li key={target.id}>
                    <div
                      className={cn(
                        'flex items-start gap-1 rounded-lg border px-1 py-1 transition-colors',
                        picked
                          ? 'border-blue-500 bg-blue-500/10'
                          : 'border-edge/[0.06] bg-edge/[0.02]',
                        // 与会话列表终端分块同一套显隐语言：隐藏窗 = 网格透明背景。
                        // 背景走全局快照（开层即有、零延迟）；逐目标的现查慢一拍，
                        // 只留给眼睛图标作落定后的权威态。
                        (termMenu.visibility[target.id] ??
                          terminalVisibility.get(`${termMenu.project.id}|${target.id}`)) ===
                          'hidden' && 'terminal-block-hidden',
                      )}
                    >
                      <Tooltip
                        label={closable ? undefined : t('tasks.terminalTargetNoClose')}
                        className="min-w-0 flex-1"
                      >
                        <button
                          type="button"
                          disabled={!closable}
                          onClick={() => toggleTarget(target.id)}
                          className={cn(
                            'w-full rounded px-1.5 py-1 text-left transition-colors',
                            closable && 'hover:bg-edge/[0.06]',
                          )}
                        >
                          <span className="flex items-center gap-1.5">
                            <span className="min-w-0 flex-1 truncate text-xs text-neutral-200">
                              {target.title ??
                                t('tasks.terminalTargetFallback', {
                                  w: target.windowId,
                                  t: target.tabId,
                                })}
                            </span>
                            {target.active && (
                              <span className="shrink-0 rounded bg-emerald-900/40 px-1 text-10 text-emerald-300">
                                {t('tasks.terminalTargetActive')}
                              </span>
                            )}
                          </span>
                          <span className="mt-0.5 block truncate text-10 text-neutral-500">
                            {t('tasks.terminalTargetDetail', {
                              match: target.matchCount,
                              total: target.paneCount,
                            })}
                          </span>
                        </button>
                      </Tooltip>
                      <span className="flex shrink-0 items-center gap-1 pt-1">
                        {(() => {
                          const vis = termMenu.visibility[target.id];
                          if (vis === null) return null;
                          const busy = termMenu.visBusy === target.id;
                          return (
                            <QuickButton
                              tooltip={t(
                                vis === 'hidden'
                                  ? 'tasks.terminalTargetShow'
                                  : 'tasks.terminalTargetHide',
                              )}
                              disabled={busy}
                              onClick={() => toggleTerminalVisibility(termMenu.project, target.id)}
                            >
                              {busy ? (
                                <Loader2 className="h-3.5 w-3.5 animate-spin" />
                              ) : vis === 'hidden' ? (
                                <Eye className="h-3.5 w-3.5" />
                              ) : (
                                <EyeOff className="h-3.5 w-3.5" />
                              )}
                            </QuickButton>
                          );
                        })()}
                        <QuickButton
                          tooltip={t('tasks.terminalTargetFocus')}
                          onClick={() => focusTerminal(termMenu.project, target.id)}
                        >
                          <ArrowUpRight className="h-3.5 w-3.5" />
                        </QuickButton>
                        {closable && (
                          <QuickButton
                            danger
                            tooltip={t('tasks.terminalTargetClose')}
                            disabled={termMenu.closeBusy.includes(target.id)}
                            onClick={() => closeTargets(termMenu.project, [target])}
                          >
                            {termMenu.closeBusy.includes(target.id) ? (
                              <Loader2 className="h-3.5 w-3.5 animate-spin" />
                            ) : (
                              <Power className="h-3.5 w-3.5" />
                            )}
                          </QuickButton>
                        )}
                      </span>
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
          <button
            type="button"
            onClick={() => {
              const { project } = termMenu;
              setTermMenu(null);
              onOpenTerminal(project);
            }}
            className="flex w-full items-center justify-center gap-1.5 rounded-lg border border-dashed border-edge/[0.16] px-2.5 py-2 text-xs text-neutral-300 transition-colors hover:border-edge/[0.3] hover:bg-edge/[0.06] hover:text-neutral-100"
          >
            <Plus className="h-3.5 w-3.5" />
            {t('project.openInTerminal')}
          </button>
        </AnchorPopover>
      )}
    </div>
  );
}

/**
 * 项目行的 sortable 接线：li 拿 ref/位移样式，主按钮拿激活 attributes/listeners
 * （点选/右键不受影响——PointerSensor 以 5px 位移阈值激活拖拽）。
 */
function SortableProjectLi({
  id,
  children,
}: {
  id: number;
  children: (bind: {
    setNodeRef: (el: HTMLElement | null) => void;
    style: React.CSSProperties;
    attributes: ReturnType<typeof useSortable>['attributes'];
    listeners: ReturnType<typeof useSortable>['listeners'];
    isDragging: boolean;
  }) => React.ReactNode;
}) {
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({
    id,
  });
  const style: React.CSSProperties = {
    transform: transform ? `translate3d(${transform.x}px, ${transform.y}px, 0)` : undefined,
    transition: transition ?? undefined,
    position: 'relative',
  };
  return children({ setNodeRef, style, attributes, listeners, isDragging });
}

function MenuButton({
  icon,
  label,
  onClick,
}: {
  icon: React.ReactNode;
  label: string;
  onClick: () => void;
}) {
  return (
    <button
      onClick={onClick}
      className="w-full flex items-center gap-2 px-3 py-1.5 text-left text-xs text-neutral-200 hover:bg-edge/[0.06]"
    >
      {/* 图标自居中：span 走 flex 后 svg 不再骑在文字 baseline 上（右键菜单两行图标不齐的真因） */}
      <span className="flex h-3.5 w-3.5 shrink-0 items-center justify-center text-neutral-400">
        {icon}
      </span>
      {label}
    </button>
  );
}

/** 项目级通知通道弹层：三态（全部启用 / 不接收 / 指定）+ 指定态勾选，保存一次 PUT。 */
function NotifyChannelsDialog({
  project,
  onClose,
}: {
  project: ProjectRow;
  onClose: () => void;
}) {
  const t = useT();
  const { show } = useToast();
  const [channels, setChannels] = useState<NotifyChannelRow[] | null>(null);
  const [channelIds, setChannelIds] = useState<string[] | null>(null);
  const [targets, setTargets] = useState<NotifyTargets>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    api
      .listNotifyChannels()
      .then((r) => setChannels(r.channels.filter((c) => c.enabled)))
      .catch(() => setChannels([]));
    api
      .getProjectNotifyChannels(project.id)
      .then((r) => {
        setChannelIds(r.channelIds);
        setTargets(r.targets ?? null);
      })
      .catch(() => setChannelIds(null));
  }, [project.id]);

  const save = async (): Promise<void> => {
    setBusy(true);
    try {
      await api.putProjectNotifyChannels(project.id, { channelIds, targets });
      show('success', t('project.notifyChannelsSaved'));
      onClose();
    } catch (err) {
      show('error', t('project.notifyChannelsSaveFailed', { error: errorText(err) }));
    } finally {
      setBusy(false);
    }
  };

  return createPortal(
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4"
      onClick={onClose}
    >
      <div
        className="w-full max-w-sm rounded-xl border border-edge/[0.08] bg-neutral-900 p-3 shadow-mac"
        onClick={(e) => e.stopPropagation()}
      >
        <p className="truncate pb-1 text-xs font-medium text-neutral-200">
          {t('project.notifyChannelsTitle', { name: project.name })}
        </p>
        <p className="pb-2 text-11 leading-relaxed text-neutral-500">{t('project.notifyChannelsHint')}</p>
        <NotifyChannelSelect
          channels={channels}
          value={channelIds}
          onChange={setChannelIds}
          targets={targets}
          onTargetsChange={setTargets}
          disabled={busy}
        />
        <div className="mt-3 flex gap-1.5">
          <button
            type="button"
            onClick={onClose}
            className="flex-1 rounded border border-edge/[0.08] px-2.5 py-1 text-11 text-neutral-300 transition-colors hover:bg-edge/[0.05]"
          >
            {t('common.cancel')}
          </button>
          <button
            type="button"
            disabled={busy}
            onClick={() => void save()}
            className="flex-1 rounded bg-blue-600/80 px-2.5 py-1 text-11 font-medium text-white transition-colors hover:bg-blue-500 disabled:opacity-40"
          >
            {busy && <Loader2 className="mr-1 inline h-3 w-3 animate-spin" />}
            {t('common.save')}
          </button>
        </div>
      </div>
    </div>,
    document.body,
  );
}

/** Row quick-action icon button — tooltip 与 aria-label 同词，点击不触发行选中。 */
/**
 * 「立即同步」按钮的 tooltip（ReactNode，三态）：
 * - 有更新 → 红字列分类计数（每类须手动点更新或全部同步）
 * - init 落后 → 琥珀警示行（去终端跑 weave init，同步不代写）
 * - 无更新 → k: v 说明（待同步 / init 版本）+ 覆盖范围一句
 */
function syncTooltipOf(
  t: (key: MessageKey, p?: Record<string, string | number | boolean>) => string,
  summary: ProjectUpdateSummary | undefined,
): React.ReactNode {
  const cats = summary?.cats;
  const hasUpdates = (summary?.available ?? 0) > 0;
  const initLag = summary?.initVersionBehind === true;
  const kv = (
    <>
      <div className="text-neutral-400">
        {t('project.syncKvUpdates', { n: summary?.available ?? 0 })}
      </div>
      <div className="text-neutral-400">
        {t('project.syncKvInit', {
          v: initLag ? (summary?.initVersion ?? '—') : (summary?.initVersion ?? '—'),
          suffix: initLag ? '' : '',
        })}
      </div>
    </>
  );
  return (
    <div className="space-y-1">
      {hasUpdates && cats ? (
        <div className="text-red-400">
          {(
            [
              ['skills', cats.skills],
              ['mcp', cats.mcp],
              ['files', cats.files],
              ['templates', cats.templates],
              ['init', cats.init],
            ] as const
          )
            .filter(([, n]) => n > 0)
            .map(([k, n]) => (
              <div key={k}>
                {t(`project.syncCat.${k}` as MessageKey, { n })}
              </div>
            ))}
          <div className="mt-0.5 text-neutral-400">{t('project.syncManualHint')}</div>
        </div>
      ) : (
        kv
      )}
      {initLag && (
        <div className="text-amber-300">
          {t('project.initVersionLagTip')}
        </div>
      )}
      <div className="text-neutral-500">{t('app.scopeCoverageTooltip')}</div>
    </div>
  );
}

function QuickButton({
  tooltip,
  pressed,
  onClick,
  danger,
  disabled,
  children,
}: {
  tooltip: string | React.ReactNode;
  pressed?: boolean;
  onClick: (e: React.MouseEvent<HTMLButtonElement>) => void;
  /** 破坏性动作（关终端）：常显红色，不是 hover 才红。 */
  danger?: boolean;
  /** 在途（切可见性等慢动作）：禁点 + 转圈由调用方给图标。 */
  disabled?: boolean;
  children: React.ReactNode;
}) {
  const label = typeof tooltip === 'string' ? tooltip : '';
  return (
    <Tooltip label={tooltip}>
      <button
        type="button"
        aria-label={label || 'action'}
        aria-pressed={pressed}
        disabled={disabled}
        onClick={(e) => {
          e.stopPropagation();
          onClick(e);
        }}
        className={cn(
          'pointer-events-auto [&_svg]:pointer-events-none inline-flex h-5 w-5 items-center justify-center rounded border border-edge/[0.08] bg-edge/[0.02] transition-colors hover:border-edge/[0.16] hover:bg-edge/[0.08]',
          danger
            ? 'text-red-400 hover:border-red-500/30 hover:bg-red-500/10 hover:text-red-300'
            : 'text-neutral-400 hover:text-neutral-100',
          disabled && 'cursor-not-allowed opacity-60',
        )}
      >
        {children}
      </button>
    </Tooltip>
  );
}

/**
 * 项目行会话徽标：按 harness 分桶合并**一枚**——图标（有运行中带动效，否则
 * 静态形）+ 「运行中/已打开总数」（分母含运行中）。计数与状态由全局状态总线
 * 统一推导。
 */
function SessionBadges({ counts }: { counts: HarnessSessionCounts[] }) {
  const t = useT();
  return (
    <>
      {counts.map((c) => {
        const opened = c.running + c.open;
        return (
          <Tooltip
            key={c.harness ?? 'unknown'}
            label={
              c.running > 0
                ? t('project.sessionsRunning', { n: c.running, total: opened })
                : t('project.sessionsOpen', { n: opened })
            }
          >
            <span className="flex shrink-0 items-center gap-0.5">
              <HarnessIcon harness={c.harness} running={c.running > 0} />
              <span
                className={cn(
                  'text-10 font-medium',
                  c.running > 0 ? 'text-orange-300' : 'text-neutral-400',
                )}
              >
                {c.running}/{opened}
              </span>
            </span>
          </Tooltip>
        );
      })}
    </>
  );
}

/** check id → web 词典 key（core 只回结构，文案由词典渲染）。 */
const HEALTH_KEYS: Record<string, MessageKey> = {
  'instruction-link-not-materialised': 'health.check.instructionLinkNotMaterialised',
  'instruction-files-duplicated': 'health.check.instructionFilesDuplicated',
  'instruction-link-dangling': 'health.check.instructionLinkDangling',
  'statusline-path-unresolved': 'health.check.statuslinePathUnresolved',
  'statusline-path-foreign': 'health.check.statuslinePathForeign',
  'statusline-script-missing': 'health.check.statuslineScriptMissing',
};

/**
 * 健康徽标（批 8）：全 ok → 绿点；有 fail → 警示图标 + tooltip 列出失败项。
 * 请求失败（daemon 未运行 / 端点 500）→ 静默不显示，不打扰。
 *
 * 走 TanStack 缓存：行重挂载原先每行重拉一次（实测 966 次），而这道检查探的是
 * 「文件在不在」——60s 内的变化不值得为它挂帧，一分钟一次绰绰有余。
 */
function HealthBadge({ projectId }: { projectId: number }) {
  const t = useT();
  const { data } = useQuery({
    queryKey: ['harnessChecks', projectId],
    queryFn: () => api.getHarnessChecks(projectId),
    staleTime: 60_000,
  });
  const fails: HarnessCheck[] | null = data ? data.checks.filter((c) => !c.ok) : null;

  if (fails === null) return null;

  if (fails.length === 0) {
    return (
      <Tooltip label={t('health.okTip')}>
        <span className="h-2 w-2 shrink-0 rounded-full bg-emerald-500" />
      </Tooltip>
    );
  }

  const tip = [
    t('health.badgeTip', { count: fails.length }),
    ...fails.flatMap((c) => {
      const key = HEALTH_KEYS[c.id];
      return key ? [t(key, c.params)] : [];
    }),
  ].join('\n');

  return (
    <Tooltip label={tip}>
      <span className="shrink-0">
        <TriangleAlert className="h-3.5 w-3.5 text-amber-400" />
      </span>
    </Tooltip>
  );
}

/** 项目卡资源徽标：本项目 Agent 进程的 CPU / 内存 / 磁盘 IO 合计（同一份 metrics
 *  帧切出，60s 粒度；没有活实例不摆空壳）。 */
function ProjectResourceBadge({ projectId }: { projectId: number }) {
  const metrics = useMetrics();
  const agents = metrics?.agents.filter((a) => a.projectId === projectId) ?? [];
  if (agents.length === 0) return null;
  const cpu = agents.some((a) => a.cpuPercent !== undefined)
    ? Math.round(agents.reduce((s, a) => s + (a.cpuPercent ?? 0), 0) * 10) / 10
    : null;
  const anyMem = agents.some((a) => a.memRssBytes !== undefined);
  const mem = anyMem ? agents.reduce((s, a) => s + (a.memRssBytes ?? 0), 0) : null;
  const anyIo = agents.some((a) => a.diskBytesPerSec !== undefined);
  const io = anyIo ? Math.round(agents.reduce((s, a) => s + (a.diskBytesPerSec ?? 0), 0)) : null;
  return (
    <div className="flex min-w-0 justify-end px-2 pb-1">
      <span className="flex max-w-full items-center gap-2 truncate rounded-full bg-edge/[0.06] px-2 text-10 leading-5 tabular-nums">
        <span className="inline-flex min-w-0 items-center gap-1 text-neutral-500">
          <Cpu className="h-3 w-3 shrink-0" aria-hidden="true" />
          <span className="truncate">{cpu === null ? '—' : `${cpu}%`}</span>
        </span>
        <span className="inline-flex min-w-0 items-center gap-1 text-emerald-400">
          <MemoryStick className="h-3 w-3 shrink-0" aria-hidden="true" />
          <span className="truncate">{mem === null ? '—' : fmtMem(mem)}</span>
        </span>
        <span className="inline-flex min-w-0 items-center gap-1 text-violet-300">
          <HardDrive className="h-3 w-3 shrink-0" aria-hidden="true" />
          <span className="truncate">{io === null ? '—' : fmtIo(io)}</span>
        </span>
      </span>
    </div>
  );
}

function fmtMem(bytes: number): string {
  if (bytes < 1024) return `${Math.max(1, Math.round(bytes))} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(0)} MB`;
  return `${(bytes / 1024 / 1024 / 1024).toFixed(1)} GB`;
}

function fmtIo(bytesPerSec: number): string {
  if (bytesPerSec < 1024) return `${bytesPerSec} B/s`;
  if (bytesPerSec < 1024 * 1024) return `${(bytesPerSec / 1024).toFixed(1)} KB/s`;
  return `${(bytesPerSec / 1024 / 1024).toFixed(1)} MB/s`;
}
