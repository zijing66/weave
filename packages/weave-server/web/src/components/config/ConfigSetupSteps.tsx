import { useCallback, useEffect, useState } from 'react';
import {
  CircleCheck,
  CircleDashed,
  CircleAlert,
  RefreshCw,
  SlidersHorizontal,
  Check,
  ExternalLink,
  Copy,
  Eye,
  EyeOff,
  Trash2,
} from 'lucide-react';
import { api, type ConfigFileId, type ConfigModelOption, type GatewayEntryRow, type GatewayModelRow, type GatewayPreviewResponse, type SetupStep, type SetupStepsResponse } from '@/lib/api';

import type { Harness } from '@weavecode/core/harness';
import { cn } from '@/lib/utils';
import { useT } from '@/i18n/I18nProvider';
import type { MessageKey } from '@/i18n/dict';
import { useToast } from '@/components/Toast';
import { errorText } from '@/lib/action-feedback';import { Input } from '@/components/ui/input';
import { Tooltip } from '@/components/ui/tooltip';
import { ConfirmDialog } from '@/components/ConfirmDialog';
import { copyText } from '@/lib/clipboard';
import { joinModelValue, splitModelValue, withEdit } from '@/lib/config-form';
import { DiffDialog } from './DiffDialog';
import { HarnessConfigPanel } from './HarnessConfigPanel';

/**
 * 配置页骨架（server 按能力面派生步骤，web 是一份通用步骤条——不写 harness 名）。
 * 四步通用（安装 / 登录与网关 / 模型 / 通用配置，能力面缺席的步标 unsupported），
 * 横向步骤 chips 等分自适应、可点击，下方内容区随步整体切换：前三步是该步自己的
 * 操作区，通用配置步 = manage 形态的配置面板（主页面只管档位/漂移/快照备份，
 * 编辑收进右侧抽屉）。首次载入默认落在「当前已完成的最后一步」。
 */

const STEP_LABEL: Record<SetupStep['id'], MessageKey> = {
  install: 'cfg.setup.stepInstall',
  authGateway: 'cfg.setup.stepAuthGateway',
  models: 'cfg.setup.stepModels',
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
 * 默认选中：前三步（里程碑）全 ok → 通用配置（管理落点）；否则最后一个完成的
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
  // 网关表单「绑定模型」的预填（模型步当前值）
  const presetModel = steps?.find((s) => s.id === 'models')?.current ?? null;

  return (
    <div className="w-full min-w-0 space-y-3">
      <section className="rounded-xl border border-edge/[0.06] bg-neutral-900/40 p-3">
        <div className="flex items-center gap-2">
          <span className="text-xs font-semibold text-neutral-300">{t('cfg.setup.title')}</span>
        </div>

        {/* 步骤条：恒单行等分（步骤条只许一行）；chip 内图标+标签、状态文字在其下，
            标签过长换行不截断——窄屏文字也全可见 */}
        <div className="flex w-full items-stretch gap-1 pt-2">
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
          {!steps && <span className="py-1 text-11 text-neutral-500">…</span>}
        </div>

        {/* 选中步骤的功能操作区（通用配置步的操作区 = manage 配置面板，在步骤条外渲染） */}
        {current && current.id !== 'general' && (
          <div className="mt-2 rounded-lg border border-edge/[0.06] bg-neutral-900/60 p-3">
            <StepActions step={current} busy={busy[current.id] === true} bin={bin} harness={harness} projectId={projectId} presetModel={presetModel} onDone={() => void recheck(current.id)} onRecheck={() => void recheck(current.id)} />
          </div>
        )}
      </section>

      {/* 通用配置步：主页面只管档位/漂移/快照备份，编辑走抽屉 */}
      {current?.id === 'general' && (
        <HarnessConfigPanel
          harness={harness}
          projectId={projectId}
          variant="manage"
          controlledFile={generalFile}
          onFileChange={setGeneralFile}
          onOpenEditor={() => setEditorOpen(true)}
        />
      )}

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

/** 单步操作区（按 step.id 分流；步骤有无与动作全由面决定，web 只渲染）。 */
function StepActions({
  step,
  busy,
  bin,
  harness,
  projectId,
  presetModel,
  onDone,
  onRecheck,
}: {
  step: SetupStep;
  busy: boolean;
  bin: string;
  harness: Harness;
  projectId: number | null;
  presetModel: string | null;
  /** 本步动作落定后上提（父层重拉步骤状态）。 */
  onDone: () => void;
  onRecheck: () => void;
}) {
  const t = useT();
  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
        <span className="text-xs font-medium text-neutral-200">{t(STEP_LABEL[step.id])}</span>
        <span className={cn('text-10', step.state === 'ok' ? 'text-emerald-400/80' : 'text-neutral-500')}>
          {t(stateLabel(step.state))}
        </span>
        {step.version && <span className="text-10 text-neutral-600">v{step.version}</span>}
        {step.detail && <span className="text-10 text-neutral-600">{step.detail}</span>}
        <Tooltip label={t('cfg.setup.recheck')}>
          <button
            disabled={busy}
            onClick={onRecheck}
            className="ml-auto rounded p-1 text-neutral-600 transition-colors hover:bg-neutral-800 hover:text-neutral-300 disabled:opacity-40"
          >
            <RefreshCw className={cn('size-3', busy && 'animate-spin')} />
          </button>
        </Tooltip>
      </div>

      {step.id === 'install' && <InstallActions step={step} />}
      {step.id === 'authGateway' && (
        <AuthGatewayActions step={step} harness={harness} bin={bin} projectId={projectId} presetModel={presetModel} onDone={onDone} />
      )}
      {step.id === 'models' && <ModelActions step={step} harness={harness} projectId={projectId} onDone={onDone} />}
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

/** 步二 · 登录与网关：官方认证态 + 自定义网关（两段合一；网关段 = 档案行/表单/测试）。 */
function AuthGatewayActions({
  step,
  harness,
  bin,
  projectId,
  presetModel,
  onDone,
}: {
  step: SetupStep;
  harness: Harness;
  bin: string;
  projectId: number | null;
  presetModel: string | null;
  onDone: () => void;
}) {
  const t = useT();
  const auth = step.auth;
  const gw = step.gateway;
  return (
    <div className="space-y-3">
      {auth && (
        <div className="space-y-1">
          <span className="text-10 font-semibold uppercase tracking-wide text-neutral-500">
            {t('cfg.setup.authSection')}
          </span>
          <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
            {auth.state === 'ok' && <CircleCheck className="size-3.5 shrink-0 text-emerald-400" />}
            {auth.state === 'pending' && <CircleDashed className="size-3.5 shrink-0 text-neutral-500" />}
            <span
              className={cn(
                'text-11 font-medium',
                auth.state === 'ok' ? 'text-emerald-400' : 'text-neutral-300',
              )}
            >
              {auth.state === 'ok'
                ? auth.viaGateway
                  ? t('cfg.setup.authViaGateway')
                  : t('cfg.setup.authOk')
                : auth.state === 'pending'
                  ? t('cfg.setup.authPending')
                  : t('cfg.setup.authUnknown')}
            </span>
            {auth.detail && <span className="text-10 text-neutral-600">{auth.detail}</span>}
          </div>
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
      {gw && <GatewayForm gateway={gw} harness={harness} projectId={projectId} presetModel={presetModel} onDone={onDone} />}
      {!auth && !gw && step.reason && <p className="text-10 text-neutral-600">{step.reason}</p>}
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
function GatewayForm({
  gateway,
  harness,
  projectId,
  presetModel,
  onDone,
}: {
  gateway: NonNullable<SetupStep['gateway']>;
  harness: Harness;
  projectId: number | null;
  /** 绑定模型预填（模型步当前值）。 */
  presetModel: string | null;
  onDone: () => void;
}) {
  const t = useT();
  const { show } = useToast();
  // 项目级上下文：项目视图且面支持项目级覆盖才带，其余操作都按全局
  const projectView = projectId != null && gateway.projectFile != null;
  const scope = projectView ? projectId : null;
  // 反向识别预填：现行网关从配置文件读出（server 随步下发）；用户改过表单即停跟随
  const [name, setName] = useState('');
  const [baseUrl, setBaseUrl] = useState(gateway.current?.baseUrl ?? '');
  const [authToken, setAuthToken] = useState(gateway.current?.authToken ?? '');
  const [wireFormat, setWireFormat] = useState(gateway.current?.wireFormat ?? gateway.defaultWireFormat);
  /** 模型清单草稿（slot/tier 语义随形态；空 = 未录，激活退回单 model 值路径）。 */
  const [models, setModels] = useState<GatewayModelRow[]>(() =>
    presetModel ? [{ id: presetModel, tier: gateway.modelSlots ? 'default' : undefined }] : [],
  );
  const [touched, setTouched] = useState(false);
  const [saving, setSaving] = useState(false);
  const [testState, setTestState] = useState<'idle' | 'testing' | 'ok' | 'fail'>('idle');
  const [testNote, setTestNote] = useState<string | null>(null);
  /** key 掩码的眼睛（同 SettingsModal SecretKeyInput：CSS 掩码防浏览器存凭据弹窗）。 */
  const [showToken, setShowToken] = useState(false);
  /** 测连通拉到的候选（清单「回填」与单值制「从清单选」的数据源）。 */
  const [candidates, setCandidates] = useState<ConfigModelOption[] | null>(null);
  const [removeTarget, setRemoveTarget] = useState<GatewayEntryRow | null>(null);
  /** 写前预览弹层（确认后才真正落盘）。 */
  const [preview, setPreview] = useState<GatewayPreviewResponse['sections'] | null>(null);
  /** 预览确认后要执行的动作（id 激活 / 草稿保存并激活）。 */
  const [pendingAction, setPendingAction] = useState<(() => Promise<void>) | null>(null);

  const cur = gateway.current;
  useEffect(() => {
    if (touched) return;
    setBaseUrl(cur?.baseUrl ?? '');
    setAuthToken(cur?.authToken ?? '');
    setWireFormat(cur?.wireFormat ?? gateway.defaultWireFormat);
  }, [cur, gateway.defaultWireFormat, touched]);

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

  /** 保存并激活：有名字 = 存档案再激活（清单一起存）；没名字 = 表单直配。 */
  const saveAndActivate = async (): Promise<void> => {
    const wire = wireFormat || gateway.defaultWireFormat;
    const entryModels = models.length > 0 ? models : undefined;
    await previewThen(
      async () => {
        setSaving(true);
        try {
          if (name.trim()) {
            const r = await api.postConfigGateway({
              harness,
              action: 'save',
              name: name.trim(),
              baseUrl,
              authToken,
              models: entryModels,
              wireFormat: wire,
              projectId: null,
            });
            if (r.gateway) {
              await api.postConfigGateway({ harness, action: 'activate', id: r.gateway.id, projectId: scope });
            }
          } else {
            await api.postConfigGateway({
              harness,
              action: 'apply',
              baseUrl,
              authToken,
              models: entryModels,
              wireFormat: wire,
              projectId: scope,
            });
          }
          show('success', t('cfg.onboard.saveOk'));
          setTestState('ok');
          setTestNote(null);
          onDone();
        } catch (e) {
          show('error', t('cfg.onboard.saveFailed', { error: errorText(e) }));
        } finally {
          setSaving(false);
        }
      },
      name.trim()
        ? { baseUrl, authToken, models: entryModels, wireFormat: wire }
        : { baseUrl, authToken, models: entryModels, wireFormat: wire },
    );
  };

  /** 仅保存：只进档案库不激活（配置文件不动，不预览）。 */
  const saveOnly = async (): Promise<void> => {
    setSaving(true);
    try {
      await api.postConfigGateway({
        harness,
        action: 'save',
        name: name.trim(),
        baseUrl,
        authToken,
        ...(models.length > 0 ? { models } : {}),
        wireFormat: wireFormat || gateway.defaultWireFormat,
        projectId: null,
      });
      show('success', t('cfg.setup.saveOnlyOk'));
      onDone();
    } catch (e) {
      show('error', t('cfg.onboard.saveFailed', { error: errorText(e) }));
    } finally {
      setSaving(false);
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

  /** 测连通：凭表单值（不落盘）；拉到的候选存下供清单回填/单值制下拉。 */
  const test = async (): Promise<void> => {
    setTestState('testing');
    setTestNote(null);
    try {
      const r = await api.postConfigModels({
        harness,
        file: gateway.file,
        projectId: null,
        ...(baseUrl ? { baseUrl } : {}),
        ...(authToken ? { authToken, apiKey: authToken } : {}),
      });
      setCandidates(r.models.length > 0 ? r.models : null);
      setTestState(r.models.length > 0 || r.credential !== 'none' ? 'ok' : 'fail');
      setTestNote(
        r.credential === 'none'
          ? t('cfg.setup.testLocal', { n: r.models.length })
          : t('cfg.setup.testOk', { n: r.models.length }),
      );
    } catch (e) {
      setTestState('fail');
      setTestNote(t('cfg.setup.testFail', { error: errorText(e) }));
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
              <span className="text-11 text-neutral-500">{t('cfg.setup.projectFollowGlobal')}</span>
            )}
          </div>
        </div>
      )}

      {/* 项目视图但不支持项目级：网关为全局配置 */}
      {projectId != null && !projectView && (
        <p className="text-10 text-neutral-600">{t('cfg.setup.gatewayGlobalOnly')}</p>
      )}

      {/* 档案行（一键激活；全局视图 ✓ = 当前激活档案） */}
      {gateway.gateways.length > 0 && (
        <div className="space-y-1">
          {gateway.gateways.map((g) => (
            <div
              key={g.id}
              className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 rounded-lg border border-edge/[0.06] px-2 py-1"
            >
              {scope == null && g.active && <Check className="size-3 shrink-0 text-emerald-400" />}
              <span className="max-w-40 truncate text-11 font-medium text-neutral-200">{g.name}</span>
              <span className="min-w-0 max-w-48 truncate text-10 text-neutral-500">{g.baseUrl}</span>
              {g.model && (
                <span className="max-w-40 truncate rounded bg-neutral-800 px-1.5 py-0.5 font-mono text-10 text-neutral-400">
                  {g.model}
                </span>
              )}
              {(g.models?.length ?? 0) > 1 && (
                <Tooltip label={(g.models ?? []).map((m) => m.id).join('、')}>
                  <span className="max-w-32 truncate rounded bg-neutral-800/60 px-1.5 py-0.5 text-10 text-neutral-500">
                    +{g.models!.length - 1}
                  </span>
                </Tooltip>
              )}
              <button
                disabled={saving}
                onClick={() => void activate(g.id)}
                className="ml-auto shrink-0 rounded-md bg-neutral-800 px-2 py-0.5 text-11 text-neutral-200 transition-colors hover:bg-neutral-700 disabled:opacity-40"
              >
                {projectView ? t('cfg.setup.activateInProject') : t('cfg.setup.activate')}
              </button>
              <Tooltip label={t('cfg.setup.removeGateway')}>
                <button
                  disabled={saving}
                  onClick={() => setRemoveTarget(g)}
                  className="shrink-0 rounded-md p-1 text-neutral-600 transition-colors hover:bg-neutral-800 hover:text-red-400 disabled:opacity-40"
                >
                  <Trash2 className="size-3" />
                </button>
              </Tooltip>
            </div>
          ))}
        </div>
      )}

      {/* 表单（项目视图且支持项目级 = 激活只经档案行，无表单） */}
      {!projectView && (
        <>
          <div className="grid gap-1.5 sm:grid-cols-2">
            <Input
              value={name}
              onChange={(e) => {
                setTouched(true);
                setName(e.target.value);
              }}
              placeholder={t('cfg.setup.fieldName')}
              name="weaveSetupGatewayName"
              autoComplete="off"
              spellCheck={false}
            />
            {!gateway.singleModelField && (
              <div className="flex items-center">
                <button
                  type="button"
                  onClick={() => {
                    setTouched(true);
                    // 非单值制补一条空清单行（槽位制给 default 槽；逐项制普通成员）
                    setModels((prev) => [...prev, { id: '', ...(gateway.modelSlots ? { tier: 'default' } : {}) }]);
                  }}
                  className="rounded-md border border-edge/[0.12] bg-neutral-800 px-2.5 py-1 text-xs font-medium text-neutral-200 transition-colors hover:bg-neutral-700"
                >
                  {t('cfg.setup.modelsAddRow')}
                </button>
              </div>
            )}
          </div>
          {/* 模型清单编辑器：单值制 = 一格输入；槽位制 = 每槽一行；逐项制 = 简易键值行 */}
          {gateway.singleModelField ? (
            <Input
              value={models[0]?.id ?? ''}
              onChange={(e) => {
                setTouched(true);
                const v = e.target.value.trim();
                setModels(v ? [{ id: v }] : []);
              }}
              placeholder={t('cfg.setup.fieldBindModel')}
              name="weaveSetupGatewayModel"
              autoComplete="off"
              spellCheck={false}
            />
          ) : gateway.modelSlots ? (
            <div className="space-y-1">
              {gateway.modelSlots.map((slot) => {
                const hit = models.find((m) => m.tier === slot.id);
                return (
                  <div key={slot.id} className="flex items-center gap-1.5">
                    <span className="w-28 shrink-0 truncate text-10 text-neutral-500" title={slot.label}>
                      {slot.label}
                    </span>
                    <Input
                      value={hit?.id ?? ''}
                      onChange={(e) => {
                        setTouched(true);
                        const v = e.target.value;
                        setModels((prev) => {
                          const without = prev.filter((m) => m.tier !== slot.id);
                          return v.trim() ? [...without, { id: v.trim(), tier: slot.id }] : without;
                        });
                      }}
                      placeholder={slot.optional ? t('cfg.setup.modelsSlotOptional') : ''}
                      name={`weaveSetupGatewaySlot_${slot.id}`}
                      autoComplete="off"
                      spellCheck={false}
                      className="flex-1"
                    />
                    {/* 1m 上下文组后缀勾选（web 侧值变换，server/harness 不感知） */}
                    {hit && (
                      <label className="flex shrink-0 items-center gap-1 text-10 text-neutral-500">
                        <input
                          type="checkbox"
                          checked={splitModelValue(hit.id).oneM}
                          onChange={(e) => {
                            setTouched(true);
                            const { model: bare } = splitModelValue(hit!.id);
                            setModels((prev) => prev.map((m) => (m.tier === slot.id ? { ...m, id: joinModelValue(bare, e.target.checked) } : m)));
                          }}
                        />
                        1m
                      </label>
                    )}
                    {candidates && candidates.length > 0 && (
                      <select
                        value=""
                        onChange={(e) => {
                          if (!e.target.value) return;
                          setTouched(true);
                          setModels((prev) => {
                            const without = prev.filter((m) => m.tier !== slot.id);
                            return [...without, { id: e.target.value, tier: slot.id }];
                          });
                        }}
                        className="shrink-0 rounded-md border border-edge/[0.12] bg-neutral-800 px-1 py-0.5 text-10 text-neutral-300"
                      >
                        <option value="">{t('cfg.setup.modelsPick')}</option>
                        {candidates.map((c) => (
                          <option key={c.id} value={c.id}>
                            {c.id}
                          </option>
                        ))}
                      </select>
                    )}
                  </div>
                );
              })}
            </div>
          ) : (
            <div className="space-y-1">
              {models.map((m, idx) => (
                <div key={idx} className="flex items-center gap-1.5">
                  <Input
                    value={m.id}
                    onChange={(e) => {
                      setTouched(true);
                      const v = e.target.value;
                      setModels((prev) => prev.map((row, i) => (i === idx ? { ...row, id: v } : row)));
                    }}
                    placeholder={t('cfg.setup.fieldBindModel')}
                    name={`weaveSetupGatewayModel_${idx}`}
                    autoComplete="off"
                    spellCheck={false}
                    className="flex-1"
                  />
                  <label className="flex shrink-0 items-center gap-1 text-10 text-neutral-500">
                    <input
                      type="radio"
                      name="weaveSetupGatewayDefault"
                      checked={m.tier === 'default'}
                      onChange={() => {
                        setTouched(true);
                        setModels((prev) => prev.map((row, i) => (i === idx ? { ...row, tier: 'default' } : { ...row, tier: undefined })));
                      }}
                    />
                    {t('cfg.setup.modelsDefault')}
                  </label>
                  {candidates && candidates.length > 0 && (
                    <select
                      value=""
                      onChange={(e) => {
                        if (!e.target.value) return;
                        setTouched(true);
                        setModels((prev) => prev.map((row, i) => (i === idx ? { ...row, id: e.target.value } : row)));
                      }}
                      className="shrink-0 rounded-md border border-edge/[0.12] bg-neutral-800 px-1 py-0.5 text-10 text-neutral-300"
                    >
                      <option value="">{t('cfg.setup.modelsPick')}</option>
                      {candidates.map((c) => (
                        <option key={c.id} value={c.id}>
                          {c.id}
                        </option>
                      ))}
                    </select>
                  )}
                  <Tooltip label={t('common.delete')}>
                    <button
                      onClick={() => {
                        setTouched(true);
                        setModels((prev) => prev.filter((_, i) => i !== idx));
                      }}
                      className="shrink-0 rounded-md p-1 text-neutral-600 transition-colors hover:bg-neutral-800 hover:text-red-400"
                    >
                      <Trash2 className="size-3" />
                    </button>
                  </Tooltip>
                </div>
              ))}
            </div>
          )}
          {candidates && candidates.length > 0 && !gateway.singleModelField && models.length === 0 && (
            <button
              onClick={() => {
                setTouched(true);
                // 回填清单：拉到的候选一键进草稿（首条标默认位，其余普通成员）
                setModels(candidates.map((c, i) => ({ id: c.id, ...(i === 0 ? { tier: 'default' } : {}) })));
              }}
              className="rounded-md border border-edge/[0.12] bg-neutral-800 px-2 py-0.5 text-10 text-neutral-300 transition-colors hover:bg-neutral-700"
            >
              {t('cfg.setup.modelsBackfill')}
            </button>
          )}
          <div className="grid gap-1.5 sm:grid-cols-2">
            <Input
              value={baseUrl}
              onChange={(e) => {
                setTouched(true);
                setBaseUrl(e.target.value.trim());
              }}
              placeholder={t('cfg.onboard.fieldBaseUrl')}
              name="weaveSetupGatewayBaseUrl"
              autoComplete="off"
              spellCheck={false}
            />
            {/* key 框：掩码 + 框内右侧眼睛（切明文）与复制钮（掩码态复制也拿全文） */}
            <div className="relative">
              <Input
                value={authToken}
                onChange={(e) => {
                  setTouched(true);
                  setAuthToken(e.target.value.trim());
                }}
                placeholder={t('cfg.onboard.fieldToken')}
                name="weaveSetupGatewayToken"
                autoComplete="one-time-code"
                spellCheck={false}
                autoCorrect="off"
                autoCapitalize="off"
                data-1p-ignore
                data-lpignore="true"
                data-bwignore
                className={cn('pr-14', !showToken && 'masked-input')}
              />
              <div className="absolute right-1.5 top-1/2 flex -translate-y-1/2 items-center">
                <Tooltip label={showToken ? t('cfg.setup.tokenHide') : t('cfg.setup.tokenShow')}>
                  <button
                    type="button"
                    onClick={() => setShowToken((v) => !v)}
                    className="rounded p-0.5 text-neutral-500 transition-colors hover:text-neutral-200"
                  >
                    {showToken ? <EyeOff className="size-3" /> : <Eye className="size-3" />}
                  </button>
                </Tooltip>
                <Tooltip label={t('cfg.setup.tokenCopy')}>
                  <button
                    type="button"
                    disabled={!authToken}
                    onClick={() => {
                      void copyText(authToken);
                      show('success', t('cfg.setup.tokenCopied'));
                    }}
                    className="rounded p-0.5 text-neutral-500 transition-colors hover:text-neutral-200 disabled:opacity-40"
                  >
                    <Copy className="size-3" />
                  </button>
                </Tooltip>
              </div>
            </div>
          </div>
          {/* 通用网关表（保存档案时采集）：小下拉框一键代入（地址与 key 同填） */}
          {gateway.shared.length > 0 && (
            <div className="flex items-center gap-1.5">
              <span className="shrink-0 text-10 text-neutral-600">{t('cfg.setup.reusedLabel')}</span>
              <select
                value=""
                onChange={(e) => {
                  const hit = gateway.shared.find((g) => g.id === e.target.value);
                  if (!hit) return;
                  setTouched(true);
                  setBaseUrl(hit.baseUrl);
                  setAuthToken(hit.authToken);
                  if (hit.wireFormat && gateway.wireFormats.some((wf) => wf.id === hit.wireFormat)) {
                    setWireFormat(hit.wireFormat);
                  }
                }}
                className="min-w-0 max-w-56 rounded-md border border-edge/[0.12] bg-neutral-800 px-1.5 py-0.5 text-10 text-neutral-300"
              >
                <option value="">{t('cfg.setup.reusedPick')}</option>
                {gateway.shared.map((g) => (
                  <option key={g.id} value={g.id}>
                    {g.name}
                  </option>
                ))}
              </select>
            </div>
          )}
          {(gateway.wireFormats?.length ?? 0) > 1 && (
            <div className="flex items-center gap-1.5">
              <span className="text-10 text-neutral-600">{t('cfg.setup.wireFormat')}</span>
              {gateway.wireFormats?.map((wf) => (
                <button
                  key={wf.id}
                  onClick={() => {
                    setTouched(true);
                    setWireFormat(wf.id);
                  }}
                  className={cn(
                    'rounded-md px-2 py-0.5 text-10',
                    wireFormat === wf.id
                      ? 'bg-neutral-800 text-neutral-100'
                      : 'text-neutral-500 hover:text-neutral-300',
                  )}
                >
                  {wf.label}
                </button>
              ))}
            </div>
          )}
          <div className="flex flex-wrap items-center gap-2">
            <button
              disabled={saving || (!baseUrl && !authToken)}
              onClick={() => void saveAndActivate()}
              className="rounded-md bg-mac-accent px-2.5 py-1 text-xs font-medium text-white transition-opacity hover:opacity-90 disabled:opacity-40"
            >
              {t('cfg.setup.saveActivate')}
            </button>
            <button
              disabled={saving || !name.trim() || !baseUrl || !authToken}
              onClick={() => void saveOnly()}
              className="rounded-md border border-edge/[0.12] bg-neutral-800 px-2.5 py-1 text-xs font-medium text-neutral-200 transition-colors hover:bg-neutral-700 disabled:opacity-40"
            >
              {t('cfg.setup.saveOnly')}
            </button>
            <button
              disabled={testState === 'testing'}
              onClick={() => void test()}
              className="rounded-md border border-edge/[0.12] bg-neutral-800 px-2.5 py-1 text-xs font-medium text-neutral-200 transition-colors hover:bg-neutral-700 disabled:opacity-40"
            >
              {t('cfg.setup.testModel')}
            </button>
            {testNote && (
              <span
                className={cn(
                  'min-w-0 truncate text-10',
                  testState === 'ok' ? 'text-emerald-400' : testState === 'fail' ? 'text-red-400' : 'text-neutral-500',
                )}
              >
                {testNote}
              </span>
            )}
          </div>
          {/* 当前在用自定义网关 → 可切回官方默认 */}
          {gateway.state === 'ok' && (
            <button
              disabled={saving}
              onClick={() => void reset()}
              className="rounded-md border border-edge/[0.12] px-2.5 py-1 text-xs font-medium text-neutral-400 transition-colors hover:bg-neutral-800 hover:text-neutral-200 disabled:opacity-40"
            >
              {t('cfg.setup.resetOfficial')}
            </button>
          )}
          <p className="text-10 text-neutral-600">{t('cfg.onboard.gatewayFootnote')}</p>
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

/** 步三 · 模型配置：当前模型实时映射配置文件；选模型即写盘。
 * 数据源两路（2026-12-08 档案清单优先）：active 档案带清单 → 首屏即列（不发请求，
 * 选模型走 selectModel 档案默认位）；否则「刷新」现场拉（选模型走 withEdit 旧路径）。 */
function ModelActions({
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
  const fromGateway = step.source === 'gateway' && step.gatewayId != null && (step.gatewayModels?.length ?? 0) > 0;
  const [models, setModels] = useState<ConfigModelOption[] | null>(fromGateway ? (step.gatewayModels ?? []) : null);
  const [fetching, setFetching] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const [noteOk, setNoteOk] = useState(false);
  const current = step.current ?? null;
  const file = step.file ?? 'user';
  const listFile = step.listFile ?? 'user';
  const modelKey = step.modelKey ?? 'model';

  const fetchModels = async (): Promise<void> => {
    setFetching(true);
    setNote(null);
    try {
      const r = await api.postConfigModels({ harness, file: listFile, projectId });
      setModels(r.models);
      setNote(
        r.credential === 'none'
          ? t('cfg.setup.testLocal', { n: r.models.length })
          : t('cfg.setup.testOk', { n: r.models.length }),
      );
      setNoteOk(true);
    } catch (e) {
      setModels(null);
      setNote(t('cfg.setup.testFail', { error: errorText(e) }));
      setNoteOk(false);
    } finally {
      setFetching(false);
    }
  };

  /** 选中模型：档案清单在列 → selectModel（档案默认位重排，active 档案重放激活）；
   * 否则读现档 → withEdit 写模型键 → 整份写盘。 */
  const applyModel = async (modelId: string): Promise<void> => {
    try {
      if (fromGateway) {
        // 档案域操作（activeId 全局）：重放激活由 server 按「该档案是 active」自判
        await api.postConfigGateway({ harness, action: 'selectModel', id: step.gatewayId!, model: modelId });
      } else {
        const view = await api.getHarnessConfig(harness, file, projectId);
        const values = withEdit(view.values, modelKey, { value: modelId });
        await api.putConfigValues({ harness, file, projectId, values });
      }
      show('success', t('cfg.setup.modelApplied', { model: modelId }));
      onDone();
    } catch (e) {
      show('error', t('cfg.onboard.saveFailed', { error: errorText(e) }));
    }
  };

  if (step.state === 'unsupported') {
    return (
      <p className="text-10 text-neutral-600">
        {step.reason ?? step.detail ?? t('cfg.setup.stateUnsupported')}
      </p>
    );
  }

  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-10 text-neutral-600">{t('cfg.setup.currentModel')}</span>
        {current ? (
          <span className="inline-flex items-center gap-1 font-mono text-11 text-emerald-400">
            <Check className="size-3" />
            <span className="break-all">{current}</span>
          </span>
        ) : (
          <span className="text-11 text-neutral-500">—</span>
        )}
        {fromGateway && (
          <span className="rounded-full bg-neutral-800/60 px-2 py-0.5 text-10 text-neutral-500">
            {t('cfg.setup.modelsFromGateway')}
          </span>
        )}
        <button
          disabled={fetching}
          onClick={() => void fetchModels()}
          className="ml-auto inline-flex items-center gap-1.5 rounded-md bg-neutral-800 px-2.5 py-1 text-xs font-medium text-neutral-200 transition-colors hover:bg-neutral-700 disabled:opacity-40"
        >
          <RefreshCw className={cn('size-3', fetching && 'animate-spin')} />
          {fetching ? t('cfg.modelsFetching') : t('cfg.modelsFetch')}
        </button>
        {note && (
          <span className={cn('min-w-0 truncate text-10', noteOk ? 'text-emerald-400' : 'text-red-400')}>
            {note}
          </span>
        )}
      </div>
      {models && models.length > 0 && (
        <ul className="max-h-56 overflow-auto rounded-lg border border-edge/[0.06]">
          {models.map((model) => (
            <li
              key={model.id}
              className="flex items-center gap-2 border-b border-edge/[0.04] px-2 py-1 last:border-0"
            >
              {current === model.id ? (
                <Check className="size-3 shrink-0 text-emerald-400" />
              ) : (
                <span className="size-3 shrink-0" aria-hidden />
              )}
              <span className="break-all font-mono text-11 text-neutral-200">{model.id}</span>
              {model.name && <span className="text-11 text-neutral-500">{model.name}</span>}
              <button
                onClick={() => void applyModel(model.id)}
                className="ml-auto shrink-0 rounded-md bg-neutral-800 px-2 py-0.5 text-11 text-neutral-200 hover:bg-neutral-700"
              >
                {t('cfg.modelsApply')}
              </button>
            </li>
          ))}
        </ul>
      )}
      {models && models.length === 0 && <p className="text-11 text-neutral-500">{t('cfg.modelsEmpty')}</p>}
    </div>
  );
}

/**
 * 配置查看与编辑抽屉（右锚定，形态同 SkillDetailDrawer）：只有配置树与 raw 编辑，
 * 档位跟随主页面（不出现第二套档位切换）。未保存草稿时关闭走二次确认。
 */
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
  // Esc 关闭（有草稿走确认）；关闭键在头部
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  return (
    <div className="absolute right-0 top-0 h-full w-full lg:w-[min(720px,88%)] z-30 flex flex-col frosted-strong border-l border-edge/[0.08] shadow-mac">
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
