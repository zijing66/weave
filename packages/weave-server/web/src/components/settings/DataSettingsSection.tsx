import type { Dispatch, SetStateAction } from 'react';
import { useT } from '@/i18n/I18nProvider';
import { FieldHint } from '@/components/ui/field-hint';
import { NumberStepper } from '@/components/ui/number-stepper';
import { SettingsSection } from '@/components/SettingsShared';
import { Database } from 'lucide-react';
import { StorageCleanupSection } from './StorageCleanupSection';
import { DEFAULT_RETENTION_DAYS, type DaemonSettingsExt } from './settings-model';
import type { useStorageCleanup } from './use-storage-cleanup';

export function DataSettingsSection({
  settings,
  setSettings,
  dirty,
  cleanup,
}: {
  settings: DaemonSettingsExt | null;
  setSettings: Dispatch<SetStateAction<DaemonSettingsExt | null>>;
  dirty: boolean;
  cleanup: ReturnType<typeof useStorageCleanup>;
}) {
  const t = useT();
  return (
    <SettingsSection id="data" icon={Database} title={t('settings.sectionData')} dirty={dirty}>

      <div className="space-y-1.5">
        <label className="flex items-center gap-1.5 text-xs font-medium text-neutral-300">
          <Database className="h-3.5 w-3.5 text-neutral-500" />
          {t('settings.retentionDays')}
          <FieldHint>{t('settings.retentionDaysHint')}</FieldHint>
        </label>
        <div className="flex items-center gap-2">
          <NumberStepper
            value={settings?.events?.retentionDays ?? DEFAULT_RETENTION_DAYS}
            min={1}
            max={3650}
            onChange={(v) =>
              setSettings((s) => (s ? { ...s, events: { retentionDays: v } } : s))
            }
            title={t('settings.retentionDays')}
          />
          <span className="text-11 text-neutral-500">{t('settings.daysUnit')}</span>
        </div>
      </div>

      {/* 对话附件存储清理（微信式）：总览大数字 + 图/文件占比条 + 「可安全清」
          一键 + 按会话多选批量清 + 展开钻取按单件/分组删。每项先给「是什么、
          多大、清了损什么」再动手；清理中显示进度。 */}
      <div className="space-y-1.5">
        <label className="flex items-center gap-1.5 text-xs font-medium text-neutral-300">
          <Database className="h-3.5 w-3.5 text-neutral-500" />
          {t('settings.cleanStorage')}
          <FieldHint>{t('settings.cleanStorageHint')}</FieldHint>
        </label>
        <StorageCleanupSection cleanup={cleanup} />
      </div>
    </SettingsSection>
  );
}
