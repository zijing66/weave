import { SEGMENT_ORDER } from './config.js';

/**
 * Block rendering runtime embedded into the generated statusline script:
 * segment items → ordered blocks (merge handling, powerline joins/caps, plain
 * separators), alignment, logo and row assembly.
 */
export function renderRuntime(): string {
  return `// Collect the enabled, non-empty segments in the row's order as render items.
// An item with merge:true joins the next non-merge block (shares its
// background) — the same convention ccstatusline uses for icon-then-label pairs.
function renderParts(keys) {
  var out = [];
  for (var i = 0; i < keys.length; i++) {
    var seg = CONFIG.segments[keys[i]];
    if (!seg || !seg.enabled) continue;
    var tokens = segmentTokens(keys[i], seg);
    if (!tokens) continue;
    // trim: an optional token left empty ('{branch} {sync}' with nothing to
    // sync) must not leave a dangling separator around an otherwise good block
    var value = applyFormat(tokens, formatFor(keys[i], seg)).trim();
    if (value === '') continue;
    var label = seg.label
      ? seg.label + (CONFIG.labelSeparator == null ? ': ' : CONFIG.labelSeparator)
      : '';
    out.push({
      text: (seg.icon ? seg.icon + ' ' : '') + label + value,
      fg: seg.color,
      bold: seg.bold,
      bg: seg.backgroundColor,
      merge: !!seg.merge
    });
  }
  return out;
}

function renderLine(items) {
  var pending = [];
  var ordered = [];
  for (var i = 0; i < items.length; i++) {
    if (items[i].merge) { pending.push(items[i]); continue; }
    // the merge segments before this item join this block, sharing its bg —
    // they render flush against it (no separator of any kind)
    for (var m = 0; m < pending.length; m++) {
      pending[m].bg = items[i].bg;
      pending[m].joinsNext = true;
    }
    ordered = ordered.concat(pending);
    pending = [];
    ordered.push(items[i]);
  }
  // trailing merge segments have no following block; drop their background
  for (var j = 0; j < pending.length; j++) pending[j].bg = null;
  ordered = ordered.concat(pending);

  var isPower = !!(CONFIG.powerline && CONFIG.powerline.enabled);

  // Caps frame the run of backgrounded blocks. An item without a background
  // (the logo, or a segment whose bg was dropped) sits outside that run, so the
  // caps attach to the first/last block rather than to the row's extremes.
  var firstBg = -1;
  var lastBg = -1;
  for (var b = 0; b < ordered.length; b++) {
    if (ordered[b].bg) {
      if (firstBg < 0) firstBg = b;
      lastBg = b;
    }
  }

  var parts = [];
  var plainParts = [];
  for (var k = 0; k < ordered.length; k++) {
    var it = ordered[k];
    // a merge segment joins the item after it, so no separator goes between
    if (k > 0 && !ordered[k - 1].joinsNext) {
      var prev = ordered[k - 1];
      if (isPower && prev.bg && it.bg) {
        // powerline bridge (ccstatusline): the join glyph's fg is the previous
        // block's bg and its bg is the next block's, so the two blocks melt
        // into one chevron; when both blocks share a bg the glyph keeps the
        // previous block's fg so they read as a single block
        var bridgeFg = prev.bg === it.bg ? prev.fg : prev.bg;
        parts.push(paint(GLYPH_JOIN, bridgeFg, false, it.bg));
        plainParts.push(GLYPH_JOIN);
      } else if (isPower) {
        parts.push(' '); // a block without bg gets a plain gap, never a '│'
        plainParts.push(' ');
      } else {
        parts.push(CONFIG.separator);
        plainParts.push(CONFIG.separator);
      }
    }
    // an empty cap config ("" / disabled) skips that cap entirely
    if (isPower && k === firstBg && GLYPH_START) {
      parts.push(paint(GLYPH_START, it.bg, false, null));
      plainParts.push(GLYPH_START);
    }
    if (isPower) {
      parts.push(paint(' ' + it.text + ' ', it.fg, it.bold, it.bg));
      plainParts.push(' ' + it.text + ' ');
    } else {
      parts.push(paint(it.text, it.fg, it.bold, null));
      plainParts.push(it.text);
    }
    if (isPower && k === lastBg && GLYPH_END) {
      parts.push(paint(GLYPH_END, it.bg, false, null));
      plainParts.push(GLYPH_END);
    }
  }
  return { line: parts.join(''), plain: plainParts.join('') };
}

// Pad the line so it sits left / centre / right of the terminal width. The
// script runs as a subprocess, so it falls back to a sane default width. A
// small safety margin keeps the statusline clear of the terminal's right
// edge (ccstatusline reserves 6 columns for the same reason).
function alignLine(rendered) {
  if (CONFIG.align === 'left') return rendered.line;
  var cols =
    (input.terminal && (input.terminal.columns || input.terminal.width)) ||
    (typeof input.terminal_width === 'number' && input.terminal_width) ||
    (process.stdout && process.stdout.columns) ||
    80;
  var usable = Math.max(20, cols - 6);
  var pad = 0;
  if (CONFIG.align === 'right') pad = Math.max(0, usable - rendered.plain.length - 2);
  else pad = Math.max(0, Math.floor((usable - rendered.plain.length) / 2));
  if (pad <= 0) return rendered.line;
  return new Array(pad + 1).join(' ') + rendered.line;
}

// The logo is always rendered — it identifies the statusline as weave's and
// carries the version that generated this script. Only its text/colour vary.
function logoItem() {
  return {
    text: CONFIG.logoText + ' v' + WEAVE_VERSION,
    fg: CONFIG.logoColor,
    bold: true,
    bg: null,
    merge: false
  };
}

// Ordered rows; each row is the left-to-right segment order. The logo prefixes
// row 0 only; rows are joined with a dim divider.
var rows = CONFIG.lines && CONFIG.lines.length ? CONFIG.lines : [${JSON.stringify(SEGMENT_ORDER)}];
var renderedLines = [];
for (var li = 0; li < rows.length; li++) {
  var items = renderParts(rows[li]);
  if (li === 0) items.unshift(logoItem());
  // lead each content line with a reset so Claude Code's dim setting for the
  // statusline area does not wash out our colours (ccstatusline does the same)
  renderedLines.push('\\x1b[0m' + alignLine(renderLine(items)));
  // the row divider is configurable and empty by default (the reference
  // layout stacks its rows with no rule between them)
  if (li < rows.length - 1 && CONFIG.divider) renderedLines.push(dim(CONFIG.divider));
}
process.stdout.write(renderedLines.join('\\n'));`;
}
