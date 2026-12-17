import type { Dispatch, SetStateAction } from 'react';
import type { DaemonSettings } from '@/lib/api';
import { useT } from '@/i18n/I18nProvider';
import { FieldHint } from '@/components/ui/field-hint';
import { NumberStepper } from '@/components/ui/number-stepper';
import { Switch } from '@/components/ui/switch';
import { SettingsSection } from '@/components/SettingsShared';
import { Archive, Clock, Power } from 'lucide-react';
import { DEFAULT_SESSION_ARCHIVE_DAYS, DEFAULT_SESSION_IDLE_DAYS } from './global-settings-model';

export function GlobalSessionsSection({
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
    <SettingsSection id="sessions" icon={Clock} title={t('settings.sectionSessions')} dirty={dirty}>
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
  );
}
