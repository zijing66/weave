import { useState } from 'react';
import { CircleCheck, Eye, EyeOff, KeyRound, Sparkles } from 'lucide-react';
import { api } from '@/lib/api';
import type { Harness } from '@weavecode/core/harness';
import { cn } from '@/lib/utils';
import { useT } from '@/i18n/I18nProvider';
import type { MessageKey } from '@/i18n/dict';
import { useToast } from '@/components/Toast';
import { errorText } from '@/lib/action-feedback';
import { Input } from '@/components/ui/input';
import { Tooltip } from '@/components/ui/tooltip';
import { applyGatewayConfig } from '@/lib/gateway-config';
import { harnessUiOf } from '@/lib/harness-meta';

const INPUT_CLS =
  'w-full rounded-md bg-neutral-900 border border-edge/[0.08] px-2 py-1 text-xs text-neutral-200 placeholder:text-neutral-600 focus:outline-none focus:border-mac-accent/50';

/**
 * 配置面 · 引导卡：harness 未安装或未认证时插在配置面板顶部（下方编辑区照常，
 * 不挡高级用户）。两模式——官方登录（终端跑 <bin> 按提示登录，不代跑 OAuth）
 * 与自定义网关（baseUrl/key/model 三输入，读-合并-写，同 OnboardingCard 链路）。
 */

type Mode = 'official' | 'gateway';

/** 各 harness 的登录命令名（引导句用；antigravity 的 bin 名是 agy）。 */
const BIN_OF: Record<Harness, string> = {
  claude: 'claude',
  codex: 'codex',
  antigravity: 'agy',
};

/** 各 harness 官方登录指引句的 i18n 键。 */
const OFFICIAL_HINT_KEY: Record<Harness, MessageKey> = {
  claude: 'cfg.onboard.officialHintClaude',
  codex: 'cfg.onboard.officialHintCodex',
  antigravity: 'cfg.onboard.officialHintAgy',
};

/** 未安装时官方 tab 顶部的安装指引（词来自 HARNESS_INSTALL 同源口径）。 */
const INSTALL_HINT_KEY: Record<Harness, MessageKey> = {
  claude: 'cfg.onboard.installHintClaude',
  codex: 'cfg.onboard.installHintCodex',
  antigravity: 'cfg.onboard.installHintAgy',
};

export function ConfigOnboarding({
  harness,
  installed,
  onReady,
}: {
  harness: Harness;
  installed: boolean;
  /** 检测到已就绪后上提（面板收起引导卡）。 */
  onReady: () => void;
}) {
  const t = useT();
  const { show } = useToast();
  const [mode, setMode] = useState<Mode>('official');
  const [checking, setChecking] = useState(false);
  const [ready, setReady] = useState(false);

  const [baseUrl, setBaseUrl] = useState('');
  const [authToken, setAuthToken] = useState('');
  const [model, setModel] = useState('');
  const [keyFocused, setKeyFocused] = useState(false);
  const [showKey, setShowKey] = useState(false);
  const [testState, setTestState] = useState<'idle' | 'testing' | 'ok' | 'fail'>('idle');
  const [testNote, setTestNote] = useState<string | null>(null);
  const [saveState, setSaveState] = useState<'idle' | 'saving' | 'ok' | 'fail'>('idle');

  const ui = harnessUiOf(harness);
  const bin = BIN_OF[harness];

  /** 检测登录态：重拉 install-status（服务端探针即读即判）。 */
  const checkAuth = async (): Promise<void> => {
    setChecking(true);
    try {
      const rows = await api.harnessInstallStatus();
      const row = rows.find((r) => r.harness === harness);
      const ok = !!row?.installed && row.auth?.state === 'ok';
      if (ok) {
        setReady(true);
        onReady();
      } else {
        show('info', t('cfg.onboard.notReadyYet'));
      }
    } finally {
      setChecking(false);
    }
  };

  /** 测一下：凭表单值调宿主模型接口，不落盘（agy 走 config 槽 models）。
   * agy 的网关凭据落 global 档（config.json gateway 键），连通测试也读它。 */
  const testGateway = async (): Promise<void> => {
    setTestState('testing');
    setTestNote(null);
    const file = harness === 'antigravity' ? ('global' as const) : ('user' as const);
    try {
      const r = await api.postConfigModels({
        harness,
        file,
        projectId: null,
        baseUrl: baseUrl || undefined,
        authToken: authToken || undefined,
        apiKey: harness === 'antigravity' ? authToken || undefined : undefined,
      });
      setTestState('ok');
      setTestNote(
        r.credential === 'none'
          ? t('cfg.onboard.testLocal', { n: r.models.length })
          : t('cfg.onboard.testOk', { n: r.models.length }),
      );
    } catch (e) {
      setTestState('fail');
      setTestNote(errorText(e));
    }
  };

  /** 保存：读现值 → applyGatewayConfig 合并 → 整份写盘（同 OnboardingCard 链路）。
   * agy 写 global 档（config.json gateway 键），settings.json 只补 modelProvider。 */
  const saveGateway = async (): Promise<void> => {
    setSaveState('saving');
    const file = harness === 'antigravity' ? ('global' as const) : ('user' as const);
    try {
      const view = await api.getHarnessConfig(harness, file, null);
      const values = applyGatewayConfig(harness, view.values, { baseUrl, authToken, model: model || undefined });
      await api.putConfigValues({ harness, file, projectId: null, values });
      if (harness === 'antigravity') {
        const userView = await api.getHarnessConfig(harness, 'user', null);
        if (userView.values['modelProvider'] !== 'gemini') {
          await api.putConfigValues({
            harness,
            file: 'user',
            projectId: null,
            values: { ...userView.values, modelProvider: 'gemini' },
          });
        }
      }
      setSaveState('ok');
      show('success', t('cfg.onboard.saveOk'));
      // 写盘即网关就位 → 重拉一拍，就绪则收起引导卡
      const rows = await api.harnessInstallStatus().catch(() => []);
      const row = rows.find((r) => r.harness === harness);
      if (row?.installed && row.auth?.state === 'ok') {
        setReady(true);
        onReady();
      }
    } catch (e) {
      setSaveState('fail');
      show('error', t('cfg.onboard.saveFailed', { error: errorText(e) }));
    }
  };

  const title = !installed
    ? t('cfg.onboard.titleNotInstalled', { label: ui.label })
    : t('cfg.onboard.titleNotAuthed', { label: ui.label });

  return (
    <section className="rounded-xl border border-mac-accent/20 bg-neutral-900/40 p-3 space-y-2">
      <div className="flex items-center gap-2">
        <Sparkles className="size-4 shrink-0 text-mac-accent" />
        <span className="text-xs font-semibold text-neutral-200">{title}</span>
        {ready && (
          <span className="inline-flex items-center gap-1 text-11 text-emerald-400">
            <CircleCheck className="size-3.5" />
            {t('cfg.onboard.ready')}
          </span>
        )}
      </div>

      <div className="flex items-center gap-1 rounded-lg border border-edge/[0.06] bg-neutral-900/60 p-0.5 w-fit">
        {(
          [
            ['official', 'cfg.onboard.modeOfficial'],
            ['gateway', 'cfg.onboard.modeGateway'],
          ] as const
        ).map(([key, label]) => (
          <button
            key={key}
            type="button"
            onClick={() => setMode(key)}
            className={cn(
              'rounded-md px-2.5 py-1 text-xs font-medium transition-colors duration-150',
              mode === key
                ? 'bg-neutral-800 text-neutral-100 shadow-mac-sm'
                : 'text-neutral-500 hover:text-neutral-300',
            )}
          >
            {t(label)}
          </button>
        ))}
      </div>

      {mode === 'official' ? (
        <div className="space-y-2">
          {!installed && (
            <p className="text-11 leading-relaxed text-neutral-500">{t(INSTALL_HINT_KEY[harness])}</p>
          )}
          <p className="text-11 leading-relaxed text-neutral-400">{t(OFFICIAL_HINT_KEY[harness], { bin })}</p>
          <button
            type="button"
            disabled={checking}
            onClick={() => void checkAuth()}
            className="inline-flex items-center gap-1.5 rounded-md border border-edge/[0.12] bg-neutral-800 px-2.5 py-1 text-xs font-medium text-neutral-200 transition-colors hover:bg-neutral-700 disabled:opacity-40"
          >
            <KeyRound className={cn('size-3.5', checking && 'animate-pulse')} />
            {t('cfg.onboard.checkAuth')}
          </button>
        </div>
      ) : (
        <div className="space-y-2">
          <div className="grid gap-1.5 sm:grid-cols-3">
            <label className="space-y-1">
              <span className="text-11 text-neutral-500">{t('cfg.onboard.fieldBaseUrl')}</span>
              <Input
                value={baseUrl}
                onChange={(e) => setBaseUrl(e.target.value.trim())}
                placeholder={t('cfg.onboard.fieldBaseUrlPlaceholder')}
                spellCheck={false}
                className={INPUT_CLS}
              />
            </label>
            <label className="space-y-1">
              <span className="text-11 text-neutral-500">{t('cfg.onboard.fieldToken')}</span>
              <div className="flex items-center gap-1.5">
                <Input
                  type="text"
                  value={authToken}
                  readOnly={!keyFocused}
                  onFocus={() => setKeyFocused(true)}
                  onBlur={() => setKeyFocused(false)}
                  onChange={(e) => setAuthToken(e.target.value.trim())}
                  name="weaveConfigOnboardKey"
                  autoComplete="one-time-code"
                  spellCheck={false}
                  autoCorrect="off"
                  autoCapitalize="off"
                  data-1p-ignore
                  data-lpignore="true"
                  data-bwignore
                  placeholder={t('cfg.onboard.fieldTokenPlaceholder')}
                  className={cn(INPUT_CLS, !showKey && 'masked-input')}
                />
                <Tooltip label={showKey ? t('cfg.onboard.tokenHide') : t('cfg.onboard.tokenShow')}>
                  <button
                    type="button"
                    onClick={() => setShowKey((v) => !v)}
                    className="shrink-0 rounded-md bg-neutral-800 px-2 py-1 text-neutral-300 hover:bg-neutral-700"
                  >
                    {showKey ? <EyeOff className="h-3.5 w-3.5" /> : <Eye className="h-3.5 w-3.5" />}
                  </button>
                </Tooltip>
              </div>
            </label>
            <label className="space-y-1">
              <span className="text-11 text-neutral-500">{t('cfg.onboard.fieldModel')}</span>
              <Input
                value={model}
                onChange={(e) => setModel(e.target.value.trim())}
                placeholder={t('cfg.onboard.fieldModelPlaceholder')}
                spellCheck={false}
                className={INPUT_CLS}
              />
            </label>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              disabled={testState === 'testing'}
              onClick={() => void testGateway()}
              className="rounded-md border border-edge/[0.12] bg-neutral-800 px-2.5 py-1 text-xs font-medium text-neutral-200 transition-colors hover:bg-neutral-700 disabled:opacity-40"
            >
              {t('cfg.onboard.test')}
            </button>
            <button
              type="button"
              disabled={saveState === 'saving' || (!baseUrl && !authToken && !model)}
              onClick={() => void saveGateway()}
              className="rounded-md bg-mac-accent px-2.5 py-1 text-xs font-medium text-white transition-opacity hover:opacity-90 disabled:opacity-40"
            >
              {t('cfg.onboard.save')}
            </button>
            {testNote && (
              <span
                className={`min-w-0 truncate text-10 ${testState === 'ok' ? 'text-emerald-400' : 'text-red-400'}`}
              >
                {testNote}
              </span>
            )}
          </div>
          <p className="text-10 text-neutral-600">{t('cfg.onboard.gatewayFootnote')}</p>
        </div>
      )}
    </section>
  );
}
