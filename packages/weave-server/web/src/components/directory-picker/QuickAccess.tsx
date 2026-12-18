import { useCallback, useEffect, useState } from 'react';
import type { BrowseRoot } from '@/lib/api';
import { useT } from '@/i18n/I18nProvider';
import { Folder, HardDrive, Loader2 } from 'lucide-react';
import { loadQuickAccess, nameOf, ROOT_LABELS, saveQuickAccess } from './helpers';

export function useQuickAccess(open: boolean) {
  const [quickAccess, setQuickAccess] = useState<string[]>([]);

  useEffect(() => {
    if (!open) return;
    setQuickAccess(loadQuickAccess());
  }, [open]);

  const addQuickAccess = useCallback((dirPath: string) => {
    setQuickAccess((prev) => {
      if (prev.includes(dirPath)) return prev;
      const next = [...prev, dirPath];
      saveQuickAccess(next);
      return next;
    });
  }, []);

  const removeQuickAccess = useCallback((dirPath: string) => {
    setQuickAccess((prev) => {
      const next = prev.filter((p) => p !== dirPath);
      saveQuickAccess(next);
      return next;
    });
  }, []);

  return { quickAccess, addQuickAccess, removeQuickAccess };
}

/** 快访根未回来时的骨架（就地一行，不引 SkeletonRows 的整段 API）。 */
function SkeletonRowsFallback() {
  return (
    <li className="flex items-center gap-2 px-2.5 py-2 text-11 text-neutral-600">
      <Loader2 className="h-3 w-3 animate-spin" />
    </li>
  );
}

interface QuickAccessListProps {
  roots: BrowseRoot[];
  quickAccess: string[];
  onNavigate: (path: string) => void;
  onRemoveMenu: (path: string, x: number, y: number) => void;
  longPressProps?: (fire: (x: number, y: number) => void) => Record<string, unknown>;
}

/** 快访列表（桌面左栏可点换目录）。 */
export function QuickAccessList({
  roots,
  quickAccess,
  onNavigate,
  onRemoveMenu,
  longPressProps,
}: QuickAccessListProps) {
  const t = useT();
  return (
    <ul className="min-h-0 flex-1 overflow-y-auto overscroll-contain py-1">
      {roots.length === 0 && <SkeletonRowsFallback />}
      {roots.map((r) => {
        const meta = ROOT_LABELS[r.kind];
        const label = r.kind === 'drive' || r.kind === 'root' ? r.path : t(meta.labelKey);
        return (
          <li key={r.path}>
            <button
              type="button"
              onClick={() => onNavigate(r.path)}
              className="flex w-full items-center gap-1.5 px-2.5 py-1 text-left hover:bg-edge/[0.06]"
              title={r.path}
            >
              {r.kind === 'drive' || r.kind === 'root' ? (
                <HardDrive className="h-3.5 w-3.5 shrink-0 text-neutral-400" />
              ) : (
                <meta.icon className="h-3.5 w-3.5 shrink-0 text-blue-400" />
              )}
              <span className="text-xs text-neutral-300 truncate">{label}</span>
            </button>
          </li>
        );
      })}
      {quickAccess.map((p) => (
        <li key={p}>
          <button
            type="button"
            onClick={() => onNavigate(p)}
            className="flex w-full items-center gap-1.5 px-2.5 py-1 text-left hover:bg-edge/[0.06]"
            title={p}
            onContextMenu={(e) => {
              e.preventDefault();
              e.stopPropagation();
              onRemoveMenu(p, e.clientX, e.clientY);
            }}
            {...longPressProps?.((x, y) => onRemoveMenu(p, x, y))}
          >
            <Folder className="h-3.5 w-3.5 shrink-0 text-blue-400" />
            <span className="text-xs text-neutral-300 truncate">{nameOf(p)}</span>
          </button>
        </li>
      ))}
    </ul>
  );
}

interface QuickAccessChipsProps {
  roots: BrowseRoot[];
  quickAccess: string[];
  onNavigate: (path: string) => void;
  onRemoveMenu: (path: string, x: number, y: number) => void;
  longPressProps?: (fire: (x: number, y: number) => void) => Record<string, unknown>;
}

/** 移动端快访横滑条：与改版前同位（浏览区上方），横向滚动一行摆下全部根。 */
export function QuickAccessChips({
  roots,
  quickAccess,
  onNavigate,
  onRemoveMenu,
  longPressProps,
}: QuickAccessChipsProps) {
  const t = useT();
  return (
    <div className="flex shrink-0 gap-1 overflow-x-auto overscroll-x-contain border-b border-edge/[0.06] px-2 py-1.5">
      {roots.map((r) => {
        const meta = ROOT_LABELS[r.kind];
        const Icon = meta.icon;
        const isDrive = r.kind === 'drive' || r.kind === 'root';
        return (
          <button
            key={r.path}
            type="button"
            onClick={() => onNavigate(r.path)}
            className="flex shrink-0 items-center gap-1 rounded-full bg-neutral-800/70 px-2.5 py-1 text-11 text-neutral-300"
          >
            {isDrive ? (
              <HardDrive className="h-3 w-3 shrink-0 text-neutral-400" />
            ) : (
              <Icon className="h-3 w-3 shrink-0 text-blue-400" />
            )}
            <span className="whitespace-nowrap">{isDrive ? r.path : t(meta.labelKey)}</span>
          </button>
        );
      })}
      {quickAccess.map((p) => (
        <button
          key={p}
          type="button"
          onClick={() => onNavigate(p)}
          onContextMenu={(e) => {
            e.preventDefault();
            e.stopPropagation();
            onRemoveMenu(p, e.clientX, e.clientY);
          }}
          {...longPressProps?.((x, y) => onRemoveMenu(p, x, y))}
          className="flex shrink-0 items-center gap-1 rounded-full bg-neutral-800/70 px-2.5 py-1 text-11 text-neutral-300"
        >
          <Folder className="h-3 w-3 shrink-0 text-blue-400" />
          <span className="whitespace-nowrap">{nameOf(p)}</span>
        </button>
      ))}
    </div>
  );
}
