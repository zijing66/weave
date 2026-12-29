import { isCompleteJsonLine, readNewLinesEachAsync, transcriptSize, type LineCursor } from './transcript-cursor.js';
import type { ArtifactCandidate } from '../driver/artifacts.js';

export interface ArtifactScanResult {
  candidates: ArtifactCandidate[];
  nextOffset: number;
  nextTail?: string;
  reset: boolean;
}

const ARTIFACT_TOKEN_RE = /[^\s"'<>|;()\[\]{},]+/g;
const WINDOWS_DRIVE_RE = /[A-Za-z]:[\\/]/;

function cleanArtifactToken(raw: string): string {
  const drive = raw.search(WINDOWS_DRIVE_RE);
  if (drive >= 0) return raw.slice(drive);
  const eq = raw.lastIndexOf('=');
  if (eq >= 0) return raw.slice(eq + 1);
  const colon = raw.lastIndexOf(':');
  if (colon >= 0) return raw.slice(colon + 1);
  return raw;
}

function extensionSuffixRe(extensions: readonly string[]): RegExp {
  const exts = extensions
    .map((ext) => ext.trim().replace(/^\./, '').toLowerCase())
    .filter((ext) => /^[a-z0-9][a-z0-9+_-]{0,15}$/i.test(ext));
  const group = (exts.length > 0 ? exts : ['md', 'docx', 'pdf'])
    .map((ext) => ext.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
    .join('|');
  return new RegExp(`\\.(?:${group})(?![A-Za-z0-9])`, 'gi');
}

export function clipAround(text: string, index: number, length: number, radius = 70): string {
  const start = Math.max(0, index - radius);
  const end = Math.min(text.length, index + length + radius);
  return text.slice(start, end).replace(/\s+/g, ' ').trim().slice(0, 220);
}

/**
 * 按空白/标点切 token 再查扩展名（线性扫描），不用带嵌套量词的大正则——
 * 长路径/长文本上正则会回溯成分钟级卡死。
 */
export function extractArtifactTokens(
  text: string,
  extensions: readonly string[],
): Array<{ path: string; snippet: string }> {
  if (!text) return [];
  const extRe = extensionSuffixRe(extensions);
  const out: Array<{ path: string; snippet: string }> = [];
  const seen = new Set<string>();
  for (const tokenMatch of text.matchAll(ARTIFACT_TOKEN_RE)) {
    const token = tokenMatch[0];
    if (token.length > 4096) continue;
    extRe.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = extRe.exec(token)) !== null) {
      if (match.index <= 0) continue;
      const raw = cleanArtifactToken(
        token.slice(0, match.index + match[0].length).replace(/^[`'"(]+|[`'"),.;:]+$/g, ''),
      );
      if (!raw || raw.length > 1024) continue;
      const key = raw.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({
        path: raw,
        snippet: clipAround(text, tokenMatch.index ?? 0, match.index + match[0].length),
      });
      if (out.length >= 80) return out;
    }
  }
  return out;
}

export async function scanTranscriptLines(
  transcriptPath: string | null,
  opts: { offset?: number; tail?: string; extensions: readonly string[] },
  onLine: (line: string, candidates: ArtifactCandidate[]) => void,
): Promise<ArtifactScanResult | null> {
  if (!transcriptPath) return null;
  const size = transcriptSize(transcriptPath);
  if (size === null) return null;
  const cursor: LineCursor =
    opts.offset !== undefined
      ? { offset: Math.max(0, opts.offset), ...(opts.tail ? { tail: opts.tail } : {}) }
      : { offset: size };
  let reset = false;
  const candidates: ArtifactCandidate[] = [];
  const ok = await readNewLinesEachAsync(
    transcriptPath,
    cursor,
    size,
    (line) => onLine(line, candidates),
    isCompleteJsonLine,
    () => {
      reset = true;
    },
  );
  if (!ok) return null;
  return {
    candidates,
    nextOffset: cursor.offset,
    ...(cursor.tail ? { nextTail: cursor.tail } : {}),
    reset,
  };
}

export function stringOfTextParts(value: unknown): string {
  if (typeof value === 'string') return value;
  if (!Array.isArray(value)) return '';
  const parts: string[] = [];
  for (const item of value) {
    if (typeof item === 'string') parts.push(item);
    else if (item && typeof item === 'object' && typeof (item as { text?: unknown }).text === 'string') {
      parts.push((item as { text: string }).text);
    }
  }
  return parts.join('\n');
}

export function objOf(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}
