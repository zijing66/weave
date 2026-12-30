import { ChevronLeft, Loader2 } from 'lucide-react';
import type { ProjectFileEntry } from '@/lib/api';
import { useT } from '@/i18n/I18nProvider';
import { Tooltip } from '@/components/ui/tooltip';
import { IMAGE_EXT, documentKindOf, previewKindOf } from '@/components/file-browser/preview-kind';
import { FilePreviewChildren, FilePreviewImage, FilePreviewText } from '@/components/file-browser/FilePreviewParts';
import { PreviewFindBar, PreviewFindButtons } from '@/components/file-browser/PreviewFindBar';
import type { PreviewFindController } from '@/components/file-browser/useCodePreviewFind';
import type { DirPreview, FilePreview } from '@/components/file-browser/types';
import { OfficePreviewUrl } from '@/components/file-browser/OfficePreview';
import { DownloadButton } from '@/components/ui/download-button';
import { projectDownloadUrl } from '@/lib/file-download';
import { api } from '@/lib/api';

/** 第三栏预览：目录子项 / 图片 / 只读代码视图 + 查找跳行条 + 底部落定条。 */
export function FilePickerPreview({
  isDesktop,
  projectId,
  settled,
  preview,
  sub,
  current,
  searching,
  linesSupported,
  dirSupported,
  lines,
  busy,
  findCtrl,
  onBack,
  onGutterClick,
  onPickCurrent,
}: {
  isDesktop: boolean;
  projectId: number;
  settled: ProjectFileEntry | null;
  preview: FilePreview | null;
  sub: DirPreview | null;
  current: ProjectFileEntry | undefined;
  searching: boolean;
  linesSupported: boolean;
  dirSupported: boolean;
  lines: { start: number; end: number } | null;
  busy: boolean;
  findCtrl: PreviewFindController;
  onBack: () => void;
  onGutterClick: (line: number) => void;
  onPickCurrent: () => void;
}) {
  const t = useT();
  const { viewRef } = findCtrl;
  const rangeText = lines
    ? lines.start === lines.end
      ? t('tasks.fileLineAt', { n: lines.start })
      : t('tasks.fileLineRange', { from: lines.start, to: lines.end })
    : null;

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col">
      <div className="flex shrink-0 items-center gap-1.5 border-b border-edge/[0.06] px-2 py-1">
        {!isDesktop && (
          <Tooltip label={t('tasks.fileBack')}>
            <button
              type="button"
              aria-label={t('tasks.fileBack')}
              onClick={onBack}
              className="rounded p-0.5 text-neutral-400 hover:text-neutral-100"
            >
              <ChevronLeft className="h-3.5 w-3.5" />
            </button>
          </Tooltip>
        )}
        <span
          className="min-w-0 flex-1 truncate font-mono text-11 text-neutral-300"
          title={searching ? settled?.path : undefined}
        >
          {(searching ? settled?.path : settled?.name) ?? ''}
        </span>
        {settled?.kind === 'file' && (
          <DownloadButton url={projectDownloadUrl(projectId, settled.path)} name={settled.name} />
        )}
        {settled?.kind === 'file' &&
          previewKindOf(settled.name) === 'text' &&
          preview?.path === settled.path &&
          preview.text != null && <PreviewFindButtons controller={findCtrl} />}
      </div>
      {/* 查找 / 跳到行：自己这一条，不留 CodeMirror 那个带替换的面板。
          预览是只读的，ESC 先收它、再关整个选择器。 */}
      <PreviewFindBar controller={findCtrl} />
      {settled?.kind === 'dir' ? (
        // 第三栏选中目录时列它的直接子项：**只读**，进入仍归第二栏（双击 / →），
        // 两栏都能下钻会打架。列不下就明说还有多少（不假装列全了）。
        <FilePreviewChildren
          entries={sub?.dir === settled.path ? sub.entries : []}
          loading={sub?.dir !== settled.path}
        />
      ) : settled && IMAGE_EXT.test(settled.name) ? (
        <FilePreviewImage projectId={projectId} entry={settled} />
      ) : settled && previewKindOf(settled.name) === 'iframe' ? (
        <iframe
          key={settled.path}
          src={api.projectFileUrl(projectId, settled.path)}
          title={settled.name}
          className="min-h-0 flex-1 border-0 bg-white"
        />
      ) : settled && previewKindOf(settled.name) === 'document' ? (
        documentKindOf(settled.name) === 'pdf' ? (
          <iframe
            key={settled.path}
            src={api.projectFileUrl(projectId, settled.path)}
            title={settled.name}
            className="min-h-0 flex-1 border-0 bg-white"
          />
        ) : (
          <OfficePreviewUrl
            key={settled.path}
            name={settled.name}
            url={api.projectFileUrl(projectId, settled.path)}
          />
        )
      ) : settled?.kind === 'file' && previewKindOf(settled.name) === 'download' ? (
        <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 p-3">
          <p className="text-11 text-neutral-500">{t('tasks.fileDownloadHint')}</p>
          <DownloadButton url={projectDownloadUrl(projectId, settled.path)} name={settled.name} variant="label" />
        </div>
      ) : settled?.kind === 'file' ? (
        <FilePreviewText
          entry={settled}
          preview={preview}
          lines={lines}
          viewRef={viewRef}
          onGutterClick={onGutterClick}
        />
      ) : (
        <div className="min-h-0 flex-1" />
      )}
      {/* 底条：行选区 + 落定钮。行号在这条里只是一个「选了几行」的读数，
          真正贴进 prompt 的表达式由服务端按 harness 文法算。 */}
      {current && (current.kind === 'file' || dirSupported) && (
        <div className="flex shrink-0 items-center gap-2 border-t border-edge/[0.06] px-2 py-1.5">
          <span className="min-w-0 flex-1 truncate text-10 text-neutral-500">
            {current.kind === 'dir' ? (
              t('tasks.fileSubCount', { n: sub?.dir === current.path ? sub.total : 0 })
            ) : (
              <>
                {preview?.truncated && (
                  <span className="mr-1 text-amber-500/80">{t('tasks.fileTruncatedNote')}</span>
                )}
                {rangeText ?? (linesSupported ? t('tasks.fileLineHint') : '')}
              </>
            )}
          </span>
          {/* 桌面这条钮与「双击 / Enter 落定」重复，只留给触屏：那边没有
              Enter、双击也不进预览，不摆一枚钮就无路可走（§11）。 */}
          <button
            type="button"
            disabled={busy || (current.kind === 'file' && preview?.text == null)}
            onClick={onPickCurrent}
            className="hidden shrink-0 items-center gap-1 rounded bg-blue-500/20 px-2 py-1 text-11 text-blue-200 transition-colors hover:bg-blue-500/30 disabled:opacity-40 max-lg:flex"
          >
            {busy && <Loader2 className="h-3 w-3 animate-spin" />}
            {current.kind === 'dir'
              ? t('tasks.fileInsertDir')
              : rangeText
                ? t('tasks.fileInsertLines')
                : t('tasks.fileInsert')}
          </button>
        </div>
      )}
    </div>
  );
}
