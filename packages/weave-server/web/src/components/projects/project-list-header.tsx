import { useT } from '@/i18n/I18nProvider';
import { Tooltip } from '@/components/ui/tooltip';
import { Archive, Plus } from 'lucide-react';

/** 「项目」分区标题行：归档入口（有归档项目才出现）+ 添加项目按钮。 */
export function ProjectListHeader({
  archivedCount,
  onOpenArchived,
  onAddProject,
}: {
  archivedCount: number;
  onOpenArchived: () => void;
  onAddProject?: () => void;
}) {
  const t = useT();
  return (
    <div className="flex items-center gap-1 px-4 pt-3 pb-1">
      <p className="flex-1 text-11 text-neutral-500 uppercase tracking-wide">
        {t('project.sectionHeader')}
      </p>
      {/* 查看归档入口：有归档项目才出现，点击弹 3 列卡片弹窗 */}
      {archivedCount > 0 && (
        <Tooltip label={t('project.archivedCount', { n: archivedCount })} side="top">
          <button
            type="button"
            aria-label={t('project.archivedCount', { n: archivedCount })}
            onClick={onOpenArchived}
            className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-11 text-neutral-500 transition-colors hover:text-neutral-200 hover:bg-neutral-800/50"
          >
            <Archive className="h-3 w-3" />
            {archivedCount}
          </button>
        </Tooltip>
      )}
      {/* 添加项目：弹目录选择器注册（与资源市场选库路径同一个选择器） */}
      {onAddProject && (
        <Tooltip label={t('project.addProject')} side="top">
          <button
            type="button"
            aria-label={t('project.addProject')}
            onClick={onAddProject}
            className="inline-flex items-center rounded px-1.5 py-0.5 text-11 text-neutral-500 transition-colors hover:text-neutral-200 hover:bg-neutral-800/50"
          >
            <Plus className="h-3.5 w-3.5" />
          </button>
        </Tooltip>
      )}
    </div>
  );
}
