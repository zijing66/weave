import { useState } from 'react';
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
  verticalListSortingStrategy,
} from '@dnd-kit/sortable';
import type {
  AgentInstanceRow,
  ProjectRow,
  ProjectUpdateSummary,
} from '@/lib/api';
import type { ActionState } from '@/lib/action-feedback';
import type { HarnessSessionCounts } from '@/components/tasks/session-status';
import type { MessageSignal } from '@/components/tasks/session-list-model';
import type { OpenLaunchTerminal } from '@/components/LaunchMenu';
import { useT } from '@/i18n/I18nProvider';
import { PopupWindowsPanel } from '@/components/popup/compose/PopupWindowsPanel';
import { StorageSettingsModal } from '@/components/StorageSettingsModal';
import { GlobalConfigCard } from './projects/global-config-card';
import { ProjectListHeader } from './projects/project-list-header';
import { ProjectCard } from './projects/project-card';
import { ProjectContextMenu } from './projects/project-context-menu';
import { useProjectContextMenu } from './projects/use-project-context-menu';
import { ProjectTerminalMenu, useProjectTerminalMenu } from './projects/project-terminal-menu';
import { ProjectLaunchMenu, useProjectLaunchMenu } from './projects/project-launch-menu';
import { ArchivedProjectsDialog } from './projects/archived-projects-dialog';
import { ProjectActionDialogs } from './projects/project-action-dialogs';
import { NotifyChannelsDialog } from './projects/notify-channels-dialog';
import { useRoleBridge } from './projects/use-role-bridge';
import { visibleProjectsOf } from './projects/project-visibility';

export { visibleProjectsOf } from './projects/project-visibility';
export {
  expeditionBadgeCountOf,
  houseRoleBridgeRowsOf,
  roleAttentionOf,
} from './projects/role-bridge';
export type { RoleBridgeRow } from './projects/role-bridge';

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
  messageSignalOf?: (projectId: number) => MessageSignal | null;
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
  const visibleProjects = visibleProjectsOf(projects);
  const menu = useProjectContextMenu();
  // 传感器按指针能力分流（同 App）：鼠标 5px 位移激活；触屏 200ms 长按激活
  // （容差 8px——长按期间手指微动不误触、不吞列表滚动）。
  const mouseSensor = useSensor(PointerSensor, { activationConstraint: { distance: 5 } });
  const touchSensor = useSensor(TouchSensor, { activationConstraint: { delay: 200, tolerance: 8 } });
  const sortSensors = useSensors(menu.finePointer ? mouseSensor : touchSensor);
  const roleBridge = useRoleBridge(projects);
  const terminalMenu = useProjectTerminalMenu({ onOpenWebTerminal, onOpenTerminal, onCloseTerminal });
  const launchMenu = useProjectLaunchMenu();
  // 归档弹窗开合：本地 UI 态；入口按钮只在有归档项目时出现
  const [archivedOpen, setArchivedOpen] = useState(false);
  // 待确认归档的项目：右键菜单设入，应用内 ConfirmDialog 确认后交 App 执行
  const [confirmTarget, setConfirmTarget] = useState<ProjectRow | null>(null);
  // 待确认迁移目录的项目（同上形）；确认后由 App 弹目录选择器
  const [migrateTarget, setMigrateTarget] = useState<ProjectRow | null>(null);
  // 存储路径设置弹窗（项目卡设置按钮）：图片/文件落盘目录
  const [storageTarget, setStorageTarget] = useState<ProjectRow | null>(null);
  const [notifyDialogFor, setNotifyDialogFor] = useState<ProjectRow | null>(null);
  const [bridgeOpenId, setBridgeOpenId] = useState<number | null>(null);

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

  return (
    <div className="flex flex-col">
      <GlobalConfigCard
        globalActive={globalActive}
        onSelectGlobal={onSelectGlobal}
        onOpenFeatureSettings={onOpenFeatureSettings}
      />
      <PopupWindowsPanel />

      <ProjectListHeader
        archivedCount={archivedProjects.length}
        onOpenArchived={() => setArchivedOpen(true)}
        onAddProject={onAddProject}
      />
      {visibleProjects.length === 0 && (
        <p className="p-3 text-xs text-neutral-500">{t('project.noneRegistered')}</p>
      )}
      <ul className="p-2 space-y-1">
        <DndContext sensors={sortSensors} onDragEnd={onSortEnd}>
          <SortableContext items={visibleProjects.map((p) => p.id)} strategy={verticalListSortingStrategy}>
            {visibleProjects.map((p) => {
              const summary = updateSummaryOf?.(p.id);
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
              return (
                <ProjectCard
                  key={p.id}
                  project={p}
                  globalActive={globalActive}
                  selectedId={selectedId}
                  summary={summary}
                  stats={stats}
                  shareStats={shareStats}
                  pendingQuestions={pendingQuestions}
                  messageSignal={messageSignal}
                  hasUpdate={hasUpdate}
                  terminals={terminals}
                  terminalsHidden={terminalsHidden}
                  terminalsVisible={terminalsVisible}
                  launchLive={launchLive}
                  archiving={archiving}
                  expeditionBadge={roleBridge.expeditionBadgeOf(p.id)}
                  bridgeRows={roleBridge.rowsOf(p.id)}
                  bridgeOpen={bridgeOpenId === p.id}
                  bridgeAttentionOf={roleBridge.attentionOf}
                  factoryOutdated={factoryOutdated}
                  syncState={syncStateOf?.(p.id) ?? 'idle'}
                  factoryState={factoryStateOf?.(p.id) ?? 'idle'}
                  openExplorerState={openExplorerStateOf?.(p.id) ?? 'idle'}
                  openTerminalState={openTerminalStateOf?.(p.id) ?? 'idle'}
                  menu={menu}
                  onSelect={onSelect}
                  onHoverProject={onHoverProject}
                  onSyncNow={onSyncNow}
                  onRefreshFactory={onRefreshFactory}
                  onOpenExplorer={onOpenExplorer}
                  onOpenTerminalMenu={terminalMenu.openTermMenu}
                  onOpenLaunchMenu={launchMenu.openLaunchMenu}
                  onOpenStorage={setStorageTarget}
                  onToggleBridge={(id) => setBridgeOpenId((cur) => (cur === id ? null : id))}
                />
              );
            })}
          </SortableContext>
        </DndContext>
      </ul>

      <ArchivedProjectsDialog
        open={archivedOpen}
        onClose={() => setArchivedOpen(false)}
        archivedProjects={archivedProjects}
        onRestore={onRestore}
        onDelete={onDelete}
        onDeleteMany={onDeleteMany}
        restoreStateOf={restoreStateOf}
      />

      <ProjectActionDialogs
        archiveTarget={confirmTarget}
        migrateTarget={migrateTarget}
        onArchive={onArchive}
        onMigrate={onMigrate}
        onClearArchive={() => setConfirmTarget(null)}
        onClearMigrate={() => setMigrateTarget(null)}
      />

      {/* 存储路径设置弹窗（项目卡设置按钮）：图片/文件落盘目录，空 = 全局默认 */}
      <StorageSettingsModal project={storageTarget} onClose={() => setStorageTarget(null)} />

      {/* 项目级通知通道弹层（右键菜单）：null = 全部启用通道，[] = 不发，[id…] = 指定 */}
      {notifyDialogFor && (
        <NotifyChannelsDialog
          key={notifyDialogFor.id}
          project={notifyDialogFor}
          onClose={() => setNotifyDialogFor(null)}
        />
      )}

      {/* 启动进程弹层（portal popover）：数据面 useLaunchState；run/stop/CRUD 全在这里，
          进终端经 onOpenLaunchTerminal 回调链（App 的 openOverlayPane）。 */}
      <ProjectLaunchMenu
        controller={launchMenu}
        onOpenLaunchTerminal={onOpenLaunchTerminal}
        onOpenLaunchPreview={onOpenLaunchPreview}
        onOpenRemotePreview={onOpenRemotePreview}
      />

      <ProjectContextMenu
        menu={menu.menu}
        menuRef={menu.menuRef}
        onClose={menu.closeMenu}
        onArchive={setConfirmTarget}
        onNotifyChannels={setNotifyDialogFor}
        onMigrate={setMigrateTarget}
        onInitHarness={onInitHarness}
      />

      <ProjectTerminalMenu controller={terminalMenu} terminalsOf={terminalsOf} />
    </div>
  );
}
