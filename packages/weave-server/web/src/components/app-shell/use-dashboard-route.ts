import { useCallback, useEffect, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import type { ProjectRow } from '@/lib/api';
import { navigate, parseRoute } from '@/lib/route';
import type { MainCategory } from '@/components/CategoryBar';
import type { Mode } from '@/components/CategoryDetail';
import {
  globalFileAssetsKey,
  globalSkillsKey,
  pluginStateKey,
  projectAssetsKey,
  projectMcpKey,
  statuslineKey,
} from './use-dashboard-data';

/**
 * 路由壳：URL 是唯一真源，手势只写它，状态由这里的两条 effect 落。持有
 * selected/globalMode/rpgMode/marketOpen/mainCategory/initialSessionId，
 * 以及进入项目/全局时的数据刷新（invalidate 对应 query key + updates 重拉）。
 */
export function useDashboardNavigation({
  path,
  shellReady,
  projects,
  onResetView,
  setUpdates,
  refreshUpdates,
}: {
  path: string;
  shellReady: boolean;
  projects: ProjectRow[];
  onResetView: () => void;
  setUpdates: (updates: null) => void;
  refreshUpdates: (projectId: number) => void;
}) {
  const queryClient = useQueryClient();
  const [selected, setSelected] = useState<ProjectRow | null>(null);
  const [globalMode, setGlobalMode] = useState(false);
  // RPG 游戏视图模式（/rpg/<scene>）：顶掉常规卡片面，整块主区交给 RpgView。
  const [rpgMode, setRpgMode] = useState(false);
  const [marketOpen, setMarketOpen] = useState(false);
  const [mainCategory, setMainCategory] = useState<MainCategory>('tasks');
  // 全局总览跳进项目任务视图的初始选中会话（离开任务视图即失效）。
  const [initialSessionId, setInitialSessionId] = useState<string | null>(null);

  const refreshProjectWorkspace = useCallback(
    (p: ProjectRow) => {
      void queryClient.invalidateQueries({ queryKey: projectAssetsKey(p.id) });
      void queryClient.invalidateQueries({ queryKey: projectMcpKey(p.id) });
      void queryClient.invalidateQueries({ queryKey: globalSkillsKey(p.id) });
      void queryClient.invalidateQueries({ queryKey: pluginStateKey(p.id) });
      void queryClient.invalidateQueries({ queryKey: statuslineKey(p.id) });
    },
    [queryClient],
  );
  const refreshGlobalWorkspace = useCallback(
    (projectId: number) => {
      void queryClient.invalidateQueries({ queryKey: globalFileAssetsKey });
      void queryClient.invalidateQueries({ queryKey: projectMcpKey(projectId) });
      void queryClient.invalidateQueries({ queryKey: globalSkillsKey(projectId) });
      void queryClient.invalidateQueries({ queryKey: pluginStateKey(projectId) });
    },
    [queryClient],
  );

  const loadProject = useCallback(
    (p: ProjectRow) => {
      setSelected(p);
      setGlobalMode(false);
      setMainCategory('tasks');
      setInitialSessionId(null);
      onResetView();
      setUpdates(null);
      refreshUpdates(p.id);
      refreshProjectWorkspace(p);
    },
    [onResetView, setUpdates, refreshUpdates, refreshProjectWorkspace],
  );

  /** 进入全局伪项目。全局数据是机器级的，任何一个已注册项目都能当读锚点；
   *  一个项目都没有时也要进得去——机器级的那几面（任务 / 资源市场 / 全局技能）
   *  本就不认锚点，认锚点的那几面由各自面板落空态。 */
  const selectGlobal = useCallback(() => {
    const anchor = selected ?? projects[0];
    setGlobalMode(true);
    setMainCategory('tasks');
    setInitialSessionId(null);
    onResetView();
    // 全局装面也走项目路由，但服务端对这几个 id 只当占位：技能面板不认它
    // （无项目时 0 号照取），插件/MCP/更新认（404 → 空态），无锚点时用 0。
    const projectId = anchor?.id ?? 0;
    refreshUpdates(projectId);
    refreshGlobalWorkspace(projectId);
  }, [selected, projects, onResetView, refreshUpdates, refreshGlobalWorkspace]);

  // 开机落在全局伪项目——项目列表空着也照落（全局面不认锚点，一个项目都没有时
  // 它就是唯一站得住的地方）。「还没选中任何东西」（无项目且非全局）只可能是开机
  // 这一瞬——其余每条导航路径都会把两者之一置上——所以导航之后这里不会复发。
  useEffect(() => {
    if (!shellReady) return;
    const route = parseRoute(path);
    if (route.kind === 'share-target' || route.kind === 'open-file') {
      if (!globalMode && !selected) selectGlobal();
      return;
    }
    // 等列表落了定再落点：有项目时锚点要用它（0 号占位取不到插件/MCP/更新）
    if (globalMode || selected) return;
    // 深链还在落（地址已经指明去哪）就别抢，否则刷新 /p/3/tasks 会被拽回全局
    if (route.kind !== 'none') return;
    selectGlobal();
    navigate({ kind: 'global', category: mainCategory }, { replace: true });
  }, [globalMode, selected, shellReady, selectGlobal, path, mainCategory]);

  // URL → 状态（唯一落点）：手势与后退/前进都只改地址，再由这里落成 state。
  // 反过来「状态 → URL」只有手势那几处 navigate，两向不互相触发。
  useEffect(() => {
    if (!shellReady) return;
    const route = parseRoute(path);
    if (route.kind === 'none' || route.kind === 'pane-frame' || route.kind === 'preview-wall' || route.kind === 'share-target' || route.kind === 'open-file') return;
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

  const mode: Mode = globalMode ? 'global' : 'project';
  const activeProject = selected ?? projects[0];
  // 全局模式没有锚定项目时内容照渲染：机器级的面认参数语义不认这个 id，认 id 的
  // 那几面（插件 / MCP / 更新）路由会 404、面板落空态。0 = 无项目的占位。
  const anchorId = activeProject?.id ?? 0;
  const showMain = !!activeProject || globalMode;

  return {
    selected,
    globalMode,
    rpgMode,
    marketOpen,
    mainCategory,
    initialSessionId,
    mode,
    activeProject,
    anchorId,
    showMain,
  };
}
