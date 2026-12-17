import { useState } from 'react';
import type { StatuslineColor } from '@/lib/api';
import {
  ANSI256_GRID,
  colorLabel,
  cssSolid,
  parseColorInput,
} from '@/lib/statusline-color';
import { Input } from '@/components/ui/input';
import { Tooltip } from '@/components/ui/tooltip';
import { cn } from '@/lib/utils';
import { useT } from '@/i18n/I18nProvider';
import type { MessageKey } from '@/i18n/dict';
import { isNamedColor, toHexInput } from './statusline-model';
import { useStatuslineVocabulary } from '@/lib/statusline-vocabulary';

/** One glyph role's preset buttons. `undefined` selects the default preset;
 * an explicit empty string means "disabled" (caps only). */
export function GlyphPicker({
  label,
  value,
  fallback,
  presets,
  editable,
  allowNone,
  onChange,
}: {
  label: string;
  value: string | undefined;
  fallback: string;
  presets: { char: string; nameKey: MessageKey }[];
  editable: boolean;
  allowNone?: boolean;
  onChange: (v: string) => void;
}) {
  const t = useT();
  const current = value ?? fallback;
  return (
    <div className="flex items-center gap-1">
      <span className="text-neutral-500">{label}</span>
      {presets.map((p) => (
        <Tooltip
          key={p.nameKey}
          label={`${t(p.nameKey)} (U+${p.char.codePointAt(0)!.toString(16).toUpperCase()})`}
        >
          <button
            onClick={() => onChange(p.char)}
            disabled={!editable}
            className={cn(
              // nerd-font = bundled Nerd Font + mono fallback; plain font-mono
              // shows tofu here on machines without a system Nerd Font
              'nerd-font w-6 h-6 rounded flex items-center justify-center disabled:opacity-30',
              current === p.char
                ? 'bg-neutral-800 text-neutral-100 ring-1 ring-edge/30'
                : 'text-neutral-400 hover:text-neutral-200 hover:bg-neutral-900',
            )}
          >
            {p.char}
          </button>
        </Tooltip>
      ))}
      {allowNone && (
        <Tooltip label={t('statusline.disableCap')}>
          <button
            onClick={() => onChange('')}
            disabled={!editable}
            className={cn(
              'rounded px-1.5 h-6 text-10 disabled:opacity-30',
              value === ''
                ? 'bg-neutral-800 text-neutral-100 ring-1 ring-edge/30'
                : 'text-neutral-500 hover:text-neutral-300',
            )}
          >
            {t('statusline.none')}
          </button>
        </Tooltip>
      )}
    </div>
  );
}

/**
 * A colour swatch strip plus an expandable popover.
 *
 * The seven named colours stay one click away; the popover adds the full 256
 * palette and a native colour input for arbitrary hex. Values resolve through
 * `cssSolid`, so an `ansi256:` index or a `#rrggbb` renders exactly, which
 * Tailwind classes could not express.
 */
export function ColorPicker({
  value,
  editable,
  onChange,
  allowNone,
  noneSelected,
  onNone,
}: {
  value: StatuslineColor | null;
  editable: boolean;
  onChange: (c: StatuslineColor) => void;
  allowNone?: boolean;
  noneSelected?: boolean;
  onNone?: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState('');
  const t = useT();
  const vocabulary = useStatuslineVocabulary();
  if (!vocabulary) return null;
  const namedColors = vocabulary.namedColors;

  const commitDraft = (): void => {
    const parsed = parseColorInput(draft);
    if (parsed) onChange(parsed);
    setDraft('');
  };

  return (
    <div className="flex gap-1 items-center">
      {allowNone && (
        <Tooltip label={t('statusline.noBackground')}>
          <button
            type="button"
            onClick={onNone}
            disabled={!editable}
            className={cn(
              'h-3.5 w-3.5 rounded border border-edge/20 disabled:opacity-30',
              noneSelected ? 'ring-2 ring-edge/60 bg-neutral-800' : 'opacity-40',
            )}
          >
            <span className="block h-px bg-neutral-500 rotate-45" />
          </button>
        </Tooltip>
      )}

      {namedColors.map((c) => (
        <Tooltip key={c} label={c}>
          <button
            type="button"
            onClick={() => onChange(c)}
            disabled={!editable}
            style={{ backgroundColor: cssSolid(c) }}
            className={cn(
              'h-3.5 w-3.5 rounded-full disabled:opacity-30',
              value === c ? 'ring-2 ring-edge/60' : 'opacity-50',
            )}
          />
        </Tooltip>
      ))}

      <Tooltip
        label={
          value && !isNamedColor(value, namedColors)
            ? t('statusline.moreColorsCurrent', { color: colorLabel(value) })
            : t('statusline.moreColors')
        }
      >
        <button
          type="button"
          onClick={() => setOpen((v) => !v)}
          disabled={!editable}
          style={value && !isNamedColor(value, namedColors) ? { backgroundColor: cssSolid(value) } : undefined}
          className={cn(
            'h-3.5 w-3.5 rounded-full border border-edge/25 text-8 leading-none disabled:opacity-30',
            value && !isNamedColor(value, namedColors) ? 'ring-2 ring-edge/60' : 'opacity-50 text-neutral-400',
          )}
        >
          {value && !isNamedColor(value, namedColors) ? '' : '+'}
        </button>
      </Tooltip>

      {open && editable && (
        <div className="relative">
          <div className="absolute z-20 left-0 top-5 w-64 rounded border border-edge/15 bg-neutral-950 p-2 shadow-xl">
            <div className="grid grid-cols-[repeat(16,minmax(0,1fr))] gap-[2px]">
              {ANSI256_GRID.map((hex, i) => (
                <Tooltip key={i} label={`ansi256:${i}`}>
                  <button
                    type="button"
                    onClick={() => {
                      onChange(`ansi256:${i}` as StatuslineColor);
                      setOpen(false);
                    }}
                    style={{ backgroundColor: hex }}
                    className="h-3 w-3 rounded-sm hover:ring-1 hover:ring-edge/70"
                  />
                </Tooltip>
              ))}
            </div>
            <div className="mt-2 flex items-center gap-1">
              <input
                type="color"
                value={toHexInput(value)}
                onChange={(e) => onChange(e.target.value.toLowerCase() as StatuslineColor)}
                className="h-6 w-8 bg-transparent"
                aria-label={t('statusline.pickTruecolor')}
              />
              <Input
                value={draft}
                onChange={(e) => setDraft(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') commitDraft();
                }}
                placeholder={t('statusline.colorPlaceholder')}
                className="bg-neutral-900 rounded px-1.5 py-0.5 text-11 font-mono flex-1"
              />
              <button
                type="button"
                onClick={commitDraft}
                className="text-11 rounded bg-neutral-800 px-2 py-0.5 text-neutral-300 hover:bg-neutral-700"
              >
                {t('statusline.ok')}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
