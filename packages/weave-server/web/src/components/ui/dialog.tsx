import type { CSSProperties, ReactNode } from 'react';
import { X } from 'lucide-react';
import { useT } from '@/i18n/I18nProvider';
import { cn } from '@/lib/utils';
import { Overlay } from './overlay';
import { Tooltip } from './tooltip';

export function dialogWidthStyle(width: number | string): CSSProperties {
  return { width: typeof width === 'number' ? `${width}px` : width };
}

interface DialogProps {
  open: boolean;
  onClose: () => void;
  title?: ReactNode;
  icon?: ReactNode;
  headerExtra?: ReactNode;
  footer?: ReactNode;
  width?: number | string;
  zIndex?: number;
  showClose?: boolean;
  className?: string;
  bodyClassName?: string;
  dismissible?: boolean;
  closeOnBackdrop?: boolean;
  children: ReactNode;
}

/**
 * 模态对话框基元：标题栏（图标 / 标题 / 附加信息 / 关闭键）+ 可滚动主体 + 底部操作区。
 * 沿用 ConfirmDialog / DiffDialog 的面板样式；遮罩、返回键与 Esc 归 Overlay。
 */
export function Dialog({
  open,
  onClose,
  title,
  icon,
  headerExtra,
  footer,
  width = 380,
  zIndex = 50,
  showClose = true,
  className,
  bodyClassName,
  dismissible,
  closeOnBackdrop,
  children,
}: DialogProps) {
  const t = useT();
  const hasHeader = title != null || icon != null || headerExtra != null || showClose;

  return (
    <Overlay open={open} onClose={onClose} zIndex={zIndex} dismissible={dismissible} closeOnBackdrop={closeOnBackdrop}>
      <div
        style={dialogWidthStyle(width)}
        className={cn(
          'max-w-full max-h-[86%] rounded-2xl border border-edge/[0.08] bg-neutral-900 shadow-mac overflow-hidden flex flex-col',
          className,
        )}
      >
        {hasHeader && (
          <header className="h-11 shrink-0 flex items-center gap-2 px-4 border-b border-edge/[0.06] frosted">
            {icon}
            {title != null && (
              <span className="min-w-0 truncate text-sm font-semibold text-neutral-200">{title}</span>
            )}
            {headerExtra}
            {showClose && (
              <Tooltip label={t('common.close')} className="ml-auto">
                <button
                  onClick={onClose}
                  className="p-1 rounded text-neutral-500 hover:text-neutral-200 hover:bg-neutral-800"
                >
                  <X className="h-4 w-4" />
                </button>
              </Tooltip>
            )}
          </header>
        )}
        <div className={cn('flex-1 min-h-0 overflow-auto px-4 py-3', bodyClassName)}>{children}</div>
        {footer != null && (
          <footer className="shrink-0 border-t border-edge/[0.06] px-4 py-2.5 flex items-center justify-end gap-2 frosted">
            {footer}
          </footer>
        )}
      </div>
    </Overlay>
  );
}
