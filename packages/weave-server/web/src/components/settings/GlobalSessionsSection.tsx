import type { Dispatch, SetStateAction } from 'react';
import type { DaemonSettings, MemoryPressureSettings } from '@/lib/api';
import { useT } from '@/i18n/I18nProvider';
import { FieldHint } from '@/components/ui/field-hint';
import { NumberStepper } from '@/components/ui/number-stepper';
import { Switch } from '@/components/ui/switch';
import { SettingsSection } from '@/components/SettingsShared';
import { Archive, Clock, Gauge, Power } from 'lucide-react';
import {
  DEFAULT_MEMORY_PRESSURE_SETTINGS,
  DEFAULT_SESSION_ARCHIVE_DAYS,
  DEFAULT_SESSION_IDLE_DAYS,
} from './global-settings-model';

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
  const memoryPressure = settings?.sessions?.memoryPressure ?? DEFAULT_MEMORY_PRESSURE_SETTINGS;
  const patchMemoryPressure = (patch: Partial<MemoryPressureSettings>) =>
    setSettings((s) =>
      s
        ? {
            ...s,
            sessions: {
              ...(s.sessions ?? { idleDays: DEFAULT_SESSION_IDLE_DAYS }),
              memoryPressure: { ...DEFAULT_MEMORY_PRESSURE_SETTINGS, ...s.sessions?.memoryPressure, ...patch },
            },
          }
        : s,
    );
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

      <div className="space-y-1.5 border-t border-edge/[0.06] pt-2">
        <label className="flex items-center gap-1.5 text-xs font-medium text-neutral-300">
          <Gauge className="h-3.5 w-3.5 text-neutral-500" />
          {t('settings.memoryPressure')}
          <FieldHint>{t('settings.memoryPressureHint')}</FieldHint>
        </label>
        <div className="flex items-center gap-2">
          <span className="text-11 text-neutral-500">{t('settings.memoryPressureEnable')}</span>
          <span className="ml-auto">
            <Switch
              checked={memoryPressure.enabled}
              onChange={(v) => patchMemoryPressure({ enabled: v })}
              title={t('settings.memoryPressure')}
            />
          </span>
        </div>
        <div className="grid grid-cols-1 gap-x-4 gap-y-2 sm:grid-cols-2">
          <div className="flex items-center gap-2">
            <span className="min-w-0 flex-1 text-11 leading-snug text-neutral-500">
              {t('settings.memoryPressureLow')}
            </span>
            <NumberStepper
              value={memoryPressure.lowAvailablePercent}
              min={1}
              max={90}
              onChange={(v) => patchMemoryPressure({ lowAvailablePercent: v })}
              title={t('settings.memoryPressureLow')}
            />
            <span className="text-11 text-neutral-500">%</span>
          </div>
          <div className="flex items-center gap-2">
            <span className="min-w-0 flex-1 text-11 leading-snug text-neutral-500">
              {t('settings.memoryPressureHigh')}
            </span>
            <NumberStepper
              value={memoryPressure.highAvailablePercent}
              min={2}
              max={99}
              onChange={(v) => patchMemoryPressure({ highAvailablePercent: v })}
              title={t('settings.memoryPressureHigh')}
            />
            <span className="text-11 text-neutral-500">%</span>
          </div>
          <div className="flex items-center gap-2">
            <span className="min-w-0 flex-1 text-11 leading-snug text-neutral-500">
              {t('settings.memoryPressureMaxEvict')}
            </span>
            <NumberStepper
              value={memoryPressure.maxEvictPerRound}
              min={1}
              max={50}
              onChange={(v) => patchMemoryPressure({ maxEvictPerRound: v })}
              title={t('settings.memoryPressureMaxEvict')}
            />
          </div>
          <div className="flex items-center gap-2">
            <span className="min-w-0 flex-1 text-11 leading-snug text-neutral-500">
              {t('settings.memoryPressureMinIdle')}
            </span>
            <NumberStepper
              value={Math.round(memoryPressure.minIdleMs / 60_000)}
              min={0}
              max={1440}
              onChange={(v) => patchMemoryPressure({ minIdleMs: v * 60_000 })}
              title={t('settings.memoryPressureMinIdle')}
            />
            <span className="text-11 text-neutral-500">{t('settings.minutesUnit')}</span>
          </div>
          <div className="flex items-center gap-2">
            <span className="min-w-0 flex-1 text-11 leading-snug text-neutral-500">
              {t('settings.memoryPressureInterval')}
            </span>
            <NumberStepper
              value={Math.round(memoryPressure.intervalMs / 1000)}
              min={5}
              max={600}
              step={5}
              onChange={(v) => patchMemoryPressure({ intervalMs: v * 1000 })}
              title={t('settings.memoryPressureInterval')}
            />
            <span className="text-11 text-neutral-500">{t('settings.secondsUnit')}</span>
          </div>
          <div className="flex items-center gap-2">
            <span className="min-w-0 flex-1 text-11 leading-snug text-neutral-500">
              {t('settings.memoryPressureCooldown')}
            </span>
            <NumberStepper
              value={Math.round(memoryPressure.cooldownMs / 1000)}
              min={0}
              max={3600}
              step={5}
              onChange={(v) => patchMemoryPressure({ cooldownMs: v * 1000 })}
              title={t('settings.memoryPressureCooldown')}
            />
            <span className="text-11 text-neutral-500">{t('settings.secondsUnit')}</span>
          </div>
        </div>
      </div>
    </SettingsSection>
  );
}
