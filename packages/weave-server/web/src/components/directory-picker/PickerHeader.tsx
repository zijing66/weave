import { useT } from '@/i18n/I18nProvider';
import { ChevronLeft, Folder, X } from 'lucide-react';
import { Tooltip } from '@/components/ui/tooltip';
import { Input } from '@/components/ui/input';
import { CopyPathButton } from '@/components/file-browser/CopyPathButton';
import { HistoryButton } from '@/components/file-browser/HistoryButton';
import type { FileHistoryEntry } from '@/lib/file-history';

interface PickerHeaderProps {
  curDir: string | null;
  onUp: () => void;
  onClose: () => void;
  pathInput: string;
  onPathInputChange: (value: string) => void;
  onCommitPath: () => void;
  selected: string[];
  historyOpen: boolean;
  onToggleHistory: () => void;
  dirHistory: FileHistoryEntry[];
  onHistoryOpen: (entry: FileHistoryEntry) => void;
  onHistoryClose: () => void;
}

export function PickerHeader({
  curDir,
  onUp,
  onClose,
  pathInput,
  onPathInputChange,
  onCommitPath,
  selected,
  historyOpen,
  onToggleHistory,
  dirHistory,
  onHistoryOpen,
  onHistoryClose,
}: PickerHeaderProps) {
  const t = useT();

  return (
    <>
      <header className="h-11 shrink-0 flex items-center gap-2 px-4 border-b border-edge/[0.06] frosted max-lg:px-3">
        <Tooltip label={t('picker.up')} side="top">
          <button
            type="button"
            aria-label={t('picker.up')}
            onClick={onUp}
            disabled={curDir === null}
            className="rounded p-1 text-neutral-400 transition-colors hover:text-neutral-100 disabled:opacity-30"
          >
            <ChevronLeft className="h-4 w-4" />
          </button>
        </Tooltip>
        <Folder className="h-4 w-4 shrink-0 text-blue-400" />
        <span className="text-sm font-semibold text-neutral-200">{t('picker.title')}</span>
        <span className="text-11 text-neutral-500 max-lg:hidden">{t('picker.subtitle')}</span>
        <Tooltip label={t('common.close')} side="top" className="ml-auto">
          <button
            onClick={onClose}
            className="p-1 rounded text-neutral-500 hover:text-neutral-200 hover:bg-neutral-800 max-lg:p-2"
          >
            <X className="h-4 w-4" />
          </button>
        </Tooltip>
      </header>

      {/* 完整绝对路径行：树里勾选后在这里显示（树内的名字会被截断），也可直接
          粘贴一个路径加入选择，不必逐层展开。复制/历史按钮在文本右侧（与文件
          浏览器统一排布）；历史 = 最近选择的目录，点条目即回填输入框。 */}
      <div className="shrink-0 flex items-center gap-1.5 px-4 py-2 border-b border-edge/[0.06] max-lg:px-3">
        <Input
          value={pathInput}
          onChange={(e) => onPathInputChange(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') onCommitPath();
          }}
          placeholder={t('picker.pathPlaceholder')}
          spellCheck={false}
          className="flex-1 min-w-0 bg-neutral-900 rounded px-2 py-1 text-xs font-mono text-neutral-200"
        />
        <CopyPathButton
          text={selected[0] ?? pathInput}
          feedbackKey="copy-path"
          className="flex shrink-0 items-center rounded p-1 text-neutral-500 hover:text-neutral-200 max-lg:p-2"
          iconClassName="h-3.5 w-3.5"
        />
        <HistoryButton
          history={dirHistory}
          alive={null}
          open={historyOpen}
          onToggle={onToggleHistory}
          onOpen={onHistoryOpen}
          onClose={onHistoryClose}
          className="p-1 max-lg:p-2"
          iconClassName="h-3.5 w-3.5"
        />
        <Tooltip label={t('picker.addPathTip')}>
          <button
            onClick={onCommitPath}
            disabled={!pathInput.trim()}
            className="shrink-0 rounded bg-neutral-800 px-2 py-1 text-xs text-neutral-300 hover:bg-neutral-700 disabled:opacity-40 max-lg:px-3 max-lg:py-2"
          >
            {t('picker.add')}
          </button>
        </Tooltip>
      </div>
    </>
  );
}
