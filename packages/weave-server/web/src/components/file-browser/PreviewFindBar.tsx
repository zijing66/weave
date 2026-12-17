import { ChevronDown, ChevronUp, Hash, TextSearch, X } from 'lucide-react';
import { useT } from '@/i18n/I18nProvider';
import { cn } from '@/lib/utils';
import { Input } from '@/components/ui/input';
import { Tooltip } from '@/components/ui/tooltip';
import type { PreviewFindController } from './useCodePreviewFind';

/** 预览工具条上的查找 / 跳行入口（文本预览在场上时摆）。 */
export function PreviewFindButtons({ controller }: { controller: PreviewFindController }) {
  const t = useT();
  const { bar, setBar } = controller;
  return (
    <>
      <Tooltip label={t('tasks.fileFind')}>
        <button
          type="button"
          aria-label={t('tasks.fileFind')}
          onClick={() => setBar(bar === 'find' ? null : 'find')}
          className={cn(
            'rounded p-0.5 hover:text-neutral-100',
            bar === 'find' ? 'text-blue-300' : 'text-neutral-400',
          )}
        >
          <TextSearch className="h-3.5 w-3.5" />
        </button>
      </Tooltip>
      <Tooltip label={t('tasks.fileGoToLineShortcut')}>
        <button
          type="button"
          aria-label={t('tasks.fileGoToLineShortcut')}
          onClick={() => setBar(bar === 'line' ? null : 'line')}
          className={cn(
            'rounded p-0.5 hover:text-neutral-100',
            bar === 'line' ? 'text-blue-300' : 'text-neutral-400',
          )}
        >
          <Hash className="h-3.5 w-3.5" />
        </button>
      </Tooltip>
    </>
  );
}

/** 查找 / 跳到行：自己这一条，不留 CodeMirror 那个带替换的面板。 */
export function PreviewFindBar({ controller }: { controller: PreviewFindController }) {
  const t = useT();
  const {
    bar,
    setBar,
    find,
    setFind,
    matchCase,
    jump,
    setJump,
    hits,
    runFind,
    stepMatch,
    jumpTo,
    toggleMatchCase,
  } = controller;
  if (!bar) return null;
  return (
    <div className="flex shrink-0 items-center gap-1 border-b border-edge/[0.06] px-1.5 py-1">
      <Input
        autoFocus
        value={bar === 'find' ? find : jump}
        inputMode={bar === 'line' ? 'numeric' : undefined}
        onChange={(e) => {
          if (bar === 'find') {
            setFind(e.target.value);
            runFind(e.target.value);
          } else {
            setJump(e.target.value);
          }
        }}
        onKeyDown={(e) => {
          if (e.nativeEvent.isComposing || e.keyCode === 229) return;
          if (e.key !== 'Enter') return;
          e.preventDefault();
          e.stopPropagation();
          if (bar === 'find') stepMatch(e.shiftKey ? -1 : 1);
          else jumpTo();
        }}
        placeholder={bar === 'find' ? t('tasks.fileFindPlaceholder') : t('tasks.fileLinePlaceholder')}
        className="min-w-0 flex-1 rounded border border-edge/[0.1] bg-neutral-950 px-1.5 py-0.5 text-11 text-neutral-100 focus:border-blue-500/40 focus:outline-none"
      />
      {bar === 'find' ? (
        <>
          {/* 大小写匹配开关：默认不敏感（Aa 亮 = 敏感）；切换即重跑当前词 */}
          <Tooltip label={t('tasks.fileMatchCase')}>
            <button
              type="button"
              aria-label={t('tasks.fileMatchCase')}
              onClick={toggleMatchCase}
              className={cn(
                'shrink-0 rounded px-1 py-0.5 text-10 font-semibold',
                matchCase ? 'bg-blue-500/20 text-blue-200' : 'text-neutral-500 hover:text-neutral-200',
              )}
            >
              Aa
            </button>
          </Tooltip>
          <span className="shrink-0 text-10 tabular-nums text-neutral-500">
            {hits == null ? '' : hits === 0 ? t('tasks.fileNoMatch') : t('tasks.fileMatchCount', { n: hits })}
          </span>
          <Tooltip label={t('tasks.filePrevMatch')}>
            <button
              type="button"
              aria-label={t('tasks.filePrevMatch')}
              onClick={() => stepMatch(-1)}
              className="shrink-0 rounded p-0.5 text-neutral-400 hover:text-neutral-100"
            >
              <ChevronUp className="h-3.5 w-3.5" />
            </button>
          </Tooltip>
          <Tooltip label={t('tasks.fileNextMatch')}>
            <button
              type="button"
              aria-label={t('tasks.fileNextMatch')}
              onClick={() => stepMatch(1)}
              className="shrink-0 rounded p-0.5 text-neutral-400 hover:text-neutral-100"
            >
              <ChevronDown className="h-3.5 w-3.5" />
            </button>
          </Tooltip>
        </>
      ) : (
        <button
          type="button"
          onClick={jumpTo}
          className="shrink-0 rounded bg-blue-500/20 px-1.5 py-0.5 text-11 text-blue-200 hover:bg-blue-500/30"
        >
          {t('tasks.fileGo')}
        </button>
      )}
      <Tooltip label={t('tasks.fileClearSearch')}>
        <button
          type="button"
          aria-label={t('tasks.fileClearSearch')}
          onClick={() => setBar(null)}
          className="shrink-0 rounded p-0.5 text-neutral-500 hover:text-neutral-200"
        >
          <X className="h-3.5 w-3.5" />
        </button>
      </Tooltip>
    </div>
  );
}
