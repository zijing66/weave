import { useEffect, useState } from 'react';
import type { ProjectRow } from '@/lib/api';
import type { ActionState } from '@/lib/action-feedback';
import { useT } from '@/i18n/I18nProvider';
import { Dialog } from '@/components/ui/dialog';
import { ConfirmDialog } from '@/components/ConfirmDialog';
import { Tooltip } from '@/components/ui/tooltip';
import { FeedbackIcon } from '@/components/FeedbackIcon';
import { Archive, ArchiveRestore, Check, Trash2 } from 'lucide-react';

/**
 * 归档项目弹窗 — portal 到 body（同右键菜单：侧栏 .frosted 会裁剪 fixed 后代）。
 * 3 列卡片网格；恢复最后一个后列表空 → 自动收弹窗。勾选态下点恢复/单删不动勾选。
 */
export function ArchivedProjectsDialog({
  open,
  onClose,
  archivedProjects,
  onRestore,
  onDelete,
  onDeleteMany,
  restoreStateOf,
}: {
  open: boolean;
  onClose: () => void;
  archivedProjects: ProjectRow[];
  onRestore?: (p: ProjectRow) => void;
  onDelete?: (p: ProjectRow) => void;
  onDeleteMany?: (ps: ProjectRow[]) => void;
  restoreStateOf?: (projectId: number) => ActionState;
}) {
  const t = useT();
  // 归档弹窗勾选集（批量删除）：卡片点击切换勾选；勾选态下点恢复/单删不动勾选
  const [checkedIds, setCheckedIds] = useState<Set<number>>(new Set());
  // 待确认永久删除的归档项目（删除确认弹窗复用同一 ConfirmDialog 形）
  const [deleteTarget, setDeleteTarget] = useState<ProjectRow | null>(null);
  // 批量删除确认弹窗开合
  const [batchDeleteOpen, setBatchDeleteOpen] = useState(false);

  const toggleChecked = (id: number): void =>
    setCheckedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  const allChecked = archivedProjects.length > 0 && archivedProjects.every((p) => checkedIds.has(p.id));

  // 恢复最后一个归档项目后列表空 → 自动收弹窗（不留死态）；弹窗开合顺手清勾选
  useEffect(() => {
    if (open && archivedProjects.length === 0) onClose();
  }, [open, archivedProjects.length, onClose]);
  useEffect(() => {
    if (!open) setCheckedIds(new Set());
  }, [open]);

  return (
    <>
      <Dialog
        open={open}
        onClose={onClose}
        width={680}
        className="max-h-full"
        icon={<Archive className="h-4 w-4 text-neutral-400" />}
        title={t('project.archivedSection')}
        headerExtra={
          <>
            <span className="text-xs text-neutral-500">{archivedProjects.length}</span>
            <label className="ml-4 inline-flex cursor-pointer items-center gap-1.5 text-11 text-neutral-400 select-none">
              <input
                type="checkbox"
                checked={allChecked}
                onChange={() =>
                  setCheckedIds(allChecked ? new Set() : new Set(archivedProjects.map((p) => p.id)))
                }
                className="h-3 w-3 accent-blue-500"
              />
              {t('project.selectAll')}
            </label>
            {checkedIds.size > 0 && (
              <button
                type="button"
                onClick={() => setBatchDeleteOpen(true)}
                className="inline-flex items-center gap-1.5 rounded-lg border border-red-500/30 bg-red-500/10 px-2.5 py-1 text-11 text-red-400 transition-colors hover:border-red-500/50 hover:bg-red-500/20"
              >
                <Trash2 className="h-3 w-3" />
                {t('project.delete')} ({checkedIds.size})
              </button>
            )}
          </>
        }
        bodyClassName="p-4"
      >
        <div className="grid grid-cols-3 gap-3">
          {archivedProjects.map((p) => (
            <div
              key={p.id}
              role="checkbox"
              aria-checked={checkedIds.has(p.id)}
              onClick={() => toggleChecked(p.id)}
              className={`flex cursor-pointer flex-col gap-2 rounded-xl border p-3 transition-colors ${
                checkedIds.has(p.id)
                  ? 'border-blue-500/50 bg-blue-500/[0.06]'
                  : 'border-edge/[0.06] bg-neutral-900/50 hover:border-edge/[0.16]'
              }`}
            >
              <div className="flex items-center gap-2">
                <span
                  className={`inline-flex h-3.5 w-3.5 shrink-0 items-center justify-center rounded border transition-colors ${
                    checkedIds.has(p.id)
                      ? 'border-blue-500 bg-blue-500 text-white'
                      : 'border-neutral-600'
                  }`}
                >
                  {checkedIds.has(p.id) && <Check className="h-2.5 w-2.5" />}
                </span>
                <Tooltip label={p.name} className="min-w-0">
                  <span className="block truncate text-sm text-neutral-200">{p.name}</span>
                </Tooltip>
              </div>
              <Tooltip label={p.path} className="min-w-0">
                <p className="truncate text-11 text-neutral-500">{p.path}</p>
              </Tooltip>
              {p.archivedAt && (
                <p className="text-11 text-neutral-600">
                  {t('project.archivedOn', { date: new Date(p.archivedAt).toLocaleString() })}
                </p>
              )}
              <div className="mt-auto flex gap-2">
                <Tooltip label={t('project.restoreTooltip')} className="flex-1 min-w-0">
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      onRestore?.(p);
                    }}
                    className="w-full inline-flex items-center justify-center gap-1.5 rounded-lg border border-edge/[0.08] bg-edge/[0.03] px-2.5 py-1.5 text-xs text-neutral-300 transition-colors hover:border-edge/[0.16] hover:bg-edge/[0.08] hover:text-neutral-100"
                  >
                    <FeedbackIcon
                      state={restoreStateOf?.(p.id) ?? 'idle'}
                      className="h-3.5 w-3.5"
                      icon={<ArchiveRestore className="h-3.5 w-3.5" />}
                    />
                    {t('project.restore')}
                  </button>
                </Tooltip>
                <Tooltip label={t('project.delete')}>
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      setDeleteTarget(p);
                    }}
                    aria-label={t('project.delete')}
                    className="inline-flex items-center justify-center rounded-lg border border-edge/[0.08] bg-edge/[0.03] px-2.5 py-1.5 text-xs text-neutral-500 transition-colors hover:border-red-500/40 hover:bg-red-500/10 hover:text-red-400"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                  </button>
                </Tooltip>
              </div>
            </div>
          ))}
        </div>
      </Dialog>

      {/* 永久删除确认弹窗：不可逆，文案明示 */}
      <ConfirmDialog
        open={deleteTarget !== null}
        title={t('project.delete')}
        message={deleteTarget ? t('project.deleteConfirm', { name: deleteTarget.name }) : ''}
        confirmLabel={t('project.delete')}
        onConfirm={() => {
          if (deleteTarget) onDelete?.(deleteTarget);
        }}
        onClose={() => setDeleteTarget(null)}
      />

      {/* 批量删除确认弹窗 */}
      <ConfirmDialog
        open={batchDeleteOpen}
        title={t('project.delete')}
        message={t('project.deleteBatchConfirm', { n: checkedIds.size })}
        confirmLabel={`${t('project.delete')} (${checkedIds.size})`}
        onConfirm={() => {
          const targets = archivedProjects.filter((p) => checkedIds.has(p.id));
          setBatchDeleteOpen(false);
          if (targets.length > 0) onDeleteMany?.(targets);
        }}
        onClose={() => setBatchDeleteOpen(false)}
      />
    </>
  );
}
