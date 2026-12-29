import type { Dispatch, ReactNode, SetStateAction } from 'react';
import type { ArchitectureSettings, DaemonSettings } from '@/lib/api';
import { useT } from '@/i18n/I18nProvider';
import { SettingsSection } from '@/components/SettingsShared';
import { Switch } from '@/components/ui/switch';
import { Input } from '@/components/ui/input';
import { Combobox } from '@/components/ui/combobox';
import { FieldHint } from '@/components/ui/field-hint';
import { NumberStepper } from '@/components/ui/number-stepper';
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

function ToggleRow({
  label,
  hint,
  checked,
  onChange,
}: {
  label: string;
  hint?: ReactNode;
  checked: boolean;
  onChange: (value: boolean) => void;
}) {
  return (
    <div className="flex items-center gap-1.5">
      <label className="flex items-center text-xs font-medium text-neutral-300">
        {label}
        {hint ? <FieldHint>{hint}</FieldHint> : null}
      </label>
      <span className="ml-auto">
        <Switch checked={checked} onChange={onChange} title={label} />
      </span>
    </div>
  );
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
  const autoIndexEnabled = arch.autoIndex?.enabled ?? true;
  const autoIndexDelaySeconds = Math.max(1, Math.round((arch.autoIndex?.delayMs ?? 3000) / 1000));

  return (
    <SettingsSection id="architecture" icon={Network} title={t('arch.settings.title')} dirty={dirty}>
      <p className="text-11 leading-relaxed text-neutral-500">{t('arch.settings.intro')}</p>
      <ToggleRow
        label={t('arch.settings.enabled')}
        hint={t('arch.settings.enabledHint')}
        checked={arch.enabled}
        onChange={(v) => patch({ enabled: v })}
      />
      <ToggleRow
        label={t('arch.settings.autoIndex')}
        hint={t('arch.settings.autoIndexHint')}
        checked={autoIndexEnabled}
        onChange={(v) =>
          patch({ autoIndex: { enabled: v, delayMs: arch.autoIndex?.delayMs ?? 3000 } })
        }
      />
      {autoIndexEnabled && (
        <div className="flex items-center gap-1.5 pl-4">
          <label className="flex items-center text-xs text-neutral-300">
            {t('arch.settings.autoIndexDelay')}
            <FieldHint>{t('arch.settings.autoIndexDelayHint')}</FieldHint>
          </label>
          <span className="ml-auto flex items-center gap-1.5">
            <NumberStepper
              value={autoIndexDelaySeconds}
              min={1}
              max={300}
              onChange={(v) =>
                patch({ autoIndex: { enabled: autoIndexEnabled, delayMs: Math.round(v * 1000) } })
              }
              title={t('arch.settings.autoIndexDelay')}
            />
            <span className="text-11 text-neutral-500">{t('settings.secondsUnit')}</span>
          </span>
        </div>
      )}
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

      <div className="space-y-2 border-t border-edge/[0.06] pt-3">
        <div className="text-xs font-medium text-neutral-300">{t('arch.settings.aiFeatures')}</div>
        <ToggleRow
          label={t('arch.settings.semanticReview')}
          hint={t('arch.settings.semanticReviewHint')}
          checked={arch.semanticReview.enabled}
          onChange={(v) => patch({ semanticReview: { ...arch.semanticReview, enabled: v } })}
        />
        {arch.semanticReview.enabled && (
          <div className="pl-4">
            <ToggleRow
              label={t('arch.settings.sendSourceSnippets')}
              hint={t('arch.settings.sendSourceSnippetsHint')}
              checked={arch.semanticReview.sendSourceSnippets}
              onChange={(v) =>
                patch({ semanticReview: { ...arch.semanticReview, sendSourceSnippets: v } })
              }
            />
          </div>
        )}
        <ToggleRow
          label={t('arch.settings.hookContext')}
          hint={t('arch.settings.hookContextHint')}
          checked={arch.hookContext.enabled}
          onChange={(v) => patch({ hookContext: { ...arch.hookContext, enabled: v } })}
        />
        <ToggleRow
          label={t('arch.settings.runtimeEvidence')}
          hint={t('arch.settings.runtimeEvidenceHint')}
          checked={arch.runtimeEvidence?.enabled ?? false}
          onChange={(v) =>
            patch({ runtimeEvidence: { enabled: v, maxEntries: arch.runtimeEvidence?.maxEntries ?? 1000 } })
          }
        />
      </div>

      <details className="rounded-lg border border-edge/[0.08] bg-neutral-900/30 px-3 py-2">
        <summary className="cursor-pointer select-none text-xs font-medium text-neutral-300">
          {t('arch.settings.advanced')}
        </summary>
        <div className="mt-2 space-y-3">
          <p className="text-11 leading-snug text-neutral-500">{t('arch.settings.advancedHint')}</p>
          <label className="flex flex-col gap-1 text-xs text-neutral-300">
            <span className="flex items-center">
              {t('arch.settings.extraPaths')}
              <FieldHint>{t('arch.settings.extraPathsHint')}</FieldHint>
            </span>
            <Input
              className="w-full"
              placeholder={t('arch.settings.extraPathsPlaceholder')}
              value={arch.providers.extraPaths.join(', ')}
              onChange={(e) => patch({ providers: { ...arch.providers, extraPaths: splitList(e.target.value) } })}
            />
          </label>
          <label className="flex flex-col gap-1 text-xs text-neutral-300">
            <span className="flex items-center">
              {t('arch.settings.extraPackages')}
              <FieldHint>{t('arch.settings.extraPackagesHint')}</FieldHint>
            </span>
            <Input
              className="w-full"
              placeholder={t('arch.settings.extraPackagesPlaceholder')}
              value={arch.providers.extraPackages.join(', ')}
              onChange={(e) => patch({ providers: { ...arch.providers, extraPackages: splitList(e.target.value) } })}
            />
          </label>
          <label className="flex flex-col gap-1 text-xs text-neutral-300">
            <span className="flex items-center">
              {t('arch.settings.disabledProviders')}
              <FieldHint>{t('arch.settings.disabledProvidersHint')}</FieldHint>
            </span>
            <Input
              className="w-full"
              placeholder={t('arch.settings.disabledProvidersPlaceholder')}
              value={arch.providers.disabled.join(', ')}
              onChange={(e) => patch({ providers: { ...arch.providers, disabled: splitList(e.target.value) } })}
            />
          </label>
          <ToggleRow
            label={t('arch.settings.providerDevWatch')}
            hint={t('arch.settings.providerDevWatchHint')}
            checked={arch.providers.devWatch === true}
            onChange={(v) => patch({ providers: { ...arch.providers, devWatch: v } })}
          />
        </div>
      </details>
    </SettingsSection>
  );
}
