import { useRef } from 'react';
import { useVirtualizer } from '@tanstack/react-virtual';
import { Badge } from '@/components/ui/badge';
import { formatStamp } from '@/lib/hook-payload';

export interface ReviewListItem {
  id: string;
  type: string;
  status: string;
  summary: string;
  source: string;
  createdAt: string;
}

function Row({
  it,
  selected,
  onSelect,
}: {
  it: ReviewListItem;
  selected: boolean;
  onSelect: (id: string) => void;
}) {
  return (
    <button
      type="button"
      onClick={() => onSelect(it.id)}
      className={`w-full rounded-lg border p-2 text-left transition-colors ${selected ? 'border-blue-500/60 bg-blue-900/20' : 'border-edge/[0.06] hover:bg-neutral-800/60'}`}
    >
      <div className="flex flex-wrap items-center gap-1">
        <Badge variant="skill">{it.type}</Badge>
        <Badge variant={it.status === 'pending' ? 'warning' : 'other'}>{it.status}</Badge>
        <span className="text-10 text-neutral-500">{it.source}</span>
      </div>
      <div className="mt-1 break-all text-xs text-neutral-200">{it.summary || it.id}</div>
      <div className="text-10 text-neutral-500">{formatStamp(it.createdAt)}</div>
    </button>
  );
}

export function ReviewList({
  items,
  selectedId,
  onSelect,
}: {
  items: ReviewListItem[];
  selectedId: string | null;
  onSelect: (id: string) => void;
}) {
  const parentRef = useRef<HTMLDivElement>(null);
  const virtualItems = useVirtualizer({
    count: items.length,
    getScrollElement: () => parentRef.current,
    estimateSize: () => 76,
    overscan: 6,
    enabled: items.length > 30,
  });
  if (items.length <= 30) {
    return (
      <div className="max-h-[520px] space-y-1 overflow-y-auto p-2">
        {items.map((it) => (
          <Row key={it.id} it={it} selected={selectedId === it.id} onSelect={onSelect} />
        ))}
      </div>
    );
  }
  return (
    <div ref={parentRef} className="h-[520px] overflow-y-auto p-2">
      <div style={{ height: `${virtualItems.getTotalSize()}px`, position: 'relative', width: '100%' }}>
        {virtualItems.getVirtualItems().map((row) => {
          const it = items[row.index]!;
          return (
            <div
              key={it.id}
              data-index={row.index}
              ref={virtualItems.measureElement}
              style={{ position: 'absolute', top: 0, left: 0, width: '100%', transform: `translateY(${row.start}px)` }}
              className="pb-1"
            >
              <Row it={it} selected={selectedId === it.id} onSelect={onSelect} />
            </div>
          );
        })}
      </div>
    </div>
  );
}
