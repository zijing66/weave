import type { Dispatch, SetStateAction } from 'react';
import type { ArchitectureSettings, DaemonSettings } from '@/lib/api';
import { useT } from '@/i18n/I18nProvider';
import { SettingsSection } from '@/components/SettingsShared';
import { Switch } from '@/components/ui/switch';
import { Input } from '@/components/ui/input';
import { Combobox } from '@/components/ui/combobox';
import { FieldHint } from '@/components/ui/field-hint';
import { Network } from 'lucide-react';

const DEFAULT_ARCH: ArchitectureSettings = {
  enabled: true,
  cache: { location: 'project', analysisMaxBytes: 256 * 1024 * 1024 },
  providers: { extraPaths: [], extraPackages: [], disabled: [], devWatch: false },
  semanticReview: {
    enabled: false,
    sendSourceSnippets: false,
    maxCharsPerFile: 8000,
    maxFilesPerRun: 20,
    maxCharsPerRun: 60000,
    timeoutMs: 60000,
    maxRunsPerHour: 10,
    cacheTtlMs: 86_400_000,
    promptVersion: 'arch-review-v1',
  },
  hookContext: { enabled: false, maxChars: 4000 },
  runtimeEvidence: { enabled: false, maxEntries: 1000 },
  autoIndex: { enabled: true, delayMs: 3000 },
  healthThresholds: {},
};

function splitList(raw: string): string[] {
  return raw.split(/[\n,]/).map((s) => s.trim()).filter(Boolean);
}

export function GlobalArchitectureSection({
  settings,
  setSettings,
  dirty,
}: {
  settings: DaemonSettings | null;
  setSettings: Dispatch<SetStateAction<DaemonSettings | null>>;
  dirty: boolean;
}) {
  const t = useT();
  const arch = settings?.architecture ?? DEFAULT_ARCH;
  const patch = (next: Partial<ArchitectureSettings>) => {
    setSettings((s) => (s === null ? s : { ...s, architecture: { ...(s.architecture ?? DEFAULT_ARCH), ...next } }));
  };

  return (
    <SettingsSection id="architecture" icon={Network} title={t('arch.settings.title')} dirty={dirty}>
      <div className="space-y-2">
        <div className="flex items-center gap-1.5">
          <label className="flex items-center text-xs font-medium text-neutral-300">
            {t('arch.settings.enabled')}
            <FieldHint>{t('arch.settings.enabledHint')}</FieldHint>
          </label>
          <span className="ml-auto">
            <Switch checked={arch.enabled} onChange={(v) => patch({ enabled: v })} title={t('arch.settings.enabled')} />
          </span>
        </div>
        <label className="flex flex-col gap-1 text-xs text-neutral-300">
          <span className="flex items-center">
            {t('arch.settings.cacheLocation')}
            <FieldHint>{t('arch.settings.cacheLocationHint')}</FieldHint>
          </span>
          <Combobox
            className="w-full rounded-lg bg-neutral-800 px-2.5 py-1.5 text-xs"
            value={arch.cache.location}
            options={[
              { value: 'project', label: t('arch.settings.cacheProject') },
              { value: 'global', label: t('arch.settings.cacheGlobal') },
            ]}
            onChange={(v) => patch({ cache: { ...arch.cache, location: v as 'project' | 'global' } })}
          />
        </label>
        <label className="flex flex-col gap-1 text-xs text-neutral-300">
          <span className="flex items-center">
            {t('arch.settings.extraPaths')}
            <FieldHint>{t('arch.settings.listHint')}</FieldHint>
          </span>
          <Input
            className="w-full"
            value={arch.providers.extraPaths.join(', ')}
            onChange={(e) => patch({ providers: { ...arch.providers, extraPaths: splitList(e.target.value) } })}
          />
        </label>
        <label className="flex flex-col gap-1 text-xs text-neutral-300">
          {t('arch.settings.extraPackages')}
          <Input
            className="w-full"
            value={arch.providers.extraPackages.join(', ')}
            onChange={(e) => patch({ providers: { ...arch.providers, extraPackages: splitList(e.target.value) } })}
          />
        </label>
        <label className="flex flex-col gap-1 text-xs text-neutral-300">
          {t('arch.settings.disabledProviders')}
          <Input
            className="w-full"
            value={arch.providers.disabled.join(', ')}
            onChange={(e) => patch({ providers: { ...arch.providers, disabled: splitList(e.target.value) } })}
          />
        </label>
        <div className="flex items-center gap-1.5">
          <label className="flex items-center text-xs font-medium text-neutral-300">
            {t('arch.settings.providerDevWatch')}
            <FieldHint>{t('arch.settings.providerDevWatchHint')}</FieldHint>
          </label>
          <span className="ml-auto">
            <Switch
              checked={arch.providers.devWatch === true}
              onChange={(v) => patch({ providers: { ...arch.providers, devWatch: v } })}
              title={t('arch.settings.providerDevWatch')}
            />
          </span>
        </div>
        <div className="flex items-center gap-1.5">
          <label className="flex items-center text-xs font-medium text-neutral-300">
            {t('arch.settings.semanticReview')}
          </label>
          <span className="ml-auto">
            <Switch
              checked={arch.semanticReview.enabled}
              onChange={(v) => patch({ semanticReview: { ...arch.semanticReview, enabled: v } })}
              title={t('arch.settings.semanticReview')}
            />
          </span>
        </div>
        <div className="flex items-center gap-1.5">
          <label className="flex items-center text-xs font-medium text-neutral-300">
            {t('arch.settings.hookContext')}
          </label>
          <span className="ml-auto">
            <Switch
              checked={arch.hookContext.enabled}
              onChange={(v) => patch({ hookContext: { ...arch.hookContext, enabled: v } })}
              title={t('arch.settings.hookContext')}
            />
          </span>
        </div>
        <div className="flex items-center gap-1.5">
          <label className="flex items-center text-xs font-medium text-neutral-300">
            {t('arch.settings.runtimeEvidence')}
          </label>
          <span className="ml-auto">
            <Switch
              checked={arch.runtimeEvidence?.enabled ?? false}
              onChange={(v) =>
                patch({ runtimeEvidence: { enabled: v, maxEntries: arch.runtimeEvidence?.maxEntries ?? 1000 } })
              }
              title={t('arch.settings.runtimeEvidence')}
            />
          </span>
        </div>
        <div className="flex items-center gap-1.5">
          <label className="flex items-center text-xs font-medium text-neutral-300">
            {t('arch.settings.autoIndex')}
            <FieldHint>{t('arch.settings.autoIndexHint')}</FieldHint>
          </label>
          <span className="ml-auto">
            <Switch
              checked={arch.autoIndex?.enabled ?? true}
              onChange={(v) =>
                patch({ autoIndex: { enabled: v, delayMs: arch.autoIndex?.delayMs ?? 3000 } })
              }
              title={t('arch.settings.autoIndex')}
            />
          </span>
        </div>
        <label className="flex flex-col gap-1 text-xs text-neutral-300">
          <span className="flex items-center">
            {t('arch.settings.autoIndexDelay')}
            <FieldHint>{t('arch.settings.autoIndexDelayHint')}</FieldHint>
          </span>
          <Input
            type="number"
            min={200}
            step={100}
            value={arch.autoIndex?.delayMs ?? 3000}
            onChange={(e) => {
              const n = Number(e.target.value);
              patch({
                autoIndex: {
                  enabled: arch.autoIndex?.enabled ?? true,
                  delayMs: Number.isFinite(n) && n >= 200 ? Math.floor(n) : 3000,
                },
              });
            }}
          />
        </label>
      </div>
    </SettingsSection>
  );
}
