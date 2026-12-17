import type { MarketItem, MarketUpdateStatus } from '@/lib/api';
import type { ActionState } from '@/lib/feedback-core';
import { Tooltip } from '@/components/ui/tooltip';
import { FeedbackIcon } from '@/components/FeedbackIcon';
import { cn } from '@/lib/utils';
import { useT } from '@/i18n/I18nProvider';
import { FolderOpen, RefreshCw, SearchCheck, Trash2 } from 'lucide-react';

/** 市场源行：名称 + 来源徽标 + 更新状态 + 迁入（legacy）/ 移除；点击选中。 */
export function SourceRow({
  item,
  selected,
  status,
  checkedAtMs,
  onSelect,
  onRemove,
  onMigrate,
  onCheck,
  onRefresh,
  removeState,
  migrateState,
  checkState,
  refreshState,
}: {
  item: MarketItem;
  selected: boolean;
  status?: MarketUpdateStatus;
  /** 最近一次检查更新的时刻（epoch ms；0 = 本会话没查过）——tooltip 提示新鲜度。 */
  checkedAtMs: number;
  onSelect: () => void;
  onRemove: (item: MarketItem) => void;
  onMigrate: (item: MarketItem) => void;
  onCheck: (item: MarketItem) => void;
  onRefresh: (item: MarketItem) => void;
  removeState: ActionState;
  migrateState: ActionState;
  checkState: ActionState;
  refreshState: ActionState;
}) {
  const t = useT();
  const sourceCfg = {
    git: { label: t('library.badgeGit'), cls: 'text-violet-300 bg-violet-900/30' },
    dir: { label: t('library.badgeDir'), cls: 'text-blue-300 bg-blue-900/30' },
    legacy: { label: t('library.badgeExternal'), cls: 'text-neutral-300 bg-neutral-800' },
    builtin: { label: t('toolkit.prov.builtin'), cls: 'text-emerald-300 bg-emerald-900/30' },
  }[item.source];
  const statusCfg =
    status === 'update-available'
      ? { label: t('library.statusUpdateAvailable'), cls: 'text-orange-300 bg-orange-900/30' }
      : status === 'origin-missing'
        ? { label: t('library.statusOriginMissing'), cls: 'text-amber-300 bg-amber-900/30' }
        : null;
  return (
    <div
      role="button"
      tabIndex={0}
      onClick={onSelect}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          onSelect();
        }
      }}
      className={cn(
        'flex cursor-pointer select-none items-center gap-1 rounded-md border px-2 py-1.5',
        selected
          ? 'border-neutral-700 bg-neutral-800/80'
          : 'border-edge/[0.06] bg-edge/[0.015] hover:bg-edge/[0.04]',
      )}
    >
      <Tooltip label={item.path} side="top" className="min-w-0 flex-1">
        <span className="min-w-0 truncate text-xs text-neutral-200">
          {item.managed && item.resourceId ? item.resourceId : item.path}
        </span>
      </Tooltip>
      <span className="ml-auto flex shrink-0 items-center gap-1">
        {statusCfg && (
          <span className={cn('shrink-0 whitespace-nowrap rounded px-1.5 py-0.5 text-10', statusCfg.cls)}>
            {statusCfg.label}
          </span>
        )}
        <span className={cn('shrink-0 whitespace-nowrap rounded px-1.5 py-0.5 text-10', sourceCfg.cls)}>
          {sourceCfg.label}
        </span>
        {/* 动作钮两枚独立、依次排列（方形带边框按钮，同弹窗内按钮观感；builtin 源无 origin 不摆检查更新） */}
        <span className="flex shrink-0 items-center gap-1">
          {!item.builtin && (
            <Tooltip
              label={
                (status === 'update-available' ? t('library.refreshUpdatesTip') : t('library.checkUpdatesTip')) +
                (checkedAtMs > 0
                  ? ` (${t('market.checkedAgo', { min: Math.max(1, Math.round((Date.now() - checkedAtMs) / 60_000)) })})`
                  : '')
              }
              side="top"
            >
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  (status === 'update-available' ? onRefresh : onCheck)(item);
                }}
                disabled={checkState === 'loading' || refreshState === 'loading'}
                className={cn(
                  'flex h-6 w-6 items-center justify-center rounded border border-edge/[0.12] bg-edge/[0.03] hover:bg-edge/[0.08] disabled:cursor-not-allowed [&_svg]:pointer-events-none',
                  status === 'update-available'
                    ? 'text-orange-300 hover:text-orange-200'
                    : 'text-neutral-400 hover:text-blue-400',
                )}
              >
                <FeedbackIcon
                  state={status === 'update-available' ? refreshState : checkState}
                  className="h-3.5 w-3.5"
                  icon={
                    status === 'update-available' ? (
                      <RefreshCw className="h-3.5 w-3.5" />
                    ) : (
                      <SearchCheck className="h-3.5 w-3.5" />
                    )
                  }
                />
              </button>
            </Tooltip>
          )}
          {item.source === 'legacy' && (
            <Tooltip label={t('library.migrateTip')} side="top">
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  onMigrate(item);
                }}
                disabled={migrateState === 'loading'}
                className="flex h-6 w-6 items-center justify-center rounded border border-edge/[0.12] bg-edge/[0.03] text-neutral-400 hover:bg-edge/[0.08] hover:text-blue-400 disabled:cursor-not-allowed [&_svg]:pointer-events-none"
              >
                <FolderOpen className="h-3.5 w-3.5" />
              </button>
            </Tooltip>
          )}
          {!item.builtin && (
            <Tooltip label={item.managed ? t('library.removeMarketTip') : t('library.removeLegacyTip')} side="top">
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  onRemove(item);
                }}
                disabled={removeState === 'loading'}
                className="flex h-6 w-6 items-center justify-center rounded border border-edge/[0.12] bg-edge/[0.03] text-neutral-400 hover:bg-edge/[0.08] hover:text-red-400 disabled:cursor-not-allowed [&_svg]:pointer-events-none"
              >
                <Trash2 className="h-3.5 w-3.5" />
              </button>
            </Tooltip>
          )}
        </span>
      </span>
    </div>
  );
}
