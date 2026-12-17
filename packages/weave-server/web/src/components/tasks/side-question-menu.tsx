import { createPortal } from 'react-dom';
import { Check, Copy, Download, Share2 } from 'lucide-react';
import type { SideQuestionRow } from '@/lib/api';
import { canShareImage } from '@/lib/clipboard';
import { menuPos } from '@/lib/font-scale';
import { useT } from '@/i18n/I18nProvider';
import { MENU_H, MENU_W, type SideMenu } from './side-question-model';

/** 旁路弹窗的弹出菜单（折叠条右键进多选 / 底栏分享的复制与下载）。挂 body 上
 *  按视口坐标定位，与对话面板同款。 */
export function SideQuestionMenu({
  menu,
  pickedRows,
  onCopy,
  onShareImage,
  onEnterSelect,
}: {
  menu: SideMenu;
  pickedRows: readonly SideQuestionRow[];
  onCopy: (rows: readonly SideQuestionRow[]) => void;
  onShareImage: (to: 'clipboard' | 'share' | 'download') => void;
  onEnterSelect: (id: number) => void;
}) {
  const t = useT();
  return createPortal(
    <div
      data-side-menu
      className="fixed z-[60] rounded-lg border border-edge/[0.1] bg-neutral-900 py-1 shadow-mac"
      style={
        menu.kind === 'share'
          ? {
              right: menu.right,
              ...(menu.up ? { bottom: menu.bottom } : { top: menu.top }),
            }
          : {
              // 全程 CSS 域（量纲纪律见 lib/font-scale.ts）。
              ...menuPos(menu.x, menu.y, MENU_W, MENU_H),
            }
      }
      onClick={(e) => e.stopPropagation()}
    >
      {menu.kind === 'row' ? (
        <button
          type="button"
          onClick={() => onEnterSelect(menu.id)}
          className="flex w-full items-center gap-1.5 px-2.5 py-1 text-left text-11 text-neutral-200 hover:bg-edge/[0.06]"
        >
          <Check className="h-3 w-3 text-neutral-500" />
          {t('tasks.convSelect')}
        </button>
      ) : (
        <>
          {/* 与对话面板分享菜单同序（2026-11-18 用户标注 1-6）：复制文本、
              复制图片、下载 PNG。旁路没有 HTML/Markdown 导出面。 */}
          <button
            type="button"
            onClick={() => onCopy(pickedRows)}
            className="flex w-full items-center gap-1.5 px-2.5 py-1 text-left text-11 text-neutral-200 hover:bg-edge/[0.06]"
          >
            <Copy className="h-3 w-3 text-neutral-500" />
            {t('tasks.convCopy')}
          </button>
          <button
            type="button"
            onClick={() => onShareImage('clipboard')}
            className="flex w-full items-center gap-1.5 px-2.5 py-1 text-left text-11 text-neutral-200 hover:bg-edge/[0.06]"
          >
            <Copy className="h-3 w-3 text-neutral-500" />
            {t('tasks.convShareCopy')}
          </button>
          <button
            type="button"
            onClick={() => onShareImage('download')}
            className="flex w-full items-center gap-1.5 px-2.5 py-1 text-left text-11 text-neutral-200 hover:bg-edge/[0.06]"
          >
            <Download className="h-3 w-3 text-neutral-500" />
            {t('tasks.convShareDownload')}
          </button>
          {canShareImage() && (
            <button
              type="button"
              onClick={() => onShareImage('share')}
              className="flex w-full items-center gap-1.5 px-2.5 py-1 text-left text-11 text-neutral-200 hover:bg-edge/[0.06]"
            >
              <Share2 className="h-3 w-3 text-neutral-500" />
              {t('tasks.convShareSheet')}
            </button>
          )}
        </>
      )}
    </div>,
    document.body,
  );
}
