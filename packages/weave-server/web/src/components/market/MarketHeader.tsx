import type { RefObject } from 'react';
import { Input } from '@/components/ui/input';
import { Tooltip } from '@/components/ui/tooltip';
import { cn } from '@/lib/utils';
import { useT } from '@/i18n/I18nProvider';
import { Package, Server, X } from 'lucide-react';

/** 市场页头：标题 + 搜索 + 源管理 + MCP 配置 + 关闭。 */
export function MarketHeader({
  query,
  setQuery,
  searchRef,
  sourcesOpen,
  mcpActive,
  onToggleSources,
  onOpenMcp,
  onClose,
}: {
  query: string;
  setQuery: (value: string) => void;
  searchRef: RefObject<HTMLInputElement | null>;
  sourcesOpen: boolean;
  mcpActive: boolean;
  onToggleSources: () => void;
  onOpenMcp: () => void;
  onClose: () => void;
}) {
  const t = useT();
  return (
    <div className="flex shrink-0 items-center gap-2 border-b border-edge/[0.06] px-3 py-2 max-lg:flex-wrap">
      <h2 className="shrink-0 text-xs font-semibold uppercase text-neutral-400">
        {t('market.title')}
      </h2>
      <Input
        ref={searchRef}
        value={query}
        onChange={(e) => setQuery(e.target.value)}
        placeholder={t('market.searchPlaceholder')}
        className="min-w-0 flex-1"
      />
      <Tooltip label={t('market.manageSources')} side="top">
        <button
          type="button"
          onClick={onToggleSources}
          className={cn(
            'shrink-0 rounded bg-neutral-800 px-2 py-1 text-xs hover:bg-neutral-700',
            sourcesOpen && 'bg-neutral-700 text-neutral-100',
          )}
        >
          <Package className="mr-1 inline h-3 w-3" />
          {t('market.manageSources')}
        </button>
      </Tooltip>
      <Tooltip label={t('market.mcpConfig')} side="top">
        <button
          type="button"
          onClick={onOpenMcp}
          className={cn(
            'shrink-0 rounded bg-neutral-800 px-2 py-1 text-xs hover:bg-neutral-700',
            mcpActive && 'bg-neutral-700 text-neutral-100',
          )}
        >
          <Server className="mr-1 inline h-3 w-3" />
          {t('market.mcpConfig')}
        </button>
      </Tooltip>
      <button
        type="button"
        onClick={onClose}
        aria-label={t('common.close')}
        className="shrink-0 rounded p-1 text-neutral-400 transition-colors hover:text-neutral-100"
      >
        <X className="h-3.5 w-3.5" />
      </button>
    </div>
  );
}
