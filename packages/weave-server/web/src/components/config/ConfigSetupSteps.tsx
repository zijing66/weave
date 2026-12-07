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
} from 'lucide-react';
import { api, type ConfigFileId, type ConfigModelOption, type SetupStep, type SetupStepsResponse } from '@/lib/api';

import type { Harness } from '@weavecode/core/harness';
import { cn } from '@/lib/utils';
import { useT } from '@/i18n/I18nProvider';
import type { MessageKey } from '@/i18n/dict';
import { useToast } from '@/components/Toast';
import { errorText } from '@/lib/action-feedback';import { Input } from '@/components/ui/input';
import { Tooltip } from '@/components/ui/tooltip';
import { ConfirmDialog } from '@/components/ConfirmDialog';
import { copyText } from '@/lib/clipboard';
import { withEdit } from '@/lib/config-form';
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

/** key 框掩码（CSS 而非 type=password：后者会触发浏览器「保存凭据」与自动填充）。 */
const maskedInputCls = 'masked-input';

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
      const r: SetupStepsResponse = await api.getSetupSteps(harness);
      setSteps(r.steps);
      setSelected((prev) => {
        if (prev && r.steps.some((s) => s.id === prev)) return prev;
        return r.steps[defaultSelected(r.steps)]?.id ?? null;
      });
    } catch {
      setSteps([]);
    }
  }, [harness]);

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

  return (
    <div className="w-full min-w-0 space-y-3">
      <section className="rounded-xl border border-edge/[0.06] bg-neutral-900/40 p-3">
        <div className="flex items-center gap-2">
          <span className="text-xs font-semibold text-neutral-300">{t('cfg.setup.title')}</span>
        </div>

        {/* 步骤条：窄屏 2×2 网格（标签不截断、状态文字换行到下一行）；≥sm 单行等分 + 连接线 */}
        <div className="grid w-full grid-cols-2 gap-1 pt-2 sm:flex sm:items-stretch">
          {(steps ?? []).map((step, i) => {
            const Icon = stateIcon(step.state, busy[step.id] === true);
            const active = selected === step.id;
            return (
              <div key={step.id} className="flex min-w-0 items-center gap-1 sm:flex-1">
                {i > 0 && <span className="hidden h-px w-3 shrink-0 bg-edge/[0.14] sm:block" aria-hidden />}
                <button
                  onClick={() => setSelected(step.id)}
                  className={cn(
                    'flex min-w-0 flex-1 flex-col items-center justify-center gap-0.5 rounded-lg px-2 py-1.5 text-center text-xs transition-colors sm:flex-row sm:gap-1.5',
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
            <StepActions step={current} busy={busy[current.id] === true} bin={bin} harness={harness} onDone={() => void recheck(current.id)} onRecheck={() => void recheck(current.id)} />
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
  onDone,
  onRecheck,
}: {
  step: SetupStep;
  busy: boolean;
  bin: string;
  harness: Harness;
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
      {step.id === 'authGateway' && <AuthGatewayActions step={step} harness={harness} bin={bin} onDone={onDone} />}
      {step.id === 'models' && <ModelActions step={step} harness={harness} onDone={onDone} />}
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

/** 步二 · 登录与网关：官方认证态 + 自定义网关（两段合一；网关段 = 档案切换/表单/测试）。 */
function AuthGatewayActions({
  step,
  harness,
  bin,
  onDone,
}: {
  step: SetupStep;
  harness: Harness;
  bin: string;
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
      {gw && <GatewayForm gateway={gw} harness={harness} onDone={onDone} />}
      {!auth && !gw && step.reason && <p className="text-10 text-neutral-600">{step.reason}</p>}
    </div>
  );
}

/** 网关表单：已存档案一键切换（cc-switch 同款）+ 地址/Key/线格式 + 测试连通。 */
function GatewayForm({
  gateway,
  harness,
  onDone,
}: {
  gateway: NonNullable<SetupStep['gateway']>;
  harness: Harness;
  onDone: () => void;
}) {
  const t = useT();
  const { show } = useToast();
  const [baseUrl, setBaseUrl] = useState('');
  const [authToken, setAuthToken] = useState('');
  const [wireFormat, setWireFormat] = useState(gateway.defaultWireFormat);
  const [saving, setSaving] = useState(false);
  const [testState, setTestState] = useState<'idle' | 'testing' | 'ok' | 'fail'>('idle');
  const [testNote, setTestNote] = useState<string | null>(null);

  /** 切档案：按 id 一键切换（除模型之外的配置保持条目原状）。 */
  const switchTo = async (id: string): Promise<void> => {
    setSaving(true);
    try {
      await api.postConfigGateway({ harness, action: 'switch', id });
      show('success', t('cfg.setup.switchOk'));
      onDone();
    } catch (e) {
      show('error', t('cfg.onboard.saveFailed', { error: errorText(e) }));
    } finally {
      setSaving(false);
    }
  };

  const save = async (): Promise<void> => {
    setSaving(true);
    try {
      await api.postConfigGateway({
        harness,
        action: 'apply',
        baseUrl,
        authToken,
        wireFormat: wireFormat || gateway.defaultWireFormat,
      });
      show('success', t('cfg.onboard.saveOk'));
      setTestState('ok');
      setTestNote(null);
      onDone();
    } catch (e) {
      show('error', t('cfg.onboard.saveFailed', { error: errorText(e) }));
    } finally {
      setSaving(false);
    }
  };

  /** 测连通：凭表单值（不落盘）。 */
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
      {gateway.gateways.length > 0 && (
        <div className="flex flex-wrap items-center gap-1.5">
          {gateway.gateways.map((g) => (
            <button
              key={g.id}
              disabled={saving}
              onClick={() => void switchTo(g.id)}
              className={cn(
                'inline-flex items-center gap-1 rounded-md px-2 py-1 text-11 transition-colors disabled:opacity-40',
                g.active
                  ? 'bg-emerald-500/15 text-emerald-300'
                  : 'bg-neutral-800 text-neutral-300 hover:bg-neutral-700',
              )}
            >
              {g.active && <Check className="size-3" />}
              <span className="max-w-40 truncate font-medium">{g.name}</span>
              <span className="max-w-48 truncate text-10 opacity-60">{g.baseUrl}</span>
            </button>
          ))}
        </div>
      )}
      <div className="grid gap-1.5 sm:grid-cols-2">
        <Input
          value={baseUrl}
          onChange={(e) => setBaseUrl(e.target.value.trim())}
          placeholder={t('cfg.onboard.fieldBaseUrl')}
          name="weaveSetupGatewayBaseUrl"
          autoComplete="off"
          spellCheck={false}
        />
        <Input
          value={authToken}
          onChange={(e) => setAuthToken(e.target.value.trim())}
          placeholder={t('cfg.onboard.fieldToken')}
          name="weaveSetupGatewayToken"
          autoComplete="one-time-code"
          spellCheck={false}
          autoCorrect="off"
          autoCapitalize="off"
          data-1p-ignore
          data-lpignore="true"
          data-bwignore
          className={maskedInputCls}
        />
      </div>
      {(gateway.wireFormats?.length ?? 0) > 1 && (
        <div className="flex items-center gap-1.5">
          <span className="text-10 text-neutral-600">{t('cfg.setup.wireFormat')}</span>
          {gateway.wireFormats?.map((wf) => (
            <button
              key={wf.id}
              onClick={() => setWireFormat(wf.id)}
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
          onClick={() => void save()}
          className="rounded-md bg-mac-accent px-2.5 py-1 text-xs font-medium text-white transition-opacity hover:opacity-90 disabled:opacity-40"
        >
          {gateway.state === 'ok' ? t('cfg.setup.reapply') : t('cfg.onboard.save')}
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
      <p className="text-10 text-neutral-600">{t('cfg.onboard.gatewayFootnote')}</p>
    </div>
  );
}

/** 步三 · 模型配置：当前模型实时映射配置文件；选模型即写盘（走既有备份链）。 */
function ModelActions({
  step,
  harness,
  onDone,
}: {
  step: SetupStep;
  harness: Harness;
  onDone: () => void;
}) {
  const t = useT();
  const { show } = useToast();
  const [models, setModels] = useState<ConfigModelOption[] | null>(null);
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
      const r = await api.postConfigModels({ harness, file: listFile, projectId: null });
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

  /** 选中模型 → 读现档 → withEdit 写模型键 → 整份写盘 → 重拉步骤（当前模型跟一拍）。 */
  const applyModel = async (modelId: string): Promise<void> => {
    try {
      const view = await api.getHarnessConfig(harness, file, null);
      const values = withEdit(view.values, modelKey, { value: modelId });
      await api.putConfigValues({ harness, file, projectId: null, values });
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
