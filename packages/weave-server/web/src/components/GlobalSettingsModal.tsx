import { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  api,
  type DaemonSettings,
  type PetRow,
  type ProcessInjectRule,
} from '@/lib/api';
import { Input } from '@/components/ui/input';
import { useI18n } from '@/i18n/I18nProvider';
import type { MessageKey } from '@/i18n/dict';
import {
  Archive,
  Bell,
  Cat,
  Clock,
  FileCode,
  Globe,
  Monitor,
  Power,
  RefreshCw,
  Scale,
  SlidersHorizontal,
  Sparkles,
  X,
  type LucideIcon,
} from 'lucide-react';
import { fetchAiModels } from '@/lib/ai';
import { errorText, useActionFeedback } from '@/lib/action-feedback';
import { cn } from '@/lib/utils';
import { useBackPop } from '@/lib/back-pop';
import { FeedbackIcon } from '@/components/FeedbackIcon';
import { Switch } from '@/components/ui/switch';
import { FieldHint } from '@/components/ui/field-hint';
import { NumberStepper } from '@/components/ui/number-stepper';
import { Combobox } from '@/components/ui/combobox';
import { Tooltip } from '@/components/ui/tooltip';
import { registerInvalidator } from '@/lib/sse';
import { ProcessInjectSection } from '@/components/ProcessInjectModal';
import { FederationSection } from '@/components/FederationSection';
import { HtmlExportSection } from '@/components/HtmlExportSection';
import { SettingsSection, FieldLabel, SecretKeyInput } from '@/components/SettingsShared';

const SECTIONS: Array<{ id: string; key: MessageKey; icon: LucideIcon }> = [
  { id: 'processInject', key: 'processInject.title', icon: SlidersHorizontal },
  { id: 'preview', key: 'settings.sectionPreview', icon: Monitor },
  { id: 'sessions', key: 'settings.sectionSessions', icon: Clock },
  { id: 'pet', key: 'settings.sectionPet', icon: Cat },
  { id: 'federation', key: 'settings.sectionFederation', icon: Globe },
  { id: 'ai', key: 'settings.sectionAi', icon: Sparkles },
  { id: 'export', key: 'settings.sectionExport', icon: FileCode },
];

const DEFAULT_SESSION_IDLE_DAYS = 90;
const DEFAULT_SESSION_ARCHIVE_DAYS = 5;

interface GlobalSettingsModalProps {
  open: boolean;
  onClose: () => void;
  initialSection?: string;
}

/** 全局功能设置（全局管理卡片配置入口）：功能类设置段 + 统一草稿保存。 */
export function GlobalSettingsModal({ open, onClose, initialSection }: GlobalSettingsModalProps) {
  const { t, setLocale } = useI18n();
  const [settings, setSettings] = useState<DaemonSettings | null>(null);
  const [baseline, setBaseline] = useState<DaemonSettings | null>(null);
  const [apiKeyInput, setApiKeyInput] = useState('');
  const [decisionKeyInput, setDecisionKeyInput] = useState('');
  const [baselineAiKey, setBaselineAiKey] = useState('');
  const [baselineDecisionKey, setBaselineDecisionKey] = useState('');
  const [processInjectBuiltins, setProcessInjectBuiltins] = useState<ProcessInjectRule[]>([]);
  const [models, setModels] = useState<string[]>([]);
  const [pets, setPets] = useState<PetRow[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const fb = useActionFeedback();
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const [activeSection, setActiveSection] = useState(SECTIONS[0]!.id);

  const onContentScroll = useCallback(() => {
    const root = scrollRef.current;
    if (!root) return;
    const rootTop = root.getBoundingClientRect().top;
    let current = SECTIONS[0]!.id;
    for (const s of SECTIONS) {
      const el = root.querySelector<HTMLElement>(`[data-settings-section="${s.id}"]`);
      if (el && el.getBoundingClientRect().top - rootTop <= 24) current = s.id;
    }
    if (root.scrollTop + root.clientHeight >= root.scrollHeight - 4) {
      current = SECTIONS[SECTIONS.length - 1]?.id ?? current;
    }
    setActiveSection(current);
  }, []);

  const jumpToSection = useCallback((id: string) => {
    scrollRef.current
      ?.querySelector<HTMLElement>(`[data-settings-section="${id}"]`)
      ?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }, []);

  const loadSettings = useCallback(() => {
    setError(null);
    api
      .getDaemonSettings()
      .then((r) => {
        const s = r.settings;
        setSettings(s);
        setBaseline(JSON.parse(JSON.stringify(s)) as DaemonSettings);
        setApiKeyInput(s.ai?.apiKey ?? '');
        setDecisionKeyInput(s.decision?.apiKey ?? '');
        setBaselineAiKey(s.ai?.apiKey ?? '');
        setBaselineDecisionKey(s.decision?.apiKey ?? '');
        setProcessInjectBuiltins(r.processInjectBuiltins ?? []);
      })
      .catch((e) => setError(String(e)));
  }, []);

  useEffect(() => {
    if (!open) return;
    loadSettings();
    api
      .listPets()
      .then(setPets)
      .catch(() => setPets([]));
  }, [open, loadSettings]);

  useEffect(() => {
    if (!open) return;
    return registerInvalidator('settings', loadSettings);
  }, [open, loadSettings]);

  useEffect(() => {
    if (!open) return;
    const target = initialSection ?? SECTIONS[0]!.id;
    setActiveSection(target);
    const timer = window.setTimeout(() => jumpToSection(target), 0);
    return () => window.clearTimeout(timer);
  }, [open, initialSection, jumpToSection]);

  const loadModels = useCallback(
    async (opts?: { baseUrl?: string; apiKey?: string; silent?: boolean }): Promise<void> => {
      try {
        const result = await fetchAiModels(
          opts && (opts.baseUrl !== undefined || opts.apiKey !== undefined)
            ? { ...(opts.baseUrl ? { baseUrl: opts.baseUrl } : {}), ...(opts.apiKey ? { apiKey: opts.apiKey } : {}) }
            : undefined,
        );
        setModels(result.models);
      } catch (error) {
        if (opts?.silent) return;
        throw error;
      }
    },
    [],
  );

  const savedConfigured = Boolean(settings?.ai?.baseUrl && settings?.ai?.apiKeySet);
  const typedBaseUrl = settings?.ai?.baseUrl?.trim() ?? '';
  const typedKey = apiKeyInput.trim();
  useEffect(() => {
    if (!open || savedConfigured) return;
    if (typedBaseUrl === '' || typedKey === '') return;
    const timer = setTimeout(() => {
      void loadModels({ baseUrl: typedBaseUrl, apiKey: typedKey, silent: true });
    }, 700);
    return () => clearTimeout(timer);
  }, [open, savedConfigured, typedBaseUrl, typedKey, loadModels]);

  useBackPop(open, () => {
    onClose();
    return true;
  });

  if (!open) return null;

  const eq = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);
  const dirtySections = new Set<string>();
  if (settings && baseline) {
    if (!eq(settings.processInject, baseline.processInject)) dirtySections.add('processInject');
    if (!eq(settings.preview, baseline.preview)) dirtySections.add('preview');
    if (!eq(settings.sessions, baseline.sessions)) dirtySections.add('sessions');
    if (!eq(settings.pet, baseline.pet)) dirtySections.add('pet');
    if (!eq(settings.federation, baseline.federation)) dirtySections.add('federation');
    if (
      !eq(settings.ai, baseline.ai) ||
      !eq(settings.decision, baseline.decision) ||
      apiKeyInput !== baselineAiKey ||
      decisionKeyInput !== baselineDecisionKey
    ) {
      dirtySections.add('ai');
    }
    if (!eq(settings.htmlExport, baseline.htmlExport)) dirtySections.add('export');
  }
  const anyDirty = dirtySections.size > 0;

  async function handleSave(): Promise<void> {
    if (!settings) return;
    setSaving(true);
    setError(null);
    try {
      const payload: Partial<DaemonSettings> = {
        preview: settings.preview,
        sessions: settings.sessions,
        processInject: settings.processInject,
        pet: settings.pet,
        federation: settings.federation,
        htmlExport: settings.htmlExport,
        ...(settings.ai
          ? {
              ai: {
                baseUrl: settings.ai.baseUrl,
                model: settings.ai.model,
                apiKey: apiKeyInput,
              },
            }
          : {}),
        ...(settings.decision
          ? {
              decision: {
                baseUrl: settings.decision.baseUrl,
                model: settings.decision.model,
                apiKey: decisionKeyInput,
              },
            }
          : {}),
      };
      const saved = await api.putDaemonSettings(payload);
      setSettings(saved);
      setBaseline(JSON.parse(JSON.stringify(saved)) as DaemonSettings);
      setApiKeyInput(saved.ai?.apiKey ?? '');
      setDecisionKeyInput(saved.decision?.apiKey ?? '');
      setBaselineAiKey(saved.ai?.apiKey ?? '');
      setBaselineDecisionKey(saved.decision?.apiKey ?? '');
      setLocale(saved.locale);
      onClose();
    } catch (e) {
      setError(String(e));
    } finally {
      setSaving(false);
    }
  }

  return createPortal(
    <div className="fixed inset-0 z-50 flex items-center justify-center p-3 lg:p-6">
      <div className="absolute inset-0 bg-black/60" onClick={onClose} />
      <div className="relative w-[640px] max-w-full max-h-full rounded-2xl border border-edge/[0.08] bg-neutral-900 shadow-mac overflow-hidden flex flex-col">
        <header className="h-11 shrink-0 flex items-center gap-2 px-4 border-b border-edge/[0.06] frosted">
          <SlidersHorizontal className="h-4 w-4 text-blue-400" />
          <span className="text-sm font-semibold text-neutral-200">{t('settings.featureTitle')}</span>
          <Tooltip label={t('common.close')} className="ml-auto" side="top">
            <button
              onClick={onClose}
              className="p-1 rounded text-neutral-500 hover:text-neutral-200 hover:bg-neutral-800"
            >
              <X className="h-4 w-4" />
            </button>
          </Tooltip>
        </header>

        <div className="min-h-0 flex-1 flex overflow-hidden">
          <nav className="hidden lg:flex w-32 shrink-0 flex-col gap-0.5 border-r border-edge/[0.06] p-2">
            {SECTIONS.map((s) => {
              const Icon = s.icon;
              return (
                <button
                  key={s.id}
                  type="button"
                  onClick={() => jumpToSection(s.id)}
                  className={cn(
                    'flex items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs',
                    activeSection === s.id
                      ? 'bg-edge/[0.08] text-neutral-100'
                      : 'text-neutral-500 hover:text-neutral-200 hover:bg-edge/[0.04]',
                  )}
                >
                  <Icon className="h-3.5 w-3.5" />
                  {t(s.key)}
                  {dirtySections.has(s.id) && (
                    <span className="ml-auto h-1.5 w-1.5 shrink-0 rounded-full bg-amber-400" />
                  )}
                </button>
              );
            })}
          </nav>
          <div ref={scrollRef} onScroll={onContentScroll} className="min-w-0 flex-1 overflow-y-auto p-4 space-y-6">
            <SettingsSection id="processInject" icon={SlidersHorizontal} title={t('processInject.title')} dirty={dirtySections.has('processInject')}>
              <ProcessInjectSection
                value={settings?.processInject ?? { enabled: true, rules: [] }}
                onChange={(next) => setSettings((s) => (s ? { ...s, processInject: next } : s))}
                builtins={processInjectBuiltins}
              />
            </SettingsSection>

            <SettingsSection id="preview" icon={Monitor} title={t('settings.sectionPreview')} dirty={dirtySections.has('preview')}>
              <p className="text-11 text-neutral-500">{t('settings.previewHint')}</p>
              {(
                [
                  ['browser', t('settings.previewBrowser')],
                  ['desktop', t('settings.previewDesktop')],
                ] as const
              ).map(([kind, label]) => {
                const section = settings?.preview?.[kind];
                const presets = [
                  { value: 'smooth', label: t('settings.previewSmooth'), maxWidth: 640, quality: 50, fps: 10 },
                  { value: 'standard', label: t('settings.previewStandard'), maxWidth: 1280, quality: 60, fps: 15 },
                  { value: 'sharp', label: t('settings.previewSharp'), maxWidth: 1920, quality: 80, fps: 20 },
                ];
                const current = presets.find((p) => p.maxWidth === section?.maxWidth) ?? presets[1]!;
                const set = (patch: Partial<NonNullable<typeof section>>): void =>
                  setSettings((s) =>
                    s
                      ? {
                          ...s,
                          preview: {
                            browser: s.preview?.browser ?? { maxWidth: 1280, quality: 60, fps: 30, transport: 'webrtc' },
                            desktop: s.preview?.desktop ?? { maxWidth: 1280, quality: 60, fps: 15 },
                            [kind]: { ...(section ?? {}), ...patch },
                          },
                        }
                      : s,
                  );
                return (
                  <div key={kind} className="flex items-center gap-2">
                    <label className="flex items-center gap-1.5 text-xs font-medium text-neutral-300">
                      <Monitor className="h-3.5 w-3.5 text-neutral-500" />
                      {label}
                    </label>
                    <Combobox
                      className="w-32 rounded-lg bg-neutral-800 px-2.5 py-1.5 text-xs"
                      value={current.value}
                      options={presets.map((p) => ({ value: p.value, label: p.label }))}
                      onChange={(v) => {
                        const preset = presets.find((p) => p.value === v);
                        if (preset) set({ maxWidth: preset.maxWidth, quality: preset.quality, fps: preset.fps });
                      }}
                    />
                  </div>
                );
              })}
            </SettingsSection>

            <SettingsSection id="sessions" icon={Clock} title={t('settings.sectionSessions')} dirty={dirtySections.has('sessions')}>
              <div className="space-y-1.5">
                <label className="flex items-center gap-1.5 text-xs font-medium text-neutral-300">
                  <Clock className="h-3.5 w-3.5 text-neutral-500" />
                  {t('settings.sessionIdleDays')}
                  <FieldHint>
                    {t('settings.sessionIdleDaysHint', {
                      n: settings?.sessions?.idleDays ?? DEFAULT_SESSION_IDLE_DAYS,
                    })}
                  </FieldHint>
                </label>
                <div className="flex items-center gap-2">
                  <NumberStepper
                    value={settings?.sessions?.idleDays ?? DEFAULT_SESSION_IDLE_DAYS}
                    min={1}
                    max={3650}
                    onChange={(v) =>
                      setSettings((s) =>
                        s
                          ? {
                              ...s,
                              sessions: {
                                ...(s.sessions ?? { idleDays: DEFAULT_SESSION_IDLE_DAYS }),
                                idleDays: v,
                              },
                            }
                          : s,
                      )
                    }
                    title={t('settings.sessionIdleDays')}
                  />
                  <span className="text-11 text-neutral-500">{t('settings.daysUnit')}</span>
                </div>
              </div>

              <div className="space-y-1.5">
                <label className="flex items-center gap-1.5 text-xs font-medium text-neutral-300">
                  <Archive className="h-3.5 w-3.5 text-neutral-500" />
                  {t('settings.sessionArchiveDays')}
                  <FieldHint>
                    {t('settings.sessionArchiveDaysHint', {
                      n: settings?.sessions?.archiveDays ?? DEFAULT_SESSION_ARCHIVE_DAYS,
                    })}
                  </FieldHint>
                </label>
                <div className="flex items-center gap-2">
                  <NumberStepper
                    value={settings?.sessions?.archiveDays ?? DEFAULT_SESSION_ARCHIVE_DAYS}
                    min={0}
                    max={3650}
                    onChange={(v) =>
                      setSettings((s) =>
                        s
                          ? {
                              ...s,
                              sessions: {
                                ...(s.sessions ?? { idleDays: DEFAULT_SESSION_IDLE_DAYS }),
                                archiveDays: v,
                              },
                            }
                          : s,
                      )
                    }
                    title={t('settings.sessionArchiveDays')}
                  />
                  <span className="text-11 text-neutral-500">{t('settings.daysUnit')}</span>
                </div>
              </div>

              <div className="space-y-1.5">
                <label className="flex items-center gap-1.5 text-xs font-medium text-neutral-300">
                  <Power className="h-3.5 w-3.5 text-neutral-500" />
                  {t('settings.autoRevive')}
                  <FieldHint>{t('settings.autoReviveHint')}</FieldHint>
                </label>
                <div className="flex items-center gap-2">
                  <span className="text-11 text-neutral-500">{t('settings.autoReviveEnable')}</span>
                  <span className="ml-auto">
                    <Switch
                      checked={settings?.sessions?.autoRevive?.enabled ?? true}
                      onChange={(v) =>
                        setSettings((s) =>
                          s
                            ? {
                                ...s,
                                sessions: {
                                  ...(s.sessions ?? { idleDays: DEFAULT_SESSION_IDLE_DAYS }),
                                  autoRevive: { enabled: v, reasons: s.sessions?.autoRevive?.reasons ?? ['abnormalEnd', 'crons'] },
                                },
                              }
                            : s,
                        )
                      }
                      title={t('settings.autoRevive')}
                    />
                  </span>
                </div>
                <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                  {(['abnormalEnd', 'crons', 'aborted'] as const).map((reason) => (
                    <label key={reason} className="flex items-center gap-1 text-11 text-neutral-400">
                      <input
                        type="checkbox"
                        className="accent-neutral-500"
                        checked={(settings?.sessions?.autoRevive?.reasons ?? ['abnormalEnd', 'crons']).includes(reason)}
                        onChange={(e) =>
                          setSettings((s) => {
                            if (!s) return s;
                            const cur = s.sessions?.autoRevive?.reasons ?? ['abnormalEnd', 'crons'];
                            const next = e.target.checked ? [...cur, reason] : cur.filter((r) => r !== reason);
                            return {
                              ...s,
                              sessions: {
                                ...(s.sessions ?? { idleDays: DEFAULT_SESSION_IDLE_DAYS }),
                                autoRevive: { enabled: s.sessions?.autoRevive?.enabled ?? true, reasons: next },
                              },
                            };
                          })
                        }
                      />
                      {t(`settings.autoReviveReason.${reason}` as Parameters<typeof t>[0])}
                    </label>
                  ))}
                </div>
              </div>
            </SettingsSection>

            <SettingsSection id="pet" icon={Cat} title={t('settings.sectionPet')} dirty={dirtySections.has('pet')}>
              <div className="space-y-1.5">
                <div className="flex items-center gap-1.5">
                  <Cat className="h-3.5 w-3.5 text-neutral-500" />
                  <label className="flex items-center text-xs font-medium text-neutral-300">
                    {t('settings.petEnabled')}
                    <FieldHint>{t('settings.petEnabledHint')}</FieldHint>
                  </label>
                  <span className="ml-auto">
                    <Switch
                      checked={settings?.pet?.enabled ?? false}
                      onChange={(v) =>
                        setSettings((s) =>
                          s === null ? s : { ...s, pet: { ...(s.pet ?? { petId: 'weave-spider', notifications: true }), enabled: v } },
                        )
                      }
                      title={t('settings.petEnabled')}
                    />
                  </span>
                </div>
              </div>

              <div className="space-y-1.5">
                <label className="flex items-center gap-1.5 text-xs font-medium text-neutral-300">
                  <Cat className="h-3.5 w-3.5 text-neutral-500" />
                  {t('settings.petPick')}
                  <FieldHint>{t('settings.petPickHint')}</FieldHint>
                </label>
                {pets.length > 0 ? (
                  <Combobox
                    className="w-full rounded-lg bg-neutral-800 px-2.5 py-1.5 text-xs"
                    value={settings?.pet?.petId ?? 'weave-spider'}
                    options={pets.map((p) => ({ value: p.id, label: p.displayName }))}
                    onChange={(v) =>
                      setSettings((s) =>
                        s === null
                          ? s
                          : { ...s, pet: { ...(s.pet ?? { enabled: false, notifications: true }), petId: v } },
                      )
                    }
                  />
                ) : (
                  <p className="text-11 text-neutral-500">{t('settings.petNone')}</p>
                )}
              </div>

              <div className="space-y-1.5">
                <div className="flex items-center gap-1.5">
                  <Bell className="h-3.5 w-3.5 text-neutral-500" />
                  <label className="flex items-center text-xs font-medium text-neutral-300">
                    {t('settings.petNotify')}
                    <FieldHint>{t('settings.petNotifyHint')}</FieldHint>
                  </label>
                  <span className="ml-auto">
                    <Switch
                      checked={settings?.pet?.notifications ?? true}
                      onChange={(v) =>
                        setSettings((s) =>
                          s === null ? s : { ...s, pet: { ...(s.pet ?? { enabled: false, petId: 'weave-spider' }), notifications: v } },
                        )
                      }
                      title={t('settings.petNotify')}
                    />
                  </span>
                </div>
              </div>
            </SettingsSection>

            <SettingsSection id="federation" icon={Globe} title={t('settings.sectionFederation')} dirty={dirtySections.has('federation')}>
              <FederationSection
                enabled={settings?.federation?.enabled ?? false}
                discovery={settings?.federation?.discovery ?? false}
                autoAccept={settings?.federation?.autoAccept ?? false}
                onChange={(patch) =>
                  setSettings((s) =>
                    s === null
                      ? s
                      : { ...s, federation: { ...(s.federation ?? { discovery: false, enabled: false }), ...patch } },
                  )
                }
              />
            </SettingsSection>

            <SettingsSection id="ai" icon={Sparkles} title={t('settings.sectionAi')} dirty={dirtySections.has('ai')}>
              <div className="space-y-1.5">
                <label className="flex items-center gap-1.5 text-xs font-medium text-neutral-300">
                  <Sparkles className="h-3.5 w-3.5 text-neutral-500" />
                  {t('settings.ai')}
                  <FieldHint>{t('settings.aiHint')}</FieldHint>
                </label>
                <div className="grid grid-cols-2 gap-2">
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
                                loadModels({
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
                <div className="grid grid-cols-2 gap-2">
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

            <SettingsSection id="export" icon={FileCode} title={t('settings.sectionExport')} dirty={dirtySections.has('export')}>
              <HtmlExportSection
                value={settings?.htmlExport ?? { activeId: null, profiles: [] }}
                onChange={(next) => setSettings((s) => (s ? { ...s, htmlExport: next } : s))}
              />
            </SettingsSection>

            {error && <p className="text-11 text-red-400 break-all">{error}</p>}
          </div>
        </div>

        <footer className="shrink-0 border-t border-edge/[0.06] px-4 py-2.5 flex items-center gap-2 frosted">
          <span className="flex-1 text-11 text-neutral-500">
            {settings === null && !error
              ? t('common.loading')
              : anyDirty
                ? t('settings.unsavedChanges')
                : ''}
          </span>
          <button
            onClick={onClose}
            className="rounded-lg bg-neutral-800 px-3 py-1.5 text-xs text-neutral-300 hover:bg-neutral-700"
          >
            {t('common.cancel')}
          </button>
          <button
            onClick={() => void handleSave()}
            disabled={settings === null || saving || !anyDirty}
            className="rounded-lg bg-blue-600 px-3 py-1.5 text-xs text-white hover:bg-blue-500 disabled:opacity-40 disabled:cursor-not-allowed"
          >
            {saving ? t('common.saving') : t('common.save')}
          </button>
        </footer>
      </div>
    </div>,
    document.body,
  );
}
