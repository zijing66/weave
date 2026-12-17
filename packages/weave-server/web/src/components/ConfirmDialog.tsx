import { TriangleAlert } from 'lucide-react';
import { useT } from '@/i18n/I18nProvider';
import { Dialog } from '@/components/ui/dialog';

interface ConfirmDialogProps {
  open: boolean;
  title: string;
  message: string;
  /** 确认键文案（动作词，如「归档项目」）。 */
  confirmLabel: string;
  onConfirm: () => void;
  onClose: () => void;
}

/**
 * 应用内确认弹窗：破坏性动作的替代 window.confirm（原生框样式不可控、阻塞主线程）。
 * 沿 SettingsModal 弹窗范式；确认键走红色警示样式，与「取消」并排。
 */
export function ConfirmDialog({
  open,
  title,
  message,
  confirmLabel,
  onConfirm,
  onClose,
}: ConfirmDialogProps) {
  const t = useT();
  return (
    <Dialog
      open={open}
      onClose={onClose}
      zIndex={65}
      icon={<TriangleAlert className="h-4 w-4 text-amber-400" />}
      title={title}
      bodyClassName="px-4 py-4"
      footer={
        <>
          <button
            onClick={onClose}
            className="rounded-lg bg-neutral-800 px-3 py-1.5 text-xs text-neutral-300 hover:bg-neutral-700"
          >
            {t('common.cancel')}
          </button>
          <button
            onClick={() => {
              onConfirm();
              onClose();
            }}
            className="rounded-lg bg-red-600 px-3 py-1.5 text-xs text-white hover:bg-red-500"
          >
            {confirmLabel}
          </button>
        </>
      }
    >
      <p className="text-xs leading-relaxed text-neutral-400">{message}</p>
    </Dialog>
  );
}
