import { Download } from 'lucide-react';
import { useT } from '@/i18n/I18nProvider';
import { cn } from '@/lib/utils';
import { Tooltip } from '@/components/ui/tooltip';
import { startDownload } from '@/lib/file-download';

/** 统一的文件下载入口：走页内分块下载管理器（IndexedDB + 传输面板进度）。 */
export function DownloadButton({
  url,
  name,
  variant = 'icon',
  label,
  className,
}: {
  url: string;
  name: string;
  variant?: 'icon' | 'label';
  label?: string;
  className?: string;
}) {
  const t = useT();
  const tooltip = label ?? t('common.download');
  const trigger = (): void => {
    startDownload({ url, name });
  };
  if (variant === 'label') {
    return (
      <button
        type="button"
        onClick={(e) => {
          e.stopPropagation();
          trigger();
        }}
        className={cn(
          'flex items-center gap-1.5 rounded border border-edge/[0.14] px-3 py-1.5 text-xs text-neutral-200 hover:bg-edge/[0.06]',
          className,
        )}
      >
        <Download className="h-3.5 w-3.5" />
        {t('common.download')}
      </button>
    );
  }
  return (
    <Tooltip label={tooltip}>
      <button
        type="button"
        aria-label={tooltip}
        onClick={(e) => {
          e.stopPropagation();
          trigger();
        }}
        className={cn('rounded p-1 text-neutral-400 hover:bg-edge/[0.08] hover:text-neutral-100', className)}
      >
        <Download className="h-3.5 w-3.5" />
      </button>
    </Tooltip>
  );
}
