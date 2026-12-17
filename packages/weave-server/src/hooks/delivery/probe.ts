import { stripSpace } from './ack-gate.js';

/** 提交确认探针：层② 贴完正文等这么久再读屏（宿主消化 paste/附件要一两拍），
 *  CR 被吞时正文尾片段还挂在输入行。 */
export const SUBMIT_PROBE_DELAY_MS = 2_000;
/** 重试循环的补键间隔（首拍仍等 DELAY；此后每拍都重验状态与读屏再补）。 */
export const SUBMIT_PROBE_RETRY_MS = 2_500;
/** 补键后的复读确认等待（宿主消化 CR、把正文挪出输入行要一两拍）。 */
export const SUBMIT_PROBE_VERIFY_MS = 1_200;
/** 探针判据用正文尾的多少个字符（屏宽折行会让长正文对不上全量，尾部片段足够认）。 */
export const SUBMIT_PROBE_TAIL_CHARS = 40;
/** 输入行前缀（宿主 TUI 的 prompt 符）：探针只认挂在这行上的正文。 */
export const SUBMIT_PROMPT_PREFIX = '❯';

/** 探针判据用尾片段：归一空白后取尾部（屏上折行/装饰只差空白，比对不受影响）。 */
export function promptTailOf(text: string): string {
  return text.replace(/\s+/g, ' ').trim().slice(-SUBMIT_PROBE_TAIL_CHARS);
}

/** 输入行判据：`❯` 行起、剥尽全部空白后认包含——`endsWith` 会被输入行下方的
 *  分隔线/状态栏顶掉（2026-11-29 实测：正文明明挂着、结尾永远轮不到它，探针
 *  永不补 CR）；折行断口归一后也无差。已提交态（正文在 ❯ 上方、❯ 行为空）
 *  依旧不含片段、不误命中。 */
export function screenTailMatches(screen: string, tail: string): boolean {
  if (!tail) return false;
  const lines = screen.split('\n');
  const start = lines.findIndex((l) => l.includes(SUBMIT_PROMPT_PREFIX));
  if (start < 0) return false;
  const squashed = stripSpace(lines.slice(start).join(' '));
  return squashed.includes(stripSpace(tail));
}

/** 宿主把超长粘贴折叠成摘要块的屏上特征（折叠后全文尾巴不在屏上，
 *  `screenTailMatches` 必然对不上——但「正文在框、待提交」仍是事实）。 */
const PASTE_FOLD_RE = /\+\s*\d+\s+lines?|\[Pasted text/i;

/**
 * 折叠态判据：屏上找不到正文尾、但 `❯` 行起挂着一枚 paste 折叠摘要 = 超长正文
 * 在输入框里等着提交。此刻补 CR 与人手那一下等价；正文不在框（真已提交）时
 * ❯ 行是空的、不会带摘要——两个状态可分，绝不盲打。
 */
export function screenPasteFolded(screen: string): boolean {
  const lines = screen.split('\n');
  const start = lines.findIndex((l) => l.includes(SUBMIT_PROMPT_PREFIX));
  if (start < 0) return false;
  return PASTE_FOLD_RE.test(lines.slice(start).join('\n'));
}

