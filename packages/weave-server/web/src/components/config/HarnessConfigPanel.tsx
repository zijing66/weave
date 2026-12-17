import type { ConfigFileId } from '@/lib/api';
import type { Harness } from '@weavecode/core/harness';
import { useHarnessCatalog } from '@/lib/harness-catalog';
import { FeedbackIcon } from '@/components/FeedbackIcon';
import { useT } from '@/i18n/I18nProvider';
import { FileWarning } from 'lucide-react';
import { Skeleton } from '@/components/ui/skeleton';
import { ConfigVault } from './ConfigVault';
import { HarnessConfigHeader } from './HarnessConfigHeader';
import { HarnessConfigEditor } from './HarnessConfigEditor';
import { HarnessConfigDiffDialog } from './HarnessConfigDiffDialog';
import { useHarnessConfig } from './use-harness-config';

/**
 * 资源管理 · 配置视图：一个 harness 的配置文件全量接管。
 *
 * 词表（含未设置的键）由服务端按官方文档派生；表单改动先攒成 edits，
 * 一次 PUT 落到活文件并同步激活快照。切换快照与漂移都先弹 diff 再落盘。
 */
export function HarnessConfigPanel({
  harness,
  projectId,
  onDirtyCount,
  controlledFile,
  variant = 'full',
  onOpenEditor,
  onFileChange,
}: {
  /** 资源管理页的 harness 页签（'all' 时取第一个有配置面的）。 */
  harness: Harness | 'all';
  /** global 视图没有项目（project 档不出现）。 */
  projectId: number | null;
  /** 未保存草稿处数上提（抽屉头徽标与关闭确认用）；null = 无未保存改动。 */
  onDirtyCount?: (n: number | null) => void;
  /** 受控档位（抽屉跟随主页面档位时下发；undefined = 组件自管，照旧默认）。 */
  controlledFile?: ConfigFileId;
  /**
   * 面板形态：full = 完整编辑（配置树/raw/保存——抽屉用）；manage = 主页面形态，
   * 只管档位、漂移与快照备份，编辑入口收进「查看与编辑」按钮（编辑走抽屉）。
   */
  variant?: 'full' | 'manage';
  /** manage 形态的「查看与编辑」按钮回调。 */
  onOpenEditor?: () => void;
  /** manage 形态受控档位的切换回调（与 controlledFile 配对）。 */
  onFileChange?: (file: ConfigFileId) => void;
}) {
  const t = useT();
  const harnessCatalog = useHarnessCatalog();
  const c = useHarnessConfig({ harness, projectId, controlledFile, variant, onDirtyCount });
  const { target, catalog, view, fb } = c;

  if (!target) {
    return (
      <div className="rounded-xl border border-dashed border-edge/[0.1] bg-neutral-900/40 p-8 text-center">
        <FileWarning className="mx-auto h-8 w-8 text-neutral-600" />
        <p className="mt-3 text-sm text-neutral-300">{t('cfg.unsupportedHint')}</p>
      </div>
    );
  }

  if (catalog && !catalog.supported) {
    return (
      <div className="rounded-xl border border-dashed border-edge/[0.1] bg-neutral-900/40 p-8 text-center">
        <FileWarning className="mx-auto h-8 w-8 text-neutral-600" />
        <p className="mt-3 text-sm text-neutral-300">
          {t('cfg.unsupported', { harness: harnessCatalog.labelOf(target) })}
        </p>
        <p className="mt-1 text-xs text-neutral-500">{t('cfg.unsupportedHint')}</p>
      </div>
    );
  }

  if (!catalog || !view) {
    if (c.displayError) {
      return (
        <div className="rounded-xl border border-edge/[0.06] bg-neutral-900/40 p-6 text-center text-xs text-neutral-500">
          {c.displayError}
        </div>
      );
    }
    // 首拉未回 = 同形状骨架：档位 chip 行 + 落点行 + 内容块（不用「…」，形状跳变刺眼）
    return (
      <div className="space-y-3">
        <div className="flex items-center gap-2">
          <div className="flex gap-1">
            {[0, 1].map((i) => (
              <Skeleton key={i} className="h-7 w-16 rounded-lg" />
            ))}
          </div>
          <Skeleton className="h-3 w-64" />
        </div>
        <Skeleton className="h-40 w-full rounded-xl" />
      </div>
    );
  }

  // 项目的这一页只管项目自己的两份；用户级与全局键只在全局页里出现
  const inProject = projectId != null;
  const files = catalog.files.filter((f) =>
    inProject ? f.id === 'project' || f.id === 'projectLocal' : f.id === 'user' || f.id === 'global',
  );

  // 该 harness 无项目级配置文件（如 agy 只有 user/global）：占位说明，不摆空面板
  if (inProject && files.length === 0) {
    return (
      <div className="rounded-lg border border-edge/[0.06] bg-neutral-900/40 px-3 py-4 text-center text-xs text-neutral-500">
        {t('cfg.noProjectFiles')}
      </div>
    );
  }

  return (
    <div className="space-y-3">
      <HarnessConfigHeader
        files={files}
        view={view}
        file={c.file}
        controlledFile={controlledFile}
        manage={c.manage}
        onSelectFile={onFileChange ?? c.setFile}
        dirty={c.dirty}
        fb={fb}
        onShowPendingDiff={() => void c.showPendingDiff()}
        onResetDraft={() => c.setDraft(null)}
        onSave={() => void c.save()}
        onLoad={() => void c.load()}
        onOpenEditor={onOpenEditor}
      />

      {c.displayError && <p className="text-11 text-red-400">{t('cfg.saveFailed', { error: c.displayError })}</p>}

      {/* 漂移：先看差异；两个方向都要过 diff 确认——文件→基线（采纳外部改动）与 基线→文件（恢复到差异之前） */}
      {view.drifted && (
        <div className="flex flex-wrap items-center gap-2 rounded-xl border border-amber-500/30 bg-amber-500/[0.06] px-3 py-2">
          <FileWarning className="h-4 w-4 text-amber-400" />
          <span className="text-xs text-amber-200">{t('cfg.drift')}</span>
          <span className="text-11 text-neutral-500">{t('cfg.driftHint')}</span>
          <div className="ml-auto flex items-center gap-2">
            <button
              onClick={() =>
                c.setDiffState({
                  title: t('cfg.diffTitle'),
                  beforeLabel: t('cfg.diffProfile'),
                  afterLabel: t('cfg.diffLive'),
                  before: view.activeText ?? '',
                  after: view.liveText,
                  acceptKey: 'cfg.driftAccept',
                  onAccept: () => void c.profileAction({ action: 'acceptDrift', id: view.activeId }),
                })
              }
              className="rounded-md bg-neutral-800 px-2 py-1 text-11 text-neutral-200 hover:bg-neutral-700"
            >
              {t('cfg.driftDiff')}
            </button>
            <button
              disabled={fb.stateOf('cfg-restore-baseline') === 'loading'}
              onClick={() => void c.restoreBaseline()}
              className="rounded-md bg-amber-500/20 px-2 py-1 text-11 text-amber-200 hover:bg-amber-500/30 disabled:opacity-40"
            >
              <FeedbackIcon state={fb.stateOf('cfg-restore-baseline')} className="h-3 w-3" />
              {t('cfg.driftRestore')}
            </button>
          </div>
        </div>
      )}

      <ConfigVault
        profiles={view.profiles}
        activeId={view.activeId}
        enabled={files.find((f) => f.id === c.file)?.profiles ?? false}
        backups={view.backups}
        stateOf={fb.stateOf}
        onCompareProfile={(id) => void c.compareTo('profile', { id })}
        onCompareBackup={(backupId) => void c.compareTo('backup', { backupId })}
        onCompareDisk={() => void c.compareTo('live', {})}
        onSaveInto={(id) => void c.saveInto(id)}
        onCreate={(name) => void c.saveInto(null, name)}
        onRename={(id, name) => void c.profileAction({ action: 'rename', id, name }, `cfg-rename:${id}`)}
        onDuplicate={(id) => void c.profileAction({ action: 'duplicate', id }, `cfg-dup:${id}`)}
        onRemove={(id) => void c.profileAction({ action: 'remove', id }, `cfg-remove:${id}`)}
      />

      {/* 编辑区（配置树/raw）只在 full 形态出现——manage 主页面只管档位/漂移/快照备份 */}
      {!c.manage && (
        <HarnessConfigEditor
          catalog={catalog}
          query={c.query}
          setQuery={c.setQuery}
          filter={c.filter}
          setFilter={c.setFilter}
          rawMode={c.rawMode}
          setRawMode={c.setRawMode}
          rawText={c.rawText}
          setRawText={c.setRawText}
          rawInvalid={c.rawInvalid}
          rawDirty={c.rawDirty}
          values={c.values}
          tree={c.tree}
          treeHandlers={c.treeHandlers}
          modelOptions={c.modelOptions}
          collapseSignal={c.collapseSignal}
          setAllOpen={c.setAllOpen}
          commitRawToDraft={c.commitRawToDraft}
          save={c.save}
          fb={fb}
          currentValue={c.currentValue}
          setEdit={c.setEdit}
        />
      )}

      {c.diffState && (
        <HarnessConfigDiffDialog diffState={c.diffState} onClose={() => c.setDiffState(null)} />
      )}
    </div>
  );
}
