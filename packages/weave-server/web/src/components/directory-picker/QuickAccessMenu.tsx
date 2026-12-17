import { useEffect } from 'react';
import { useT } from '@/i18n/I18nProvider';
import { menuPos } from '@/lib/font-scale';
import { FolderPlus, ListX } from 'lucide-react';
import type { QuickMenu } from './helpers';

interface QuickAccessMenuProps {
  menu: QuickMenu;
  quickAccess: string[];
  onAdd: (path: string) => void;
  onRemove: (path: string) => void;
  onClose: () => void;
}

/** 右键菜单：行「加入快速访问」／快访自定义项「移除」。 */
export function QuickAccessMenu({
  menu,
  quickAccess,
  onAdd,
  onRemove,
  onClose,
}: QuickAccessMenuProps) {
  const t = useT();

  // 右键菜单：点外面 / 再一次右键 / 滚动 / 缩放都收。
  useEffect(() => {
    const dismiss = (e: Event): void => {
      if ((e.target as HTMLElement | null)?.closest?.('[data-quick-menu]')) return;
      onClose();
    };
    const close = (): void => onClose();
    window.addEventListener('pointerdown', dismiss, true);
    window.addEventListener('contextmenu', dismiss, true);
    window.addEventListener('wheel', close, { capture: true, passive: true });
    window.addEventListener('resize', close);
    return () => {
      window.removeEventListener('pointerdown', dismiss, true);
      window.removeEventListener('contextmenu', dismiss, true);
      window.removeEventListener('wheel', close, true);
      window.removeEventListener('resize', close);
    };
  }, [onClose]);

  return (
    <div
      data-quick-menu
      className="fixed z-[66] w-44 rounded-lg border border-edge/[0.1] bg-neutral-900 py-1 shadow-mac"
      style={{
        // 全程 CSS 域（量纲纪律见 lib/font-scale.ts）。
        ...menuPos(menu.x, menu.y, 176, 96),
      }}
      onClick={(e) => e.stopPropagation()}
    >
      {menu.addPath !== undefined && (
        <button
          type="button"
          onClick={() => {
            onAdd(menu.addPath!);
            onClose();
          }}
          className="flex w-full items-center gap-1.5 px-2.5 py-1 text-left text-11 text-neutral-200 hover:bg-edge/[0.06]"
        >
          <FolderPlus className="h-3 w-3 text-neutral-500" />
          {quickAccess.includes(menu.addPath)
            ? t('picker.quickAlready')
            : t('picker.quickAdd')}
        </button>
      )}
      {menu.removePath !== undefined && (
        <button
          type="button"
          onClick={() => {
            onRemove(menu.removePath!);
            onClose();
          }}
          className="flex w-full items-center gap-1.5 px-2.5 py-1 text-left text-11 text-neutral-200 hover:bg-edge/[0.06]"
        >
          <ListX className="h-3 w-3 text-neutral-500" />
          {t('picker.quickRemove')}
        </button>
      )}
    </div>
  );
}
