import type { ReactNode, RefObject } from 'react';
import { ChevronLeft, X } from 'lucide-react';
import { useT } from '@/i18n/I18nProvider';
import { Tooltip } from '@/components/ui/tooltip';
import { FieldHint } from '@/components/ui/field-hint';
import { MarqueeText } from '../conv-widgets';
import { CopyPathButton } from '@/components/file-browser/CopyPathButton';
import { PickerSearchInput } from '@/components/picker/PickerSearchInput';
import { joinAbsPath } from '@/components/file-browser/entry-display';

/** 弹窗头：面包屑（绝对路径跑马灯 + 复制）、返回上一级、搜索框与关闭。 */
export function FilePickerHeader({
  isDesktop,
  screen,
  dir,
  rootPath,
  rootLabel,
  query,
  onQueryChange,
  onGoUp,
  onClose,
  searchRef,
  projectSwitcher,
  onBack,
  backDisabled,
  hideSearch = false,
}: {
  isDesktop: boolean;
  screen: 'list' | 'preview';
  dir: string;
  rootPath: string;
  rootLabel: string;
  query: string;
  onQueryChange: (value: string) => void;
  onGoUp: () => void;
  onClose: () => void;
  searchRef: RefObject<HTMLInputElement | null>;
  projectSwitcher?: ReactNode;
  onBack?: () => void;
  backDisabled?: boolean;
  hideSearch?: boolean;
}) {
  const t = useT();
  const crumb = dir ? dir.split('/') : [];
  return (
    <div className="flex shrink-0 items-center gap-2 border-b border-edge/[0.06] px-3 py-2">
      {/* 窄屏预览屏已有自己的「返回列表」，这一枚收起——两行各一个左箭头会读成重复 */}
      {(isDesktop || screen === 'list') && (
        <Tooltip label={t('tasks.fileUp')}>
          <button
            type="button"
            aria-label={t('tasks.fileUp')}
            disabled={backDisabled ?? crumb.length === 0}
            onClick={onBack ?? onGoUp}
            className="rounded p-1 text-neutral-400 transition-colors hover:text-neutral-100 disabled:opacity-30"
          >
            <ChevronLeft className="h-3.5 w-3.5" />
          </button>
        </Tooltip>
      )}
      {projectSwitcher}
      {!hideSearch && (
        <>
          <div className="flex min-w-0 flex-1 items-center gap-1">
            {/* 完整绝对路径：超宽跑马灯来回滚（MarqueeText 放得下就静止） */}
            <MarqueeText
              text={joinAbsPath(rootPath, dir, false) || rootLabel}
              className="font-mono text-11 text-neutral-400"
            />
            {/* 复制绝对路径：含空格按 OS 惯例包引号（同右键菜单口径） */}
            <CopyPathButton
              text={joinAbsPath(rootPath, dir)}
              feedbackKey="copy-header"
              className="flex shrink-0 items-center gap-1 rounded p-0.5 text-neutral-500 hover:text-neutral-200"
              iconClassName="h-3 w-3"
            />
          </div>
          <FieldHint>{t('tasks.fileVisibilityHint')}</FieldHint>
          <PickerSearchInput
            inputRef={searchRef}
            value={query}
            onChange={onQueryChange}
            placeholder={t('tasks.fileSearchPlaceholder')}
            className="w-56 shrink-0 max-lg:w-40"
            clearLabel={t('tasks.fileClearSearch')}
          />
        </>
      )}
      {hideSearch && <div className="min-w-0 flex-1 truncate text-11 text-neutral-300">{rootLabel}</div>}
      <Tooltip label={t('tasks.messagesClose')} side="top">
        <button
          type="button"
          aria-label={t('tasks.messagesClose')}
          onClick={onClose}
          className="rounded p-1 text-neutral-500 hover:text-neutral-200"
        >
          <X className="h-3.5 w-3.5" />
        </button>
      </Tooltip>
    </div>
  );
}
