import { useCallback, useEffect, useRef, useState } from 'react';
import {
  CircleCheck,
  CircleDashed,
  CircleAlert,
  RefreshCw,
  SlidersHorizontal,
  ExternalLink,
  Copy,
  Eye,
  EyeOff,
  Trash2,
  ChevronDown,
  ChevronRight,
  X,
} from 'lucide-react';
import { api, type ConfigFileId, type ConfigModelOption, type GatewayEntryRow, type GatewayModelRow, type GatewayPreviewResponse, type SetupStep, type SetupStepsResponse } from '@/lib/api';

import type { Harness } from '@weavecode/core/harness';
import { cn } from '@/lib/utils';
import { useT } from '@/i18n/I18nProvider';
import type { MessageKey } from '@/i18n/dict';
import { useToast } from '@/components/Toast';
import { errorText } from '@/lib/action-feedback';
import { Input } from '@/components/ui/input';
import { Tooltip } from '@/components/ui/tooltip';
import { ConfirmDialog } from '@/components/ConfirmDialog';
import { Combobox, type ComboboxOption } from '@/components/ui/combobox';
import { Switch } from '@/components/ui/switch';
import { Skeleton } from '@/components/ui/skeleton';
import { copyText } from '@/lib/clipboard';
import { formatStamp } from '@/lib/hook-payload';
import { joinModelValue, splitModelValue, modelNameAfterChange, gatewayDraftDirty } from '@/lib/config-form';
import { DiffDialog } from './DiffDialog';
import { HarnessConfigPanel } from './HarnessConfigPanel';

/**
 * 配置页骨架（server 按能力面派生步骤，web 是一份通用步骤条——不写 harness 名）。
 * 三步通用（安装 / 登录与网关 / 通用配置，能力面缺席的步标 unsupported），横向步骤
 * chips 等分自适应、可点击，下方内容区随步整体切换：前两步是该步自己的操作区，
 * 通用配置步 = manage 形态的配置面板（主页面只管档位/漂移/快照备份，编辑收进右侧
 * 抽屉）。首次载入默认落在「当前已完成的最后一步」；每步底部带上一步/下一步。
 */

const STEP_LABEL: Record<SetupStep['id'], MessageKey> = {
  install: 'cfg.setup.stepInstall',
  authGateway: 'cfg.setup.stepAuthGateway',
  permissions: 'cfg.setup.stepPermissions',
  general: 'cfg.setup.stepGeneral',
};

/** bin 名（引导句用）：antigravity 的命令是 agy。 */
const BIN_OF: Partial<Record<Harness, string>> = { antigravity: 'agy' };

function stateIcon(state: SetupStep['state'], busy: boolean): typeof CircleCheck {
  if (busy) return RefreshCw;
  if (state === 'ok') return CircleCheck;
  if (state === 'pending') return CircleDashed;
  return CircleAlert;
}

function stateColor(state: SetupStep['state'], busy: boolean): string {
  if (busy) return 'text-mac-accent animate-spin';
  if (state === 'ok') return 'text-emerald-400';
  if (state === 'pending') return 'text-neutral-500';
  if (state === 'fail') return 'text-red-400';
  return 'text-neutral-600';
}

function stateLabel(state: SetupStep['state']): MessageKey {
  return state === 'ok'
    ? 'cfg.setup.stateOk'
    : state === 'pending'
      ? 'cfg.setup.statePending'
      : state === 'fail'
        ? 'cfg.setup.stateFail'
        : 'cfg.setup.stateUnsupported';
}

/**
 * 默认选中：前两步（里程碑）全 ok → 通用配置（管理落点）；否则最后一个完成的
 * 里程碑；一个都没完成 = 第一步。通用配置自身不算里程碑。
 */
function defaultSelected(steps: SetupStep[]): number {
  let last = 0;
  let allOk = true;
  for (let i = 0; i < steps.length; i++) {
    const step = steps[i]!;
    if (step.id === 'general') continue;
    if (step.state === 'ok') last = i;
    else allOk = false;
  }
  return allOk ? steps.length - 1 : last;
}

export function ConfigSetupSteps({
  harness,
  projectId,
}: {
  harness: Harness;
  projectId: number | null;
}) {
  const t = useT();
  const [steps, setSteps] = useState<SetupStep[] | null>(null);
  const [busy, setBusy] = useState<Record<string, boolean>>({});
  const [selected, setSelected] = useState<SetupStep['id'] | null>(null);
  const [editorOpen, setEditorOpen] = useState(false);
  // 通用配置步的当前档位（manage 面板与抽屉共用——抽屉跟随主页面切档）
  const [generalFile, setGeneralFile] = useState<ConfigFileId>(projectId != null ? 'project' : 'user');
  // 抽屉的未保存草稿计数（HarnessConfigPanel 上提；null = 无未保存改动）
  const [dirtyCount, setDirtyCount] = useState<number | null>(null);
  const [closeConfirm, setCloseConfirm] = useState(false);

  const load = useCallback(async (): Promise<void> => {
    try {
      const r: SetupStepsResponse = await api.getSetupSteps(harness, projectId);
      setSteps(r.steps);
      setSelected((prev) => {
        if (prev && r.steps.some((s) => s.id === prev)) return prev;
        return r.steps[defaultSelected(r.steps)]?.id ?? null;
      });
    } catch {
      setSteps([]);
    }
  }, [harness, projectId]);

  useEffect(() => {
    void load();
  }, [load]);

  const recheck = async (id: SetupStep['id']): Promise<void> => {
    setBusy((c) => ({ ...c, [id]: true }));
    try {
      await load();
    } finally {
      setBusy((c) => ({ ...c, [id]: false }));
    }
  };

  const requestClose = (): void => {
    if (dirtyCount !== null && dirtyCount > 0) setCloseConfirm(true);
    else setEditorOpen(false);
  };

  const bin = BIN_OF[harness] ?? harness;
  const current = steps?.find((s) => s.id === selected) ?? null;
  const currentIndex = steps?.findIndex((s) => s.id === selected) ?? -1;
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
        </div>

        {/* 步骤条：恒单行等分（步骤条只许一行）；chip 内图标+标签、状态文字在其下，
            标签过长换行不截断——窄屏文字也全可见。首拉未回 = 同形状骨架（四 chip
            + 内容块），不用「…」文本（形状跳变刺眼）。 */}
        <div className="flex w-full items-stretch gap-1 pt-2">
          {!steps &&
            [0, 1, 2, 3].map((i) => (
              <div key={i} className="flex min-w-0 flex-1 items-center gap-1">
                {i > 0 && <span className="h-px w-3 shrink-0 bg-edge/[0.14]" aria-hidden />}
                <div className="flex min-w-0 flex-1 flex-col items-center justify-center gap-1 rounded-lg px-1.5 py-2 sm:flex-row sm:gap-1.5">
                  <Skeleton className="h-3.5 w-3.5 shrink-0 rounded" />
                  <Skeleton className="h-3 w-14" />
                </div>
              </div>
            ))}
          {(steps ?? []).map((step, i) => {
            const Icon = stateIcon(step.state, busy[step.id] === true);
            const active = selected === step.id;
            return (
              <div key={step.id} className="flex min-w-0 flex-1 items-center gap-1">
                {i > 0 && <span className="h-px w-3 shrink-0 bg-edge/[0.14]" aria-hidden />}
                <button
                  onClick={() => setSelected(step.id)}
                  className={cn(
                    'flex min-w-0 flex-1 flex-col items-center justify-center gap-0.5 rounded-lg px-1.5 py-1.5 text-center text-xs transition-colors sm:flex-row sm:gap-1.5',
                    active
                      ? 'bg-neutral-800 text-neutral-100 shadow-mac-sm'
                      : 'text-neutral-500 hover:bg-neutral-900/60 hover:text-neutral-300',
                  )}
                >
                  <span className="flex min-w-0 items-center gap-1.5">
                    <Icon className={cn('size-3.5 shrink-0', stateColor(step.state, busy[step.id] === true))} />
                    <span className="font-medium leading-tight">{t(STEP_LABEL[step.id])}</span>
                  </span>
                  <span
                    className={cn(
                      'text-10',
                      step.state === 'ok' ? 'text-emerald-400/80' : active ? 'text-neutral-400' : 'text-neutral-600',
                    )}
                  >
                    {t(stateLabel(step.state))}
                  </span>
                </button>
              </div>
            );
          })}
        </div>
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
                  bin={bin}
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
  bin,
  harness,
  projectId,
  onDone,
}: {
  step: SetupStep;
  bin: string;
  harness: Harness;
  projectId: number | null;
  /** 本步动作落定后上提（父层重拉步骤状态）。 */
  onDone: () => void;
}) {
  return (
    <div className="space-y-2">
      {step.id === 'install' && <InstallActions step={step} />}
      {step.id === 'authGateway' && <AuthGatewayActions step={step} harness={harness} bin={bin} projectId={projectId} onDone={onDone} />}
      {step.id === 'permissions' && step.permissions && (
        <PermissionForm step={step} harness={harness} projectId={projectId} onDone={onDone} />
      )}
      {!step.permissions && step.reason && <p className="text-10 text-neutral-600">{step.reason}</p>}
    </div>
  );
}

/** 步一 · 安装：官网链接 + 官方安装命令（安装知识归 harness 包，server 随步下发）。 */
function InstallActions({ step }: { step: SetupStep }) {
  const t = useT();
  const { show } = useToast();
  const install = step.install;

  const copy = async (): Promise<void> => {
    if (!install) return;
    const ok = await copyText(install.command);
    if (ok) show('success', t('cfg.setup.copied'));
  };

  if (!install) return null;
  return (
    <div className="space-y-2">
      <a
        href={install.website}
        target="_blank"
        rel="noreferrer"
        className="inline-flex items-center gap-1 text-11 text-mac-accent hover:underline"
      >
        <ExternalLink className="size-3" />
        <span className="break-all">{install.website}</span>
      </a>
      <div className="flex items-center gap-2">
        <code className="min-w-0 flex-1 break-all rounded-lg border border-edge/[0.08] bg-neutral-950/60 px-2.5 py-1.5 font-mono text-11 text-neutral-200">
          {install.command}
        </code>
        <Tooltip label={t('cfg.setup.copy')}>
          <button
            onClick={() => void copy()}
            className="shrink-0 rounded-md border border-edge/[0.12] bg-neutral-800 p-1.5 text-neutral-300 transition-colors hover:bg-neutral-700"
          >
            <Copy className="size-3.5" />
          </button>
        </Tooltip>
      </div>
      {step.state !== 'ok' && (
        <p className="text-10 leading-relaxed text-neutral-600">{t('cfg.setup.installPendingHint')}</p>
      )}
    </div>
  );
}

/** 步 · 默认权限（可选）：下拉切档（默认 = 当前值 ?? 推荐档，推荐档标徽），
 * 切换即走两拍确认（写前 diff 弹层，取消不落盘）；清除回宿主默认；可选步不挡
 * next。档位词表随步下发（web 零键形）。项目视图：面支持项目级覆盖 = 独立设档
 *（落项目档），否则只读展示全局态（操作去全局视图）。 */
function PermissionForm({
  step,
  harness,
  projectId,
  onDone,
}: {
  step: SetupStep;
  harness: Harness;
  projectId: number | null;
  onDone: () => void;
}) {
  const t = useT();
  const { show } = useToast();
  const perms = step.permissions!;
  const projectView = projectId != null && perms.projectFile != null;
  const globalOnly = projectId != null && perms.projectFile == null;
  // 已配置 = 跟随现值；未配置 = 空选项（''，预选推荐档但未落盘——预选值直接
  // 点选会被同值短路，永远写不进去，2026-12-08 实测）。setMode 只在确认落定后调——
  // 确认弹层取消时受控下拉自动回显旧值。
  const [mode, setMode] = useState<string>(perms.current ?? '');
  const [saving, setSaving] = useState(false);
  const [preview, setPreview] = useState<{ before: string; after: string } | null>(null);
  const [pendingRun, setPendingRun] = useState<(() => Promise<void>) | null>(null);
  const [clearConfirm, setClearConfirm] = useState(false);

  /** 两拍公共路径：先探 before/after，无变化直接执行，有变化弹 diff。 */
  const previewThen = async (run: () => Promise<void>, body: Record<string, unknown>): Promise<void> => {
    setSaving(true);
    try {
      const r = await api.postConfigPermissions({ harness, projectId: projectView ? projectId : null, ...body });
      if (!r.requiresConfirm) {
        await run();
        return;
      }
      setPendingRun(() => run);
      setPreview({ before: r.before ?? '', after: r.after ?? '' });
    } catch (e) {
      show('error', t('cfg.onboard.saveFailed', { error: errorText(e) }));
    } finally {
      setSaving(false);
    }
  };

  /** 下拉切档即触发：两拍确认后才改受控值（取消 = 下拉回显旧档）。空选项 = 仅
   * 展示推荐档，选定即写（未配置态也一条路落盘）。 */
  const switchTo = (modeId: string): void => {
    if (modeId !== '' && modeId === mode) return;
    if (modeId === '') return;
    void previewThen(
      async () => {
        setSaving(true);
        try {
          await api.postConfigPermissions({ harness, projectId, mode: modeId, confirm: true });
          show('success', t('cfg.setup.permissionsApplied'));
          setMode(modeId);
          onDone();
        } catch (e) {
          show('error', t('cfg.onboard.saveFailed', { error: errorText(e) }));
        } finally {
          setSaving(false);
        }
      },
      { mode: modeId },
    );
  };

  const clear = (): void => {
    void previewThen(
      async () => {
        setSaving(true);
        try {
          await api.postConfigPermissions({ harness, projectId, action: 'reset', confirm: true });
          show('success', t('cfg.setup.permissionsCleared'));
          setMode('');
          onDone();
        } catch (e) {
          show('error', t('cfg.onboard.saveFailed', { error: errorText(e) }));
        } finally {
          setSaving(false);
        }
      },
      { action: 'reset' },
    );
  };

  return (
    <div className="space-y-2">
      <p className="text-10 leading-relaxed text-neutral-600">
        {projectView ? t('cfg.setup.permissionsHintProject') : t('cfg.setup.permissionsHint')}
      </p>
      {/* 全局配置面（项目视图且不支持项目级）：只读展示全局态，操作去全局视图 */}
      {globalOnly && (
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1 rounded-lg border border-edge/[0.06] bg-neutral-900/40 px-2 py-1.5">
          <span className="shrink-0 text-10 text-neutral-600">{t('cfg.setup.globalConfigTag')}</span>
          {perms.current != null ? (
            <span className="text-11 text-neutral-300">{perms.modes.find((m) => m.id === perms.current)?.label ?? perms.current}</span>
          ) : (
            <span className="text-11 text-neutral-500">{t('cfg.setup.permissionsUnset')}</span>
          )}
          <span className="text-10 text-neutral-600">{t('cfg.setup.globalOnlyHint')}</span>
        </div>
      )}
      {/* 恒下拉（未配置 = 空选项显示推荐档占位；选定即两拍确认落盘；全局配置面只读不出现） */}
      {!globalOnly && (
      <div className="flex flex-wrap items-center gap-2">
        <Combobox
          value={mode}
          options={[
            ...(perms.current == null
              ? [{ value: '', label: t('cfg.setup.permissionsUnset'), hint: t('cfg.setup.permissionsUnsetHint') }]
              : []),
            ...perms.modes.map((m) => ({
              value: m.id,
              label: m.id === perms.recommended ? `${m.label} (${t('cfg.setup.permissionsRecommended')})` : m.label,
              hint: m.description,
            })),
          ]}
          onChange={switchTo}
          searchPlaceholder={t('cfg.setup.permissionsPick')}
          className="max-w-md min-w-56"
        />
        {perms.current != null && (
          <span className="text-10 text-neutral-500">{t('cfg.setup.permissionsCurrent')}</span>
        )}
      </div>
      )}
      {perms.current != null && !globalOnly && (
        <button
          disabled={saving}
          onClick={() => setClearConfirm(true)}
          className="rounded-md border border-edge/[0.12] bg-neutral-800 px-2.5 py-1 text-xs font-medium text-neutral-300 transition-colors hover:bg-neutral-700 disabled:opacity-40"
        >
          {t('cfg.setup.permissionsClear')}
        </button>
      )}

      <ConfirmDialog
        open={clearConfirm}
        title={t('cfg.setup.permissionsClear')}
        message={t('cfg.setup.permissionsClearConfirm')}
        confirmLabel={t('cfg.setup.permissionsClear')}
        onConfirm={() => {
          setClearConfirm(false);
          clear();
        }}
        onClose={() => setClearConfirm(false)}
      />
      <DiffDialog
        open={preview != null}
        title={t('cfg.setup.previewTitle')}
        beforeLabel={t('cfg.setup.previewBefore')}
        afterLabel={t('cfg.setup.previewAfter')}
        before={preview?.before ?? ''}
        after={preview?.after ?? ''}
        split
        footer={
          <>
            <button
              onClick={() => {
                setPreview(null);
                setPendingRun(null);
              }}
              className="rounded-md border border-edge/[0.12] bg-neutral-800 px-3 py-1.5 text-xs font-medium text-neutral-200 hover:bg-neutral-700"
            >
              {t('cfg.setup.previewCancel')}
            </button>
            <button
              onClick={() => {
                setPreview(null);
                void pendingRun?.();
              }}
              className="rounded-md bg-mac-accent px-3 py-1.5 text-xs font-medium text-white hover:opacity-90"
            >
              {t('cfg.setup.previewConfirm')}
            </button>
          </>
        }
        onClose={() => {
          setPreview(null);
          setPendingRun(null);
        }}
      />
    </div>
  );
}

/** 活检测结果两行（连通 / 认证——各一行，标题下方）：running = 转圈占位，
 * idle = 未检测（不自动跑，摆「未检测」占位 + 手动检测钮——探针要真发网络请求，
 * 展开即跑拖慢打开速度；结果+检测时刻缓存在浏览器本地，下一次打开直接显示）。 */
function AuthCheckRows({
  state,
  checkedAt,
  onRerun,
}: {
  state: 'idle' | 'running' | { reachable: boolean; authenticated: boolean };
  /** 上次真跑完成时刻（epoch ms；缓存命中时随结果一起回显）。 */
  checkedAt: number | null;
  onRerun: () => void;
}) {
  const t = useT();
  const row = (ok: boolean | null, label: string): React.ReactNode => (
    <div className="flex items-center gap-1.5">
      {ok === null ? (
        <RefreshCw className="size-3 shrink-0 animate-spin text-neutral-500" />
      ) : ok ? (
        <CircleCheck className="size-3 shrink-0 text-emerald-400" />
      ) : (
        <CircleDashed className="size-3 shrink-0 text-neutral-600" />
      )}
      <span className={cn('text-11', ok === true ? 'text-emerald-400' : ok === false ? 'text-neutral-500' : 'text-neutral-400')}>
        {label}
      </span>
    </div>
  );
  const at = checkedAt ? formatStamp(new Date(checkedAt).toISOString()) : null;
  return (
    <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
      {state === 'running'
        ? row(null, t('cfg.setup.checkRunning'))
        : state === 'idle'
          ? row(false, t('cfg.setup.checkNotRun'))
          : (
            <>
              {row(state.reachable, t('cfg.setup.checkReachable'))}
              {row(state.authenticated, t('cfg.setup.checkAuthenticated'))}
            </>
          )}
      {at && state !== 'running' && (
        <Tooltip label={t('cfg.setup.checkAt')}>
          <span className="text-10 text-neutral-600">{t('cfg.setup.checkAtShort', { time: at })}</span>
        </Tooltip>
      )}
      {state !== 'running' && (
        <Tooltip label={t('cfg.setup.recheck')}>
          <button
            onClick={onRerun}
            className="rounded p-0.5 text-neutral-600 transition-colors hover:bg-neutral-800 hover:text-neutral-300"
          >
            <RefreshCw className="size-3" />
          </button>
        </Tooltip>
      )}
    </div>
  );
}

/** 步二 · 登录与网关：两条认证路（官方登录 / 自定义网关）折叠条互切（单选，同
 * 档案折叠条形态——头行带认证态摘要与 switch，展开各自的操作区）。状态行恒在
 * 标题下方（当前生效路 = 官方认证态 / 网关连通+认证态，各一行）。 */
function AuthGatewayActions({
  step,
  harness,
  bin,
  projectId,
  onDone,
}: {
  step: SetupStep;
  harness: Harness;
  bin: string;
  projectId: number | null;
  onDone: () => void;
}) {
  const t = useT();
  const auth = step.auth;
  const gw = step.gateway;
  // 展开路（单选）：缺省 = 官方已走网关或网关已配 → 网关；否则官方登录
  const [route, setRoute] = useState<'official' | 'gateway'>(
    (auth?.viaGateway || (gw?.state === 'ok' && !auth?.state)) ? 'gateway' : 'official',
  );
  // 展开路的活检测（连通 / 认证各一行，标题下方）：**不自动跑**——探针要真发网络
  // 请求，展开即跑拖慢打开；结果缓存在浏览器本地（按 harness+target 分键），展开时
  // 直接显示上次缓存，点「重新检测」才真跑一次。
  type CheckResult = { reachable: boolean; authenticated: boolean };
  type CheckState = 'idle' | 'running' | CheckResult;
  const checkCacheKey = (target: 'official' | 'gateway'): string => `weave:authcheck:${harness}:${target}`;
  const readCheckCacheAt = (target: 'official' | 'gateway'): number | null => {
    try {
      const raw = localStorage.getItem(checkCacheKey(target));
      if (!raw) return null;
      const parsed = JSON.parse(raw) as { checkedAt?: unknown };
      return typeof parsed.checkedAt === 'number' ? parsed.checkedAt : null;
    } catch {
      return null;
    }
  };
  const [checkState, setCheckState] = useState<{ official: CheckState; gateway: CheckState }>(() => {
    const read = (target: 'official' | 'gateway'): CheckState => {
      try {
        const raw = localStorage.getItem(checkCacheKey(target));
        if (!raw) return 'idle';
        const parsed = JSON.parse(raw) as CheckResult;
        if (typeof parsed.reachable !== 'boolean' || typeof parsed.authenticated !== 'boolean') return 'idle';
        return parsed;
      } catch {
        return 'idle';
      }
    };
    return { official: read('official'), gateway: read('gateway') };
  });
  // 检测完成时刻（随缓存持久化，结果旁展示「检测于 hh:mm:ss」）
  const [checkedAt, setCheckedAt] = useState<{ official: number | null; gateway: number | null }>(() => ({
    official: readCheckCacheAt('official'),
    gateway: readCheckCacheAt('gateway'),
  }));
  const runCheck = useCallback(
    (target: 'official' | 'gateway'): void => {
      const can = target === 'official' ? (auth?.canCheckOfficial ?? false) : (auth?.canCheckGateway ?? false) && (gw?.state === 'ok');
      if (!can) return;
      setCheckState((c) => ({ ...c, [target]: 'running' }));
      api
        .postConfigAuthCheck({ harness, target })
        .then((r) => {
          const stamp = { ...r, checkedAt: Date.now() };
          try {
            localStorage.setItem(checkCacheKey(target), JSON.stringify(stamp));
          } catch {
            // 存不下（隐私模式等）= 只当次会话有效，不拦展示
          }
          setCheckState((c) => ({ ...c, [target]: r }));
          setCheckedAt((c) => ({ ...c, [target]: stamp.checkedAt }));
        })
        .catch(() => {
          setCheckState((c) => ({ ...c, [target]: { reachable: false, authenticated: false } }));
          setCheckedAt((c) => ({ ...c, [target]: Date.now() }));
        });
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [harness, auth?.canCheckOfficial, auth?.canCheckGateway, gw?.state],
  );
  if (!auth && !gw) {
    return step.reason ? <p className="text-10 text-neutral-600">{step.reason}</p> : null;
  }
  // 项目视图三分：支持项目级覆盖（claude）/ 网关为全局配置（codex/agy，只读）/ 全局视图。
  const projSupported = projectId != null && gw?.projectFile != null;
  // 当前生效网关：支持覆盖的项目视图 = 项目覆盖优先、回落全局；其余 = 本档网关。
  const effectiveGw = projSupported ? (gw?.current ?? gw?.user?.current ?? null) : (gw?.current ?? null);
  // 当前生效路 = 官方（生效网关缺席：未配置或只存了档案没激活——项目视图按生效口径判，
  // 不按项目档孤证，全局走网关时不再误亮官方开关）
  const officialActive = !effectiveGw;
  // 继承态（仅支持覆盖的项目视图）：项目没覆盖、全局网关在生效 → 网关条打「继承自全局」tag
  const inheritsGlobal = projSupported && gw?.current == null && (gw?.user?.current != null);
  const { show } = useToast();
  const [switchingOfficial, setSwitchingOfficial] = useState(false);
  /** 切回官方 = 清网关生效键（reset，只删网关键不动凭据；成功后 onDone 重拉步骤态）。
   * 只在全局视图出现（项目视图的清覆盖走网关区「清除项目覆盖」）。 */
  const switchToOfficial = async (): Promise<void> => {
    setSwitchingOfficial(true);
    try {
      await api.postConfigGateway({ harness, action: 'reset', projectId: null });
      onDone();
    } catch (e) {
      show('error', t('cfg.onboard.saveFailed', { error: errorText(e) }));
    } finally {
      setSwitchingOfficial(false);
    }
  };
  return (
    <div className="space-y-1">
      {auth && (
        <div className={cn('rounded-lg border', officialActive ? 'border-emerald-500/40' : route === 'official' ? 'border-edge/[0.14]' : 'border-edge/[0.06]')}>
          <button
            type="button"
            onClick={() => setRoute('official')}
            aria-expanded={route === 'official'}
            className="flex min-w-0 w-full flex-wrap items-center gap-x-2 gap-y-0.5 px-2 py-1.5 text-left"
          >
            {route === 'official' ? <ChevronDown className="size-3 shrink-0 text-neutral-600" /> : <ChevronRight className="size-3 shrink-0 text-neutral-600" />}
            <span className="text-11 font-medium text-neutral-200">{t('cfg.setup.authSection')}</span>
            <span
              className={cn(
                'text-10',
                auth.state === 'ok' && !auth.viaGateway ? 'text-emerald-400' : 'text-neutral-600',
              )}
            >
              {auth.state === 'ok'
                ? auth.viaGateway
                  ? t('cfg.setup.authInactiveRoute')
                  : t('cfg.setup.authOk')
                : auth.state === 'pending'
                  ? t('cfg.setup.authPending')
                  : t('cfg.setup.authUnknown')}
            </span>
            {/* 生效标记：哪条路真在生效（官方条/网关条二选一亮绿边，头行再补一枚 tag） */}
            {officialActive && (
              <span className="shrink-0 rounded bg-emerald-500/15 px-1.5 py-0.5 text-10 text-emerald-300">
                {t('cfg.setup.effectiveTag')}
              </span>
            )}
            {/* 切换开关（与网关档案行同款互斥语义）：开 = 当前走官方；点开 = 清网关键切回官方。
                项目视图 = 展示口径（官方/网关的切换走网关区的清除覆盖/档案激活），只读。 */}
            <Switch
              checked={officialActive}
              disabled={switchingOfficial || projectId != null}
              title={officialActive
                ? t('cfg.setup.authActiveSwitch')
                : projectId != null
                  ? t('cfg.setup.projectViewSwitchHint')
                  : t('cfg.setup.authSwitchTo')}
              onChange={(on) => {
                if (on) void switchToOfficial();
              }}
            />
          </button>
          {route === 'official' && (
            <div className="space-y-1 border-t border-edge/[0.06] px-2 py-2">
              {/* 活检测两行（标题下方）：官方可连通 / 官方已认证——缓存优先，点钮才真跑。
                  登录态摘要已折叠条头行，这里不再重复摆状态行。 */}
              {auth.canCheckOfficial && (
                <AuthCheckRows state={checkState.official} checkedAt={checkedAt.official} onRerun={() => runCheck('official')} />
              )}
              {auth.detail && <p className="text-10 text-neutral-600">{auth.detail}</p>}
              {auth.state === 'pending' && (
                <p className="text-10 leading-relaxed text-neutral-600">
                  {auth.loginCommand
                    ? t('cfg.setup.loginHintCmd', { command: auth.loginCommand })
                    : t('cfg.setup.authHint', { bin })}
                </p>
              )}
              {auth.state !== 'ok' && auth.reason && (
                <p className="text-10 leading-relaxed text-neutral-600">{auth.reason}</p>
              )}
            </div>
          )}
        </div>
      )}
      {gw && (
        <div className={cn('rounded-lg border', !officialActive ? 'border-emerald-500/40' : route === 'gateway' ? 'border-edge/[0.14]' : 'border-edge/[0.06]')}>
          <button
            type="button"
            onClick={() => setRoute('gateway')}
            aria-expanded={route === 'gateway'}
            className="flex min-w-0 w-full flex-wrap items-center gap-x-2 gap-y-0.5 px-2 py-1.5 text-left"
          >
            {route === 'gateway' ? <ChevronDown className="size-3 shrink-0 text-neutral-600" /> : <ChevronRight className="size-3 shrink-0 text-neutral-600" />}
            <span className="text-11 font-medium text-neutral-200">{t('cfg.setup.gatewaySection')}</span>
            <span className={cn('text-10', gw.state === 'ok' ? 'text-emerald-400' : 'text-neutral-600')}>
              {gw.state === 'ok' ? t('cfg.setup.gatewayOk') : t('cfg.setup.gatewayPending')}
            </span>
            {/* 生效标记：哪条路真在生效（官方条/网关条二选一亮绿边，头行再补一枚 tag） */}
            {!officialActive && (
              <span className="shrink-0 rounded bg-emerald-500/15 px-1.5 py-0.5 text-10 text-emerald-300">
                {t('cfg.setup.effectiveTag')}
              </span>
            )}
            {/* 继承态（支持覆盖的项目视图：项目没覆盖、全局网关在生效） */}
            {inheritsGlobal && (
              <span className="shrink-0 rounded bg-neutral-800 px-1.5 py-0.5 text-10 text-neutral-400">
                {t('cfg.setup.inheritGlobalTag')}
              </span>
            )}
          </button>
          {route === 'gateway' && (
            <div className="space-y-1 border-t border-edge/[0.06] px-2 py-2">
              {/* 活检测两行（标题下方）：网关可连通 / 网关认证通过（能拉模型列表）——
                  前提 = 当前已激活；缓存优先，点钮才真跑 */}
              {auth?.canCheckGateway && gw.state === 'ok' && (
                <AuthCheckRows state={checkState.gateway} checkedAt={checkedAt.gateway} onRerun={() => runCheck('gateway')} />
              )}
              <GatewayForm gateway={gw} harness={harness} projectId={projectId} onDone={onDone} />
            </div>
          )}
        </div>
      )}
    </div>
  );
}

/** 网关表单：档案行（一键激活/删除）+ 表单（名字/地址/Key/线格式/模型清单）+ 恢复官方
 * 默认；项目视图（支持项目级的 harness）= 全局只读 + 此项目覆盖两段式，激活只经档案行。
 * 模型清单三形态按面下发词表分流（槽位制/逐项制/单值制，web 零 harness 名）；
 * 保存并激活与档案行激活走两段式（preview → DiffDialog 确认 → 才落盘）。 */
const FILE_LABEL: Record<ConfigFileId, MessageKey> = {
  user: 'cfg.file.user',
  project: 'cfg.file.project',
  projectLocal: 'cfg.file.projectLocal',
  global: 'cfg.file.global',
};
/**
 * 模型展示名输入（默认与模型名相同——留空即同 id）：窄格贴在模型选择器后；
 * 值等于裸名时视为「未自定义」，落 undefined（server/harness 缺省 = 同 id）。
 */
function ModelNameInput({
  row,
  bareId,
  onChange,
}: {
  row: GatewayModelRow | undefined;
  bareId: string;
  onChange: (name: string | undefined) => void;
}) {
  const t = useT();
  const custom = row?.name && row.name !== bareId ? row.name : '';
  return (
    <Tooltip label={t('cfg.setup.modelNameHint')}>
      <Input
        value={custom}
        onChange={(e) => {
          const v = e.target.value.trim();
          onChange(v && v !== bareId ? v : undefined);
        }}
        placeholder={bareId || t('cfg.setup.modelNamePlaceholder')}
        name={`weaveSetupModelName_${bareId}`}
        autoComplete="off"
        spellCheck={false}
        className="w-24 shrink-0 sm:w-36"
      />
    </Tooltip>
  );
}

/**
 * 模型清单编辑器（三形态随面下发词表分流，web 零 harness 名）：单值制 = 一格输入；
 * 槽位制 = 每槽一行；逐项制 = 键值行（radio 默认位 + 删除）。测过连通（有候选）=
 * Combobox 下拉（候选外值 creatable 落 = 手输两用）；没测过 = 纯手输 Input。
 * 新建表单与档案折叠条展开态共用。候选选入时 display_name（label）随行落 name
 * ——档案没存过 name 的话激活投影就出不了 _MODEL_NAME 行。
 */
function candidateNameOf(options: ComboboxOption[] | null, value: string): string | undefined {
  const label = options?.find((o) => o.value === value)?.label;
  return label && label !== value ? label : undefined;
}
function ModelListEditor({
  gateway,
  models,
  onChange,
  candidateOptions,
  onBackfill,
}: {
  gateway: NonNullable<SetupStep['gateway']>;
  models: GatewayModelRow[];
  onChange: (next: GatewayModelRow[]) => void;
  candidateOptions: ComboboxOption[] | null;
  /** 测过连通后的一键回填（null = 无回填钮，如槽位制）。 */
  onBackfill?: (() => void) | null;
}) {
  const t = useT();
  const touch = (next: GatewayModelRow[]): void => onChange(next);

  if (gateway.singleModelField) {
    const row = models[0];
    const { model: bareId, oneM } = row ? splitModelValue(row.id) : { model: '', oneM: false };
    const setOneM = (on: boolean): void => touch(models.map((m) => ({ ...m, id: joinModelValue(splitModelValue(m.id).model, on) })));
    return (
      <div className="flex items-center gap-1.5">
        {candidateOptions ? (
          <Combobox
            value={bareId}
            options={candidateOptions}
            creatable
            onChange={(v) => touch(v ? [{ id: joinModelValue(v, oneM) }] : [])}
            placeholder={t('cfg.setup.fieldBindModel')}
            searchPlaceholder={t('cfg.setup.modelsPick')}
            className="max-w-md flex-1"
          />
        ) : (
          <Input
            value={bareId}
            onChange={(e) => {
              const v = e.target.value.trim();
              touch(v ? [{ id: joinModelValue(v, oneM) }] : []);
            }}
            placeholder={t('cfg.setup.fieldBindModel')}
            name="weaveSetupGatewayModel"
            autoComplete="off"
            spellCheck={false}
            className="max-w-md flex-1"
          />
        )}
        <OneMToggle disabled={!row} checked={oneM} onChecked={setOneM} />
      </div>
    );
  }

  if (gateway.modelSlots) {
    return (
      <div className="space-y-1">
        {gateway.modelSlots.map((slot) => {
          const hit = models.find((m) => m.tier === slot.id);
          const { model: bareId, oneM } = hit ? splitModelValue(hit.id) : { model: '', oneM: false };
          const put = (nextBare: string, nextOneM: boolean, candName?: string): void => {
            const without = models.filter((m) => m.tier !== slot.id);
            const id = joinModelValue(nextBare, nextOneM);
            if (!id) {
              touch(without);
              return;
            }
            const keptName = modelNameAfterChange(hit, id, candName);
            touch([...without, { id, tier: slot.id, ...(keptName ? { name: keptName } : {}) }]);
          };
          return (
            <div key={slot.id} className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-1">
              <span className="w-full truncate text-10 text-neutral-500 sm:w-48 sm:shrink-0" title={slot.label}>
                {slot.label}
              </span>
              {candidateOptions ? (
                <Combobox
                  value={bareId}
                  options={candidateOptions}
                  creatable
                  onChange={(v) => put(v, oneM, candidateNameOf(candidateOptions, v))}
                  placeholder={slot.optional ? t('cfg.setup.modelsSlotOptional') : t('cfg.setup.modelsPick')}
                  searchPlaceholder={t('cfg.setup.modelsPick')}
                  className="flex-1"
                />
              ) : (
                <Input
                  value={bareId}
                  onChange={(e) => put(e.target.value.trim(), oneM)}
                  placeholder={slot.optional ? t('cfg.setup.modelsSlotOptional') : ''}
                  name={`weaveSetupGatewaySlot_${slot.id}`}
                  autoComplete="off"
                  spellCheck={false}
                  className="flex-1"
                />
              )}
              {slot.supportsName !== false && (
                <ModelNameInput row={hit} bareId={bareId} onChange={(name) => touch(models.map((mm) => (mm.tier === slot.id ? { ...mm, name } : mm)))} />
              )}
              <OneMToggle disabled={!hit} checked={oneM} onChecked={(v) => put(bareId, v)} />
            </div>
          );
        })}
      </div>
    );
  }

  return (
    <div className="space-y-1">
      {models.map((m, idx) => {
        const { model: bareId, oneM } = splitModelValue(m.id);
        const put = (nextBare: string, nextOneM: boolean, candName?: string): void => {
          const id = joinModelValue(nextBare, nextOneM);
          const keptName = modelNameAfterChange(m, id, candName);
          touch(
            models.map((row, i) =>
              i === idx ? { ...row, id, ...(keptName ? { name: keptName } : { name: undefined }) } : row,
            ),
          );
        };
        return (
        <div key={idx} className="flex items-center gap-1.5">
          {candidateOptions ? (
            <Combobox
              value={bareId}
              options={candidateOptions}
              creatable
              onChange={(v) => put(v, oneM, candidateNameOf(candidateOptions, v))}
              placeholder={t('cfg.setup.fieldBindModel')}
              searchPlaceholder={t('cfg.setup.modelsPick')}
              className="flex-1"
            />
          ) : (
            <Input
              value={bareId}
              onChange={(e) => put(e.target.value, oneM)}
              placeholder={t('cfg.setup.fieldBindModel')}
              name={`weaveSetupGatewayModel_${idx}`}
              autoComplete="off"
              spellCheck={false}
              className="flex-1"
            />
          )}
          <ModelNameInput row={m} bareId={bareId} onChange={(name) => touch(models.map((row, i) => (i === idx ? { ...row, name } : row)))} />
          <OneMToggle checked={oneM} onChecked={(v) => put(bareId, v)} />
          <label className="flex shrink-0 items-center gap-1 text-10 text-neutral-500">
            <input
              type="radio"
              name="weaveSetupGatewayDefault"
              checked={m.tier === 'default'}
              onChange={() => touch(models.map((row, i) => (i === idx ? { ...row, tier: 'default' } : { ...row, tier: undefined })))}
            />
            {t('cfg.setup.modelsDefault')}
          </label>
          <Tooltip label={t('common.delete')}>
            <button
              onClick={() => touch(models.filter((_, i) => i !== idx))}
              className="shrink-0 rounded-md p-1 text-neutral-600 transition-colors hover:bg-neutral-800 hover:text-red-400"
            >
              <Trash2 className="size-3" />
            </button>
          </Tooltip>
        </div>
        );
      })}
      <div className="flex items-center gap-1.5">
        <button
          onClick={() => touch([...models, { id: '' }])}
          className="rounded-md border border-edge/[0.12] bg-neutral-800 px-2 py-0.5 text-10 text-neutral-300 transition-colors hover:bg-neutral-700"
        >
          {t('cfg.setup.modelsAddRow')}
        </button>
        {onBackfill && (
          <button
            onClick={onBackfill}
            className="rounded-md border border-edge/[0.12] bg-neutral-800 px-2 py-0.5 text-10 text-neutral-300 transition-colors hover:bg-neutral-700"
          >
            {t('cfg.setup.modelsBackfill')}
          </button>
        )}
      </div>
    </div>
  );
}

/** 1m 勾选（小格 checkbox；模型值变体组后缀的 web 侧变换，server/harness 不感知）。 */
function OneMToggle({
  checked,
  disabled,
  onChecked,
}: {
  checked: boolean;
  disabled?: boolean;
  onChecked: (v: boolean) => void;
}) {
  return (
    <label className={cn('flex shrink-0 items-center gap-1 text-10 text-neutral-500', disabled && 'opacity-40')}>
      <input
        type="checkbox"
        disabled={disabled}
        checked={checked}
        onChange={(e) => onChecked(e.target.checked)}
        className="h-3 w-3 accent-[var(--w-mac-accent)]"
      />
      1m
    </label>
  );
}

/** 档案折叠条展开态的编辑草稿（authToken 预填恒空——凭据不出行集，留空 = 保持现值由后端补）。 */
interface ProfileDraft {
  baseUrl: string;
  authToken: string;
  wireFormat: string;
  models: GatewayModelRow[];
}

/** 「新建」虚拟档案的折叠条 id（不在档案清单里，保存时以草稿里的名字落库）。 */
const NEW_PROFILE_ID = '__new__';

/** 档案展开态的字段区（地址/Key 掩码/线格式/模型清单——档案编辑与新建草稿共用）。 */
function ProfileDraftFields({
  draft,
  gateway,
  id,
  showToken,
  onShowToken,
  onPatch,
  candidateOptions,
  onBackfill,
}: {
  draft: ProfileDraft;
  gateway: NonNullable<SetupStep['gateway']>;
  id: string;
  showToken: boolean;
  onShowToken: (v: boolean) => void;
  onPatch: (patch: Partial<ProfileDraft>) => void;
  candidateOptions: ComboboxOption[] | null;
  onBackfill: (() => void) | null;
}) {
  const t = useT();
  return (
    <>
      {/* 地址与 Key 各占一行（label 在上、输入框在下；掩码眼睛钮钉在框内右侧） */}
      <div className="space-y-1.5">
        <label className="block space-y-0.5">
          <span className="text-10 text-neutral-500">{t('cfg.onboard.fieldBaseUrl')}</span>
          <Input
            value={draft.baseUrl}
            onChange={(e) => onPatch({ baseUrl: e.target.value.trim() })}
            placeholder={t('cfg.onboard.fieldBaseUrlPlaceholder')}
            name={`weaveProfileBaseUrl_${id}`}
            autoComplete="off"
            spellCheck={false}
            className="w-full"
          />
        </label>
        <label className="relative block space-y-0.5">
          <span className="text-10 text-neutral-500">{t('cfg.onboard.fieldToken')}</span>
          <Input
            type="text"
            value={draft.authToken}
            onChange={(e) => onPatch({ authToken: e.target.value.trim() })}
            placeholder={t('cfg.onboard.fieldTokenPlaceholder')}
            name={`weaveProfileToken_${id}`}
            autoComplete="one-time-code"
            spellCheck={false}
            autoCorrect="off"
            autoCapitalize="off"
            data-1p-ignore
            data-lpignore="true"
            data-bwignore
            className={cn('w-full pr-7', !showToken && 'masked-input')}
          />
          <Tooltip label={showToken ? t('cfg.setup.tokenHide') : t('cfg.setup.tokenShow')} className="absolute right-1.5 top-[calc(50%+7px)] -translate-y-1/2">
            <button
              type="button"
              onClick={() => onShowToken(!showToken)}
              className="rounded p-0.5 text-neutral-500 transition-colors hover:text-neutral-200"
            >
              {showToken ? <EyeOff className="size-3" /> : <Eye className="size-3" />}
            </button>
          </Tooltip>
        </label>
      </div>
      {(gateway.wireFormats?.length ?? 0) > 1 && (
        <div className="flex items-center gap-1.5">
          <span className="text-10 text-neutral-600">{t('cfg.setup.wireFormat')}</span>
          {gateway.wireFormats?.map((wf) => (
            <button
              key={wf.id}
              onClick={() => onPatch({ wireFormat: wf.id })}
              className={cn(
                'rounded-md px-2 py-0.5 text-10',
                draft.wireFormat === wf.id
                  ? 'bg-neutral-800 text-neutral-100'
                  : 'text-neutral-500 hover:text-neutral-300',
              )}
            >
              {wf.label}
            </button>
          ))}
        </div>
      )}
      <ModelListEditor
        gateway={gateway}
        models={draft.models}
        onChange={(next) => onPatch({ models: next })}
        candidateOptions={candidateOptions}
        onBackfill={onBackfill}
      />
    </>
  );
}

function GatewayForm({
  gateway,
  harness,
  projectId,
  onDone,
}: {
  gateway: NonNullable<SetupStep['gateway']>;
  harness: Harness;
  projectId: number | null;
  onDone: () => void;
}) {
  const t = useT();
  const { show } = useToast();
  // 项目视图三分：支持项目级覆盖（操作只留档案行激活）/ 网关为全局配置（整体只读）/ 全局视图。
  const projectView = projectId != null && gateway.projectFile != null;
  const globalOnlyView = projectId != null && gateway.projectFile == null;
  const scope = projectView ? projectId : null;
  const [saving, setSaving] = useState(false);
  const [removeTarget, setRemoveTarget] = useState<GatewayEntryRow | null>(null);
  // --- 档案折叠条（唯一视图；多份可同时展开）：展开即预填草稿，未改动收起不落盘 ---
  /** 展开编辑只在全局表单区（项目级覆盖只经档案行激活，现裁决不变）。 */
  const editable = !projectView;
  const [expandedProfiles, setExpandedProfiles] = useState<Set<string>>(new Set());
  const [profileDrafts, setProfileDrafts] = useState<Record<string, ProfileDraft>>({});
  const [showProfileToken, setShowProfileToken] = useState<Record<string, boolean>>({});
  /** 档案折叠条内「测试连通」拉到的候选（按档案 id 分键）。 */
  const [profileCandidates, setProfileCandidates] = useState<Record<string, ConfigModelOption[] | null>>({});
  const [profileTestState, setProfileTestState] = useState<Record<string, 'idle' | 'testing' | 'ok' | 'fail'>>({});
  const [profileTestNotes, setProfileTestNotes] = useState<Record<string, string | null>>({});
  const [profileBusy, setProfileBusy] = useState<Record<string, boolean>>({});
  /** 新建：展开态虚拟档案（NEW_PROFILE_ID 折叠条；保存时以草稿里的名字落库）。 */
  const [newProfileName, setNewProfileName] = useState('');
  const [newProfileDraft, setNewProfileDraft] = useState<ProfileDraft | null>(null);
  /** 写前预览弹层（确认后才真正落盘）。 */
  const [preview, setPreview] = useState<GatewayPreviewResponse['sections'] | null>(null);
  /** 预览确认后要执行的动作（id 激活 / 草稿保存并激活）。 */
  const [pendingAction, setPendingAction] = useState<(() => Promise<void>) | null>(null);

  const cur = gateway.current;
  useEffect(() => {
    if (!newProfileDraft && !expandedProfiles.has(NEW_PROFILE_ID)) return;
    // 新建草稿不跟随现值（空白起步）；此处仅保证打开过新建后重拉数据不清空草稿
  }, [cur, newProfileDraft, expandedProfiles]);

  /** preview → DiffDialog；确认后执行 pendingAction（两段式的公共路径）。 */
  const previewThen = async (run: () => Promise<void>, previewBody: Record<string, unknown>): Promise<void> => {
    setSaving(true);
    try {
      const r = await api.postConfigGateway({ harness, action: 'preview', projectId: scope, ...previewBody });
      if ((r.sections ?? []).length === 0) {
        // 无变化 = 直接执行（落盘幂等，不弹空 diff）
        await run();
        return;
      }
      setPendingAction(() => run);
      setPreview(r.sections!);
    } catch (e) {
      show('error', t('cfg.onboard.saveFailed', { error: errorText(e) }));
    } finally {
      setSaving(false);
    }
  };

  // --- 档案折叠条：展开/收起（首展预填草稿，凭据/线格式随行集回填）与草稿补丁 ---
  /** 档案存值 → 展开态草稿（首展预填与「重置」同一份）。 */
  const draftOf = (g: GatewayEntryRow): ProfileDraft => ({
    baseUrl: g.baseUrl,
    authToken: g.authToken,
    wireFormat: g.wireFormat || gateway.defaultWireFormat,
    models: (g.models ?? []).map((m) => ({ ...m })),
  });

  const toggleProfile = (g: GatewayEntryRow): void => {
    if (!editable) return;
    setExpandedProfiles((prev) => {
      const next = new Set(prev);
      if (next.has(g.id)) {
        next.delete(g.id);
      } else {
        next.add(g.id);
        // 展开即按档案存值拉模型清单（候选回填下拉；失败静默 = 纯手输照旧）
        void fetchProfileCandidates(g.id, g.baseUrl, g.authToken);
        setProfileDrafts((d) => (d[g.id] ? d : { ...d, [g.id]: draftOf(g) }));
      }
      return next;
    });
  };

  /** 按给定地址/Key 拉模型清单（档案展开与草稿补丁共用；失败静默）。 */
  const fetchProfileCandidates = async (id: string, baseUrl: string, token: string): Promise<void> => {
    if (!baseUrl || !token) return;
    try {
      const r = await api.postConfigModels({
        harness,
        file: gateway.file,
        projectId: null,
        baseUrl,
        authToken: token,
        apiKey: token,
      });
      if (r.models.length > 0) setProfileCandidates((c) => ({ ...c, [id]: r.models }));
    } catch {
      // 拉不到 = 该档案维持纯手输（草稿既有值不受影响）
    }
  };

  /** 展开态草稿只在展开期间持有；档案数据变了（保存/激活后 onDone 重拉）也不覆盖未保存草稿。 */
  const patchProfileDraft = (id: string, patch: Partial<ProfileDraft>): void => {
    setProfileDrafts((d) => (d[id] ? { ...d, [id]: { ...d[id], ...patch } } : d));
  };

  /** 放弃草稿改动：回到档案存值（测试结果随之作废，候选按存值重拉）。 */
  const resetProfileDraft = (g: GatewayEntryRow): void => {
    setProfileDrafts((d) => ({ ...d, [g.id]: draftOf(g) }));
    setProfileCandidates((c) => ({ ...c, [g.id]: null }));
    setProfileTestState((c) => ({ ...c, [g.id]: 'idle' }));
    setProfileTestNotes((c) => ({ ...c, [g.id]: null }));
    void fetchProfileCandidates(g.id, g.baseUrl, g.authToken);
  };

  /** 档案折叠条内测试：list=false 只验连通，true 拉清单回填候选。 */
  const testProfile = async (g: GatewayEntryRow, list: boolean): Promise<void> => {
    const draft = profileDrafts[g.id];
    if (!draft) return;
    setProfileTestState((c) => ({ ...c, [g.id]: 'testing' }));
    setProfileTestNotes((c) => ({ ...c, [g.id]: null }));
    try {
      const r = await api.postConfigModels({
        harness,
        file: gateway.file,
        projectId: null,
        ...(draft.baseUrl ? { baseUrl: draft.baseUrl } : {}),
        ...(draft.authToken ? { authToken: draft.authToken, apiKey: draft.authToken } : {}),
        mode: list ? 'list' : 'test',
        ...(draft.models[0]?.id ? { model: splitModelValue(draft.models[0].id).model } : {}),
      });
      if (list) setProfileCandidates((c) => ({ ...c, [g.id]: r.models.length > 0 ? r.models : null }));
      if (r.credential === 'ok') {
        setProfileTestState((c) => ({ ...c, [g.id]: 'ok' }));
        setProfileTestNotes((c) => ({ ...c, [g.id]: list ? t('cfg.setup.testOk', { n: r.models.length }) : t('cfg.setup.testConnected') }));
      } else if (r.credential === 'set') {
        setProfileTestState((c) => ({ ...c, [g.id]: list ? 'ok' : 'idle' }));
        setProfileTestNotes((c) => ({ ...c, [g.id]: list ? t('cfg.setup.testLocal', { n: r.models.length }) : t('cfg.setup.testNeedModel') }));
      } else {
        setProfileTestState((c) => ({ ...c, [g.id]: list ? 'ok' : 'idle' }));
        setProfileTestNotes((c) => ({ ...c, [g.id]: list ? t('cfg.setup.testLocal', { n: r.models.length }) : t('cfg.setup.testLocalPlain') }));
      }
    } catch (e) {
      setProfileTestState((c) => ({ ...c, [g.id]: 'fail' }));
      setProfileTestNotes((c) => ({ ...c, [g.id]: t('cfg.setup.testFail', { error: errorText(e) }) }));
    }
  };

  /** 仅保存档案（同名 upsert，不动激活态、不预览）。 */
  const saveProfile = async (g: GatewayEntryRow): Promise<void> => {
    const draft = profileDrafts[g.id];
    if (!draft) return;
    setProfileBusy((c) => ({ ...c, [g.id]: true }));
    try {
      await api.postConfigGateway({
        harness,
        action: 'save',
        name: g.name,
        baseUrl: draft.baseUrl,
        authToken: draft.authToken,
        ...(draft.models.length > 0 ? { models: draft.models } : { models: [] }),
        wireFormat: draft.wireFormat || gateway.defaultWireFormat,
        projectId: null,
      });
      show('success', t('cfg.setup.profileSaved'));
      onDone();
    } catch (e) {
      show('error', t('cfg.onboard.saveFailed', { error: errorText(e) }));
    } finally {
      setProfileBusy((c) => ({ ...c, [g.id]: false }));
    }
  };

  /** 保存草稿并激活：先 save 落档案（拿同名档案 id），再走 preview 两段式激活。 */
  const saveAndActivateProfile = (g: GatewayEntryRow): void => {
    const draft = profileDrafts[g.id];
    if (!draft) return;
    const wire = draft.wireFormat || gateway.defaultWireFormat;
    void previewThen(
      async () => {
        setProfileBusy((c) => ({ ...c, [g.id]: true }));
        try {
          const r = await api.postConfigGateway({
            harness,
            action: 'save',
            name: g.name,
            baseUrl: draft.baseUrl,
            authToken: draft.authToken,
            models: draft.models,
            wireFormat: wire,
            projectId: null,
          });
          if (r.gateway) {
            await api.postConfigGateway({ harness, action: 'activate', id: r.gateway.id, projectId: scope });
          }
          show('success', t('cfg.setup.activateOk'));
          onDone();
        } catch (e) {
          show('error', t('cfg.onboard.saveFailed', { error: errorText(e) }));
        } finally {
          setProfileBusy((c) => ({ ...c, [g.id]: false }));
        }
      },
      { baseUrl: draft.baseUrl, authToken: draft.authToken, models: draft.models, wireFormat: wire },
    );
  };

  /** 档案改名（id/激活态/清单保留；重名 409 → 行上红字，输入框不落值）。 */
  const renameProfile = async (id: string, name: string, input: HTMLInputElement): Promise<void> => {
    try {
      await api.postConfigGateway({ harness, action: 'rename', id, name, projectId: null });
      show('success', t('cfg.setup.profileRenamed'));
      onDone();
    } catch (e) {
      input.value = gateway.gateways.find((g) => g.id === id)?.name ?? input.value;
      show('error', t('cfg.onboard.saveFailed', { error: errorText(e) }));
    }
  };

  /** 按档案一键激活（模型清单整组切；项目上下文 = 项目级独立激活）。 */
  const activate = async (id: string): Promise<void> => {
    await previewThen(
      async () => {
        setSaving(true);
        try {
          await api.postConfigGateway({ harness, action: 'activate', id, projectId: scope });
          show('success', t('cfg.setup.activateOk'));
          onDone();
        } catch (e) {
          show('error', t('cfg.onboard.saveFailed', { error: errorText(e) }));
        } finally {
          setSaving(false);
        }
      },
      { id },
    );
  };

  /** 激活档案与活文件有没有差异（口径 = 活文件反向识别出的现行网关是否仍等于该档案
   * 的地址/线格式；外部手改配置文件即出现差异，重激活即对齐）。 */
  const driftedFromLive = (g: GatewayEntryRow): boolean => {
    if (!cur) return true;
    return cur.baseUrl !== g.baseUrl || (cur.wireFormat ?? gateway.defaultWireFormat) !== (g.wireFormat || gateway.defaultWireFormat);
  };

  const remove = async (id: string): Promise<void> => {
    setSaving(true);
    try {
      await api.postConfigGateway({ harness, action: 'remove', id, projectId: null });
      show('success', t('cfg.setup.removeOk'));
      onDone();
    } catch (e) {
      show('error', t('cfg.onboard.saveFailed', { error: errorText(e) }));
    } finally {
      setSaving(false);
      setRemoveTarget(null);
    }
  };

  /** 切回官方默认（清网关键，登录态不动）；项目上下文 = 清项目覆盖回落全局。 */
  const reset = async (): Promise<void> => {
    setSaving(true);
    try {
      await api.postConfigGateway({ harness, action: 'reset', projectId: scope });
      show('success', t('cfg.setup.resetOk'));
      onDone();
    } catch (e) {
      show('error', t('cfg.onboard.saveFailed', { error: errorText(e) }));
    } finally {
      setSaving(false);
    }
  };

  // --- 新建虚拟档案条：打开即空白草稿；现行网关在而档案清单空（如 agy 直配过
  // 配置文件从没存过档案）= 预填现行值并拉候选，一拍存档不重录 ---
  const openNewProfile = (): void => {
    setExpandedProfiles((prev) => new Set(prev).add(NEW_PROFILE_ID));
    const seed = gateway.gateways.length === 0 && cur?.baseUrl ? cur : null;
    setNewProfileDraft({
      baseUrl: seed?.baseUrl ?? '',
      authToken: seed?.authToken ?? '',
      wireFormat: seed?.wireFormat || gateway.defaultWireFormat,
      models: [],
    });
    if (seed?.baseUrl && seed.authToken) void fetchProfileCandidates(NEW_PROFILE_ID, seed.baseUrl, seed.authToken);
  };

  /** 新建草稿保存为具名档案（同名 upsert；保存后收起虚拟条、清草稿）。 */
  const saveNewProfile = async (): Promise<void> => {
    const draft = newProfileDraft;
    const name = newProfileName.trim();
    if (!draft || !name || !draft.baseUrl || !draft.authToken) return;
    setProfileBusy((c) => ({ ...c, [NEW_PROFILE_ID]: true }));
    try {
      await api.postConfigGateway({
        harness,
        action: 'save',
        name,
        baseUrl: draft.baseUrl,
        authToken: draft.authToken,
        ...(draft.models.length > 0 ? { models: draft.models } : { models: [] }),
        wireFormat: draft.wireFormat || gateway.defaultWireFormat,
        projectId: null,
      });
      show('success', t('cfg.setup.profileSaved'));
      setNewProfileDraft(null);
      setNewProfileName('');
      setExpandedProfiles((prev) => {
        const next = new Set(prev);
        next.delete(NEW_PROFILE_ID);
        return next;
      });
      onDone();
    } catch (e) {
      show('error', t('cfg.onboard.saveFailed', { error: errorText(e) }));
    } finally {
      setProfileBusy((c) => ({ ...c, [NEW_PROFILE_ID]: false }));
    }
  };

  /** 新建草稿保存并激活（save 落档案拿 id → preview 两段式 activate）。 */
  const saveAndActivateNewProfile = (): void => {
    const draft = newProfileDraft;
    const name = newProfileName.trim();
    if (!draft || !name || !draft.baseUrl || !draft.authToken) return;
    const wire = draft.wireFormat || gateway.defaultWireFormat;
    void previewThen(
      async () => {
        setProfileBusy((c) => ({ ...c, [NEW_PROFILE_ID]: true }));
        try {
          const r = await api.postConfigGateway({
            harness,
            action: 'save',
            name,
            baseUrl: draft.baseUrl,
            authToken: draft.authToken,
            models: draft.models,
            wireFormat: wire,
            projectId: null,
          });
          if (r.gateway) {
            await api.postConfigGateway({ harness, action: 'activate', id: r.gateway.id, projectId: scope });
          }
          show('success', t('cfg.setup.activateOk'));
          setNewProfileDraft(null);
          setNewProfileName('');
          setExpandedProfiles((prev) => {
            const next = new Set(prev);
            next.delete(NEW_PROFILE_ID);
            return next;
          });
          onDone();
        } catch (e) {
          show('error', t('cfg.onboard.saveFailed', { error: errorText(e) }));
        } finally {
          setProfileBusy((c) => ({ ...c, [NEW_PROFILE_ID]: false }));
        }
      },
      { baseUrl: draft.baseUrl, authToken: draft.authToken, models: draft.models, wireFormat: wire },
    );
  };

  /** 新建条测试：list=false 只验连通，true 拉清单回填候选。 */
  const testNewProfile = async (list: boolean): Promise<void> => {
    const draft = newProfileDraft;
    if (!draft) return;
    setProfileTestState((c) => ({ ...c, [NEW_PROFILE_ID]: 'testing' }));
    setProfileTestNotes((c) => ({ ...c, [NEW_PROFILE_ID]: null }));
    try {
      const r = await api.postConfigModels({
        harness,
        file: gateway.file,
        projectId: null,
        ...(draft.baseUrl ? { baseUrl: draft.baseUrl } : {}),
        ...(draft.authToken ? { authToken: draft.authToken, apiKey: draft.authToken } : {}),
        mode: list ? 'list' : 'test',
        ...(draft.models[0]?.id ? { model: splitModelValue(draft.models[0].id).model } : {}),
      });
      if (list) setProfileCandidates((c) => ({ ...c, [NEW_PROFILE_ID]: r.models.length > 0 ? r.models : null }));
      if (r.credential === 'ok') {
        setProfileTestState((c) => ({ ...c, [NEW_PROFILE_ID]: 'ok' }));
        setProfileTestNotes((c) => ({ ...c, [NEW_PROFILE_ID]: list ? t('cfg.setup.testOk', { n: r.models.length }) : t('cfg.setup.testConnected') }));
      } else if (r.credential === 'set') {
        setProfileTestState((c) => ({ ...c, [NEW_PROFILE_ID]: list ? 'ok' : 'idle' }));
        setProfileTestNotes((c) => ({ ...c, [NEW_PROFILE_ID]: list ? t('cfg.setup.testLocal', { n: r.models.length }) : t('cfg.setup.testNeedModel') }));
      } else {
        setProfileTestState((c) => ({ ...c, [NEW_PROFILE_ID]: list ? 'ok' : 'idle' }));
        setProfileTestNotes((c) => ({ ...c, [NEW_PROFILE_ID]: list ? t('cfg.setup.testLocal', { n: r.models.length }) : t('cfg.setup.testLocalPlain') }));
      }
    } catch (e) {
      setProfileTestState((c) => ({ ...c, [NEW_PROFILE_ID]: 'fail' }));
      setProfileTestNotes((c) => ({ ...c, [NEW_PROFILE_ID]: t('cfg.setup.testFail', { error: errorText(e) }) }));
    }
  };

  return (
    <div className="space-y-2">
      <span className="block text-10 font-semibold uppercase tracking-wide text-neutral-500">
        {t('cfg.setup.gatewaySection')}
      </span>

      {/* 项目视图（支持项目级）：全局只读态 + 此项目覆盖态两段式 */}
      {projectView && gateway.user && (
        <div className="space-y-1 rounded-lg border border-edge/[0.06] bg-neutral-900/40 p-2">
          <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
            <span className="shrink-0 text-10 text-neutral-600">{t('cfg.setup.gatewayUserSection')}</span>
            {gateway.user.state === 'ok' ? (
              <span className="min-w-0 break-all text-11 text-neutral-300">{gateway.user.current?.baseUrl}</span>
            ) : (
              <span className="text-11 text-neutral-600">{t('cfg.setup.statePending')}</span>
            )}
          </div>
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
            <span className="shrink-0 text-10 text-neutral-600">{t('cfg.setup.gatewayProjectSection')}</span>
            {gateway.state === 'ok' ? (
              <>
                <span className="min-w-0 break-all text-11 font-medium text-emerald-400">{cur?.baseUrl}</span>
                <button
                  disabled={saving}
                  onClick={() => void reset()}
                  className="shrink-0 rounded-md border border-edge/[0.12] bg-neutral-800 px-2 py-0.5 text-11 text-neutral-300 transition-colors hover:bg-neutral-700 disabled:opacity-40"
                >
                  {t('cfg.setup.clearOverride')}
                </button>
              </>
            ) : (
              <>
                <span className="text-11 text-neutral-500">{t('cfg.setup.projectFollowGlobal')}</span>
                {gateway.user.current != null && (
                  <span className="shrink-0 rounded bg-neutral-800 px-1.5 py-0.5 text-10 text-neutral-400">
                    {t('cfg.setup.inheritGlobalTag')}
                  </span>
                )}
              </>
            )}
          </div>
        </div>
      )}

      {/* 项目视图但不支持项目级（codex/agy）：网关为全局配置——整体只读，操作去全局视图 */}
      {globalOnlyView && (
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1 rounded-lg border border-edge/[0.06] bg-neutral-900/40 px-2 py-1.5">
          <span className="shrink-0 text-10 text-neutral-600">{t('cfg.setup.globalConfigTag')}</span>
          {gateway.state === 'ok' && cur?.baseUrl ? (
            <span className="min-w-0 break-all text-11 text-neutral-300">{cur.baseUrl}</span>
          ) : (
            <span className="text-11 text-neutral-500">{t('cfg.setup.gatewayPending')}</span>
          )}
          <span className="text-10 text-neutral-600">{t('cfg.setup.globalOnlyHint')}</span>
        </div>
      )}

      {/* 档案折叠条 = 唯一视图（radio 单选）：switch 开 = 该档案激活（互斥，走两段式
          确认），chevron 展开 = 该档案专属编辑器（地址/Key/线格式/模型清单，单独测
          连通与保存——save 按名字 upsert，只存不解激活）。新建 = 尾部虚拟展开条。
          项目视图（支持覆盖）：switch 可点 = 项目级激活，chevron/删除/新建不出现。
          全局配置面（codex/agy 项目视图）：档案区整体只读不出现。 */}
      {!globalOnlyView && (
      <>
      <div className="flex items-center gap-2">
        <span className="min-w-0 flex-1 truncate text-10 text-neutral-600">{t('cfg.onboard.gatewayFootnote')}</span>
        {editable && (
          <button
            disabled={newProfileDraft != null}
            onClick={openNewProfile}
            className="shrink-0 rounded-md border border-edge/[0.12] bg-neutral-800 px-2 py-0.5 text-11 text-neutral-200 transition-colors hover:bg-neutral-700 disabled:opacity-40"
          >
            {t('cfg.setup.profileNew')}
          </button>
        )}
      </div>
      <div className="space-y-1">
        {gateway.gateways.map((g) => {
          const expanded = expandedProfiles.has(g.id);
          const draft = profileDrafts[g.id];
          const draftModels = draft?.models ?? [];
          const draftCandidates: ComboboxOption[] | null =
            profileCandidates[g.id]?.map((c) => ({ value: c.id, ...(c.name ? { label: c.name } : {}) })) ?? null;
          const profileSaving = profileBusy[g.id] === true;
          const profileDirty = draft ? gatewayDraftDirty(draft, g, gateway.defaultWireFormat) : false;
          const profileTest = profileTestState[g.id] ?? 'idle';
          const profileTestNote = profileTestNotes[g.id] ?? null;
          // 项目视图里 g.active 是全局激活态；项目没覆盖时开关不能亮（否则读成项目已激活）
          const rowActive = projectView ? gateway.state === 'ok' && !driftedFromLive(g) : g.active;
          return (
            <div key={g.id} className={cn('rounded-lg border', rowActive ? 'border-emerald-500/30' : 'border-edge/[0.06]')}>
              {/* 收起头：chevron + 概览 + 单选 switch + 删除 */}
              <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 px-2 py-1">
                {editable ? (
                <button
                  type="button"
                  onClick={() => toggleProfile(g)}
                  className="shrink-0 rounded p-0.5 text-neutral-600 transition-colors hover:text-neutral-200"
                  aria-label={t('cfg.setup.profileEdit')}
                  aria-expanded={expanded}
                >
                  {expanded ? <ChevronDown className="size-3" /> : <ChevronRight className="size-3" />}
                </button>
                ) : (
                  <span className="w-4 shrink-0" aria-hidden />
                )}
                <span className="max-w-40 truncate text-11 font-medium text-neutral-200">{g.name}</span>
                <span className="min-w-0 max-w-48 truncate text-10 text-neutral-500">{g.baseUrl}</span>
                {g.model && (
                  <span className="max-w-40 truncate rounded bg-neutral-800 px-1.5 py-0.5 font-mono text-10 text-neutral-400">
                    {g.model}
                  </span>
                )}
                {/* 激活档案与活文件有差异（外部改过配置文件）→ 提示徽标，展开可对照重激活 */}
                {rowActive && driftedFromLive(g) && (
                  <Tooltip label={t('cfg.setup.profileDrift')}>
                    <button
                      type="button"
                      onClick={() => void activate(g.id)}
                      className="shrink-0 rounded bg-amber-500/15 px-1.5 py-0.5 text-10 text-amber-300 transition-colors hover:bg-amber-500/25"
                    >
                      {t('cfg.setup.profileDriftBadge')}
                    </button>
                  </Tooltip>
                )}
                {(g.models?.length ?? 0) > 1 && (
                  <Tooltip label={(g.models ?? []).map((m) => m.id).join('、')}>
                    <span className="max-w-32 truncate rounded bg-neutral-800/60 px-1.5 py-0.5 text-10 text-neutral-500">
                      +{g.models!.length - 1}
                    </span>
                  </Tooltip>
                )}
                {/* 单选 switch：开 = 激活该档案（互斥；关闭 = 无解激活语义，项目视图禁点） */}
                <Switch
                  checked={rowActive}
                  disabled={saving || (projectView && !g.active)}
                  title={projectView ? t('cfg.setup.activateInProject') : t('cfg.setup.activate')}
                  onChange={(on) => {
                    if (on) void activate(g.id);
                  }}
                />
                {editable && (
                  <Tooltip label={t('cfg.setup.removeGateway')}>
                    <button
                      disabled={saving}
                      onClick={() => setRemoveTarget(g)}
                      className="shrink-0 rounded-md p-1 text-neutral-600 transition-colors hover:bg-neutral-800 hover:text-red-400 disabled:opacity-40"
                    >
                      <Trash2 className="size-3" />
                    </button>
                  </Tooltip>
                )}
              </div>
                {/* 展开态：该档案专属编辑器（草稿预填自档案；未改动收起不落盘） */}
                {expanded && draft && (
                  <div className="space-y-1.5 border-t border-edge/[0.06] px-2 py-2">
                    {/* 档案名（可改；rename 保留 id/激活态/清单，重名 409 行上提示） */}
                    <div className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-1">
                      <span className="w-full shrink-0 text-10 text-neutral-500 sm:w-auto">{t('cfg.setup.fieldName')}</span>
                      <Input
                        defaultValue={g.name}
                        onBlur={(e) => {
                          const v = e.target.value.trim();
                          if (!v || v === g.name) return;
                          void renameProfile(g.id, v, e.target);
                        }}
                        name={`weaveProfileName_${g.id}`}
                        autoComplete="off"
                        spellCheck={false}
                        className="h-6 min-w-40 flex-1 py-0.5 text-11"
                      />
                    </div>
                    <ProfileDraftFields
                      draft={draft}
                      gateway={gateway}
                      id={g.id}
                      showToken={showProfileToken[g.id] === true}
                      onShowToken={(v) => setShowProfileToken((prev) => ({ ...prev, [g.id]: v }))}
                      onPatch={(patch) => patchProfileDraft(g.id, patch)}
                      candidateOptions={draftCandidates}
                      onBackfill={
                        profileCandidates[g.id] && profileCandidates[g.id]!.length > 0 && !gateway.singleModelField && draftModels.length === 0
                          ? () =>
                              patchProfileDraft(g.id, {
                                models: (profileCandidates[g.id] ?? []).map((c, i) => ({
                                  id: c.id,
                                  ...(c.name && c.name !== c.id ? { name: c.name } : {}),
                                  ...(i === 0 ? { tier: 'default' } : {}),
                                })),
                              })
                          : null
                      }
                    />
                    <div className="flex flex-wrap items-center gap-2">
                      <button
                        disabled={profileSaving || profileTest === 'testing'}
                        onClick={() => void testProfile(g, false)}
                        className="rounded-md border border-edge/[0.12] bg-neutral-800 px-2.5 py-1 text-xs font-medium text-neutral-200 transition-colors hover:bg-neutral-700 disabled:opacity-40"
                      >
                        {t('cfg.setup.testModel')}
                      </button>
                      <button
                        disabled={profileSaving || profileTest === 'testing'}
                        onClick={() => void testProfile(g, true)}
                        className="rounded-md border border-edge/[0.12] bg-neutral-800 px-2.5 py-1 text-xs font-medium text-neutral-200 transition-colors hover:bg-neutral-700 disabled:opacity-40"
                      >
                        {t('cfg.setup.fetchModels')}
                      </button>
                      <button
                        disabled={profileSaving || !profileDirty || !draft.baseUrl || !draft.authToken}
                        onClick={() => void saveProfile(g)}
                        className="rounded-md border border-edge/[0.12] bg-neutral-800 px-2.5 py-1 text-xs font-medium text-neutral-200 transition-colors hover:bg-neutral-700 disabled:opacity-40"
                      >
                        {t('cfg.setup.profileSave')}
                      </button>
                      <button
                        disabled={profileSaving || !profileDirty || !draft.baseUrl || !draft.authToken}
                        onClick={() => void saveAndActivateProfile(g)}
                        className="rounded-md bg-mac-accent px-2.5 py-1 text-xs font-medium text-white transition-opacity hover:opacity-90 disabled:opacity-40"
                      >
                        {t('cfg.setup.saveActivate')}
                      </button>
                      {profileDirty && (
                        <button
                          disabled={profileSaving}
                          onClick={() => resetProfileDraft(g)}
                          className="rounded-md border border-edge/[0.12] bg-neutral-800 px-2.5 py-1 text-xs font-medium text-neutral-200 transition-colors hover:bg-neutral-700 disabled:opacity-40"
                        >
                          {t('cfg.setup.profileReset')}
                        </button>
                      )}
                      {profileTestNote && (
                        <span
                          className={cn(
                            'min-w-0 flex-1 truncate text-10',
                            profileTest === 'ok' ? 'text-emerald-400' : profileTest === 'fail' ? 'text-red-400' : 'text-neutral-500',
                          )}
                        >
                          {profileTestNote}
                        </span>
                      )}
                    </div>
                  </div>
                )}
              </div>
            );
          })}
      </div>

      {/* 新建虚拟档案条（名字 + 空白草稿，形态同档案展开态；保存后落具名档案） */}
      {editable && newProfileDraft && (
        <div className="rounded-lg border border-dashed border-edge/[0.14]">
          <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 px-2 py-1">
            <ChevronDown className="size-3 shrink-0 text-neutral-500" />
            <Input
              value={newProfileName}
              onChange={(e) => setNewProfileName(e.target.value)}
              placeholder={t('cfg.setup.fieldName')}
              name="weaveNewProfileName"
              autoComplete="off"
              spellCheck={false}
              className="h-6 min-w-40 flex-1 py-0.5 text-11"
            />
            {gateway.shared.length > 0 && (
              <Combobox
                value=""
                options={gateway.shared.map((g) => ({ value: g.id, label: g.name, hint: g.baseUrl }))}
                onChange={(id) => {
                  const hit = gateway.shared.find((g) => g.id === id);
                  if (!hit) return;
                  setNewProfileDraft((d) =>
                    d
                      ? {
                          ...d,
                          baseUrl: hit.baseUrl,
                          authToken: hit.authToken,
                          wireFormat: hit.wireFormat && gateway.wireFormats.some((wf) => wf.id === hit.wireFormat) ? hit.wireFormat : d.wireFormat,
                        }
                      : d,
                  );
                }}
                placeholder={t('cfg.setup.reusedPick')}
                searchPlaceholder={t('cfg.setup.reusedPick')}
                className="min-w-40 flex-1 sm:max-w-52"
              />
            )}
            <Tooltip label={t('cfg.setup.profileDismiss')}>
              <button
                type="button"
                onClick={() => {
                  setNewProfileDraft(null);
                  setNewProfileName('');
                  setExpandedProfiles((prev) => {
                    const next = new Set(prev);
                    next.delete(NEW_PROFILE_ID);
                    return next;
                  });
                }}
                className="ml-auto shrink-0 rounded-md p-1 text-neutral-600 transition-colors hover:bg-neutral-800 hover:text-neutral-200"
              >
                <X className="size-3" />
              </button>
            </Tooltip>
          </div>
          <div className="space-y-1.5 border-t border-edge/[0.06] px-2 py-2">
            <ProfileDraftFields
              draft={newProfileDraft}
              gateway={gateway}
              id={NEW_PROFILE_ID}
              showToken={showProfileToken[NEW_PROFILE_ID] === true}
              onShowToken={(v) => setShowProfileToken((prev) => ({ ...prev, [NEW_PROFILE_ID]: v }))}
              onPatch={(patch) => setNewProfileDraft((d) => (d ? { ...d, ...patch } : d))}
              candidateOptions={
                profileCandidates[NEW_PROFILE_ID]?.map((c) => ({ value: c.id, ...(c.name ? { label: c.name } : {}) })) ?? null
              }
              onBackfill={
                profileCandidates[NEW_PROFILE_ID] && profileCandidates[NEW_PROFILE_ID]!.length > 0 && !gateway.singleModelField && newProfileDraft.models.length === 0
                  ? () =>
                      setNewProfileDraft((d) =>
                        d
                          ? {
                              ...d,
                              models: (profileCandidates[NEW_PROFILE_ID] ?? []).map((c, i) => ({
                                id: c.id,
                                ...(c.name && c.name !== c.id ? { name: c.name } : {}),
                                ...(i === 0 ? { tier: 'default' } : {}),
                              })),
                            }
                          : d,
                      )
                  : null
              }
            />
            <div className="flex flex-wrap items-center gap-2">
              <button
                disabled={profileBusy[NEW_PROFILE_ID] === true || profileTestState[NEW_PROFILE_ID] === 'testing'}
                onClick={() => void testNewProfile(false)}
                className="rounded-md border border-edge/[0.12] bg-neutral-800 px-2.5 py-1 text-xs font-medium text-neutral-200 transition-colors hover:bg-neutral-700 disabled:opacity-40"
              >
                {t('cfg.setup.testModel')}
              </button>
              <button
                disabled={profileBusy[NEW_PROFILE_ID] === true || profileTestState[NEW_PROFILE_ID] === 'testing'}
                onClick={() => void testNewProfile(true)}
                className="rounded-md border border-edge/[0.12] bg-neutral-800 px-2.5 py-1 text-xs font-medium text-neutral-200 transition-colors hover:bg-neutral-700 disabled:opacity-40"
              >
                {t('cfg.setup.fetchModels')}
              </button>
              <button
                disabled={profileBusy[NEW_PROFILE_ID] === true || !newProfileName.trim() || !newProfileDraft.baseUrl || !newProfileDraft.authToken}
                onClick={() => void saveNewProfile()}
                className="rounded-md border border-edge/[0.12] bg-neutral-800 px-2.5 py-1 text-xs font-medium text-neutral-200 transition-colors hover:bg-neutral-700 disabled:opacity-40"
              >
                {t('cfg.setup.profileSave')}
              </button>
              <button
                disabled={profileBusy[NEW_PROFILE_ID] === true || !newProfileName.trim() || !newProfileDraft.baseUrl || !newProfileDraft.authToken}
                onClick={saveAndActivateNewProfile}
                className="rounded-md bg-mac-accent px-2.5 py-1 text-xs font-medium text-white transition-opacity hover:opacity-90 disabled:opacity-40"
              >
                {t('cfg.setup.saveActivate')}
              </button>
              {profileTestNotes[NEW_PROFILE_ID] && (
                <span
                  className={cn(
                    'min-w-0 flex-1 truncate text-10',
                    profileTestState[NEW_PROFILE_ID] === 'ok' ? 'text-emerald-400' : profileTestState[NEW_PROFILE_ID] === 'fail' ? 'text-red-400' : 'text-neutral-500',
                  )}
                >
                  {profileTestNotes[NEW_PROFILE_ID]}
                </span>
              )}
              {/* 当前在用自定义网关 → 可切回官方默认 */}
              {gateway.state === 'ok' && (
                <button
                  disabled={saving}
                  onClick={() => void reset()}
                  className="ml-auto rounded-md border border-edge/[0.12] px-2.5 py-1 text-xs font-medium text-neutral-400 transition-colors hover:bg-neutral-800 hover:text-neutral-200 disabled:opacity-40"
                >
                  {t('cfg.setup.resetOfficial')}
                </button>
              )}
            </div>
          </div>
        </div>
      )}
      </>
      )}

      <ConfirmDialog
        open={removeTarget != null}
        title={t('cfg.setup.removeGateway')}
        message={t('cfg.setup.removeConfirm', { name: removeTarget?.name ?? '' })}
        confirmLabel={t('cfg.setup.removeGateway')}
        onConfirm={() => {
          if (removeTarget) void remove(removeTarget.id);
        }}
        onClose={() => setRemoveTarget(null)}
      />

      {/* 写前预览（两段式的确认拍：确认才落盘） */}
      <DiffDialog
        open={preview != null}
        title={t('cfg.setup.previewTitle')}
        beforeLabel={t('cfg.setup.previewBefore')}
        afterLabel={t('cfg.setup.previewAfter')}
        before=""
        after=""
        split
        sections={preview?.map((s) => ({ label: t(FILE_LABEL[s.file]), before: s.before, after: s.after }))}
        footer={
          <>
            <button
              onClick={() => {
                setPreview(null);
                setPendingAction(null);
              }}
              className="rounded-md border border-edge/[0.12] bg-neutral-800 px-3 py-1.5 text-xs font-medium text-neutral-200 hover:bg-neutral-700"
            >
              {t('cfg.setup.previewCancel')}
            </button>
            <button
              onClick={() => {
                setPreview(null);
                void pendingAction?.();
              }}
              className="rounded-md bg-mac-accent px-3 py-1.5 text-xs font-medium text-white hover:opacity-90"
            >
              {t('cfg.setup.previewConfirm')}
            </button>
          </>
        }
        onClose={() => {
          setPreview(null);
          setPendingAction(null);
        }}
      />
    </div>
  );
}

/**
 * 配置查看与编辑抽屉（右锚定，形态同 SkillDetailDrawer）：只有配置树与 raw 编辑，
 * 档位跟随主页面（不出现第二套档位切换）。左缘可拖拽调宽（百分比记忆进
 * localStorage，缺省 720px 上限 88%）。未保存草稿时关闭走二次确认。
 */
const DRAWER_WIDTH_KEY = 'weave:cfg-drawer-w';

function ConfigEditorDrawer({
  harness,
  projectId,
  file,
  dirtyCount,
  onDirty,
  onClose,
}: {
  harness: Harness;
  projectId: number | null;
  file: ConfigFileId;
  dirtyCount: number | null;
  onDirty: (n: number | null) => void;
  onClose: () => void;
}) {
  const t = useT();
  // 宽度 = 容器宽的百分比（记忆值；缺省 720px 折算）。拖拽只改本地 state，松手落 localStorage。
  const hostRef = useRef<HTMLDivElement | null>(null);
  const [widthPct, setWidthPct] = useState<number>(() => {
    const saved = Number(localStorage.getItem(DRAWER_WIDTH_KEY));
    return saved >= 20 && saved <= 88 ? saved : 0;
  });
  // Esc 关闭（有草稿走确认）；关闭键在头部
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  const startDrag = (e: React.PointerEvent): void => {
    e.preventDefault();
    const host = hostRef.current;
    if (!host) return;
    const hostWidth = host.parentElement?.clientWidth ?? window.innerWidth;
    const move = (ev: PointerEvent): void => {
      const pct = Math.min(88, Math.max(20, ((hostWidth - ev.clientX) / hostWidth) * 100));
      setWidthPct(pct);
    };
    const up = (): void => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      setWidthPct((p) => {
        localStorage.setItem(DRAWER_WIDTH_KEY, String(Math.round(p * 10) / 10));
        return p;
      });
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
  };

  return (
    <div
      ref={hostRef}
      className="absolute right-0 top-0 z-30 flex h-full w-full flex-col frosted-strong border-l border-edge/[0.08] shadow-mac lg:w-[min(720px,88%)]"
      style={widthPct > 0 ? { width: `${widthPct}%` } : undefined}
    >
      {/* 左缘拖拽手柄（窄屏 <lg 恒全宽不出现） */}
      <div
        onPointerDown={startDrag}
        className="absolute inset-y-0 left-0 z-10 hidden w-1.5 cursor-col-resize hover:bg-mac-accent/30 lg:block"
      />
      <header className="flex h-11 shrink-0 items-center gap-2 border-b border-edge/[0.06] px-3">
        <SlidersHorizontal className="size-3.5 text-neutral-500" />
        <span className="text-sm font-semibold text-neutral-200">{t('cfg.setup.drawerTitle')}</span>
        {dirtyCount !== null && dirtyCount > 0 && (
          <span className="rounded-full bg-amber-500/15 px-2 py-0.5 text-10 text-amber-300">
            {t('cfg.dirtyBadge')}
          </span>
        )}
        <div className="ml-auto flex items-center gap-1">
          <button
            onClick={onClose}
            className="rounded-md bg-neutral-800 px-2.5 py-1 text-11 text-neutral-300 hover:bg-neutral-700"
          >
            {t('common.close')}
          </button>
        </div>
      </header>
      <div className="min-h-0 flex-1 overflow-y-auto p-3">
        <HarnessConfigPanel harness={harness} projectId={projectId} controlledFile={file} onDirtyCount={onDirty} />
      </div>
    </div>
  );
}
