import { useCallback, useState } from 'react';
import { api, type MoveStatus, type ProjectRow } from '@/lib/api';
import { useT } from '@/i18n/I18nProvider';
import { useToast } from '@/components/Toast';
import { errorText } from '@/lib/action-feedback';
import { DirectoryPickerModal } from '@/components/DirectoryPickerModal';
import { MoveOverlay } from '@/components/MoveOverlay';
import { ConfirmDialog } from '@/components/ConfirmDialog';

/**
 * 项目迁移：确认弹窗在 ProjectList，这里串「选目标目录 → 起约」；起约成功后
 * 进度/取消/完成弹窗全归 MoveOverlay（App 层常挂轮询），完成后二次确认删旧目录。
 */
export function useMoveProjectFlow({
  refreshProjects,
}: {
  refreshProjects: () => void;
}) {
  const t = useT();
  const { show } = useToast();
  const [movePickerFor, setMovePickerFor] = useState<ProjectRow | null>(null);
  const [moveSettledOldDir, setMoveSettledOldDir] = useState<{ name: string; path: string } | null>(
    null,
  );
  const startMigrate = useCallback((p: ProjectRow) => setMovePickerFor(p), []);
  const closePicker = useCallback(() => setMovePickerFor(null), []);
  const handleSettled = useCallback(
    (s: MoveStatus) => {
      refreshProjects();
      if (s.done && s.fromPath) setMoveSettledOldDir({ name: s.projectName ?? '', path: s.fromPath });
    },
    [refreshProjects],
  );
  const confirmMove = useCallback(
    (paths: string[]) => {
      const p = movePickerFor;
      setMovePickerFor(null);
      const dir = paths[0];
      if (!p || !dir) return;
      void api
        .moveProject(p.id, dir)
        .then(() => show('success', t('project.moveStarted', { name: p.name })))
        .catch((e) => show('error', t('project.moveFailed', { error: errorText(e) })));
    },
    [movePickerFor, show, t],
  );
  const closeOldDirConfirm = useCallback(() => setMoveSettledOldDir(null), []);
  const confirmDiscardOldDir = useCallback(() => {
    const old = moveSettledOldDir;
    setMoveSettledOldDir(null);
    if (!old) return;
    void api
      .discardOldProjectDir(old.path)
      .then(() => show('success', t('project.moveOldDirDeleted', { path: old.path })))
      .catch((e) => show('error', t('project.moveOldDirFailed', { error: errorText(e) })));
  }, [moveSettledOldDir, show, t]);

  return {
    movePickerFor,
    moveSettledOldDir,
    startMigrate,
    closePicker,
    handleSettled,
    confirmMove,
    closeOldDirConfirm,
    confirmDiscardOldDir,
  };
}

export type MoveProjectFlow = ReturnType<typeof useMoveProjectFlow>;

export function MoveProjectFlowHost({
  flow,
  projects,
}: {
  flow: MoveProjectFlow;
  projects: ProjectRow[];
}) {
  const t = useT();
  return (
    <>
      {/* 迁移目录：目标目录选择器（单选 = paths[0]）→ 起约；遮罩由 MoveOverlay 接管 */}
      <DirectoryPickerModal
        open={flow.movePickerFor !== null}
        existingPaths={projects.map((p) => p.path)}
        onClose={flow.closePicker}
        onConfirm={flow.confirmMove}
      />
      {/* 迁移进度遮罩（App 层常挂，轮询自动显隐；可退出三层在其内部） */}
      <MoveOverlay onSettled={flow.handleSettled} />
      {/* 迁移完成后的旧目录清理确认（用户裁决：二次确认，不删就关掉） */}
      <ConfirmDialog
        open={flow.moveSettledOldDir !== null}
        title={t('project.moveOldDirTitle')}
        message={
          flow.moveSettledOldDir
            ? t('project.moveOldDirConfirm', {
                name: flow.moveSettledOldDir.name,
                path: flow.moveSettledOldDir.path,
              })
            : ''
        }
        confirmLabel={t('project.moveOldDirDelete')}
        onConfirm={flow.confirmDiscardOldDir}
        onClose={flow.closeOldDirConfirm}
      />
    </>
  );
}
