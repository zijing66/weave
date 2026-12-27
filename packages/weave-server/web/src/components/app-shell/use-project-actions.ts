import { useCallback } from 'react';
import { api, type ProjectRow, type ProjectUpdateSummary } from '@/lib/api';
import { navigate } from '@/lib/route';
import { useT } from '@/i18n/I18nProvider';
import { useToast } from '@/components/Toast';
import { errorText, useActionFeedback } from '@/lib/action-feedback';
import type { AwaitGate } from '@/lib/await-gate';

/**
 * 项目动作域（App 层）：开目录/终端、关终端、归档/恢复/删除、出厂内容重试、
 * 同步与重跑 init。按钮三态反馈统一走这里的 fb（键按项目 id / 动作名）。
 */
export function useProjectActions({
  selected,
  projects,
  updatesMap,
  ensureUpdates,
  handleSyncAll,
  refreshProjects,
  refreshFactoryStatus,
  openOverlayPane,
  countsRef,
  terminalGate,
}: {
  selected: ProjectRow | null;
  projects: ProjectRow[];
  updatesMap: Record<number, ProjectUpdateSummary>;
  ensureUpdates: (projectId: number, force?: boolean) => void;
  handleSyncAll: (target?: ProjectRow) => Promise<{ updated: number }>;
  refreshProjects: () => void;
  refreshFactoryStatus: () => Promise<boolean>;
  openOverlayPane: (instanceId: string, label: string, autoCommand?: string, viewExit?: boolean) => void;
  countsRef: { current: Record<number, number> };
  terminalGate: { current: AwaitGate };
}) {
  const t = useT();
  const { show } = useToast();
  /** 按钮反馈（loading → ✅ → 2s 复原），按 key 记状态。 */
  const fb = useActionFeedback();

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
    [fb, t, countsRef, terminalGate, openOverlayPane],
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
    [fb, show, t, countsRef, terminalGate],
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
  const factoryStateOf = useCallback((id: number) => fb.stateOf(`factory:${id}`), [fb]);
  const refreshFactoryWithFeedback = useCallback(
    (p: ProjectRow) =>
      fb.run(
        `factory:${p.id}`,
        async () => {
          await api.refreshFactory();
          // 以服务端状态为准：重试后仍没写成就让按钮留着，不报成功。
          const outdated = await refreshFactoryStatus();
          if (outdated) throw new Error(t('errors.factoryStillOutdated'));
          show('success', t('toast.factoryRefreshed'));
        },
        { fail: (e) => t('errors.factoryRefreshFailed', { error: errorText(e) }) },
      ),
    [fb, refreshFactoryStatus, show, t],
  );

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
          const initNeeded =
            summary?.initVersionBehind === true ||
            summary?.needsInit === true ||
            (summary?.missingFiles?.length ?? 0) > 0;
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

  return {
    fb,
    openProjectWithFeedback,
    openExplorerStateOf,
    openTerminalProjectStateOf,
    closeProjectTerminal,
    handleArchiveProject,
    handleRestoreProject,
    restoreActionStateOf,
    archiveActionStateOf,
    handleDeleteProject,
    handleDeleteProjects,
    factoryStateOf,
    refreshFactoryWithFeedback,
    syncActionStateOf,
    syncNowWithFeedback,
    runInitWithFeedback,
  };
}
