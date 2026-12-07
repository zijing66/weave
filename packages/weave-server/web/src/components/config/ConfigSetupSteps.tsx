import { useCallback, useEffect, useState } from 'react';
import { CircleCheck, CircleDashed, CircleAlert, RefreshCw, SlidersHorizontal, Check } from 'lucide-react';
import { api, type ConfigFileId, type ConfigModelOption, type SetupStep, type SetupStepsResponse } from '@/lib/api';

import type { Harness } from '@weavecode/core/harness';
import { cn } from '@/lib/utils';
import { useT } from '@/i18n/I18nProvider';
import type { MessageKey } from '@/i18n/dict';
import { useToast } from '@/components/Toast';
import { errorText } from '@/lib/action-feedback';import { Input } from '@/components/ui/input';
import { Tooltip } from '@/components/ui/tooltip';
import { ConfirmDialog } from '@/components/ConfirmDialog';
import { withEdit } from '@/lib/config-form';
import { HarnessConfigPanel } from './HarnessConfigPanel';

/**
 * 配置页骨架（server 按能力面派生步骤，web 是一份通用步骤条——不写 harness 名）。
 * 横向步骤 chips 等分自适应、可点击；四步通用（所有 harness 同一骨架，能力面缺席
 * 的步标 unsupported）；**下方整个配置区块随步切换**——档位由步骤的 scope 驱动
 * （安装/认证 = user、网关 = gateway 子面落档、模型 = 词表有 model 键的档），
 * 步操作区嵌在档位栏与配置树之间。首次载入默认落在「当前已完成的最后一步」。
 */

const STEP_LABEL: Record<SetupStep['id'], MessageKey> = {
  install: 'cfg.setup.stepInstall',
  auth: 'cfg.setup.stepAuth',
  gateway: 'cfg.setup.stepGateway',
  models: 'cfg.setup.stepModels',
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

/** 默认选中：当前已完成的最后一步（全 ok = 最后一步；第一步都没完成 = 第一步）。 */
function defaultSelected(steps: SetupStep[]): number {
  let last = 0;
  for (let i = 0; i < steps.length; i++) {
    if (steps[i]!.state === 'ok') last = i;
  }
  return last;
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
  // 抽屉的未保存草稿计数（HarnessConfigPanel 上提；null = 无未保存改动）
  const [dirtyCount, setDirtyCount] = useState<number | null>(null);
  const [closeConfirm, setCloseConfirm] = useState(false);
  /** 数据变了一拍（操作区写盘后重拉，动作区各自消费做后续刷新）。 */
  const [dataNonce, setDataNonce] = useState(0);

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
      setDataNonce((n) => n + 1);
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
  // 配置区块档位随步切换（scope 由 server 按面派生；缺省 user）
  const scopeFile = (current?.scope ?? 'user') as ConfigFileId;

  return (
    <div className="w-full min-w-0 space-y-3">
      <section className="rounded-xl border border-edge/[0.06] bg-neutral-900/40 p-3">
        <div className="flex items-center gap-2">
          <span className="text-xs font-semibold text-neutral-300">{t('cfg.setup.title')}</span>
          <div className="ml-auto flex items-center gap-2">
            <Tooltip label={t('cfg.setup.openEditor')}>
              <button
                onClick={() => setEditorOpen(true)}
                className="inline-flex items-center gap-1.5 rounded-md border border-edge/[0.12] bg-neutral-800 px-2.5 py-1 text-xs font-medium text-neutral-200 transition-colors hover:bg-neutral-700"
              >
                <SlidersHorizontal className="size-3.5" />
                {t('cfg.setup.openEditor')}
              </button>
            </Tooltip>
          </div>
        </div>

        {/* 横向步骤条：等分自适应宽度（flex-1 + min-w-0 + 居中），chips 可点击 */}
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
                    'flex min-w-0 flex-1 items-center justify-center gap-1.5 rounded-lg px-2 py-1.5 text-xs transition-colors',
                    active
                      ? 'bg-neutral-800 text-neutral-100 shadow-mac-sm'
                      : 'text-neutral-500 hover:bg-neutral-900/60 hover:text-neutral-300',
                  )}
                >
                  <Icon className={cn('size-3.5 shrink-0', stateColor(step.state, busy[step.id] === true))} />
                  <span className="truncate font-medium">{t(STEP_LABEL[step.id])}</span>
                  <span
                    className={cn(
                      'shrink-0 text-10',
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

        {/* 选中步骤的功能操作区 */}
        {current && (
          <div className="mt-2 rounded-lg border border-edge/[0.06] bg-neutral-900/60 p-3">
            <StepActions
              step={current}
              busy={busy[current.id] === true}
              bin={bin}
              harness={harness}
              dataNonce={dataNonce}
              onDone={() => void recheck(current.id)}
              onRecheck={() => void recheck(current.id)}
            />
          </div>
        )}
      </section>

      {/* 配置区块：档位随步切换（scope 驱动），整块随步变动 */}
      <HarnessConfigPanel harness={harness} projectId={projectId} controlledFile={scopeFile} />

      {/* 配置查看与编辑抽屉（右锚定；只有配置树与 raw 编辑） */}
      {editorOpen && (
        <ConfigEditorDrawer
          harness={harness}
          projectId={projectId}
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
  dataNonce,
  onDone,
  onRecheck,
}: {
  step: SetupStep;
  busy: boolean;
  bin: string;
  harness: Harness;
  /** 数据变了一拍：写盘成功后让测试态/档案清单跟一拍。 */
  dataNonce: number;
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

      {step.id === 'install' && step.state !== 'ok' && (
        <p className="text-10 leading-relaxed text-neutral-600">{t('cfg.setup.installHint')}</p>
      )}
      {step.id === 'auth' && step.state !== 'ok' && (
        <p className="text-10 leading-relaxed text-neutral-600">{t('cfg.setup.authHint', { bin })}</p>
      )}
      {step.id === 'gateway' && <GatewayActions step={step} harness={harness} dataNonce={dataNonce} onDone={onDone} />}
      {step.id === 'models' && <ModelActions step={step} harness={harness} dataNonce={dataNonce} />}
    </div>
  );
}

/** 步三：网关配置 + 测试连通 + 具名档案一键切换（cc-switch 同款）。 */
function GatewayActions({
  step,
  harness,
  dataNonce,
  onDone,
}: {
  step: SetupStep;
  harness: Harness;
  dataNonce: number;
  onDone: () => void;
}) {
  const t = useT();
  const { show } = useToast();
  const [baseUrl, setBaseUrl] = useState('');
  const [authToken, setAuthToken] = useState('');
  const [wireFormat, setWireFormat] = useState(step.defaultWireFormat ?? '');
  const [saving, setSaving] = useState(false);
  const [testState, setTestState] = useState<'idle' | 'testing' | 'ok' | 'fail'>('idle');
  const [testNote, setTestNote] = useState<string | null>(null);
  const gateways = step.gateways ?? [];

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
        wireFormat: wireFormat || step.defaultWireFormat,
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

  /** 测连通：凭表单值（不落盘）；通过才轮到步四拉模型。 */
  const test = async (): Promise<void> => {
    setTestState('testing');
    setTestNote(null);
    try {
      const r = await api.postConfigModels({
        harness,
        file: step.file ?? 'user',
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
      {/* 已存档案：一键切换 chips（词表随行下发，web 不拼键形） */}
      {gateways.length > 0 && (
        <div className="flex flex-wrap items-center gap-1.5">
          {gateways.map((g) => (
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
      {(step.wireFormats?.length ?? 0) > 1 && (
        <div className="flex items-center gap-1.5">
          <span className="text-10 text-neutral-600">{t('cfg.setup.wireFormat')}</span>
          {step.wireFormats?.map((wf) => (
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
          {step.state === 'ok' ? t('cfg.setup.reapply') : t('cfg.onboard.save')}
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
      {/* dataNonce 消费位：步骤重拉后测试态保持（不闪掉） */}
      <span className="hidden">{dataNonce}</span>
    </div>
  );
}

/** 步四：模型列表拉取与写配置（步三网关就绪后才有意义；写进配置的 model 键）。 */
function ModelActions({
  harness,
  dataNonce,
}: {
  step: SetupStep;
  harness: Harness;
  dataNonce: number;
}) {
  const t = useT();
  const { show } = useToast();
  const [models, setModels] = useState<ConfigModelOption[] | null>(null);
  const [fetching, setFetching] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const [noteOk, setNoteOk] = useState(false);
  // 当前 model 键值（读现档，apply 即写盘）
  const [applied, setApplied] = useState<string | null>(null);

  const fetchModels = async (): Promise<void> => {
    setFetching(true);
    setNote(null);
    try {
      const r = await api.postConfigModels({ harness, file: 'user', projectId: null });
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

  /** 选中模型 → 读现档 → withEdit 写 model 键 → 整份写盘（走既有备份链）。 */
  const applyModel = async (file: ConfigFileId, modelId: string): Promise<void> => {
    try {
      const view = await api.getHarnessConfig(harness, file, null);
      const values = withEdit(view.values, file === 'global' ? 'gateway.defaultModel' : 'model', { value: modelId });
      await api.putConfigValues({ harness, file, projectId: null, values });
      setApplied(modelId);
      show('success', t('cfg.setup.modelApplied', { model: modelId }));
    } catch (e) {
      show('error', t('cfg.onboard.saveFailed', { error: errorText(e) }));
    }
  };

  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center gap-2">
        <button
          disabled={fetching}
          onClick={() => void fetchModels()}
          className="inline-flex items-center gap-1.5 rounded-md bg-neutral-800 px-2.5 py-1 text-xs font-medium text-neutral-200 transition-colors hover:bg-neutral-700 disabled:opacity-40"
        >
          <RefreshCw className={cn('size-3', fetching && 'animate-spin')} />
          {fetching ? t('cfg.modelsFetching') : t('cfg.modelsFetch')}
        </button>
        {note && (
          <span className={cn('min-w-0 truncate text-10', noteOk ? 'text-emerald-400' : 'text-red-400')}>
            {note}
          </span>
        )}
        {applied && <span className="text-10 text-neutral-500">{t('cfg.modelsCurrent')}：{applied}</span>}
      </div>
      {models && models.length > 0 && (
        <ul className="max-h-56 overflow-auto rounded-lg border border-edge/[0.06]">
          {models.map((model) => (
            <li
              key={model.id}
              className="flex items-center gap-2 border-b border-edge/[0.04] px-2 py-1 last:border-0"
            >
              <span className="break-all font-mono text-11 text-neutral-200">{model.id}</span>
              {model.name && <span className="text-11 text-neutral-500">{model.name}</span>}
              <button
                onClick={() => void applyModel('user', model.id)}
                className="ml-auto shrink-0 rounded-md bg-neutral-800 px-2 py-0.5 text-11 text-neutral-200 hover:bg-neutral-700"
              >
                {t('cfg.modelsApply')}
              </button>
            </li>
          ))}
        </ul>
      )}
      {models && models.length === 0 && <p className="text-11 text-neutral-500">{t('cfg.modelsEmpty')}</p>}
      <span className="hidden">{dataNonce}</span>
    </div>
  );
}

/**
 * 配置查看与编辑抽屉（右锚定，形态同 SkillDetailDrawer）：只有配置树与 raw 编辑。
 * 未保存草稿时关闭走二次确认（ConfirmDialog）。
 */
function ConfigEditorDrawer({
  harness,
  projectId,
  dirtyCount,
  onDirty,
  onClose,
}: {
  harness: Harness;
  projectId: number | null;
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
        <HarnessConfigPanel harness={harness} projectId={projectId} onDirtyCount={onDirty} />
      </div>
    </div>
  );
}
