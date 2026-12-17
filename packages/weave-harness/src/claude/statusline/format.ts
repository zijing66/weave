/** Legacy 10-cell progress bar (the `bar` config overrides these). */
export const BAR_FILL = '█';
export const BAR_EMPTY = '░';
export const BAR_CELLS = 10;

/**
 * Value formatting runtime embedded into the generated statusline script:
 * percentages, compact token/duration counts, progress bars and `{token}`
 * template substitution.
 */
export function formatRuntime(): string {
  return `// Normalise a used-percentage from Claude Code: value may be 0-100 or a 0-1 fraction.
function pctOf(value) {
  if (value == null || isNaN(value)) return null;
  var p = Number(value);
  if (p <= 1 && p > 0) p = p * 100;
  return Math.max(0, Math.min(100, Math.round(p)));
}

// Compact a token count: 1000000 -> '1.0M', 12000 -> '12k', 960900 -> '960.9k'.
// M keeps one decimal (matching how context windows are quoted); k drops a
// trailing '.0' so whole thousands read as '12k' rather than '12.0k'.
function humanize(n) {
  if (n == null || isNaN(n)) return '';
  var v = Number(n);
  if (v >= 1e6) return (v / 1e6).toFixed(1) + 'M';
  if (v >= 1e3) return (v / 1e3).toFixed(1).replace(/\\.0$/, '') + 'k';
  return String(Math.round(v));
}

// Milliseconds to a compact duration: 45s / 12m / 2.5h / 3d. Empty when the
// value is missing so an absent token renders as nothing.
function humanizeMs(ms) {
  if (ms == null || isNaN(ms) || Number(ms) <= 0) return '';
  var sec = Number(ms) / 1000;
  if (sec < 60) return Math.round(sec) + 's';
  if (sec < 3600) return (sec / 60).toFixed(1).replace(/\\.0$/, '') + 'm';
  if (sec < 86400) return (sec / 3600).toFixed(1).replace(/\\.0$/, '') + 'h';
  return (sec / 86400).toFixed(1).replace(/\\.0$/, '') + 'd';
}

// Render a progress bar of CONFIG.bar.cells cells from a 0-100 percentage.
function barFor(pct, bar) {
  var cells = Math.max(1, Math.min(40, (bar && bar.cells) || BAR_CELLS));
  var fill = (bar && bar.fill) || BAR_FILL;
  var empty = (bar && bar.empty) || BAR_EMPTY;
  var filled = Math.round((pct / 100) * cells);
  // A non-zero percentage must light at least one cell: with 12 cells even 4%
  // rounds down to 0 and the bar reads as completely empty next to "(4%)".
  if (pct > 0 && filled === 0) filled = 1;
  return new Array(filled + 1).join(fill) + new Array(cells - filled + 1).join(empty);
}

// Substitute {token} placeholders; an absent token renders as nothing rather
// than the string 'undefined'.
function applyFormat(tokens, format) {
  return String(format).replace(/\\{(\\w+)\\}/g, function (_m, key) {
    return tokens[key] === undefined || tokens[key] === null ? '' : String(tokens[key]);
  });
}`;
}
