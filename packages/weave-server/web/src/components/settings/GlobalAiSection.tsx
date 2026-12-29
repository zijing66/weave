import type { Dispatch, SetStateAction } from 'react';
import type { DaemonSettings } from '@/lib/api';
import { useT } from '@/i18n/I18nProvider';
import { Input } from '@/components/ui/input';
import { Combobox } from '@/components/ui/combobox';
import { Tooltip } from '@/components/ui/tooltip';
import { FieldHint } from '@/components/ui/field-hint';
import { SettingsSection, FieldLabel, SecretKeyInput } from '@/components/SettingsShared';
import { FeedbackIcon } from '@/components/FeedbackIcon';
import { errorText, type ActionFeedback } from '@/lib/action-feedback';
import { RefreshCw, Scale, Sparkles } from 'lucide-react';

export function GlobalAiSection({
  settings,
  setSettings,
  models,
  apiKeyInput,
  setApiKeyInput,
  decisionKeyInput,
  setDecisionKeyInput,
  fb,
  fetchModels,
  dirty,
}: {
  settings: DaemonSettings | null;
  setSettings: Dispatch<SetStateAction<DaemonSettings | null>>;
  models: string[];
  apiKeyInput: string;
  setApiKeyInput: (value: string) => void;
  decisionKeyInput: string;
  setDecisionKeyInput: (value: string) => void;
  fb: ActionFeedback;
  fetchModels: (opts?: { baseUrl?: string; apiKey?: string }) => Promise<void>;
  dirty: boolean;
}) {
  const t = useT();
  return (
    <SettingsSection id="ai" icon={Sparkles} title={t('settings.sectionAi')} dirty={dirty}>
      <div className="space-y-1.5">
        <label className="flex items-center gap-1.5 text-xs font-medium text-neutral-300">
          <Sparkles className="h-3.5 w-3.5 text-neutral-500" />
          {t('settings.ai')}
          <FieldHint>{t('settings.aiHint')}</FieldHint>
        </label>
        <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
          <div className="min-w-0 space-y-1">
            <FieldLabel>{t('settings.aiBaseUrl')}</FieldLabel>
            <Input
              value={settings?.ai?.baseUrl ?? ''}
              onChange={(e) =>
                setSettings((s) =>
                  s === null
                    ? s
                    : { ...s, ai: { ...(s.ai ?? { model: '' }), baseUrl: e.target.value } },
                )
              }
              placeholder={t('settings.aiBaseUrlPlaceholder')}
              className="w-full min-w-0 rounded-lg bg-neutral-800 border border-edge/[0.08] px-2.5 py-1.5 text-xs text-neutral-200 focus:outline-none focus:ring-1 focus:ring-blue-500"
            />
          </div>
          <div className="min-w-0 space-y-1">
            <FieldLabel>{t('settings.aiModel')}</FieldLabel>
            <div className="flex items-center gap-1">
              {models.length > 0 ? (
                <Combobox
                  className="min-w-0 flex-1 rounded-lg bg-neutral-800 px-2.5 py-1.5 text-xs"
                  value={settings?.ai?.model ?? ''}
                  placeholder={t('settings.aiModelPlaceholder')}
                  options={[
                    ...(settings?.ai?.model && !models.includes(settings.ai.model)
                      ? [{ value: settings.ai.model }]
                      : []),
                    ...models.map((model) => ({ value: model })),
                  ]}
                  onChange={(v) =>
                    setSettings((s) =>
                      s === null ? s : { ...s, ai: { ...(s.ai ?? { baseUrl: '' }), model: v } },
                    )
                  }
                />
              ) : (
                <Input
                  value={settings?.ai?.model ?? ''}
                  onChange={(e) =>
                    setSettings((s) =>
                      s === null
                        ? s
                        : { ...s, ai: { ...(s.ai ?? { baseUrl: '' }), model: e.target.value } },
                    )
                  }
                  placeholder={t('settings.aiModelPlaceholder')}
                  className="min-w-0 flex-1 rounded-lg bg-neutral-800 border border-edge/[0.08] px-2.5 py-1.5 text-xs text-neutral-200 focus:outline-none focus:ring-1 focus:ring-blue-500"
                />
              )}
              <Tooltip label={t('settings.aiModelFetchTip')}>
                <button
                  type="button"
                  onClick={() =>
                    void fb.run(
                      'ai-models',
                      () =>
                        fetchModels({
                          baseUrl: settings?.ai?.baseUrl ?? '',
                          ...(apiKeyInput !== '' ? { apiKey: apiKeyInput } : {}),
                        }),
                      { fail: (error) => errorText(error) },
                    )
                  }
                  disabled={fb.stateOf('ai-models') === 'loading'}
                  className="shrink-0 inline-flex items-center gap-1 rounded-lg bg-neutral-800 px-2 py-1.5 text-11 text-neutral-300 hover:bg-neutral-700 disabled:opacity-40"
                >
                  <FeedbackIcon
                    state={fb.stateOf('ai-models')}
                    className="h-3 w-3"
                    icon={<RefreshCw className="h-3 w-3" />}
                  />
                  {t('settings.aiModelFetch')}
                </button>
              </Tooltip>
            </div>
          </div>
        </div>
        <SecretKeyInput
          name="weaveAiApiKey"
          value={apiKeyInput}
          onChange={setApiKeyInput}
          keySet={settings?.ai?.apiKeySet}
          labels={{
            set: t('settings.aiApiKeySet'),
            unset: t('settings.aiApiKeyUnset'),
            show: t('settings.aiApiKeyShow'),
            hide: t('settings.aiApiKeyHide'),
          }}
        />
      </div>

      <div className="space-y-1.5">
        <label className="flex items-center gap-1.5 text-xs font-medium text-neutral-300">
          <Scale className="h-3.5 w-3.5 text-neutral-500" />
          {t('settings.decision')}
        </label>
        <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
          <div className="min-w-0 space-y-1">
            <FieldLabel>{t('settings.aiBaseUrl')}</FieldLabel>
            <Input
              value={settings?.decision?.baseUrl ?? ''}
              onChange={(e) =>
                setSettings((s) =>
                  s === null
                    ? s
                    : {
                        ...s,
                        decision: { ...(s.decision ?? { model: '' }), baseUrl: e.target.value },
                      },
                )
              }
              placeholder={t('settings.decisionBaseUrlPlaceholder')}
              className="w-full min-w-0 rounded-lg bg-neutral-800 border border-edge/[0.08] px-2.5 py-1.5 text-xs text-neutral-200 focus:outline-none focus:ring-1 focus:ring-blue-500"
            />
          </div>
          <div className="min-w-0 space-y-1">
            <FieldLabel>{t('settings.aiModel')}</FieldLabel>
            <Input
              value={settings?.decision?.model ?? ''}
              onChange={(e) =>
                setSettings((s) =>
                  s === null
                    ? s
                    : {
                        ...s,
                        decision: { ...(s.decision ?? { baseUrl: '' }), model: e.target.value },
                      },
                )
              }
              placeholder={t('settings.decisionModelPlaceholder')}
              className="w-full min-w-0 rounded-lg bg-neutral-800 border border-edge/[0.08] px-2.5 py-1.5 text-xs text-neutral-200 focus:outline-none focus:ring-1 focus:ring-blue-500"
            />
          </div>
        </div>
        <SecretKeyInput
          name="weaveDecisionApiKey"
          value={decisionKeyInput}
          onChange={setDecisionKeyInput}
          keySet={settings?.decision?.apiKeySet}
          labels={{
            set: t('settings.aiApiKeySet'),
            unset: t('settings.aiApiKeyUnset'),
            show: t('settings.aiApiKeyShow'),
            hide: t('settings.aiApiKeyHide'),
          }}
        />
      </div>
    </SettingsSection>
  );
}
