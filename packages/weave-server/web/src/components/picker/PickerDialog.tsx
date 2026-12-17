import type { ReactNode } from 'react';
import { ChevronLeft, X } from 'lucide-react';
import { useT } from '@/i18n/I18nProvider';
import { cn } from '@/lib/utils';
import { Overlay } from '@/components/ui/overlay';
import { Tooltip } from '@/components/ui/tooltip';

/**
 * 选择器弹窗壳：蒙版 + 面板 + 标题栏（返回 / 图标 / 标题 / 附加区 / 关闭）。
 * 只负责壳的几何与关闭键，内容由调用方组合；全尺寸文件浏览与穿梭选择器
 * 有自己的面板布局，不走这里。
 */
export function PickerDialog({
  open = true,
  onClose,
  title,
  icon,
  onBack,
  backLabel,
  closeLabel,
  closeDisabled = false,
  closeIcon,
  closeTooltip = true,
  closeTooltipSide,
  headerExtra,
  headerClassName = 'flex items-center justify-between gap-2 pb-2',
  titleClassName = 'min-w-0 flex-1 truncate text-xs font-medium text-neutral-200',
  panelClassName,
  zIndex,
  backdrop = 'bg-black/50',
  containerClassName = 'inset-0 flex items-center justify-center p-4',
  dismissible,
  closeOnBackdrop,
  stopPropagation,
  children,
}: {
  open?: boolean;
  onClose: () => void;
  title: ReactNode;
  icon?: ReactNode;
  onBack?: () => void;
  backLabel?: string;
  closeLabel?: string;
  closeDisabled?: boolean;
  closeIcon?: ReactNode;
  closeTooltip?: boolean;
  closeTooltipSide?: 'top' | 'bottom' | 'left' | 'right';
  headerExtra?: ReactNode;
  headerClassName?: string;
  titleClassName?: string;
  panelClassName?: string;
  zIndex?: number;
  backdrop?: boolean | string;
  containerClassName?: string;
  dismissible?: boolean;
  closeOnBackdrop?: boolean;
  stopPropagation?: boolean;
  children: ReactNode;
}) {
  const t = useT();
  const closeText = closeLabel ?? t('common.close');
  const closeButton = (
    <button
      type="button"
      aria-label={closeText}
      onClick={onClose}
      disabled={closeDisabled}
      className="shrink-0 rounded p-0.5 text-neutral-500 hover:text-neutral-200 disabled:opacity-50"
    >
      {closeIcon ?? <X className="h-3.5 w-3.5" />}
    </button>
  );
  const backButton = onBack ? (
    <button
      type="button"
      aria-label={backLabel}
      onClick={onBack}
      className="shrink-0 rounded p-0.5 text-neutral-400 hover:bg-edge/[0.06]"
    >
      <ChevronLeft className="h-3.5 w-3.5" />
    </button>
  ) : null;

  return (
    <Overlay
      open={open}
      onClose={onClose}
      zIndex={zIndex}
      backdrop={backdrop}
      containerClassName={containerClassName}
      dismissible={dismissible}
      closeOnBackdrop={closeOnBackdrop}
      stopPropagation={stopPropagation}
    >
      <div
        className={cn(
          'flex w-full max-w-sm flex-col rounded-xl border border-edge/[0.08] bg-neutral-900 p-3 shadow-mac',
          panelClassName,
        )}
      >
        <div className={headerClassName}>
          {backButton && (backLabel ? <Tooltip label={backLabel}>{backButton}</Tooltip> : backButton)}
          {icon}
          <p className={titleClassName}>{title}</p>
          {headerExtra}
          {closeTooltip ? (
            <Tooltip label={closeText} side={closeTooltipSide}>
              {closeButton}
            </Tooltip>
          ) : (
            closeButton
          )}
        </div>
        {children}
      </div>
    </Overlay>
  );
}
