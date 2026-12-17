import type { MarketItem, MarketUpdateStatus } from '@/lib/api';
import type { ActionFeedback } from '@/lib/action-feedback';
import { SourceRow } from './SourceRow';

export function SourceList({
  items,
  selectedId,
  marketStatus,
  checkedAt,
  onSelect,
  onRemove,
  onMigrate,
  onCheck,
  onRefresh,
  fb,
}: {
  items: MarketItem[];
  selectedId: number | null;
  marketStatus: Map<number, MarketUpdateStatus>;
  checkedAt: number;
  onSelect: (item: MarketItem) => void;
  onRemove: (item: MarketItem) => void;
  onMigrate: (item: MarketItem) => void;
  onCheck: (item: MarketItem) => void;
  onRefresh: (item: MarketItem) => void;
  fb: ActionFeedback;
}) {
  return (
    <>
      {items.map((item) => (
        <SourceRow
          key={item.id}
          item={item}
          selected={selectedId === item.id}
          status={marketStatus.get(item.id)}
          checkedAtMs={checkedAt}
          onSelect={() => onSelect(item)}
          onRemove={onRemove}
          onMigrate={onMigrate}
          onCheck={onCheck}
          onRefresh={onRefresh}
          removeState={fb.stateOf(`mkt-remove:${item.id}`)}
          migrateState={fb.stateOf(`mkt-migrate:${item.id}`)}
          checkState={fb.stateOf(`mkt-check-one:${item.id}`)}
          refreshState={fb.stateOf(`mkt-refresh-one:${item.id}`)}
        />
      ))}
    </>
  );
}
