import { useEffect, type Dispatch, type RefObject, type SetStateAction } from 'react';
import { settledUploads, type StagedFile } from './attach';
import {
  applyDraftSnapshot,
  draftSnapshotOf,
  handoffDraft,
  serializeDraft,
  takeHandoffDraft,
} from './draft-editor';
import type { useDraftEditor } from './use-draft-editor';

/**
 * 跨窗草稿交接（主窗 ↔ 弹出框架页）：草稿真源在本窗 sessionStorage，跨窗不通
 * ——弹出/切回时这扇把草稿快照经 localStorage 递一次（handoffDraft），对方
 * 「变为可见」的那一拍读走并落回它自己的账。读走即删、键带 sessionId 防串；
 * 本窗已有草稿时不覆盖（交接只补空窗）。
 */
export function useConvDraftHandoff(deps: {
  sessionId: string;
  minimized: boolean;
  draftRef: RefObject<HTMLDivElement | null>;
  buildChip: ReturnType<typeof useDraftEditor>['buildChip'];
  buildCmdChip: ReturnType<typeof useDraftEditor>['buildCmdChip'];
  buildAttachChip: ReturnType<typeof useDraftEditor>['buildAttachChip'];
  buildSessionChip: ReturnType<typeof useDraftEditor>['buildSessionChip'];
  buildProjectChip: ReturnType<typeof useDraftEditor>['buildProjectChip'];
  setDraft: (text: string) => void;
  staged: StagedFile[];
  setStaged: Dispatch<SetStateAction<StagedFile[]>>;
}) {
  const {
    sessionId,
    minimized,
    draftRef,
    buildChip,
    buildCmdChip,
    buildAttachChip,
    buildSessionChip,
    buildProjectChip,
    setDraft,
    staged,
    setStaged,
  } = deps;

  useEffect(() => {
    if (minimized) return;
    if ((draftRef.current?.textContent ?? '').length > 0) return;
    const snap = takeHandoffDraft(sessionId);
    if (!snap) return;
    const el = draftRef.current;
    if (!el) return;
    applyDraftSnapshot(el, snap, buildChip, buildCmdChip, buildAttachChip, buildSessionChip, buildProjectChip);
    setDraft(serializeDraft(el));
    if (snap.staged.length > 0)
      setStaged(
        snap.staged.map((u) => ({
          key: `d:${u.id}`,
          name: u.name,
          mediaType: u.mediaType,
          size: u.size ?? 0,
          progress: 1,
          state: 'done' as const,
          upload: u,
        })),
      );
    // 只在「变为可见」这一拍跑；build* 每渲染新引用，不进依赖
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [minimized, sessionId]);

  /** 弹出/切回按钮共用：把当前草稿递给对方窗（空草稿也递 = 清掉对方旧账）。 */
  const handoffCurrentDraft = (): void => {
    handoffDraft(
      sessionId,
      draftSnapshotOf(draftRef.current, settledUploads(staged)),
    );
  };

  return { handoffCurrentDraft };
}
