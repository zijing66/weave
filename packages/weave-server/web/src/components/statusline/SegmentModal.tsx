import type {
  SegmentKey,
  StatuslineConfig,
  StatuslineSegment,
} from '@/lib/api';
import { useStatuslineVocabulary } from '@/lib/statusline-vocabulary';
import { Overlay } from '@/components/ui/overlay';
import { Input } from '@/components/ui/input';
import { Tooltip } from '@/components/ui/tooltip';
import { cn } from '@/lib/utils';
import { useT } from '@/i18n/I18nProvider';
import { ColorPicker } from './StatuslinePickers';
import { BAR_STYLES, RATE_WINDOWS, SEGMENTS, TOKEN_METRICS } from './statusline-model';

/**
 * Small dialog for one capsule: switch its type with the tags (a tag whose
 * type already lives on another row shows where, and moves it here), edit
 * every field, or take the capsule out of its row. Portalled to <body> so the
 * card's backdrop-filter cannot trap the fixed overlay.
 */
export function SegmentModal({
  editing,
  config,
  placedIn,
  onPick,
  onPatch,
  onUnplace,
  onClose,
}: {
  editing: { line: number; key: SegmentKey | null };
  config: StatuslineConfig;
  placedIn: (k: SegmentKey) => number;
  onPick: (k: SegmentKey) => void;
  onPatch: (k: SegmentKey, p: Partial<StatuslineSegment>) => void;
  onUnplace: () => void;
  onClose: () => void;
}) {
  const key = editing.key;
  const seg = key ? config.segments[key] : null;
  const t = useT();
  const vocabulary = useStatuslineVocabulary();
  if (!vocabulary) return null;

  return (
    <Overlay
      open
      onClose={onClose}
      containerClassName="inset-0 flex items-center justify-center p-4"
      backdrop="bg-black/50"
    >
      <div className="w-full max-w-md space-y-3 rounded-xl border border-edge/10 bg-neutral-900 p-4 shadow-mac">
        <div className="flex items-center gap-2">
          <span className="text-sm font-semibold text-neutral-100">
            {key
              ? `${config.segments[key].icon ? config.segments[key].icon + ' ' : ''}${
                  t(SEGMENTS.find((s) => s.key === key)!.labelKey)
                }`
              : t('statusline.addBlockTitle')}
          </span>
          <span className="text-10 text-neutral-500">
            {t('statusline.rowN', { n: editing.line + 1 })}
          </span>
          <Tooltip label={t('statusline.closeEsc')} className="ml-auto">
            <button onClick={onClose} className="text-neutral-500 hover:text-neutral-300">
              ✕
            </button>
          </Tooltip>
        </div>

        {/* type tags — pick a new type; a type placed elsewhere shows its row */}
        <div className="flex flex-wrap gap-1.5">
          {SEGMENTS.map((s) => {
            const at = placedIn(s.key);
            const isCurrent = s.key === key;
            const otherRow = at >= 0 && at !== editing.line;
            return (
              <Tooltip key={s.key} label={otherRow ? t('statusline.tagOtherRow', { n: at + 1 }) : s.key}>
                <button
                  type="button"
                  onClick={() => {
                    if (!isCurrent) onPick(s.key);
                  }}
                  className={cn(
                  'rounded-full border px-1.5 py-0.5 text-10 transition-colors',
                  isCurrent
                    ? 'border-blue-500/50 bg-blue-900/50 text-blue-200'
                    : otherRow
                      ? 'border-transparent bg-neutral-800/70 text-amber-400/80 hover:bg-neutral-700 hover:text-amber-300'
                      : 'border-transparent bg-neutral-800/70 text-neutral-400 hover:bg-neutral-700 hover:text-neutral-200',
                )}
              >
                {t(s.labelKey)}
                {otherRow && (
                  <span className="ml-1 text-9 opacity-70">
                    {t('statusline.rowShort', { n: at + 1 })}
                  </span>
                )}
                </button>
              </Tooltip>
            );
          })}
        </div>

        {key === null && (
          <p className="text-xs text-neutral-500">{t('statusline.pickHint')}</p>
        )}

        {key && seg && (
          <>
            <div className="flex flex-wrap items-center gap-1.5 text-xs">
              <button
                onClick={() => onPatch(key, { enabled: !seg.enabled })}
                className={cn(
                  'rounded px-2 py-0.5',
                  seg.enabled
                    ? 'bg-emerald-900/50 text-emerald-300'
                    : 'bg-neutral-800 text-neutral-500',
                )}
              >
                {seg.enabled ? t('statusline.enabled') : t('statusline.disabled')}
              </button>
              <Tooltip label={t('statusline.bold')}>
                <button
                  onClick={() => onPatch(key, { bold: !seg.bold })}
                  className={cn(
                    'rounded px-2 py-0.5',
                    seg.bold
                      ? 'bg-neutral-800 text-neutral-100 font-bold'
                      : 'text-neutral-500 hover:text-neutral-300',
                  )}
                >
                  B
                </button>
              </Tooltip>
              <Tooltip label={t('statusline.mergeHint')}>
                <label
                  className={cn(
                    'flex cursor-pointer items-center gap-1 rounded px-2 py-0.5',
                    seg.merge
                      ? 'bg-neutral-800 text-neutral-200'
                      : 'text-neutral-500 hover:text-neutral-300',
                  )}
                >
                  <input
                    type="checkbox"
                    checked={seg.merge}
                    onChange={(e) => onPatch(key, { merge: e.target.checked })}
                    className="hidden"
                  />
                  {t('statusline.merge')}
                </label>
              </Tooltip>
              <Tooltip label={t('statusline.iconHint')} className="ml-auto">
                <Input
                  value={seg.icon}
                  onChange={(e) => onPatch(key, { icon: e.target.value })}
                  placeholder={t('statusline.iconPlaceholder')}
                  className="w-14 rounded bg-neutral-800 px-1.5 py-0.5 text-center font-mono text-xs"
                />
              </Tooltip>
            </div>

            {key === 'context' && (
              <div className="flex items-center gap-1.5 text-xs text-neutral-400">
                <span className="w-10 text-neutral-600">{t('statusline.fieldStyle')}</span>
                {BAR_STYLES.map((st) => (
                  <Tooltip key={st.key} label={t(st.labelKey)}>
                    <button
                      onClick={() => onPatch(key, { style: st.key })}
                      className={cn(
                        'rounded px-1.5 py-0.5',
                        (seg.style ?? 'both') === st.key
                          ? 'bg-neutral-800 text-neutral-100'
                          : 'text-neutral-500 hover:text-neutral-300',
                      )}
                    >
                      {t(st.labelKey)}
                    </button>
                  </Tooltip>
                ))}
              </div>
            )}
            {key === 'tokens' && (
              <div className="flex items-center gap-1.5 text-xs text-neutral-400">
                <span className="w-10 text-neutral-600">{t('statusline.fieldMetric')}</span>
                {TOKEN_METRICS.map((m) => (
                  <Tooltip key={m.key} label={t(m.titleKey)}>
                    <button
                      onClick={() => onPatch(key, { metric: m.key })}
                      className={cn(
                        'rounded px-1.5 py-0.5',
                        (seg.metric ?? 'session') === m.key
                          ? 'bg-neutral-800 text-neutral-100'
                          : 'text-neutral-500 hover:text-neutral-300',
                      )}
                    >
                      {t(m.labelKey)}
                    </button>
                  </Tooltip>
                ))}
              </div>
            )}

            {key === 'rate' && (
              <div className="flex items-center gap-1.5 text-xs text-neutral-400">
                <span className="w-10 text-neutral-600">{t('statusline.fieldWindow')}</span>
                {RATE_WINDOWS.map((w) => (
                  <Tooltip key={w.key} label={t(w.titleKey)}>
                    <button
                      onClick={() => onPatch(key, { window: w.key })}
                      className={cn(
                        'rounded px-1.5 py-0.5',
                        (seg.window ?? 'five_hour') === w.key
                          ? 'bg-neutral-800 text-neutral-100'
                          : 'text-neutral-500 hover:text-neutral-300',
                      )}
                    >
                      {t(w.labelKey)}
                    </button>
                  </Tooltip>
                ))}
              </div>
            )}

            <div className="flex items-center gap-2 text-xs">
              <span className="w-10 text-neutral-600">{t('statusline.fgBg')}</span>
              <ColorPicker
                value={seg.color}
                editable
                onChange={(c) => onPatch(key, { color: c })}
              />
              <ColorPicker
                value={seg.backgroundColor}
                editable
                allowNone
                noneSelected={seg.backgroundColor === null}
                onNone={() => onPatch(key, { backgroundColor: null })}
                onChange={(c) => onPatch(key, { backgroundColor: c })}
              />
            </div>

            <div className="flex items-center gap-2 text-xs">
              <span className="w-10 text-neutral-600">{t('statusline.fieldLabel')}</span>
              <Tooltip label={t('statusline.labelInputHint')}>
                <Input
                  value={seg.label ?? ''}
                  onChange={(e) => onPatch(key, { label: e.target.value })}
                  placeholder={t('statusline.labelPlaceholder')}
                  className="w-24 rounded bg-neutral-800 px-1.5 py-0.5 font-mono"
                />
              </Tooltip>
              <span className="text-neutral-600">{t('statusline.fieldFormat')}</span>
              <Tooltip
                label={t('statusline.tokensTitle', {
                  tokens: vocabulary.segmentTokens[key].map((tok) => '{' + tok + '}').join(' '),
                })}
                className="min-w-0 flex-1"
              >
                <Input
                  value={seg.format ?? ''}
                  onChange={(e) => onPatch(key, { format: e.target.value })}
                  placeholder={vocabulary.segmentDefaultFormat[key]}
                  className="w-full rounded bg-neutral-800 px-1.5 py-0.5 font-mono"
                />
              </Tooltip>
            </div>

            <div className="flex items-center justify-between border-t border-edge/[0.06] pt-2">
              <Tooltip label={t('statusline.unplaceHint')}>
                <button
                  onClick={onUnplace}
                  className="rounded px-2 py-1 text-xs text-red-400/80 hover:bg-red-900/30 hover:text-red-300"
                >
                  {t('statusline.unplace')}
                </button>
              </Tooltip>
              <button
                onClick={onClose}
                className="rounded bg-blue-900/50 px-3 py-1 text-xs text-blue-200 hover:bg-blue-900/70"
              >
                {t('statusline.done')}
              </button>
            </div>
          </>
        )}
      </div>
    </Overlay>
  );
}
