import { useState, type RefObject } from 'react';
import type { ProjectRow } from '@/lib/api';
import type { FileHistoryEntry } from '@/lib/file-history';
import { useT } from '@/i18n/I18nProvider';
import { cn } from '@/lib/utils';
import { Tooltip } from '@/components/ui/tooltip';
import { MarqueeText } from '@/components/tasks/conv-widgets';
import { ChevronLeft, Maximize, Minimize, RefreshCw, Search, X } from 'lucide-react';
import { CopyPathButton } from './CopyPathButton';
import { HistoryButton } from './HistoryButton';
import { PickerSearchInput } from '@/components/picker/PickerSearchInput';

interface FileBrowserHeaderProps {
  picked: ProjectRow | null;
  crumb: string[];
  headerPath: string;
  isDesktop: boolean;
  onBack: () => void;
  history: FileHistoryEntry[];
  historyAlive: Set<string> | null;
  historyOpen: boolean;
  onToggleHistory: () => void;
  onHistoryOpen: (e: FileHistoryEntry) => void;
  onHistoryClose: () => void;
  query: string;
  onQueryChange: (q: string) => void;
  searchRef: RefObject<HTMLInputElement | null>;
  showRefresh: boolean;
  refreshing: boolean;
  onRefresh: () => void;
  fullscreen: boolean;
  onToggleFullscreen: () => void;
  onClose: () => void;
}

export function FileBrowserHeader({
  picked,
  crumb,
  headerPath,
  isDesktop,
  onBack,
  history,
  historyAlive,
  historyOpen,
  onToggleHistory,
  onHistoryOpen,
  onHistoryClose,
  query,
  onQueryChange,
  searchRef,
  showRefresh,
  refreshing,
  onRefresh,
  fullscreen,
  onToggleFullscreen,
  onClose,
}: FileBrowserHeaderProps) {
  const t = useT();
  /** 窄屏搜索框展开态：默认收成图标，点开聚焦，清词失焦收回。 */
  const [searchOpen, setSearchOpen] = useState(false);

  return (
    /* 头：返回 + 路径 + 搜索 + 全屏 + 关闭。头部元素不随分栏切换——
       没进项目时返回键置灰、路径只摆「浏览文件」标题；进了项目路径
       变成面包屑（点项目名 = 回项目列表第一屏）。 */
    <div className="flex shrink-0 items-center gap-2 border-b border-edge/[0.06] px-3 py-2">
      <Tooltip label={t('tasks.fileUp')}>
        <button
          type="button"
          aria-label={t('tasks.fileUp')}
          disabled={crumb.length === 0 && !picked}
          hidden={!picked}
          onClick={onBack}
          className="rounded p-1 text-neutral-400 transition-colors hover:text-neutral-100 disabled:opacity-30"
        >
          <ChevronLeft className="h-3.5 w-3.5" />
        </button>
      </Tooltip>
      {/* 面包屑恒显（首屏=高亮项目的绝对路径）：搜索范围就是它指的这棵子树，
          它本身就是范围说明。超宽跑马灯来回滚；复制/历史按钮在文本右侧
          （与选择器统一），复制按钮同右键菜单口径（含空格包引号）。 */}
      <div className="flex min-w-0 flex-1 items-center gap-1">
        <MarqueeText
          text={headerPath}
          grow={false}
          className="font-mono text-11 text-neutral-400"
        />
        <CopyPathButton
          text={headerPath}
          feedbackKey="copy-header"
          className="flex shrink-0 items-center gap-1 rounded p-0.5 text-neutral-500 hover:text-neutral-200"
          iconClassName="h-3 w-3"
        />
        <HistoryButton
          history={history}
          alive={historyAlive}
          open={historyOpen}
          onToggle={onToggleHistory}
          onOpen={onHistoryOpen}
          onClose={onHistoryClose}
          className="p-0.5"
          iconClassName="h-3 w-3"
        />
      </div>
      {/* 搜索框：窄屏收成图标（点图标展开聚焦），桌面恒 224px 全宽。
          容器宽度随展开态切换——展开后 176px 收在头部 flex 里（标题 truncate 让位），
          不许溢出把头部撑宽。 */}
      <div
        className={cn(
          'relative shrink-0 lg:w-56',
          !isDesktop && (searchOpen || query) ? 'max-lg:w-44' : 'max-lg:w-7',
        )}
      >
        {!isDesktop && !searchOpen && !query ? (
          <button
            type="button"
            aria-label={t('tasks.fileOpenSearch')}
            onClick={() => {
              setSearchOpen(true);
              searchRef.current?.focus();
            }}
            className="flex h-6 w-7 items-center justify-center rounded text-neutral-400 hover:text-neutral-200"
          >
            <Search className="h-3.5 w-3.5" />
          </button>
        ) : (
          <PickerSearchInput
            inputRef={searchRef}
            value={query}
            onChange={onQueryChange}
            placeholder={t(picked ? 'tasks.fileSearchInDir' : 'tasks.fileSearchAllProjects')}
            autoFocus={!isDesktop && searchOpen}
            onBlur={(e) => {
              // 窄屏：没输入也没焦点就收回图标（有词时保留展开，清词即收）
              if (!isDesktop && !e.target.value) setSearchOpen(false);
            }}
            inputClassName="focus:border-blue-500/40"
            clearLabel={t('tasks.fileClearSearch')}
            onClear={() => {
              if (!isDesktop) setSearchOpen(false);
            }}
          />
        )}
      </div>
      {/* 刷新索引：手动定向重建当前目录子树（懒语义——不自动扫，点了才扫） */}
      {showRefresh && (
        <Tooltip label={t('tasks.fileRefreshIndex')} side="top">
          <button
            type="button"
            aria-label={t('tasks.fileRefreshIndex')}
            onClick={onRefresh}
            disabled={refreshing}
            className="inline-flex shrink-0 items-center rounded border border-edge/[0.08] p-1 text-neutral-400 transition-colors hover:border-edge/[0.16] hover:text-neutral-200 disabled:opacity-40"
          >
            <RefreshCw className={cn('h-3 w-3', refreshing && 'animate-spin')} />
          </button>
        </Tooltip>
      )}
      {/* 全屏：样式与 SessionMessages 那枚同款（图标四角括线 + 文字） */}
      <Tooltip
        label={fullscreen ? t('tasks.convExitFullscreen') : t('tasks.convFullscreen')}
        side="top"
      >
        <button
          type="button"
          aria-label={fullscreen ? t('tasks.convExitFullscreen') : t('tasks.convFullscreen')}
          onClick={onToggleFullscreen}
          className="inline-flex shrink-0 items-center gap-1 rounded border border-edge/[0.08] px-1.5 py-0.5 text-10 text-neutral-400 transition-colors hover:border-edge/[0.16] hover:text-neutral-200 max-lg:py-1.5"
        >
          {fullscreen ? <Minimize className="h-3 w-3" /> : <Maximize className="h-3 w-3" />}
          {fullscreen ? t('tasks.convExitFullscreen') : t('tasks.convFullscreen')}
        </button>
      </Tooltip>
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
