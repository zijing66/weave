import type { ReactNode } from 'react';
import {
  FileColumnsBrowser,
  FinderColumnList,
  MobileFadePanels,
} from '@/components/FileColumnsBrowser';
import type { FinderCol } from '@/components/file-browser/useFinderColumns';

/** 三栏骨架：桌面恒 3 栏（父级列 | 当前操作列 | 预览），窄屏渐入渐出双面板。 */
export function FilePickerColumns({
  isDesktop,
  screen,
  dir,
  rootLabel,
  finderCols,
  leftW,
  setLeftW,
  previewW,
  setPreviewW,
  onOpenParent,
  list,
  listPane,
  previewPane,
}: {
  isDesktop: boolean;
  screen: 'list' | 'preview';
  dir: string;
  rootLabel: string;
  finderCols: FinderCol[];
  leftW: number;
  setLeftW: (w: number) => void;
  previewW: number;
  setPreviewW: (w: number) => void;
  onOpenParent: (path: string) => void;
  list: ReactNode;
  listPane: ReactNode;
  previewPane: ReactNode;
}) {
  return (
    <div className="flex min-h-0 flex-1">
      {isDesktop ? (
        <FileColumnsBrowser
          parentCol={
            finderCols.length > 0 ? (
              <FinderColumnList
                entries={finderCols[0]!.entries}
                loading={finderCols[0]!.loading}
                activePath={dir}
                onOpen={onOpenParent}
              />
            ) : null
          }
          parentRootLabel={rootLabel}
          middleCol={listPane}
          previewCol={previewPane}
          leftW={leftW}
          onLeftResize={(d) => setLeftW(leftW + d)}
          previewW={previewW}
          onPreviewResize={(d) => setPreviewW(previewW - d)}
        />
      ) : (
        /* 窄屏：可操作屏 = 列表 / 预览两态轮换（选中文件进预览屏操作），
           左栏（父目录列）是提示层不可点；进子目录后才有左栏。 */
        <MobileFadePanels
          active={screen === 'preview' ? 'preview' : 'list'}
          hasLeft={dir !== '' && finderCols.length > 0}
        >
          <div className="flex min-h-0 min-w-0 flex-1 flex-col">
            {dir !== '' && finderCols.length > 0 ? (
              <FinderColumnList
                entries={finderCols[0]!.entries}
                loading={finderCols[0]!.loading}
                activePath={dir}
                onOpen={onOpenParent}
              />
            ) : (
              list
            )}
          </div>
          <div className="flex min-h-0 min-w-0 flex-1 flex-col">{listPane}</div>
          {previewPane}
        </MobileFadePanels>
      )}
    </div>
  );
}
