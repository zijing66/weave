import { useEffect, useState } from 'react';
import { CircleCheck, CircleDashed, FolderOpen, Sparkles, X } from 'lucide-react';
import { api, type ProjectRow } from '@/lib/api';
import { useT } from '@/i18n/I18nProvider';
import { useToast } from '@/components/Toast';
import { errorText } from '@/lib/action-feedback';
import { applyGatewayConfig } from '@/lib/gateway-config';
import { Input } from '@/components/ui/input';
import { Tooltip } from '@/components/ui/tooltip';
import { DirectoryPickerModal } from '@/components/DirectoryPickerModal';
import { HARNESS_UI, HARNESS_ORDER } from '@/lib/harness-meta';
import type { MessageKey } from '@/i18n/dict';
import type { Params } from '@/i18n/t';
import type { Harness } from '@weavecode/core/harness';

/**
 * 首启引导卡（空项目列表时的三步引导）：接项目（注册 + web 终端自动跑
 * `weave init`，安装确认/初始化确认在终端里由用户作答）→ 初始化状态 →
 * 模型网关配置（不连 Anthropic 官方）。空列表不再只有一句「尚未注册任何项目」。
 */

const ONBOARDING_PROJECT_KEY = 'weave:onboarding-project';
const ONBOARDING_DISMISSED_KEY = 'weave:onboarding-dismissed';

export function onboardingStarted(): boolean {
  try {
    return localStorage.getItem(ONBOARDING_PROJECT_KEY) !== null;
  } catch {
    return false;
  }
}

export function onboardingDismissed(): boolean {
  try {
    return localStorage.getItem(ONBOARDING_DISMISSED_KEY) === '1';
  } catch {
    return false;
  }
}

interface InstallStatusRow {
  harness: string;
  installed: boolean;
  version: string | null;
  auth: { state: 'ok' | 'none' | 'unknown'; detail?: string; reason?: string } | null;
}

/** 步骤二的 harness 认证态文案：网关细分态给专属词；auth null = 该 harness 无认证闸不显示。 */
function authText(status: InstallStatusRow | undefined, t: (k: MessageKey, v?: Params) => string): string | null {
  const auth = status?.auth;
  if (!auth) return null;
  if (auth.state === 'ok')
    return auth.detail === 'gateway' ? t('onboard.harnessAuthGateway') : t('onboard.harnessAuthOk');
  if (auth.state === 'unknown') return t('onboard.harnessAuthUnknown');
  return t('onboard.harnessAuthNone', { bin: status?.harness === 'antigravity' ? 'agy' : status?.harness });
}

export function OnboardingCard({
  projects,
  onInitProject,
  onDismissed,
}: {
  /** 当前项目列表（活跃普通项目；卡显隐与步骤二状态都由它推导）。 */
  projects: ProjectRow[];
  /** 步骤一注册成功后交给 App 弹 harness 勾选并静默跑 `weave init`。 */
  onInitProject: (row: ProjectRow) => void;
  onDismissed: () => void;
}) {
  const t = useT();
  const { show } = useToast();
  const [pickerOpen, setPickerOpen] = useState(false);
  const [registering, setRegistering] = useState(false);
  /** 引导跟随的项目（注册成功即定，id 幂等——重复注册同一目录还是它）。 */
  const [projectId, setProjectId] = useState<number | null>(() => {
    try {
      const v = Number(localStorage.getItem(ONBOARDING_PROJECT_KEY));
      return Number.isInteger(v) && v > 0 ? v : null;
    } catch {
      return null;
    }
  });
  const [installStatus, setInstallStatus] = useState<InstallStatusRow[] | null>(null);
  const [gateway, setGateway] = useState({ baseUrl: '', authToken: '', model: '' });
  const [testState, setTestState] = useState<'idle' | 'testing' | 'ok' | 'fail'>('idle');
  const [testNote, setTestNote] = useState<string | null>(null);
  const [saveState, setSaveState] = useState<'idle' | 'saving' | 'ok' | 'fail'>('idle');

  const project = projects.find((p) => p.id === projectId) ?? null;
  const harnesses = project?.harnesses ?? [];
  const allReady = harnesses.length > 0 && harnesses.every((h) => h.canStartSession);
  /** 步骤三的网关写进哪个 harness：项目接的第一个 harness；没接项目先按 claude。 */
  const gatewayHarness = (harnesses[0]?.id ?? 'claude') as 'claude' | 'antigravity';

  useEffect(() => {
    api
      .harnessInstallStatus()
      .then(setInstallStatus)
      .catch(() => {});
  }, []);

  /** 步骤一：选目录 → 注册 → 交给 App 勾 harness 并静默跑 `weave init`。 */
  const registerAndOpen = async (paths: string[]): Promise<void> => {
    setPickerOpen(false);
    const dir = paths[0];
    if (!dir || registering) return;
    setRegistering(true);
    try {
      const { project: row } = await api.registerProject(dir);
      try {
        localStorage.setItem(ONBOARDING_PROJECT_KEY, String(row.id));
      } catch {
        // 存不进去就只活这一局
      }
      setProjectId(row.id);
      onInitProject(row);
    } catch (e) {
      show('error', t('onboard.registerFailed', { error: errorText(e) }));
    } finally {
      setRegistering(false);
    }
  };

  /** 步骤三·测一下：凭当前表单值直接调宿主模型接口（不落盘）。antigravity 走
   * genai generateContent 真连通（config 槽 models），凭表单值优先。 */
  const testGateway = async (): Promise<void> => {
    setTestState('testing');
    setTestNote(null);
    // agy 的网关凭据落 global 档（config.json gateway 键）；连通测试也读它
    const file = gatewayHarness === 'antigravity' ? ('global' as const) : ('user' as const);
    try {
      const r = await api.postConfigModels({
        harness: gatewayHarness,
        file,
        projectId: null,
        baseUrl: gateway.baseUrl || undefined,
        authToken: gateway.authToken || undefined,
        apiKey: gateway.authToken || undefined,
      });
      setTestState('ok');
      setTestNote(
        r.credential === 'none'
          ? t('onboard.testLocal', { n: r.models.length })
          : t('onboard.testOk', { n: r.models.length }),
      );
    } catch (e) {
      setTestState('fail');
      setTestNote(errorText(e));
    }
  };

  /** 步骤三·保存：读现值 → applyGatewayConfig 合并 → 整份写盘（走既有备份+基线链路）。
   * agy 写 global 档（config.json gateway 键），settings.json 只补 modelProvider。 */
  const saveGateway = async (): Promise<void> => {
    setSaveState('saving');
    const file = gatewayHarness === 'antigravity' ? ('global' as const) : ('user' as const);
    try {
      const view = await api.getHarnessConfig(gatewayHarness, file, null);
      const values = applyGatewayConfig(gatewayHarness, view.values, gateway);
      await api.putConfigValues({
        harness: gatewayHarness,
        file,
        projectId: null,
        values,
      });
      if (gatewayHarness === 'antigravity') {
        // settings.json 只补 modelProvider=gemini（spawn 注入硬闸的前提）
        const userView = await api.getHarnessConfig(gatewayHarness, 'user', null);
        if (userView.values['modelProvider'] !== 'gemini') {
          await api.putConfigValues({
            harness: gatewayHarness,
            file: 'user',
            projectId: null,
            values: { ...userView.values, modelProvider: 'gemini' },
          });
        }
      }
      setSaveState('ok');
      show('success', t(gatewayHarness === 'antigravity' ? 'onboard.saveOkAgy' : 'onboard.saveOk'));
    } catch (e) {
      setSaveState('fail');
      show('error', t('onboard.saveFailed', { error: errorText(e) }));
    }
  };

  const dismiss = (): void => {
    try {
      localStorage.setItem(ONBOARDING_DISMISSED_KEY, '1');
    } catch {
      // 存不进去也照关（本局不再现）
    }
    onDismissed();
  };

  const stepIcon = (done: boolean): typeof CircleCheck =>
    done ? CircleCheck : CircleDashed;

  return (
    <div className="relative rounded-lg border border-edge/[0.1] bg-neutral-900/60 p-4 shadow-mac">
      <div className="flex items-center gap-2 pb-1">
        <Sparkles className="size-4 shrink-0 text-mac-accent" />
        <h3 className="text-sm font-semibold">{t('onboard.title')}</h3>
        <p className="min-w-0 flex-1 truncate text-11 text-neutral-500">{t('onboard.subtitle')}</p>
        <Tooltip label={t('onboard.dismiss')} side="top">
          <button
            type="button"
            aria-label={t('onboard.dismiss')}
            onClick={dismiss}
            className="rounded-md p-1 text-neutral-500 transition-colors hover:bg-edge/[0.06] hover:text-neutral-200"
          >
            <X className="size-3.5" />
          </button>
        </Tooltip>
      </div>

      <ol className="space-y-3 pt-2">
        {/* 步骤一 · 接项目 */}
        <li className="flex items-start gap-2.5">
          {(() => {
            const Icon = stepIcon(!!project);
            return <Icon className="mt-0.5 size-4 shrink-0 text-mac-accent" />;
          })()}
          <div className="min-w-0 flex-1">
            <p className="text-xs font-medium">{t('onboard.step1Title')}</p>
            <p className="pt-0.5 text-11 leading-relaxed text-neutral-500">{t('onboard.step1Desc')}</p>
            <div className="flex flex-wrap items-center gap-2 pt-1.5">
              <button
                type="button"
                disabled={registering}
                onClick={() => setPickerOpen(true)}
                className="inline-flex items-center gap-1.5 rounded-md border border-edge/[0.12] bg-neutral-800 px-2.5 py-1 text-xs font-medium text-neutral-200 transition-colors hover:bg-neutral-700 disabled:opacity-40"
              >
                <FolderOpen className="size-3.5" />
                {project ? t('onboard.step1Picked', { name: project.name }) : t('onboard.step1Pick')}
              </button>
              {project && <span className="truncate text-10 text-neutral-600">{project.path}</span>}
            </div>
          </div>
        </li>

        {/* 步骤二 · 初始化（harness 选择/安装确认在终端里作答） */}
        <li className="flex items-start gap-2.5">
          {(() => {
            const Icon = stepIcon(allReady);
            return <Icon className="mt-0.5 size-4 shrink-0 text-mac-accent" />;
          })()}
          <div className="min-w-0 flex-1">
            <p className="text-xs font-medium">{t('onboard.step2Title')}</p>
            <p className="pt-0.5 text-11 leading-relaxed text-neutral-500">{t('onboard.step2Desc')}</p>
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1 pt-1.5">
              {HARNESS_ORDER.map((h) => {
                const ui = HARNESS_UI[h];
                const machine = installStatus?.find((s) => s.harness === h);
                const integrated = harnesses.find((x) => x.id === (h as Harness));
                const auth = authText(machine, t);
                return (
                  <span key={h} className="inline-flex items-center gap-1 text-11">
                    <ui.icon className={`size-3 ${machine?.installed || integrated ? ui.iconIdle : 'text-neutral-600'}`} />
                    <span className={integrated ? 'text-neutral-200' : 'text-neutral-500'}>
                      {ui.label}
                    </span>
                    <span className="text-10 text-neutral-600">
                      {integrated
                        ? integrated.canStartSession
                          ? t('onboard.harnessReady')
                          : t('onboard.harnessVersionLow')
                        : machine?.installed
                          ? t('onboard.harnessInstalled')
                          : t('onboard.harnessMissing')}
                    </span>
                    {auth && <span className="text-10 text-neutral-600">· {auth}</span>}
                  </span>
                );
              })}
            </div>
          </div>
        </li>

        {/* 步骤三 · 模型网关（不连 Anthropic 官方） */}
        <li className="flex items-start gap-2.5">
          {(() => {
            const Icon = stepIcon(saveState === 'ok');
            return <Icon className="mt-0.5 size-4 shrink-0 text-mac-accent" />;
          })()}
          <div className="min-w-0 flex-1">
            <p className="text-xs font-medium">{t('onboard.step3Title')}</p>
            <p className="pt-0.5 text-11 leading-relaxed text-neutral-500">
              {gatewayHarness === 'antigravity' ? t('onboard.step3DescAgy') : t('onboard.step3Desc')}
            </p>
            <div className="grid gap-1.5 pt-1.5 sm:grid-cols-3">
              <Input
                value={gateway.baseUrl}
                onChange={(e) => setGateway((g) => ({ ...g, baseUrl: e.target.value.trim() }))}
                placeholder={t('onboard.fieldBaseUrl')}
                spellCheck={false}
              />
              <Input
                value={gateway.authToken}
                onChange={(e) => setGateway((g) => ({ ...g, authToken: e.target.value.trim() }))}
                placeholder={t('onboard.fieldToken')}
                type="password"
                spellCheck={false}
              />
              <Input
                value={gateway.model}
                onChange={(e) => setGateway((g) => ({ ...g, model: e.target.value.trim() }))}
                placeholder={t('onboard.fieldModel')}
                spellCheck={false}
              />
            </div>
            <div className="flex flex-wrap items-center gap-2 pt-1.5">
              <button
                type="button"
                disabled={testState === 'testing'}
                onClick={() => void testGateway()}
                className="rounded-md border border-edge/[0.12] bg-neutral-800 px-2.5 py-1 text-xs font-medium text-neutral-200 transition-colors hover:bg-neutral-700 disabled:opacity-40"
              >
                {t('onboard.test')}
              </button>
              <button
                type="button"
                disabled={saveState === 'saving' || (!gateway.baseUrl && !gateway.authToken && !gateway.model)}
                onClick={() => void saveGateway()}
                className="rounded-md bg-mac-accent px-2.5 py-1 text-xs font-medium text-white transition-opacity hover:opacity-90 disabled:opacity-40"
              >
                {t('onboard.save')}
              </button>
              {testNote && (
                <span
                  className={`min-w-0 truncate text-10 ${testState === 'ok' ? 'text-emerald-400' : 'text-red-400'}`}
                >
                  {testNote}
                </span>
              )}
            </div>
            <p className="pt-1 text-10 text-neutral-600">{t('onboard.step3Footnote')}</p>
          </div>
        </li>
      </ol>

      {pickerOpen && (
        <DirectoryPickerModal
          open
          existingPaths={projects.map((p) => p.path)}
          onClose={() => setPickerOpen(false)}
          onConfirm={(paths) => void registerAndOpen(paths)}
        />
      )}
    </div>
  );
}
