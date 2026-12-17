import type { MutableRefObject, TouchEvent } from 'react';
import { useT } from '@/i18n/I18nProvider';
import { cn } from '@/lib/utils';
import { Check, Folder, Loader2 } from 'lucide-react';
import { Tooltip } from '@/components/ui/tooltip';

interface DirListProps {
  items: { path: string; name: string }[];
  checkable: boolean;
  loading: boolean;
  error: string | null;
  selected: string[];
  existing: Set<string>;
  focused: string | null;
  isDesktop: boolean;
  kbdNav: MutableRefObject<boolean>;
  onFocus: (path: string) => void;
  onEnter: (path: string) => void;
  onToggleCheck: (path: string) => void;
  onOpenMenu: (path: string, x: number, y: number) => void;
  longPressProps: (fire: (x: number, y: number) => void) => {
    onTouchStart: (e: TouchEvent) => void;
    onTouchMove: (e: TouchEvent) => void;
    onTouchEnd: () => void;
    onTouchCancel: () => void;
  };
}

/** 中栏目录行（勾选框在行尾）：浏览态与根选择态共用，勾选只在浏览态有。 */
export function DirList({
  items,
  checkable,
  loading,
  error,
  selected,
  existing,
  focused,
  isDesktop,
  kbdNav,
  onFocus,
  onEnter,
  onToggleCheck,
  onOpenMenu,
  longPressProps,
}: DirListProps) {
  const t = useT();
  return (
    <ul className="min-h-0 flex-1 overflow-y-auto overscroll-contain py-1">
      {loading && checkable && items.length === 0 && (
        <li className="flex items-center gap-2 px-3 py-6 text-11 text-neutral-500">
          <Loader2 className="h-3 w-3 animate-spin" />
          {t('common.loading')}
        </li>
      )}
      {!loading && items.length === 0 && (
        <li className="px-3 py-6 text-11 text-neutral-500">{error ?? t('common.empty')}</li>
      )}
      {items.map((item) => {
        const isChecked = selected.includes(item.path);
        const isExisting = existing.has(item.path);
        const isFocused = focused === item.path;
        return (
          <li key={item.path}>
            <div
              className={cn(
                'group flex w-full items-center gap-2 px-2.5 py-1 text-left transition-colors select-none',
                isFocused ? 'bg-blue-500/15' : 'hover:bg-edge/[0.04]',
              )}
              onMouseEnter={() => {
                // 键盘刚走过的行不许被「指针刚好停在那儿」抢回去
                if (isDesktop && !kbdNav.current) onFocus(item.path);
              }}
              onDoubleClick={() => onEnter(item.path)}
              onContextMenu={(e) => {
                e.preventDefault();
                e.stopPropagation();
                onOpenMenu(item.path, e.clientX, e.clientY);
              }}
              {...longPressProps((x, y) => onOpenMenu(item.path, x, y))}
              data-node-path={item.path}
            >
              <button
                type="button"
                className="flex min-w-0 flex-1 items-center gap-2 text-left"
                onClick={() => {
                  if (!checkable) {
                    onEnter(item.path);
                  } else {
                    kbdNav.current = false;
                    onFocus(item.path);
                  }
                }}
                title={item.path}
              >
                <Folder className="h-3.5 w-3.5 shrink-0 text-blue-400" />
                <span
                  className={cn(
                    'min-w-0 flex-1 truncate text-xs',
                    isExisting ? 'text-neutral-500' : 'text-neutral-200',
                  )}
                >
                  {item.name}
                </span>
                {isExisting && (
                  <span className="shrink-0 text-10 text-neutral-600">
                    {t('picker.alreadyAdded')}
                  </span>
                )}
              </button>
              {checkable && (
                <Tooltip
                  label={
                    isExisting
                      ? t('picker.alreadyAdded')
                      : isChecked
                        ? t('picker.unselect')
                        : t('picker.selectFolder')
                  }
                >
                  <button
                    type="button"
                    onClick={() => !isExisting && onToggleCheck(item.path)}
                    disabled={isExisting}
                    className={cn(
                      'shrink-0 w-4 h-4 max-lg:w-6 max-lg:h-6 rounded border flex items-center justify-center transition-colors',
                      isChecked
                        ? 'bg-blue-500 border-blue-500 text-white'
                        : 'border-neutral-600 text-transparent group-hover:border-neutral-400',
                      isExisting && 'opacity-30 cursor-not-allowed',
                    )}
                  >
                    <Check className="h-3 w-3 max-lg:h-4 max-lg:w-4" />
                  </button>
                </Tooltip>
              )}
            </div>
          </li>
        );
      })}
    </ul>
  );
}
