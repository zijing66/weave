import { Suspense, lazy, useCallback, useEffect, useState } from 'react';
import { useT } from '@/i18n/I18nProvider';
import { useProjects } from '@/hooks/use-projects';
import { useRoutePath, parseRoute, navigate } from '@/lib/route';
import { useSessionGitForeground } from '@/hooks/use-session-git-foreground';
import { useSessionStatus } from '@/components/tasks/session-status-store';
import { useCardCounts } from '@/hooks/use-card-counts';
import { useProjectUpdates } from '@/hooks/use-project-updates';
import { useTerminalCounts } from '@/hooks/use-terminal-counts';
import { useLaunchLive } from '@/hooks/use-launch-live';
import { useAssetMutations } from '@/hooks/use-asset-mutations';
import { useUiMode } from '@/lib/ui-mode';
import { useToast } from '@/components/Toast';
import { cn } from '@/lib/utils';
import { ProjectList } from '@/components/ProjectList';
import { MarketModal } from '@/components/MarketModal';
import { DashboardOverview } from '@/components/DashboardOverview';
import { CategoryBar, type MainCategory } from '@/components/CategoryBar';
import { CategoryDetail, type ResourceView } from '@/components/CategoryDetail';
import { FileViewer } from '@/components/FileViewer';
import { SkillDetailDrawer } from '@/components/SkillDetailDrawer';
import { SkeletonMain, SkeletonRows } from '@/components/ui/skeleton';
import { addPreviewTarget } from '@/components/preview-wall-store';
import { TopBar } from './top-bar';
import { Sidebar } from './sidebar';
import { ProjectHeader } from './project-header';
import { OnboardingBanner } from './onboarding-banner';
import { GlobalModals } from './global-modals';
import { OpenFileModal, ShareTargetModal } from '@/components/ShareTargetModal';
import { markShareOpenIntent, queueSharedFiles } from '@/lib/share-target';
import { initOpenFileHandling, subscribeOpenFiles } from '@/lib/open-file';
import { RpgChunkFallback } from './rpg-chunk-fallback';
import { useDashboardNavigation } from './use-dashboard-route';
import { useDashboardData } from './use-dashboard-data';
import { useDashboardSse } from './use-dashboard-sse';
import { useDashboardShortcuts } from './use-dashboard-shortcuts';
import { useDashboardDialogs } from './use-dashboard-dialogs';
import { useDashboardCategory, type DrawerSkill } from './use-dashboard-category';
import { useProjectSignals } from './use-project-signals';
import { useProjectActions } from './use-project-actions';
import {
  AddProjectDialog,
  InitHarnessDialogHost,
  useAddProjectFlow,
  useInitHarnessFlow,
} from './init-harness-flow';
import { MoveProjectFlowHost, useMoveProjectFlow } from './move-project-flow';

// G2.6 收尾硬项：rpg 域懒加载——weave 启动不载游戏场景元素，切到游戏视图才
// 拉独立 chunk（验收 = 主 chunk 不含 rpg 符号）。
const RpgView = lazy(() => import('@/rpg/RpgView').then((m) => ({ default: m.RpgView })));

export function Dashboard({ onBootReady }: { onBootReady: () => void }) {
  const t = useT();
  // 项目列表 + 归档面（TanStack Query 缓存域）：fetch/缓存/失效归 useProjects，
  // 重拉统一走 refreshProjects()（= invalidateQueries——SSE 帧与变更后的落定都指它）。
  const { projects, archivedProjects, refreshProjects, shellReady, reorderProjects } =
    useProjects(onBootReady);
  /** 位置（`lib/route.ts`）：URL 是唯一真源，手势只写它，状态由路由壳落。 */
  const path = useRoutePath();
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
  // 分类卡计数（hook 规则 / 编排定义）：变更经 window 事件回报，见 useCardCounts。
  const { hookRules, refreshHookRules, orchestrations } = useCardCounts();
  // 项目更新域（选中报告 + 行内计数缓存 + push 帧），见 useProjectUpdates。
  const { updates, setUpdates, updatesMap, setUpdatesMap, refreshUpdates, ensureUpdates } =
    useProjectUpdates();
  const { show } = useToast();
  const { layout } = useUiMode();
  const isDesktop = layout === 'desktop';
  const [selectedFile, setSelectedFile] = useState<string | null>(null);
  const [selectedSourceFile, setSelectedSourceFile] = useState<string | null>(null);
  const [drawerSkill, setDrawerSkill] = useState<DrawerSkill | null>(null);
  const [openFiles, setOpenFiles] = useState<File[] | null>(null);
  // 资源管理页视图（提升到此，切分类来回不丢）：'config' = 配置；'packs' = 以插件包为主；'files' = 只读文件视图
  const [resourceView, setResourceView] = useState<ResourceView>('config');
  const [statuslineNonce, setStatuslineNonce] = useState(0);
  // 移动端外壳（<1024px 单栏）：左栏改滑出抽屉。
  const [mobilePanel, setMobilePanel] = useState<'projects' | null>(null);
  useEffect(() => {
    if (isDesktop) setMobilePanel(null);
  }, [isDesktop]);
  useEffect(() => {
    const unsubscribe = subscribeOpenFiles((files) => setOpenFiles(files));
    initOpenFileHandling();
    return unsubscribe;
  }, []);

  const onResetView = useCallback(() => {
    setSelectedFile(null);
    setSelectedSourceFile(null);
    setDrawerSkill(null);
  }, []);
  const nav = useDashboardNavigation({
    path,
    shellReady,
    projects,
    onResetView,
    setUpdates,
    refreshUpdates,
  });
  const gitRoute = parseRoute(path);
  useSessionGitForeground(
    gitRoute.kind === 'project' ? gitRoute.projectId : null,
    gitRoute.kind === 'project' && gitRoute.category === 'tasks' && gitRoute.sessionId
      ? [gitRoute.sessionId]
      : [],
  );
  const data = useDashboardData({
    selected: nav.selected,
    globalMode: nav.globalMode,
    projects,
  });
  const dialogs = useDashboardDialogs();
  const signals = useProjectSignals({
    sessions: allSessions,
    failedDeliveries,
    inflightCounts,
    statuses: sessionStatuses,
    questions: sessionQuestions,
    path,
  });
  // 项目卡终端角标 + 开终端放行闸（push 帧驱动），见 useTerminalCounts。
  const { terminalCounts, hiddenCounts, countsRef, terminalGate } = useTerminalCounts();
  // 项目卡启动进程（火箭）角标：launch 实例活数 + 失败标（launchLive push 帧）。
  const { liveCounts: launchLiveCounts } = useLaunchLive();

  // 资产装卸 handler 域（安装/卸载/启停/同步），见 useAssetMutations。
  const {
    handleInstallSkill, handleInstallFileAsset, handleInstallMcp, handleInstallMcpBatch, handleInstallPlugin,
    handleUninstallSkill, handleUninstallFileAsset, handleUninstallMcp, handleUninstallPluginMarket,
    handleCycleMcpEnable, handleSyncAll, handleCyclePluginState, handleUninstallPlugin,
    uninstallSkillSafely,
  } = useAssetMutations({
    t, show, selected: nav.selected, projects, globalMode: nav.globalMode, installCaps: data.installCaps,
    refreshAssets: data.refreshAssets, refreshMcp: data.refreshMcp,
    refreshGlobalSkills: data.refreshGlobalSkills, refreshPluginRows: data.refreshPluginRows,
    refreshUpdates, ensureUpdates,
  });
  const actions = useProjectActions({
    selected: nav.selected,
    projects,
    updatesMap,
    ensureUpdates,
    handleSyncAll,
    refreshProjects,
    refreshFactoryStatus: data.refreshFactoryStatus,
    openOverlayPane: dialogs.openOverlayPane,
    countsRef,
    terminalGate,
  });
  const initFlow = useInitHarnessFlow({ ensureUpdates, refreshProjects });
  const addFlow = useAddProjectFlow({
    projects,
    refreshProjects,
    runInitFor: initFlow.runInitFor,
    openInitHarnessFor: initFlow.openInitHarnessFor,
  });
  const moveFlow = useMoveProjectFlow({ refreshProjects });
  useDashboardSse({
    selected: nav.selected,
    projects,
    refreshProjects,
    refreshMcp: data.refreshMcp,
    refreshGlobalSkills: data.refreshGlobalSkills,
    refreshPluginRows: data.refreshPluginRows,
    refreshUpdates,
  });
  useDashboardShortcuts({
    path,
    mainCategory: nav.mainCategory,
    onTogglePalette: dialogs.togglePalette,
    onToggleBrowser: dialogs.toggleBrowserPicker,
  });

  // 选中项目的既有 updates 刷新结果回填行计数缓存 —— 顶栏/任务页与行内按钮
  // 共用同一份取数，不为行列表单独再拉。
  useEffect(() => {
    if (nav.selected && updates) {
      setUpdatesMap((prev) => ({
        ...prev,
        [nav.selected!.id]: {
          available: updates.available,
          needsInit: updates.needsInit,
          initVersionBehind: updates.initVersionBehind,
          missingFiles: updates.missingFiles ?? [],
        },
      }));
    }
  }, [updates, nav.selected, setUpdatesMap]);

  const category = useDashboardCategory({
    globalMode: nav.globalMode,
    selected: nav.selected,
    allSessions,
    orchestrations,
    hookRules,
    mcpRows: data.mcpRows,
    assets: data.assets,
    globalAssets: data.globalAssets,
    globalSkillGroups: data.globalSkillGroups,
    pluginRows: data.pluginRows,
    updates,
    statuslineSource: data.statuslineSource,
    selectedFile,
    drawerSkill,
  });

  const handleSharePick = useCallback(
    (sessionId: string, files: File[], shareId: string): boolean => {
      const row = allSessions?.find((s) => s.sessionId === sessionId);
      const project =
        row?.projectId != null ? projects.find((p) => p.id === row.projectId) : undefined;
      if (!row || row.projectId == null || !project || project.hidden || project.archivedAt) {
        show('error', t('shareTarget.noProject'));
        return false;
      }
      queueSharedFiles(sessionId, files, shareId);
      markShareOpenIntent(sessionId);
      navigate(
        { kind: 'project', projectId: row.projectId, category: 'tasks', sessionId },
        { replace: true },
      );
      return true;
    },
    [allSessions, projects, show, t],
  );
  const closeShareTarget = useCallback(() => {
    navigate({ kind: 'global', category: 'tasks' }, { replace: true });
  }, []);
  const handleOpenFilePick = useCallback(
    (sessionId: string, files: File[]): boolean => {
      const ok = handleSharePick(sessionId, files, '');
      if (ok) setOpenFiles(null);
      return ok;
    },
    [handleSharePick],
  );
  const closeOpenFile = useCallback(() => {
    setOpenFiles(null);
    if (parseRoute(path).kind === 'open-file') {
      navigate({ kind: 'global', category: 'tasks' }, { replace: true });
    }
  }, [path]);

  const selectCategory = useCallback(
    (c: MainCategory) => {
      // 换卡即离开会话级（URL 里不再带 sid），由 route effect 落 state
      navigate(
        nav.globalMode || !nav.selected
          ? { kind: 'global', category: c }
          : { kind: 'project', projectId: nav.selected.id, category: c, sessionId: null },
      );
      if (c === 'personalization') setStatuslineNonce((n) => n + 1);
      // reopen → pick up rule changes made elsewhere before the card count shows
      if (c === 'weave') refreshHookRules();
    },
    [nav.globalMode, nav.selected, refreshHookRules],
  );

  /** 全局任务总览行点击：退出全局 → 载入对应项目 → 任务视图选中该会话。 */
  const openSessionInProject = useCallback(
    (projectId: number, sessionId: string) => {
      if (!projects.some((p) => p.id === projectId)) return;
      navigate({ kind: 'project', projectId, category: 'tasks', sessionId });
    },
    [projects],
  );

  /** 任务视图里选中/取消选中会话 → 写 URL（三级位置）。 */
  const selectTaskSession = useCallback(
    (sessionId: string | null) => {
      const projectId = nav.selected?.id ?? projects[0]?.id;
      if (projectId === undefined) return;
      navigate({ kind: 'project', projectId, category: 'tasks', sessionId });
    },
    [nav.selected, projects],
  );

  // 左右两栏各只挂载一份：桌面 inline 栏与移动滑出抽屉复用同一 JSX（isDesktop
  // 互斥渲染，不会双挂载）。移动端选中项目顺手收抽屉（setMobilePanel(null)
  // 在桌面是空操作）。
  const projectListEl = shellReady ? (
    <ProjectList
      projects={projects}
      selectedId={nav.selected?.id}
      globalActive={nav.globalMode}
      onSelect={(p) => {
        navigate({ kind: 'project', projectId: p.id, category: 'tasks', sessionId: null });
        setMobilePanel(null);
      }}
      onOpenFeatureSettings={dialogs.openGlobalSettings}
      onSelectGlobal={() => {
        navigate({ kind: 'global', category: 'tasks' });
        setMobilePanel(null);
      }}
      onOpenExplorer={(p) => actions.openProjectWithFeedback(p, 'explorer')}
      onOpenTerminal={(p) => actions.openProjectWithFeedback(p, 'terminal')}
      onOpenWebTerminal={(p, instance) => dialogs.openOverlayPane(instance.id, p.name)}
      onOpenLaunchTerminal={(instanceId, label, viewExit) => dialogs.openOverlayPane(instanceId, label, undefined, viewExit)}
      onOpenLaunchPreview={(instanceId, label, transport, source) =>
        addPreviewTarget({ instanceId, label, transport, source })
      }
      onOpenRemotePreview={dialogs.openRemotePreview}
      openExplorerStateOf={actions.openExplorerStateOf}
      openTerminalStateOf={actions.openTerminalProjectStateOf}
      onCloseTerminal={actions.closeProjectTerminal}
      onHoverProject={ensureUpdates}
      updateSummaryOf={(id) => updatesMap[id]}
      syncStateOf={actions.syncActionStateOf}
      onSyncNow={(p) => void actions.syncNowWithFeedback(p)}
      sessionStatsOf={(id) => projectStats.get(id)}
      shareStatsOf={(id) => shareStats.get(id)}
      pendingQuestionsOf={(id) => signals.pendingQuestionsByProject.get(id) ?? 0}
      messageSignalOf={(id) => signals.messageSignalByProject.get(id) ?? null}
      hasUpdateOf={(id) => signals.hasUpdateByProject.has(id)}
      terminalsOf={(id) => terminalCounts[id] ?? 0}
      terminalsHiddenOf={(id) => hiddenCounts[id] ?? 0}
      launchLiveOf={(id) => launchLiveCounts[id] ?? 0}
      onReorder={reorderProjects}
      archivedProjects={archivedProjects}
      onArchive={actions.handleArchiveProject}
      archiveStateOf={actions.archiveActionStateOf}
      onMigrate={moveFlow.startMigrate}
      onInitHarness={initFlow.openInitHarness}
      onRestore={actions.handleRestoreProject}
      onDelete={actions.handleDeleteProject}
      onDeleteMany={actions.handleDeleteProjects}
      restoreStateOf={actions.restoreActionStateOf}
      factoryOutdated={data.factoryOutdated}
      onRefreshFactory={(p) => void actions.refreshFactoryWithFeedback(p)}
      factoryStateOf={actions.factoryStateOf}
      onAddProject={addFlow.openAddProjectPicker}
    />
  ) : (
    <SkeletonRows rows={7} />
  );

  return (
    <>
      {/* h-full 不用 h-dvh：根 zoom 下视口单位被二次放大（125% 时整页溢出
          25%），html/body/#root 已钉 100%（index.css），百分比链不溢出。 */}
      <div className={cn('h-full bg-neutral-950', layout === 'mobile' ? 'app-frame-mobile' : 'app-frame')}>
        <div
          className={cn(
            'h-full flex flex-col border border-edge/[0.08] bg-neutral-900/40 shadow-mac overflow-hidden',
            layout === 'mobile' ? 'rounded-none' : 'rounded-2xl',
          )}
        >
          {/* E4 验收③：游戏视图进入即全屏——顶栏与左侧项目栏隐藏，唯一退出在视图内。 */}
          {!nav.rpgMode && (
            <TopBar
              isDesktop={isDesktop}
              onOpenMobileProjects={() => setMobilePanel('projects')}
              onOpenFileBrowser={dialogs.openBrowserPicker}
              onOpenPalette={dialogs.openPalette}
              onOpenSettings={() => dialogs.openSettings()}
            />
          )}

          <div className="flex flex-1 overflow-hidden">
            {/* Level 1 — global config (pseudo-project) + projects。
                <lg 收进滑出抽屉（见底部 mobilePanel overlay）。rpgMode / 资源市场整页接管时隐藏。 */}
            <Sidebar
              isDesktop={isDesktop}
              desktopVisible={!nav.rpgMode && !nav.marketOpen}
              mobileOpen={mobilePanel !== null}
              onCloseMobile={() => setMobilePanel(null)}
            >
              {projectListEl}
            </Sidebar>

            {/* Level 2 + 3 — categories + detail */}
            <main className="flex-1 flex flex-col overflow-hidden relative">
              {nav.marketOpen ? (
                // 资源市场整页：主区 100% 交给 MarketModal（弹层壳改页面壳），返回走顶栏按钮/Ctrl+P。
                <MarketModal
                  onClose={() => navigate({ kind: 'global', category: nav.mainCategory })}
                  projectId={nav.anchorId}
                  projects={projects}
                  capabilities={data.installCaps}
                  onInstallSkill={(skill, scope, harness, target) => handleInstallSkill(skill, scope, harness, target)}
                  onInstallMcp={(name, config, scope, harness, target) => handleInstallMcp(name, config, scope, harness, target)}
                  onInstallMcpBatch={(servers, scope, harness, target) => handleInstallMcpBatch(servers, scope, harness, target)}
                  onInstallFileAsset={(file, scope, harness, target) => handleInstallFileAsset(file, scope, harness, target)}
                  onInstallPlugin={(plugin, target) => handleInstallPlugin(plugin, target)}
                  onUninstallSkill={(name, scope, harness, target) => handleUninstallSkill(name, scope, harness, target)}
                  onUninstallMcp={(name, scope, harness, target) => handleUninstallMcp(name, scope, harness, target)}
                  onUninstallFileAsset={(file, scope, harness, target) => handleUninstallFileAsset(file, scope, harness, target)}
                  onUninstallPlugin={(plugin, target) => handleUninstallPluginMarket(plugin, target)}
                  onJumpToProject={(projectId) => {
                    // null = 全局伪项目；行点击即跳对应项目的资源管理卡（'files' = 资源管理）
                    if (projectId === null) navigate({ kind: 'global', category: 'files' });
                    else navigate({ kind: 'project', projectId, category: 'files', sessionId: null });
                  }}
                />
              ) : nav.rpgMode ? (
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
                        nav.selected
                          ? navigate({ kind: 'project', projectId: nav.selected.id, category: 'tasks', sessionId: null })
                          : navigate({ kind: 'global', category: 'tasks' })
                      }
                    />
                  </Suspense>
                </div>
              ) : nav.showMain ? (
                <>
                  <ProjectHeader
                    selected={nav.selected}
                    globalMode={nav.globalMode}
                    updates={updates}
                    fb={actions.fb}
                    handleSyncAll={handleSyncAll}
                    runInitWithFeedback={actions.runInitWithFeedback}
                  />

                  <CategoryBar
                    category={nav.mainCategory}
                    onSelect={selectCategory}
                    data={category.categoryData}
                  />

                  {/* 任务视图自管两栏内部滚动（全高），其余分类沿用外层滚动 */}
                  <div
                    className={cn(
                      'flex-1 relative',
                      nav.mainCategory === 'tasks' && !nav.globalMode
                        ? 'overflow-hidden !p-0'
                        : 'overflow-y-auto p-3',
                    )}
                  >
                    {!shellReady ? (
                      // 首次访问：主区（分类栏 + 技能/资产列表）用骨架顶住
                      <SkeletonMain />
                    ) : (
                      <>
                        <OnboardingBanner projects={projects} />
                        {/* 首页仪表盘：只在全局总览的默认（任务）页摆，切到别的分类不跟 */}
                        {nav.globalMode && nav.mainCategory === 'tasks' && (
                          <DashboardOverview sessions={allSessions} statuses={sessionStatuses} />
                        )}
                        <CategoryDetail
                          projectId={nav.anchorId}
                          mode={nav.mode}
                          category={nav.mainCategory}
                          resourceView={resourceView}
                          onResourceViewChange={setResourceView}
                          statuslineNonce={statuslineNonce}
                          assets={data.assets}
                          globalAssets={data.globalAssets}
                          homeDir={data.homeDir}
                          mcpRows={data.mcpRows}
                          updates={updates}
                          globalSkillGroups={data.globalSkillGroups}
                          pluginRows={data.pluginRows}
                          statuslineSource={data.statuslineSource}
                          installCaps={data.installCaps}
                          onUninstallSkill={handleUninstallSkill}
                          onUninstallMcp={handleUninstallMcp}
                          onCycleMcpEnable={handleCycleMcpEnable}
                          onCyclePluginState={handleCyclePluginState}
                          onUninstallPlugin={handleUninstallPlugin}
                          onOpenFile={(relPath) => {
                            setSelectedSourceFile(null);
                            setSelectedFile(relPath);
                            setDrawerSkill(null);
                          }}
                          onOpenSourceFile={(relPath) => {
                            setSelectedFile(null);
                            setDrawerSkill(null);
                            setSelectedSourceFile(relPath);
                          }}
                          onOpenSkillDetail={(name, sc, source, pluginKey, harness) => {
                            setSelectedFile(null);
                            setSelectedSourceFile(null);
                            setDrawerSkill({ name, scope: sc, source, pluginKey, harness });
                          }}
                          projects={projects}
                          onOpenSession={openSessionInProject}
                          onSelectSession={selectTaskSession}
                          initialSessionId={nav.initialSessionId ?? undefined}
                        />
                      </>
                    )}
                  </div>

                  {/* File preview drawer — same right-side slot as the skill drawer */}
                  {selectedFile && nav.activeProject && (
                    <FileViewer
                      projectId={nav.activeProject.id}
                      relPath={selectedFile}
                      global={nav.globalMode}
                      agent={category.selectedAsset?.harness}
                      onClose={() => setSelectedFile(null)}
                    />
                  )}
                  {selectedSourceFile && nav.activeProject && (
                    <FileViewer
                      projectId={nav.activeProject.id}
                      relPath={selectedSourceFile}
                      mode="source"
                      onClose={() => setSelectedSourceFile(null)}
                    />
                  )}

                  {/* Skill detail drawer overlays the main column */}
                  {drawerSkill && (
                    <SkillDetailDrawer
                      key={`${drawerSkill.scope}-${drawerSkill.name}`}
                      projectId={nav.activeProject?.id ?? 0}
                      name={drawerSkill.name}
                      scope={drawerSkill.scope}
                      source={drawerSkill.source}
                      pluginKey={drawerSkill.pluginKey}
                      agent={drawerSkill.harness}
                      files={category.drawerFiles}
                      readOnly={!nav.globalMode && drawerSkill.scope === 'user'}
                      outdated={category.drawerUpdate?.outdated ?? false}
                      custom={category.drawerUpdate?.custom ?? false}
                      onUninstall={() => {
                        uninstallSkillSafely(drawerSkill.name, drawerSkill.scope, drawerSkill.harness);
                        setDrawerSkill(null);
                      }}
                      onClose={() => setDrawerSkill(null)}
                      home={data.homeDir}
                    />
                  )}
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
            </main>
          </div>
        </div>
      </div>

      <GlobalModals dialogs={dialogs} projects={projects} selected={nav.selected} />
      {parseRoute(path).kind === 'share-target' && (
        <ShareTargetModal
          sessions={allSessions}
          projects={projects}
          statuses={sessionStatuses}
          onPick={handleSharePick}
          onClose={closeShareTarget}
        />
      )}
      {openFiles && (
        <OpenFileModal
          files={openFiles}
          sessions={allSessions}
          projects={projects}
          statuses={sessionStatuses}
          onPick={handleOpenFilePick}
          onClose={closeOpenFile}
        />
      )}
      <InitHarnessDialogHost flow={initFlow} />
      <AddProjectDialog flow={addFlow} projects={projects} />
      <MoveProjectFlowHost flow={moveFlow} projects={projects} />
    </>
  );
}
