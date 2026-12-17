import {
  NAMED_COLORS,
  type SegmentKey,
  type StatuslineAlign,
  type StatuslineColor,
  type StatuslineConfig,
  type StatuslineSegment,
} from '@/lib/api';
import { cssSolid } from '@/lib/statusline-color';
import type { MessageKey } from '@/i18n/dict';

export const SEGMENTS: { key: SegmentKey; labelKey: MessageKey; sample: string }[] = [
  { key: 'project', labelKey: 'seg.project', sample: 'my-project' },
  { key: 'git', labelKey: 'seg.git', sample: 'main (2↓/1↑)' },
  { key: 'git_user', labelKey: 'seg.gitUser', sample: 'yao <yao@weave.dev>' },
  { key: 'changes', labelKey: 'seg.changes', sample: '3' },
  { key: 'model', labelKey: 'seg.model', sample: 'claude-sonnet-5' },
  { key: 'thinking', labelKey: 'seg.thinking', sample: 'high' },
  { key: 'context', labelKey: 'seg.context', sample: '78% ▰▰▰▰▰▰▰▱▱' },
  { key: 'tokens', labelKey: 'seg.tokens', sample: '12k' },
  { key: 'cost', labelKey: 'seg.cost', sample: '$0.42' },
  { key: 'rate', labelKey: 'seg.rate', sample: '5h 45%' },
  { key: 'time', labelKey: 'seg.time', sample: '12:30' },
  { key: 'version', labelKey: 'seg.version', sample: '2.1.286' },
  { key: 'output_style', labelKey: 'seg.output_style', sample: 'explanatory' },
  { key: 'session', labelKey: 'seg.session', sample: 'feat-statusline' },
  { key: 'exceeds200k', labelKey: 'seg.exceeds200k', sample: '200k' },
  { key: 'fast_mode', labelKey: 'seg.fast_mode', sample: 'fast' },
  { key: 'vim', labelKey: 'seg.vim', sample: 'INSERT' },
  { key: 'pr', labelKey: 'seg.pr', sample: '#482' },
  { key: 'worktree', labelKey: 'seg.worktree', sample: 'weave-next' },
  { key: 'agent', labelKey: 'seg.agent', sample: 'reviewer' },
];

/** Shortcut row in the swatch strip; the popover exposes the full range. */
export const COLORS: StatuslineColor[] = [...NAMED_COLORS];

export const ALIGNS: { key: StatuslineAlign; labelKey: MessageKey }[] = [
  { key: 'left', labelKey: 'align.left' },
  { key: 'center', labelKey: 'align.center' },
  { key: 'right', labelKey: 'align.right' },
];

export const BAR_STYLES: { key: 'percent' | 'bar' | 'both'; labelKey: MessageKey }[] = [
  { key: 'percent', labelKey: 'statusline.barStyle.percent' },
  { key: 'bar', labelKey: 'statusline.barStyle.bar' },
  { key: 'both', labelKey: 'statusline.barStyle.both' },
];

/** Which quantity the `tokens` segment reports. */
export const TOKEN_METRICS: {
  key: 'session' | 'context';
  labelKey: MessageKey;
  titleKey: MessageKey;
}[] = [
  {
    key: 'session',
    labelKey: 'statusline.metric.session',
    titleKey: 'statusline.metric.sessionTitle',
  },
  {
    key: 'context',
    labelKey: 'statusline.metric.context',
    titleKey: 'statusline.metric.contextTitle',
  },
];

/** Which rate-limit window the `rate` block reports. */
export const RATE_WINDOWS: {
  key: 'five_hour' | 'seven_day' | 'spend';
  labelKey: MessageKey;
  titleKey: MessageKey;
}[] = [
  { key: 'five_hour', labelKey: 'rateWin.fiveHour.label', titleKey: 'rateWin.fiveHour.title' },
  { key: 'seven_day', labelKey: 'rateWin.sevenDay.label', titleKey: 'rateWin.sevenDay.title' },
  { key: 'spend', labelKey: 'rateWin.spend.label', titleKey: 'rateWin.spend.title' },
];

// Powerline glyph presets (Nerd Font code points — spelled out so the source
// stays copy-paste safe; a literal PUA char does not survive editing reliably).
const glyph = (hex: number, nameKey: MessageKey): { char: string; nameKey: MessageKey } => ({
  char: String.fromCodePoint(hex),
  nameKey,
});
/** Classic triangle set — used when the config leaves a glyph field undefined. */
export const DEFAULT_JOIN = String.fromCodePoint(0xe0b0);
export const DEFAULT_START_CAP = String.fromCodePoint(0xe0b2);
export const DEFAULT_END_CAP = String.fromCodePoint(0xe0b0);
export const JOIN_PRESETS = [
  glyph(0xe0b0, 'statusline.glyph.triangleRight'),
  glyph(0xe0b2, 'statusline.glyph.triangleLeft'),
  glyph(0xe0b4, 'statusline.glyph.roundRight'),
  glyph(0xe0b6, 'statusline.glyph.roundLeft'),
];
export const START_CAP_PRESETS = [
  glyph(0xe0b2, 'statusline.glyph.triangle'),
  glyph(0xe0b6, 'statusline.glyph.round'),
  glyph(0xe0ba, 'statusline.glyph.lowerTriangle'),
  glyph(0xe0be, 'statusline.glyph.diagonal'),
];
export const END_CAP_PRESETS = [
  glyph(0xe0b0, 'statusline.glyph.triangle'),
  glyph(0xe0b4, 'statusline.glyph.round'),
  glyph(0xe0b8, 'statusline.glyph.lowerTriangle'),
  glyph(0xe0bc, 'statusline.glyph.diagonal'),
];

export const isNamedColor = (c: string): boolean => (NAMED_COLORS as readonly string[]).includes(c);

/** A valid `#rrggbb` for `<input type="color">`, which cannot show names. */
export function toHexInput(color: StatuslineColor | null): string {
  if (!color) return '#000000';
  return /^#[0-9a-fA-F]{6}$/.test(color) ? color : cssSolid(color);
}

export type SaveState = 'idle' | 'saving' | 'saved' | 'error';

/** Move a segment from one row to another at a given index. */
export function moveAcrossLines(
  lines: SegmentKey[][],
  from: number,
  to: number,
  key: SegmentKey,
  toIndex: number,
): SegmentKey[][] {
  const next = lines.map((row) => [...row]);
  const idx = next[from].indexOf(key);
  if (idx >= 0) next[from].splice(idx, 1);
  next[to].splice(Math.min(toIndex, next[to].length), 0, key);
  return next;
}

export function updateSegment(
  config: StatuslineConfig,
  key: SegmentKey,
  patch: Partial<StatuslineSegment>,
): StatuslineConfig {
  return {
    ...config,
    segments: { ...config.segments, [key]: { ...config.segments[key], ...patch } },
  };
}

export function patchConfig(config: StatuslineConfig, p: Partial<StatuslineConfig>): StatuslineConfig {
  return { ...config, ...p };
}

export function addRowConfig(config: StatuslineConfig): StatuslineConfig {
  return { ...config, lines: [...config.lines, []] };
}

export function removeRowConfig(config: StatuslineConfig, line: number): StatuslineConfig {
  if (config.lines.length <= 1) return config;
  const rows = config.lines.map((r) => [...r]);
  const removed = rows.splice(line, 1)[0] ?? [];
  // merge the removed row's segments into the adjacent row so every segment
  // stays reachable (a segment checked on is always renderable somewhere)
  const target = line > 0 ? line - 1 : 0;
  rows[target] = [...rows[target], ...removed];
  return { ...config, lines: rows };
}

/** Insert a key at the end of a row, first removing it from every row
 * (used by the modal's type tags: picking a placed type MOVES it here). */
export function placeKeyInLineConfig(
  config: StatuslineConfig,
  line: number,
  key: SegmentKey,
): StatuslineConfig {
  const rows = config.lines.map((r) => r.filter((k) => k !== key));
  rows[line] = [...rows[line], key];
  return { ...config, lines: rows };
}

/** Swap the key occupying a slot, preserving its position; the target type
 * may live on another row (it is moved, never duplicated). */
export function switchKeyInLineConfig(
  config: StatuslineConfig,
  line: number,
  from: SegmentKey,
  to: SegmentKey,
): StatuslineConfig {
  const rows = config.lines.map((r) => r.filter((k) => k !== from && k !== to));
  const idx = config.lines[line].indexOf(from);
  const at = Math.min(Math.max(idx, 0), rows[line].length);
  rows[line] = [...rows[line].slice(0, at), to, ...rows[line].slice(at)];
  return { ...config, lines: rows };
}

/** Take a capsule out of its row; the key stays configured so re-adding it
 * from the + pill restores the same styling. */
export function unplaceFromLineConfig(
  config: StatuslineConfig,
  line: number,
  key: SegmentKey,
): StatuslineConfig {
  return {
    ...config,
    lines: config.lines.map((r, i) => (i === line ? r.filter((k) => k !== key) : r)),
  };
}

export function dragSegmentsConfig(
  config: StatuslineConfig,
  {
    key,
    fromLine,
    overLine,
    overContainer,
    overId,
  }: {
    key: SegmentKey;
    fromLine: number;
    overLine: number;
    overContainer: boolean;
    overId: string;
  },
): StatuslineConfig {
  if (fromLine < 0 || overLine < 0) return config;
  // dropped on a row container (empty row / row tail) → append to that row
  if (overContainer) {
    if (fromLine === overLine) return config;
    return {
      ...config,
      lines: moveAcrossLines(config.lines, fromLine, overLine, key, config.lines[overLine].length),
    };
  }
  // dropped on a segment (same or another row)
  if (key === overId) return config;
  const fromIdx = config.lines[fromLine].indexOf(key);
  if (fromIdx < 0) return config;
  if (fromLine === overLine) {
    const toIdx = config.lines[overLine].indexOf(overId as SegmentKey);
    if (toIdx < 0) return config;
    const lines = config.lines.map((r) => [...r]);
    const [moved] = lines[fromLine].splice(fromIdx, 1);
    lines[fromLine].splice(toIdx, 0, moved);
    return { ...config, lines };
  }
  const toIdx = config.lines[overLine].indexOf(overId as SegmentKey);
  return {
    ...config,
    lines: moveAcrossLines(
      config.lines,
      fromLine,
      overLine,
      key,
      toIdx < 0 ? config.lines[overLine].length : toIdx,
    ),
  };
}
