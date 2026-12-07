import { useCallback, useEffect, useState } from 'react';
import { CircleCheck, CircleDashed, CircleAlert, RefreshCw, SlidersHorizontal } from 'lucide-react';
import { api, type SetupStep, type SetupStepsResponse } from '@/lib/api';
import type { Harness } from '@weavecode/core/harness';
import { cn } from '@/lib/utils';
import { useT } from '@/i18n/I18nProvider';
import type { MessageKey } from '@/i18n/dict';
import { useToast } from '@/components/Toast';
import { errorText } from '@/lib/action-feedback';
import { Input } from '@/components/ui/input';
import { Tooltip } from '@/components/ui/tooltip';
import { ConfirmDialog } from '@/components/ConfirmDialog';
import { HarnessConfigPanel } from './HarnessConfigPanel';

/**
 * 配置页 · 初始化步骤条（server 按能力面派生步骤，web 是一份通用步骤条——
 * 不写 harness 名）。横向步骤 chips 可点击，下方渲染选中步骤的功能操作区；
 * 首次载入默认落在「当前已完成的最后一步」。每步操作区内有重检测；
 * 动作型步骤（网关/模型）可重复执行。「查看配置与编辑」在右锚定抽屉。
 */

const STEP_LABEL: Record<SetupStep['id'], MessageKey> = {
  install: 'cfg.setup.stepInstall',
  auth: 'cfg.setup.stepAuth',
  gateway: 'cfg.setup.stepGateway',
  models: 'cfg.setup.stepModels',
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
  const { show } = useToast();
  const [steps, setSteps] = useState<SetupStep[] | null>(null);
  const [busy, setBusy] = useState<Record<string, boolean>>({});
  const [selected, setSelected] = useState<SetupStep['id'] | null>(null);
  // 网关表单（数据随步骤行下发，web 不猜落点与词表）
  const [gw, setGw] = useState({ baseUrl: '', authToken: '', model: '', wireFormat: '' });
  const [gwSaving, setGwSaving] = useState(false);
  // 模型连通测试结果（只挂在该步的操作区）
  const [testNote, setTestNote] = useState<string | null>(null);
  const [testState, setTestState] = useState<'idle' | 'testing' | 'ok' | 'fail'>('idle');
  const [editorOpen, setEditorOpen] = useState(false);
  // 抽屉的未保存草稿计数（HarnessConfigPanel 上提；null = 无未保存改动）
  const [dirtyCount, setDirtyCount] = useState<number | null>(null);
  const [closeConfirm, setCloseConfirm] = useState(false);

  const load = useCallback(async (): Promise<void> => {
    try {
      const r: SetupStepsResponse = await api.getSetupSteps(harness);
      setSteps(r.steps);
      const gwStep = r.steps.find((s) => s.id === 'gateway');
      if (gwStep?.defaultWireFormat) setGw((g) => ({ ...g, wireFormat: gwStep.defaultWireFormat! }));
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

  const saveGateway = async (): Promise<void> => {
    setGwSaving(true);
    try {
      await api.postConfigGateway({
        harness,
        baseUrl: gw.baseUrl,
        authToken: gw.authToken,
        ...(gw.model ? { model: gw.model } : {}),
        wireFormat: gw.wireFormat,
      });
      show('success', t('cfg.onboard.saveOk'));
      await load();
    } catch (e) {
      show('error', t('cfg.onboard.saveFailed', { error: errorText(e) }));
    } finally {
      setGwSaving(false);
    }
  };

  const testModels = async (): Promise<void> => {
    setTestState('testing');
    setTestNote(null);
    const gwStep = steps?.find((s) => s.id === 'gateway');
    try {
      const r = await api.postConfigModels({
        harness,
        file: gwStep?.file ?? 'user',
        projectId: null,
        ...(gw.baseUrl ? { baseUrl: gw.baseUrl } : {}),
        ...(gw.authToken ? { authToken: gw.authToken, apiKey: gw.authToken } : {}),
      });
      setTestState('ok');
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

  const requestClose = (): void => {
    if (dirtyCount !== null && dirtyCount > 0) setCloseConfirm(true);
    else setEditorOpen(false);
  };

  const gwStep = steps?.find((s) => s.id === 'gateway');
  const bin = BIN_OF[harness] ?? harness;
  const current = steps?.find((s) => s.id === selected) ?? null;

  return (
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

      {/* 横向步骤条：chips 可点击，连接线隔开 */}
      <div className="flex items-center gap-1 overflow-x-auto pt-2">
        {(steps ?? []).map((step, i) => {
          const Icon = stateIcon(step.state, busy[step.id] === true);
          const active = selected === step.id;
          return (
            <li key={step.id} className="flex min-w-0 items-center gap-1">
              {i > 0 && <span className="h-px w-4 shrink-0 bg-edge/[0.14]" aria-hidden />}
              <button
                onClick={() => setSelected(step.id)}
                className={cn(
                  'flex shrink-0 items-center gap-1.5 rounded-lg px-2 py-1 text-xs transition-colors',
                  active
                    ? 'bg-neutral-800 text-neutral-100 shadow-mac-sm'
                    : 'text-neutral-500 hover:bg-neutral-900/60 hover:text-neutral-300',
                )}
              >
                <Icon className={cn('size-3.5 shrink-0', stateColor(step.state, busy[step.id] === true))} />
                <span className="font-medium">{t(STEP_LABEL[step.id])}</span>
                <span
                  className={cn(
                    'text-10',
                    step.state === 'ok' ? 'text-emerald-400/80' : active ? 'text-neutral-400' : 'text-neutral-600',
                  )}
                >
                  {t(
                    step.state === 'ok'
                      ? 'cfg.setup.stateOk'
                      : step.state === 'pending'
                        ? 'cfg.setup.statePending'
                        : step.state === 'fail'
                          ? 'cfg.setup.stateFail'
                          : 'cfg.setup.stateUnsupported',
                  )}
                </span>
              </button>
            </li>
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
            gw={gw}
            setGw={setGw}
            gwStep={gwStep ?? null}
            gwSaving={gwSaving}
            onSaveGateway={() => void saveGateway()}
            testState={testState}
            testNote={testNote}
            onTestModels={() => void testModels()}
            onRecheck={() => void recheck(current.id)}
          />
        </div>
      )}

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
    </section>
  );
}

/** 单步操作区（按 step.id 分流；步骤有无与动作全由面决定，web 只渲染）。 */
function StepActions({
  step,
  busy,
  bin,
  gw,
  setGw,
  gwStep,
  gwSaving,
  onSaveGateway,
  testState,
  testNote,
  onTestModels,
  onRecheck,
}: {
  step: SetupStep;
  busy: boolean;
  bin: string;
  gw: { baseUrl: string; authToken: string; model: string; wireFormat: string };
  setGw: (fn: (g: { baseUrl: string; authToken: string; model: string; wireFormat: string }) => { baseUrl: string; authToken: string; model: string; wireFormat: string }) => void;
  gwStep: SetupStep | null;
  gwSaving: boolean;
  onSaveGateway: () => void;
  testState: 'idle' | 'testing' | 'ok' | 'fail';
  testNote: string | null;
  onTestModels: () => void;
  onRecheck: () => void;
}) {
  const t = useT();
  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
        <span className="text-xs font-medium text-neutral-200">{t(STEP_LABEL[step.id])}</span>
        <span className={cn('text-10', step.state === 'ok' ? 'text-emerald-400/80' : 'text-neutral-500')}>
          {t(
            step.state === 'ok'
              ? 'cfg.setup.stateOk'
              : step.state === 'pending'
                ? 'cfg.setup.statePending'
                : step.state === 'fail'
                  ? 'cfg.setup.stateFail'
                  : 'cfg.setup.stateUnsupported',
          )}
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

      {/* 网关步：表单 + 线格式选择（词表随行下发）+ 保存/重放 */}
      {step.id === 'gateway' && (
        <div className="space-y-1.5">
          <div className="grid gap-1.5 sm:grid-cols-3">
            <Input
              value={gw.baseUrl}
              onChange={(e) => setGw((g) => ({ ...g, baseUrl: e.target.value.trim() }))}
              placeholder={t('cfg.onboard.fieldBaseUrl')}
              spellCheck={false}
            />
            <Input
              value={gw.authToken}
              onChange={(e) => setGw((g) => ({ ...g, authToken: e.target.value.trim() }))}
              placeholder={t('cfg.onboard.fieldToken')}
              type="password"
              spellCheck={false}
            />
            <Input
              value={gw.model}
              onChange={(e) => setGw((g) => ({ ...g, model: e.target.value.trim() }))}
              placeholder={t('cfg.onboard.fieldModel')}
              spellCheck={false}
            />
          </div>
          {(gwStep?.wireFormats?.length ?? 0) > 1 && (
            <div className="flex items-center gap-1.5">
              <span className="text-10 text-neutral-600">{t('cfg.setup.wireFormat')}</span>
              {gwStep?.wireFormats?.map((wf) => (
                <button
                  key={wf.id}
                  onClick={() => setGw((g) => ({ ...g, wireFormat: wf.id }))}
                  className={cn(
                    'rounded-md px-2 py-0.5 text-10',
                    gw.wireFormat === wf.id
                      ? 'bg-neutral-800 text-neutral-100'
                      : 'text-neutral-500 hover:text-neutral-300',
                  )}
                >
                  {wf.label}
                </button>
              ))}
            </div>
          )}
          <button
            disabled={gwSaving || (!gw.baseUrl && !gw.authToken && !gw.model)}
            onClick={onSaveGateway}
            className="rounded-md bg-mac-accent px-2.5 py-1 text-xs font-medium text-white transition-opacity hover:opacity-90 disabled:opacity-40"
          >
            {step.state === 'ok' ? t('cfg.setup.reapply') : t('cfg.onboard.save')}
          </button>
        </div>
      )}

      {/* 模型步：真连通测试（结果挂本操作区） */}
      {step.id === 'models' && (
        <div className="flex flex-wrap items-center gap-2">
          <button
            disabled={testState === 'testing'}
            onClick={onTestModels}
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
      )}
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
