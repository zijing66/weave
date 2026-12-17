import type { ProjectRow, UpdateReport } from '@/lib/api';
import type { ActionFeedback } from '@/lib/action-feedback';
import { useT } from '@/i18n/I18nProvider';
import { Badge } from '@/components/ui/badge';
import { CopyPathButton } from '@/components/ui/copy-button';
import { UpdatesBar } from './updates-bar';

/** 主区顶栏：项目/全局标题 + 路径 + 更新域按钮 + 覆盖范围胶囊。 */
export function ProjectHeader({
  selected,
  globalMode,
  updates,
  fb,
  handleSyncAll,
  runInitWithFeedback,
}: {
  selected: ProjectRow | null;
  globalMode: boolean;
  updates: UpdateReport | null;
  fb: ActionFeedback;
  handleSyncAll: (target?: ProjectRow) => Promise<{ updated: number }>;
  runInitWithFeedback: (p: ProjectRow) => void;
}) {
  const t = useT();
  return (
    <div className="relative px-4 py-2 border-b border-edge/[0.06] flex flex-wrap items-center gap-x-3 gap-y-1">
      <div className="min-w-0 flex-1">
        <h2 className="flex min-w-0 items-center gap-1.5 text-sm font-semibold">
          <span className="min-w-0 truncate">
            {globalMode ? t('app.globalTitle') : (selected?.name ?? '')}
          </span>
          {!globalMode && selected?.superagent && (
            <Badge variant="superagent">superagent</Badge>
          )}
        </h2>
        <p className="flex min-w-0 items-center gap-0.5 text-11 text-neutral-500">
          <span className="min-w-0 truncate">
            {globalMode ? t('app.globalSubtitle') : (selected?.path ?? '')}
          </span>
          {!globalMode && selected && <CopyPathButton path={selected.path} />}
        </p>
      </div>
      <UpdatesBar
        updates={updates}
        globalMode={globalMode}
        selected={selected}
        fb={fb}
        handleSyncAll={handleSyncAll}
        runInitWithFeedback={runInitWithFeedback}
      />
      {!globalMode && selected && (
        <span
          className="shrink-0 hidden lg:inline-flex rounded-full bg-neutral-800/60 text-neutral-500 px-2.5 py-1 text-11"
          title={t('app.scopeCoverageTooltip')}
        >
          {t('app.scopeCoverageChip')}
        </span>
      )}
    </div>
  );
}
