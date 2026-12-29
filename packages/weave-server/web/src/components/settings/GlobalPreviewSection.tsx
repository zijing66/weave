import type { Dispatch, SetStateAction } from 'react';
import type { DaemonSettings } from '@/lib/api';
import { useT } from '@/i18n/I18nProvider';
import { Combobox } from '@/components/ui/combobox';
import { SettingsSection } from '@/components/SettingsShared';
import { Monitor } from 'lucide-react';

export function GlobalPreviewSection({
  settings,
  setSettings,
  dirty,
}: {
  settings: DaemonSettings | null;
  setSettings: Dispatch<SetStateAction<DaemonSettings | null>>;
  dirty: boolean;
}) {
  const t = useT();
  return (
    <SettingsSection id="preview" icon={Monitor} title={t('settings.sectionPreview')} dirty={dirty}>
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
          <div key={kind} className="flex flex-wrap items-center gap-2">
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
  );
}
