import type { Dispatch, SetStateAction } from 'react';
import type { DaemonSettings, PetRow } from '@/lib/api';
import { useT } from '@/i18n/I18nProvider';
import { Combobox } from '@/components/ui/combobox';
import { Switch } from '@/components/ui/switch';
import { FieldHint } from '@/components/ui/field-hint';
import { SettingsSection } from '@/components/SettingsShared';
import { Bell, Cat } from 'lucide-react';

export function GlobalPetSection({
  settings,
  setSettings,
  pets,
  dirty,
}: {
  settings: DaemonSettings | null;
  setSettings: Dispatch<SetStateAction<DaemonSettings | null>>;
  pets: PetRow[];
  dirty: boolean;
}) {
  const t = useT();
  return (
    <SettingsSection id="pet" icon={Cat} title={t('settings.sectionPet')} dirty={dirty}>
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
  );
}
