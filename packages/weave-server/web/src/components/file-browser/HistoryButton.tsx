import { History } from 'lucide-react';
import type { FileHistoryEntry } from '@/lib/file-history';
import { useT } from '@/i18n/I18nProvider';
import { cn } from '@/lib/utils';
import { Tooltip } from '@/components/ui/tooltip';
import { HistoryPanel } from './HistoryPanel';

/** 历史下拉按钮 + 面板（文件浏览器与目录选择器头部共用）。 */
export function HistoryButton({
  history,
  alive,
  open,
  onToggle,
  onOpen,
  onClose,
  className,
  iconClassName,
}: {
  history: FileHistoryEntry[];
  alive: Set<string> | null;
  open: boolean;
  onToggle: () => void;
  onOpen: (e: FileHistoryEntry) => void;
  onClose: () => void;
  className?: string;
  iconClassName?: string;
}) {
  const t = useT();
  return (
    <div className="relative shrink-0">
      <Tooltip label={t('tasks.fileHistoryTitle')} side="top">
        <button
          type="button"
          aria-label={t('tasks.fileHistoryTitle')}
          onClick={onToggle}
          className={cn(
            'flex items-center rounded transition-colors',
            open ? 'text-neutral-200' : 'text-neutral-500 hover:text-neutral-200',
            className,
          )}
        >
          <History className={iconClassName} />
        </button>
      </Tooltip>
      <HistoryPanel open={open} history={history} alive={alive} onClose={onClose} onOpen={onOpen} />
    </div>
  );
}
