import { createPortal } from 'react-dom';
import type { RefObject } from 'react';
import { api } from '@/lib/api';
import { useT } from '@/i18n/I18nProvider';
import { menuPos } from '@/lib/font-scale';
import { copyImage, copyText } from '@/lib/clipboard';
import { projectFileDragUrl } from '@/lib/file-drag';
import { projectDownloadUrl, startDownload } from '@/lib/file-download';
import { useActionFeedback } from '@/lib/action-feedback';
import { FeedbackIcon } from '@/components/FeedbackIcon';
import { Copy } from 'lucide-react';
import { joinAbsPath } from './entry-display';
import type { RowMenuState } from './useRowMenu';

interface FileRowMenuProps {
  menu: RowMenuState | null;
  menuRef: RefObject<HTMLDivElement | null>;
  activeProjectId: number;
  root: string;
  onClose: () => void;
}

/** 行右键菜单 — portal 到 body：弹窗容器的 overflow 会裁剪 fixed 后代。
 *  两项：复制绝对路径（文件/目录）+ 下载（仅文件）。 */
export function FileRowMenu({ menu, menuRef, activeProjectId, root, onClose }: FileRowMenuProps) {
  const t = useT();
  const fb = useActionFeedback();
  if (!menu) return null;

  return createPortal(
    // 不用 fetch 拼字节（认证 cookie 同域自动带上）。
    <div
      ref={menuRef}
      style={{
        // 全程 CSS 域（量纲纪律见 lib/font-scale.ts）。
        ...menuPos(menu.x, menu.y, 220, 128),
      }}
      className="fixed z-[65] w-52 rounded-lg border border-edge/[0.08] bg-neutral-900 shadow-mac py-1"
      onContextMenu={(e) => e.preventDefault()}
    >
      <p className="truncate px-3 pb-1 pt-0.5 text-10 text-neutral-500" title={menu.entry.path}>
        {menu.entry.name}
      </p>
      <button
        type="button"
        onClick={() => {
          void fb.run(
            'copy-row',
            async () => {
              const ok = await copyText(joinAbsPath(root, menu.entry.path));
              if (!ok) throw new Error('copy failed');
            },
            { fail: () => t('common.copyFailed') },
          );
          onClose();
        }}
        className="flex w-full items-center gap-1.5 px-3 py-1.5 text-left text-xs text-neutral-300 hover:bg-edge/[0.06] hover:text-neutral-100"
      >
        {t('tasks.fileCopyAbsPath')}
        <FeedbackIcon
          state={fb.stateOf('copy-row')}
          className="h-3 w-3"
          icon={<Copy className="h-3 w-3" />}
        />
      </button>
      {menu.entry.kind === 'file' && (
        <>
          <button
            type="button"
            onClick={() => {
              void fb.run(
                'copy-file',
                async () => {
                  const r = await api.copyProjectFile(activeProjectId, menu.entry.path);
                  if ('ok' in r) return;
                  // 异机回落：浏览器剪贴板只有图片能直写
                  const ext = menu.entry.name.slice(menu.entry.name.lastIndexOf('.') + 1).toLowerCase();
                  if (!['png', 'jpg', 'jpeg', 'gif', 'webp'].includes(ext)) {
                    throw new Error(t('tasks.fileCopyNotImage'));
                  }
                  const res = await fetch(projectFileDragUrl(activeProjectId, menu.entry.path));
                  if (!res.ok) throw new Error(String(res.status));
                  const r2 = await copyImage(() => res.blob());
                  if (r2 !== 'ok') throw new Error(t('tasks.fileCopyNotImage'));
                },
                { fail: () => t('common.copyFailed') },
              );
              onClose();
            }}
            className="flex w-full items-center gap-1.5 px-3 py-1.5 text-left text-xs text-neutral-300 hover:bg-edge/[0.06] hover:text-neutral-100"
          >
            {t('tasks.fileCopyFile')}
            <FeedbackIcon
              state={fb.stateOf('copy-file')}
              className="h-3 w-3"
              icon={<Copy className="h-3 w-3" />}
            />
          </button>
          <button
            type="button"
            onClick={() => {
              startDownload({ url: projectDownloadUrl(activeProjectId, menu.entry.path), name: menu.entry.name });
              onClose();
            }}
            className="flex w-full items-center px-3 py-1.5 text-left text-xs text-neutral-300 hover:bg-edge/[0.06] hover:text-neutral-100"
          >
            {t('tasks.fileDownload')}
          </button>
        </>
      )}
    </div>,
    document.body,
  );
}
