import { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { RefreshCw } from 'lucide-react';
import { api, type ConfigFileId, type SetupStep } from '@/lib/api';
import type { Harness } from '@weavecode/core/harness';
import { cn } from '@/lib/utils';
import { useT } from '@/i18n/I18nProvider';
import { Tooltip } from '@/components/ui/tooltip';
import { ConfirmDialog } from '@/components/ConfirmDialog';
import { Skeleton } from '@/components/ui/skeleton';
import { HarnessConfigPanel } from './HarnessConfigPanel';
import { InstallActions } from './InstallActions';
import { PermissionForm } from './PermissionForm';
import { AuthGatewayActions } from './AuthGatewayActions';
import { SetupStepsBar } from './SetupStepsBar';
import { ConfigEditorDrawer } from './ConfigEditorDrawer';
import { STEP_LABEL, defaultSelected, stateLabel } from './config-setup-model';

/**
 * 配置页骨架（server 按能力面派生步骤，web 是一份通用步骤条——不写 harness 名）。
 * 三步通用（安装 / 登录与网关 / 通用配置，能力面缺席的步标 unsupported），横向步骤
 * chips 等分自适应、可点击，下方内容区随步整体切换：前两步是该步自己的操作区，
 * 通用配置步 = manage 形态的配置面板（主页面只管档位/漂移/快照备份，编辑收进右侧
 * 抽屉）。首次载入默认落在「当前已完成的最后一步」；每步底部带上一步/下一步。
 */
export function ConfigSetupSteps({
  harness,
  projectId,
}: {
  harness: Harness;
  projectId: number | null;
}) {
  const t = useT();
  const queryClient = useQueryClient();
  const stepsQuery = useQuery({
    queryKey: ['harness-setup-steps', harness, projectId],
    queryFn: () => api.getSetupSteps(harness, projectId),
    staleTime: Infinity,
    retry: false,
  });
  const steps: SetupStep[] | null = stepsQuery.isError ? [] : (stepsQuery.data?.steps ?? null);
  const [busy, setBusy] = useState<Record<string, boolean>>({});
  const [selected, setSelected] = useState<SetupStep['id'] | null>(null);
  const [editorOpen, setEditorOpen] = useState(false);
  // 通用配置步的当前档位（manage 面板与抽屉共用——抽屉跟随主页面切档）
  const [generalFile, setGeneralFile] = useState<ConfigFileId>(projectId != null ? 'project' : 'user');
  // 抽屉的未保存草稿计数（HarnessConfigPanel 上提；null = 无未保存改动）
  const [dirtyCount, setDirtyCount] = useState<number | null>(null);
  const [closeConfirm, setCloseConfirm] = useState(false);

  const recheck = async (id: SetupStep['id']): Promise<void> => {
    setBusy((c) => ({ ...c, [id]: true }));
    try {
      await queryClient.invalidateQueries({ queryKey: ['harness-setup-steps', harness, projectId] });
    } finally {
      setBusy((c) => ({ ...c, [id]: false }));
    }
  };

  const requestClose = (): void => {
    if (dirtyCount !== null && dirtyCount > 0) setCloseConfirm(true);
    else setEditorOpen(false);
  };

  const effectiveSelected =
    selected && steps?.some((s) => s.id === selected)
      ? selected
      : steps
        ? (steps[defaultSelected(steps)]?.id ?? null)
        : null;
  const current = steps?.find((s) => s.id === effectiveSelected) ?? null;
  const currentIndex = steps?.findIndex((s) => s.id === effectiveSelected) ?? -1;
  const goStep = (delta: number): void => {
    if (!steps || currentIndex < 0) return;
    const next = steps[Math.min(steps.length - 1, Math.max(0, currentIndex + delta))];
    if (next) setSelected(next.id);
  };

  return (
    <div className="w-full min-w-0 space-y-3">
      <section className="rounded-xl border border-edge/[0.06] bg-neutral-900/40 p-3">
        <div className="flex items-center gap-2">
          <span className="text-xs font-semibold text-neutral-300">{t('cfg.setup.title')}</span>
          {stepsQuery.error && (
            <span className="min-w-0 truncate text-10 text-red-400">{String(stepsQuery.error)}</span>
          )}
        </div>

        <SetupStepsBar
          steps={steps}
          busy={busy}
          effectiveSelected={effectiveSelected}
          onSelect={setSelected}
        />
        {!steps && <Skeleton className="mt-2 h-24 w-full rounded-lg" />}

        {/* 选中步骤的功能操作区：四步同一容器（标题行 + 步内容 + 上下步导航）——
            通用配置步的内容 = manage 配置面板（档位/漂移/快照备份），其余步 = StepActions */}
        {current && (
          <div className="mt-2 rounded-lg border border-edge/[0.06] bg-neutral-900/60 p-3">
            <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
              <span className="text-xs font-medium text-neutral-200">{t(STEP_LABEL[current.id])}</span>
              <span className={cn('text-10', current.state === 'ok' ? 'text-emerald-400/80' : 'text-neutral-500')}>
                {t(stateLabel(current.state))}
              </span>
              {current.version && <span className="text-10 text-neutral-600">v{current.version}</span>}
              {current.detail && <span className="text-10 text-neutral-600">{current.detail}</span>}
              <Tooltip label={t('cfg.setup.recheck')}>
                <button
                  disabled={busy[current.id] === true}
                  onClick={() => void recheck(current.id)}
                  className="ml-auto rounded p-1 text-neutral-600 transition-colors hover:bg-neutral-800 hover:text-neutral-300 disabled:opacity-40"
                >
                  <RefreshCw className={cn('size-3', busy[current.id] === true && 'animate-spin')} />
                </button>
              </Tooltip>
            </div>
            {current.id === 'general' ? (
              <div className="pt-2">
                <HarnessConfigPanel
                  harness={harness}
                  projectId={projectId}
                  variant="manage"
                  controlledFile={generalFile}
                  onFileChange={setGeneralFile}
                  onOpenEditor={() => setEditorOpen(true)}
                />
              </div>
            ) : (
              <div className="pt-2">
                <StepActions
                  step={current}
                  harness={harness}
                  projectId={projectId}
                  onDone={() => void recheck(current.id)}
                />
              </div>
            )}
            {/* 上下步导航：四步统一在容器尾部 */}
            <div className="flex items-center justify-end gap-2 pt-2">
              <button
                disabled={currentIndex <= 0}
                onClick={() => goStep(-1)}
                className="rounded-md border border-edge/[0.12] bg-neutral-800 px-2.5 py-1 text-xs font-medium text-neutral-300 transition-colors hover:bg-neutral-700 disabled:opacity-40"
              >
                {t('cfg.setup.prevStep')}
              </button>
              <button
                disabled={steps == null || currentIndex < 0 || currentIndex >= steps.length - 1}
                onClick={() => goStep(1)}
                className="rounded-md bg-mac-accent px-2.5 py-1 text-xs font-medium text-white transition-opacity hover:opacity-90 disabled:opacity-40"
              >
                {t('cfg.setup.nextStep')}
              </button>
            </div>
          </div>
        )}
      </section>

      {/* 配置查看与编辑抽屉（右锚定；档位跟随主页面） */}
      {editorOpen && (
        <ConfigEditorDrawer
          harness={harness}
          projectId={projectId}
          file={generalFile}
          dirtyCount={dirtyCount}
          onDirty={setDirtyCount}
          onClose={requestClose}
        />
      )}
      <ConfirmDialog
        open={closeConfirm}
        title={t('cfg.setup.drawerTitle')}
        message={t('cfg.setup.drawerCloseConfirm', { count: dirtyCount ?? 0 })}
        confirmLabel={t('cfg.setup.drawerDiscard')}
        onConfirm={() => {
          setCloseConfirm(false);
          setEditorOpen(false);
          setDirtyCount(null);
        }}
        onClose={() => setCloseConfirm(false)}
      />
    </div>
  );
}

/** 单步操作区（按 step.id 分流；标题行/状态/导航归外壳容器，这里只渲染步内容）。 */
function StepActions({
  step,
  harness,
  projectId,
  onDone,
}: {
  step: SetupStep;
  harness: Harness;
  projectId: number | null;
  /** 本步动作落定后上提（父层重拉步骤状态）。 */
  onDone: () => void;
}) {
  return (
    <div className="space-y-2">
      {step.id === 'install' && <InstallActions step={step} harness={harness} onDone={onDone} />}
      {step.id === 'authGateway' && <AuthGatewayActions step={step} harness={harness} projectId={projectId} onDone={onDone} />}
      {step.id === 'permissions' && step.permissions && (
        <PermissionForm step={step} harness={harness} projectId={projectId} onDone={onDone} />
      )}
      {!step.permissions && step.reason && <p className="text-10 text-neutral-600">{step.reason}</p>}
    </div>
  );
}
