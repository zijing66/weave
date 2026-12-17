import type { ReactNode } from 'react';
import type { StatuslineConfig } from '@/lib/api';
import { cssFg, cssSolid } from '@/lib/statusline-color';
import type { PreviewItem } from '@/lib/statusline-preview';
import { cn } from '@/lib/utils';
import { DEFAULT_END_CAP, DEFAULT_JOIN, DEFAULT_START_CAP } from './statusline-model';

/** Renders a row as joined powerline blocks, or plain text when powerline is off.
 * Mirrors the generator: the join glyph's fg is the previous block's bg (or the
 * previous fg when both blocks share a bg), caps frame the row transparently. */
export function PowerlineRow({
  items,
  config,
}: {
  items: PreviewItem[];
  config: StatuslineConfig;
}) {
  if (!config.powerline.enabled) {
    return (
      <span className="nerd-font">
        {items
          .map((it) => (
            <span
              key={it.text + it.fg}
              className={cn(it.bold && 'font-bold')}
              style={{ color: cssFg(it.fg) }}
            >
              {it.text}
            </span>
          ))
          .reduce<ReactNode[]>((acc, el, i) => {
            if (i > 0) acc.push(<span key={`sep-${i}`}>{config.separator}</span>);
            acc.push(el);
            return acc;
          }, [])}
      </span>
    );
  }
  const pl = config.powerline;
  const join = pl.separator ?? DEFAULT_JOIN;
  const startCap = pl.startCap ?? DEFAULT_START_CAP;
  const endCap = pl.endCap ?? DEFAULT_END_CAP;
  const first = items[0];
  const last = items[items.length - 1];
  return (
    <span className="nerd-font inline-flex items-stretch">
      {/* caps/joins paint a block's BACKGROUND colour as text — cssSolid, not
          cssFg: the two palettes diverge for named colours, which showed up
          as a visible shade gap against the block fill (mirrors the
          generator, where fg and bg take the same config value). */}
      {startCap && first?.bg && (
        <span className="whitespace-pre" style={{ color: cssSolid(first.bg) }}>
          {startCap}
        </span>
      )}
      {items.map((it, i) => {
        const prev = items[i - 1];
        const bridged = i > 0 && !prev.joinsNext;
        // bridge between adjacent backgrounded blocks; a bg-less block gets a gap
        const showGlyph = bridged && !!it.bg && !!prev.bg && join !== '';
        return (
          <span key={i} className="inline-flex items-stretch">
            {bridged &&
              (showGlyph ? (
                <span
                  className="whitespace-pre"
                  style={{
                    backgroundColor: cssSolid(it.bg!),
                    color:
                      prev.bg === it.bg ? cssFg(prev.fg) : cssSolid(prev.bg!),
                  }}
                >
                  {join}
                </span>
              ) : (
                <span className="w-1" />
              ))}
            <span
              className={cn('px-1.5 whitespace-pre', it.bold && 'font-bold')}
              style={{
                ...(it.bg ? { backgroundColor: cssSolid(it.bg) } : {}),
                color: cssFg(it.fg),
              }}
            >
              {it.text}
            </span>
          </span>
        );
      })}
      {endCap && last?.bg && (
        <span className="whitespace-pre" style={{ color: cssSolid(last.bg) }}>
          {endCap}
        </span>
      )}
    </span>
  );
}
