import type { Dispatch, SetStateAction } from 'react';
import type { Locale } from '@/lib/api';
import { useT } from '@/i18n/I18nProvider';
import { SUPPORTED_LOCALES, LOCALE_NATIVE_NAMES } from '@/i18n/locale';
import { Combobox } from '@/components/ui/combobox';
import { FieldHint } from '@/components/ui/field-hint';
import { NumberStepper } from '@/components/ui/number-stepper';
import { SettingsSection } from '@/components/SettingsShared';
import { Languages, ZoomIn } from 'lucide-react';
import { FONT_SCALE_MAX, FONT_SCALE_MIN, FONT_SCALE_STEP } from '@/lib/font-scale';
import type { DaemonSettingsExt } from './settings-model';

export function GeneralSettingsSection({
  settings,
  setSettings,
  locale,
  scaleDraft,
  setScaleDraft,
  dirty,
}: {
  settings: DaemonSettingsExt | null;
  setSettings: Dispatch<SetStateAction<DaemonSettingsExt | null>>;
  locale: Locale;
  scaleDraft: number;
  setScaleDraft: (value: number) => void;
  dirty: boolean;
}) {
  const t = useT();
  return (
    <SettingsSection id="general" icon={Languages} title={t('settings.sectionGeneral')} dirty={dirty}>
      <div className="space-y-1.5">
        <label className="flex items-center gap-1.5 text-xs font-medium text-neutral-300">
          <Languages className="h-3.5 w-3.5 text-neutral-500" />
          {t('settings.language')}
          <FieldHint>{t('settings.languageHint')}</FieldHint>
        </label>
        <Combobox
          className="w-full rounded-lg bg-neutral-800 px-2.5 py-1.5 text-xs"
          value={settings?.locale ?? locale}
          options={SUPPORTED_LOCALES.map((l) => ({ value: l, label: LOCALE_NATIVE_NAMES[l] }))}
          onChange={(v) => setSettings((s) => (s ? { ...s, locale: v as Locale } : s))}
        />
      </div>

      {/* 界面缩放：纯本机显示偏好（localStorage），即调即生效，不进保存流程。 */}
      <div className="space-y-1.5">
        <label className="flex items-center gap-1.5 text-xs font-medium text-neutral-300">
          <ZoomIn className="h-3.5 w-3.5 text-neutral-500" />
          {t('settings.fontScale')}
          <FieldHint>{t('settings.fontScaleHint')}</FieldHint>
        </label>
        <div className="flex items-center gap-2">
          <NumberStepper
            value={scaleDraft}
            min={FONT_SCALE_MIN}
            max={FONT_SCALE_MAX}
            step={FONT_SCALE_STEP}
            onChange={setScaleDraft}
            title={t('settings.fontScale')}
          />
          <span className="text-11 text-neutral-500">%</span>
          {scaleDraft !== 100 && (
            <button
              type="button"
              onClick={() => setScaleDraft(100)}
              className="rounded-lg bg-neutral-800 px-2 py-1 text-11 text-neutral-300 hover:bg-neutral-700"
            >
              {t('settings.fontScaleReset')}
            </button>
          )}
        </div>
      </div>
    </SettingsSection>
  );
}
