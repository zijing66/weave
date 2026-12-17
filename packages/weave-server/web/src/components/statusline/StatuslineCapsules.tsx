import { useSortable, SortableContext, horizontalListSortingStrategy } from '@dnd-kit/sortable';
import { useDroppable } from '@dnd-kit/core';
import type { SegmentKey, StatuslineConfig, StatuslineSegment } from '@/lib/api';
import { cssFg, cssSolid } from '@/lib/statusline-color';
import { SAMPLE_TOKENS, segmentText } from '@/lib/statusline-preview';
import { useStatuslineVocabulary } from '@/lib/statusline-vocabulary';
import { Tooltip } from '@/components/ui/tooltip';
import { cn } from '@/lib/utils';
import { useT } from '@/i18n/I18nProvider';
import { SEGMENTS } from './statusline-model';

/** One segment as a preview-styled pill. Click opens the edit modal; dragging
 * reorders within or across rows — handleDragEnd swallows the trailing click. */
export function Capsule({
  segKey,
  line,
  segment,
  config,
  editable,
  lastDragEnd,
  onOpen,
}: {
  segKey: SegmentKey;
  line: number;
  segment: StatuslineSegment;
  config: StatuslineConfig;
  editable: boolean;
  lastDragEnd: { current: number };
  onOpen: (line: number, key: SegmentKey) => void;
}) {
  const t = useT();
  const vocabulary = useStatuslineVocabulary();
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({
    id: segKey,
    disabled: !editable,
    data: { line },
  });
  const style = {
    transform: transform ? `translate3d(${transform.x}px, ${transform.y}px, 0)` : undefined,
    transition,
  };
  const meta = SEGMENTS.find((s) => s.key === segKey)!;
  const on = segment.enabled;
  const text = vocabulary
    ? segmentText(segKey, segment, config, SAMPLE_TOKENS[segKey] ?? {}, vocabulary) || t(meta.labelKey)
    : '';
  const bg = on && segment.backgroundColor ? cssSolid(segment.backgroundColor) : undefined;
  const fg = on ? cssFg(segment.color) : undefined;
  return (
    <div
      ref={setNodeRef}
      style={style}
      className={cn('shrink-0 max-w-[260px]', isDragging && 'opacity-50 ring-1 ring-edge/30')}
    >
      <Tooltip
        label={
          on
            ? t('statusline.capsuleTitle', { name: t(meta.labelKey) })
            : t('statusline.capsuleTitleOff', { name: t(meta.labelKey) })
        }
      >
        <button
          {...attributes}
          {...listeners}
          onClick={() => {
            // dnd-kit also fires a click after a real drag — ignore that tail
            if (Date.now() - lastDragEnd.current < 250) return;
            onOpen(line, segKey);
          }}
          className={cn(
            'rounded-full px-2.5 py-1 text-xs whitespace-pre select-none transition',
            on
              ? 'shadow-mac-sm'
              : 'border border-dashed border-neutral-600 bg-neutral-800/60 text-neutral-500',
            editable ? 'cursor-grab active:cursor-grabbing hover:brightness-110' : 'cursor-default',
          )}
          style={bg || fg ? { backgroundColor: bg, color: fg } : undefined}
        >
          <span className="block truncate">{text}</span>
        </button>
      </Tooltip>
    </div>
  );
}

/** A statusline row: a droppable container of capsules (empty rows accept
 * drops too) plus the + pill that opens the add modal. */
export function CapsuleRow({
  li,
  row,
  linesLen,
  editable,
  config,
  lastDragEnd,
  onRemoveRow,
  onOpen,
  onAdd,
}: {
  li: number;
  row: SegmentKey[];
  linesLen: number;
  editable: boolean;
  config: StatuslineConfig;
  lastDragEnd: { current: number };
  onRemoveRow: (line: number) => void;
  onOpen: (line: number, key: SegmentKey) => void;
  onAdd: (line: number) => void;
}) {
  const t = useT();
  const { setNodeRef, isOver } = useDroppable({
    id: `line-${li}`,
    data: { line: li, container: true },
    disabled: !editable,
  });
  return (
    <div
      ref={setNodeRef}
      className={cn(
        'rounded-lg border border-edge/[0.08] bg-neutral-900/30 px-2 py-1.5 transition-shadow',
        isOver && 'ring-2 ring-emerald-400/50',
      )}
    >
      <div className="flex items-center gap-2 pb-1">
        <span className="text-10 text-neutral-600 font-mono">
          {t('statusline.rowN', { n: li + 1 })}
        </span>
        <span className="text-10 text-neutral-600">
          {t('statusline.blockCount', { n: row.length })}
        </span>
        {linesLen > 1 && (
          <Tooltip label={t('statusline.removeRow')} className="ml-auto">
            <button
              onClick={() => onRemoveRow(li)}
              disabled={!editable}
              className="text-neutral-500 hover:text-red-400 disabled:opacity-30"
            >
              <span className="text-xs leading-none">✕</span>
            </button>
          </Tooltip>
        )}
      </div>
      <SortableContext items={row} strategy={horizontalListSortingStrategy}>
        <div className="flex min-h-[34px] flex-wrap items-center gap-1.5">
          {row.length === 0 && (
            <span className="text-11 text-neutral-600">{t('statusline.emptyRowHint')}</span>
          )}
          {row.map((key) => (
            <Capsule
              key={key}
              segKey={key}
              line={li}
              segment={config.segments[key]}
              config={config}
              editable={editable}
              lastDragEnd={lastDragEnd}
              onOpen={onOpen}
            />
          ))}
          {editable && (
            <Tooltip label={t('statusline.addBlockHint')}>
              <button
                onClick={() => onAdd(li)}
                className="rounded-full border border-dashed border-neutral-600 px-2.5 py-1 text-xs text-neutral-400 transition-colors hover:border-neutral-400 hover:text-neutral-200"
              >
                {t('statusline.addBlock')}
              </button>
            </Tooltip>
          )}
        </div>
      </SortableContext>
    </div>
  );
}
