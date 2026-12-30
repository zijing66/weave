import { useEffect, useRef } from 'react';
import { requeueSharedFiles, subscribeSharedFiles, takeSharedFiles } from '@/lib/share-target';
import type { StageFiles } from './attach';

/** 跨窗交接 / 系统分享进来的文件：到会话就送进暂存（与选择器、粘贴同一入口）。 */
export function useSharedFiles(deps: {
  sessionId: string;
  poppedOut?: boolean;
  stageFiles: StageFiles;
}): void {
  const { sessionId, poppedOut, stageFiles } = deps;
  const stageFilesRef = useRef(stageFiles);
  stageFilesRef.current = stageFiles;
  useEffect(() => {
    if (poppedOut) return;
    let cancelled = false;
    const deliver = (): void => {
      void takeSharedFiles(sessionId).then((files) => {
        if (files.length === 0) return;
        if (cancelled) {
          requeueSharedFiles(sessionId, files);
          return;
        }
        stageFilesRef.current(files);
      });
    };
    deliver();
    const unsubscribe = subscribeSharedFiles(sessionId, deliver);
    return () => {
      cancelled = true;
      unsubscribe();
    };
  }, [sessionId, poppedOut]);
}
