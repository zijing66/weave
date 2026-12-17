import type { StatuslineNamedColor } from './config.js';

/** Classic 16-colour foreground codes, keyed by the seven named colours. */
export const ANSI: Record<StatuslineNamedColor, string> = {
  gray: '90',
  red: '31',
  green: '32',
  yellow: '33',
  blue: '34',
  magenta: '35',
  cyan: '36',
};

/** 16-colour background codes (bright black for gray). */
export const BG: Record<StatuslineNamedColor, string> = {
  gray: '100',
  red: '41',
  green: '42',
  yellow: '43',
  blue: '44',
  magenta: '45',
  cyan: '46',
};

/**
 * ANSI colour encoding runtime embedded into the generated statusline script:
 * named / indexed / truecolor → SGR sequences; unknown values degrade to
 * white / no background so a bad config can never emit a malformed escape.
 */
export function colorRuntime(): string {
  return `// --- colour encoding -------------------------------------------------------
// A colour is a named ANSI colour ('red'), an indexed value ('ansi256:196') or
// truecolor hex ('#rrggbb' / '#rgb'). Anything unrecognised degrades to white
// (fg) or no background rather than emitting a broken escape sequence.

function hexToRgb(color) {
  var six = /^#([0-9a-fA-F]{6})$/.exec(color);
  if (six) {
    var s = six[1];
    return [parseInt(s.slice(0, 2), 16), parseInt(s.slice(2, 4), 16), parseInt(s.slice(4, 6), 16)];
  }
  var three = /^#([0-9a-fA-F]{3})$/.exec(color);
  if (three) {
    var t = three[1];
    return [parseInt(t[0] + t[0], 16), parseInt(t[1] + t[1], 16), parseInt(t[2] + t[2], 16)];
  }
  return null;
}

function indexed(color) {
  var m = /^ansi256:(\\d{1,3})$/.exec(color);
  if (!m) return null;
  var n = Number(m[1]);
  return n >= 0 && n <= 255 ? n : null;
}

function fgCode(color) {
  if (!color) return '39';
  if (ANSI[color]) return ANSI[color];
  var n = indexed(color);
  if (n !== null) return '38;5;' + n;
  var rgb = hexToRgb(color);
  if (rgb) return '38;2;' + rgb[0] + ';' + rgb[1] + ';' + rgb[2];
  return '37';
}

function bgCode(color) {
  if (!color) return null;
  if (BG[color]) return BG[color];
  var n = indexed(color);
  if (n !== null) return '48;5;' + n;
  var rgb = hexToRgb(color);
  if (rgb) return '48;2;' + rgb[0] + ';' + rgb[1] + ';' + rgb[2];
  return null;
}

function paint(text, color, bold, bg) {
  var fg = fgCode(color);
  var prefix = bold ? '1;' : '';
  var b = bgCode(bg);
  return '\\x1b[' + prefix + fg + (b ? ';' + b : '') + 'm' + text + '\\x1b[0m';
}

function dim(text) {
  return '\\x1b[2;90m' + text + '\\x1b[0m';
}`;
}
