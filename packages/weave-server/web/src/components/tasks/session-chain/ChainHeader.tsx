import { Activity, Search, X } from 'lucide-react';
import { useT } from '@/i18n/I18nProvider';
import { Input } from '@/components/ui/input';

/** 事件链头行：标题、搜索框（按组头可见文字过滤）、匹配数与图例说明。 */
export function ChainHeader({
  search,
  onSearchChange,
  matchedCount,
}: {
  search: string;
  onSearchChange: (value: string) => void;
  /** 搜索命中组数；null = 未搜索。 */
  matchedCount: number | null;
}) {
  const t = useT();
  return (
    <div className="flex items-center gap-2 pb-2">
      <Activity className="h-3.5 w-3.5 shrink-0 text-rose-400" />
      <h3 className="shrink-0 text-sm font-semibold text-neutral-200">{t('tasks.chainTitle')}</h3>
      <div className="relative w-36 shrink-0 lg:w-44">
        <Search className="pointer-events-none absolute left-1.5 top-1/2 h-3 w-3 -translate-y-1/2 text-neutral-600" />
        <Input
          value={search}
          onChange={(e) => onSearchChange(e.target.value)}
          placeholder={t('tasks.searchPlaceholder')}
          className="h-6 w-full rounded border border-edge/[0.08] bg-neutral-900 pl-6 pr-5 text-11 text-neutral-200 placeholder:text-neutral-600 focus:border-edge/20 focus:outline-none"
        />
        {search && (
          <button
            type="button"
            onClick={() => onSearchChange('')}
            className="absolute right-1 top-1/2 -translate-y-1/2 rounded p-0.5 text-neutral-600 transition-colors hover:text-neutral-200"
          >
            <X className="h-3 w-3" />
          </button>
        )}
      </div>
      {matchedCount !== null && (
        <span className="shrink-0 text-10 text-neutral-500">
          {t('tasks.searchMatches', { n: matchedCount })}
        </span>
      )}
      <span className="ml-auto text-10 text-neutral-600">{t('tasks.legendNote')}</span>
    </div>
  );
}
