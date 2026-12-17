import { useCallback, useEffect, useRef, useState } from 'react';
import { useI18n } from '@/i18n/I18nProvider';
import type { MessageKey } from '@/i18n/dict';
import {
  Cat,
  Clock,
  FileCode,
  Globe,
  Monitor,
  SlidersHorizontal,
  Sparkles,
  type LucideIcon,
} from 'lucide-react';
import { cn } from '@/lib/utils';
import { Dialog } from '@/components/ui/dialog';
import { ProcessInjectSection } from '@/components/ProcessInjectModal';
import { FederationSection } from '@/components/FederationSection';
import { HtmlExportSection } from '@/components/HtmlExportSection';
import { SettingsSection } from '@/components/SettingsShared';
import { GlobalPreviewSection } from './settings/GlobalPreviewSection';
import { GlobalSessionsSection } from './settings/GlobalSessionsSection';
import { GlobalPetSection } from './settings/GlobalPetSection';
import { GlobalAiSection } from './settings/GlobalAiSection';
import { useGlobalSettings } from './settings/use-global-settings';

const SECTIONS: Array<{ id: string; key: MessageKey; icon: LucideIcon }> = [
  { id: 'processInject', key: 'processInject.title', icon: SlidersHorizontal },
  { id: 'preview', key: 'settings.sectionPreview', icon: Monitor },
  { id: 'sessions', key: 'settings.sectionSessions', icon: Clock },
  { id: 'pet', key: 'settings.sectionPet', icon: Cat },
  { id: 'federation', key: 'settings.sectionFederation', icon: Globe },
  { id: 'ai', key: 'settings.sectionAi', icon: Sparkles },
  { id: 'export', key: 'settings.sectionExport', icon: FileCode },
];

interface GlobalSettingsModalProps {
  open: boolean;
  onClose: () => void;
  initialSection?: string;
}

/** 全局功能设置（全局管理卡片配置入口）：功能类设置段 + 统一草稿保存。 */
export function GlobalSettingsModal({ open, onClose, initialSection }: GlobalSettingsModalProps) {
  const { t } = useI18n();
  const {
    settings,
    setSettings,
    apiKeyInput,
    setApiKeyInput,
    decisionKeyInput,
    setDecisionKeyInput,
    processInjectBuiltins,
    models,
    pets,
    displayError,
    saving,
    dirtySections,
    anyDirty,
    fb,
    fetchModels,
    handleSave,
  } = useGlobalSettings({ open, onClose });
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

  useEffect(() => {
    if (!open) return;
    const target = initialSection ?? SECTIONS[0]!.id;
    setActiveSection(target);
    const timer = window.setTimeout(() => jumpToSection(target), 0);
    return () => window.clearTimeout(timer);
  }, [open, initialSection, jumpToSection]);

  if (!open) return null;

  return (
    <Dialog
      open={open}
      onClose={onClose}
      width={640}
      icon={<SlidersHorizontal className="h-4 w-4 text-blue-400" />}
      title={t('settings.featureTitle')}
      className="max-h-full"
      bodyClassName="min-h-0 flex-1 flex overflow-hidden p-0"
      footer={
        <>
          <span className="flex-1 text-11 text-neutral-500">
            {settings === null && !displayError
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
        </>
      }
    >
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
                  {dirtySections.has(s.id as Parameters<typeof dirtySections.has>[0]) && (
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
                builtins={processInjectBuiltins ?? []}
              />
            </SettingsSection>

            <GlobalPreviewSection settings={settings} setSettings={setSettings} dirty={dirtySections.has('preview')} />

            <GlobalSessionsSection settings={settings} setSettings={setSettings} dirty={dirtySections.has('sessions')} />

            <GlobalPetSection settings={settings} setSettings={setSettings} pets={pets} dirty={dirtySections.has('pet')} />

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

            <GlobalAiSection
              settings={settings}
              setSettings={setSettings}
              models={models}
              apiKeyInput={apiKeyInput}
              setApiKeyInput={setApiKeyInput}
              decisionKeyInput={decisionKeyInput}
              setDecisionKeyInput={setDecisionKeyInput}
              fb={fb}
              fetchModels={fetchModels}
              dirty={dirtySections.has('ai')}
            />

            <SettingsSection id="export" icon={FileCode} title={t('settings.sectionExport')} dirty={dirtySections.has('export')}>
              <HtmlExportSection
                value={settings?.htmlExport ?? { activeId: null, profiles: [] }}
                onChange={(next) => setSettings((s) => (s ? { ...s, htmlExport: next } : s))}
              />
            </SettingsSection>

            {displayError && <p className="text-11 text-red-400 break-all">{displayError}</p>}
          </div>
        </div>
    </Dialog>
  );
}
