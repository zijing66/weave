import type { ProjectRow } from '@/lib/api';
import { useT } from '@/i18n/I18nProvider';
import { ConfirmDialog } from '@/components/ConfirmDialog';

/** 项目右键动作的确认面：归档（历史会话即清空）与迁移目录（复制语义）。 */
export function ProjectActionDialogs({
  archiveTarget,
  migrateTarget,
  onArchive,
  onMigrate,
  onClearArchive,
  onClearMigrate,
}: {
  archiveTarget: ProjectRow | null;
  migrateTarget: ProjectRow | null;
  onArchive?: (p: ProjectRow) => void;
  onMigrate?: (p: ProjectRow) => void;
  onClearArchive: () => void;
  onClearMigrate: () => void;
}) {
  const t = useT();
  return (
    <>
      {/* 归档确认弹窗：替代原生 window.confirm */}
      <ConfirmDialog
        open={archiveTarget !== null}
        title={t('project.archive')}
        message={archiveTarget ? t('project.archiveConfirm', { name: archiveTarget.name }) : ''}
        confirmLabel={t('common.confirm')}
        onConfirm={() => {
          if (archiveTarget) onArchive?.(archiveTarget);
        }}
        onClose={onClearArchive}
      />

      {/* 迁移目录确认弹窗：复制语义 + 完成后可删旧目录 + hooks 自洽说明 */}
      <ConfirmDialog
        open={migrateTarget !== null}
        title={t('project.move')}
        message={
          migrateTarget
            ? t('project.moveConfirm', { name: migrateTarget.name, path: migrateTarget.path })
            : ''
        }
        confirmLabel={t('common.confirm')}
        onConfirm={() => {
          if (migrateTarget) onMigrate?.(migrateTarget);
        }}
        onClose={onClearMigrate}
      />
    </>
  );
}
