import { createPortal } from 'react-dom';
import { Check, Copy, Download, FileCode, FileDiff, FileText, Gauge, Share2 } from 'lucide-react';
import { menuPos } from '@/lib/font-scale';
import { useT } from '@/i18n/I18nProvider';
import type { ConvEntry } from './conv-model';
import { MENU_H, MENU_W, type ConvMenu } from './conv-widgets';

/** 对话面板弹出菜单：气泡右键（进多选 / 改动汇总 / 用量）与底栏分享菜单。 */
export function ConvMenuPortal({
  menu,
  menuEntry,
  onEnterSelect,
  onOpenEdits,
  onOpenUsage,
  onCopyPicked,
  onShareImage,
  onExportMarkdown,
  onExportHtml,
  shareViaSheet,
}: {
  menu: ConvMenu;
  menuEntry: ConvEntry | undefined;
  onEnterSelect: (key: string) => void;
  onOpenEdits: (key: string) => void;
  onOpenUsage: (key: string) => void;
  onCopyPicked: () => void;
  onShareImage: (to: 'clipboard' | 'share' | 'download') => void;
  onExportMarkdown: () => void;
  onExportHtml: () => void;
  shareViaSheet: () => boolean;
}) {
  const t = useT();
  return createPortal(
    <div
      data-conv-menu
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
      {menu.kind === 'bubble' ? (
        <>
          <button
            type="button"
            onClick={() => onEnterSelect(menu.key)}
            className="flex w-full items-center gap-1.5 px-2.5 py-1 text-left text-11 text-neutral-200 hover:bg-edge/[0.06]"
          >
            <Check className="h-3 w-3 text-neutral-500" />
            {t('tasks.convSelect')}
          </button>
          {/* 汇总的是这一轮（锚所在轮：上一次回复 → 这一次回复）；「全部」在弹窗里切。
              只对宿主回复的气泡出：我方发送的没有改动可言。 */}
          {menuEntry?.role === 'assistant' && (
            <button
              type="button"
              onClick={() => onOpenEdits(menu.key)}
              className="flex w-full items-center gap-1.5 px-2.5 py-1 text-left text-11 text-neutral-200 hover:bg-edge/[0.06]"
            >
              <FileDiff className="h-3 w-3 text-neutral-500" />
              {t('tasks.editsTitle')}
            </button>
          )}
          <button
            type="button"
            onClick={() => onOpenUsage(menu.key)}
            className="flex w-full items-center gap-1.5 px-2.5 py-1 text-left text-11 text-neutral-200 hover:bg-edge/[0.06]"
          >
            <Gauge className="h-3 w-3 text-neutral-500" />
            {t('tasks.usageTitle')}
          </button>
        </>
      ) : (
        <>
          {/* 复制文本居首（2026-11-18 用户标注排序 1–6）：高频操作放最上，与
              「复制图片」同图标但语义不同——这是气泡文本（带时刻戳）。 */}
          <button
            type="button"
            onClick={onCopyPicked}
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
          <button
            type="button"
            onClick={onExportMarkdown}
            className="flex w-full items-center gap-1.5 px-2.5 py-1 text-left text-11 text-neutral-200 hover:bg-edge/[0.06]"
          >
            <FileText className="h-3 w-3 text-neutral-500" />
            {t('tasks.convShareMd')}
          </button>
          <button
            type="button"
            onClick={onExportHtml}
            className="flex w-full items-center gap-1.5 px-2.5 py-1 text-left text-11 text-neutral-200 hover:bg-edge/[0.06]"
          >
            <FileCode className="h-3 w-3 text-neutral-500" />
            {t('tasks.convShareHtml')}
          </button>
          {/* 系统分享面板（移动端把图发出去的正路）：有 Web Share 才出这项 */}
          {shareViaSheet() && (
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
