import { useCallback, useState } from 'react';
import { api, type Harness, type ProjectRow } from '@/lib/api';
import { navigate } from '@/lib/route';
import { useT } from '@/i18n/I18nProvider';
import { useToast } from '@/components/Toast';
import { errorText, useActionFeedback } from '@/lib/action-feedback';
import { InitHarnessDialog, pendingHarnessesOf } from '@/components/InitHarnessDialog';
import { useHarnessCatalog } from '@/lib/harness-catalog';
import { DirectoryPickerModal } from '@/components/DirectoryPickerModal';

/** init 真落档的 harness（「已接入」事实；inferred 回落行不算）。 */
const integratedIdsOf = (p: ProjectRow): Harness[] =>
  p.harnesses?.filter((h) => !h.inferred).map((h) => h.id) ?? [];

/**
 * 添加项目 / 首接的静默 init（子进程跑 CLI，与「立即同步」的重跑同一端点）；
 * 跑完刷新 updates 拿真账。initHarnessFor 非空 = 弹勾选弹窗（右键补装复用同一 state）。
 */
export function useInitHarnessFlow({
  ensureUpdates,
  refreshProjects,
}: {
  ensureUpdates: (projectId: number, force?: boolean) => void;
  refreshProjects: () => void;
}) {
  const t = useT();
  const { show } = useToast();
  const fb = useActionFeedback();
  const catalog = useHarnessCatalog();
  const [initHarnessFor, setInitHarnessFor] = useState<ProjectRow | null>(null);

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

  const openInitHarness = useCallback(
    (p: ProjectRow) => {
      const existing = integratedIdsOf(p);
      const pending = pendingHarnessesOf(catalog.order, existing);
      if (pending.length === 0) {
        show('info', t('project.initHarnessNone'));
        return;
      }
      setInitHarnessFor(p);
    },
    [show, t, catalog.order],
  );
  const openInitHarnessFor = useCallback((p: ProjectRow) => setInitHarnessFor(p), []);
  const closeInitHarness = useCallback(() => setInitHarnessFor(null), []);
  const confirmInitHarness = useCallback(
    (p: ProjectRow, harnesses: Harness[]) => {
      // 服务端 body.harnesses 是整份替换清单（executor 重写 config.yaml）——
      // 补装须传「已接入 ∪ 新增」并集，只传新项会把已接入的从落档挤掉。
      const merged = [...new Set([...integratedIdsOf(p), ...harnesses])];
      void runInitFor(p, merged);
    },
    [runInitFor],
  );

  return {
    initHarnessFor,
    openInitHarness,
    openInitHarnessFor,
    closeInitHarness,
    confirmInitHarness,
    runInitFor,
  };
}

export type InitHarnessFlow = ReturnType<typeof useInitHarnessFlow>;

export function InitHarnessDialogHost({ flow }: { flow: InitHarnessFlow }) {
  const catalog = useHarnessCatalog();
  const project = flow.initHarnessFor;
  if (!project) return null;
  const existing = integratedIdsOf(project);
  return (
    <InitHarnessDialog
      projectName={project.name}
      existing={existing}
      initial={pendingHarnessesOf(catalog.order, existing)}
      onClose={flow.closeInitHarness}
      onConfirm={(harnesses) => flow.confirmInitHarness(project, harnesses)}
    />
  );
}

/** 添加项目：目录选择器 → harness 勾选 → 静默跑 `weave init`（子进程，与
 *  「立即同步」同一链路；不再开终端敲命令）。已注册项目跳过勾选直接重跑
 *  init（重跑是覆盖式刷新）。多选时只对最后落点起跑。 */
export function useAddProjectFlow({
  projects,
  refreshProjects,
  runInitFor,
  openInitHarnessFor,
}: {
  projects: ProjectRow[];
  refreshProjects: () => void;
  runInitFor: (p: ProjectRow, harnesses?: Harness[]) => Promise<void>;
  openInitHarnessFor: (p: ProjectRow) => void;
}) {
  const t = useT();
  const { show } = useToast();
  const [addProjectPickerOpen, setAddProjectPickerOpen] = useState(false);
  const openAddProjectPicker = useCallback(() => setAddProjectPickerOpen(true), []);
  const closeAddProjectPicker = useCallback(() => setAddProjectPickerOpen(false), []);
  const confirmAddProject = useCallback(
    (paths: string[]) => {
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
        openInitHarnessFor(row);
      })();
    },
    [projects, runInitFor, refreshProjects, show, t, openInitHarnessFor],
  );
  return { addProjectPickerOpen, openAddProjectPicker, closeAddProjectPicker, confirmAddProject };
}

export type AddProjectFlow = ReturnType<typeof useAddProjectFlow>;

export function AddProjectDialog({
  flow,
  projects,
}: {
  flow: AddProjectFlow;
  projects: ProjectRow[];
}) {
  return (
    <DirectoryPickerModal
      open={flow.addProjectPickerOpen}
      existingPaths={projects.map((p) => p.path)}
      onClose={flow.closeAddProjectPicker}
      onConfirm={flow.confirmAddProject}
    />
  );
}
