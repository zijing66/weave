import type { RecapSurface, SessionRecap } from '../driver.js';
import { readIncremental, type IncrementalState } from '../shared/transcript-cursor.js';

/**
 * 会话 recap（claude）：away_summary 是宿主自动生成的一句话回顾，落在主转录的
 * `type:'system', subtype:'away_summary'` 行（2.1.337 实测）；末尾的
 * `(turn off recaps in /config)` / `(disable recaps in /config)` 是宿主的关闭提示，
 * 展示前摘掉。只取最近一条。
 */
const RECAP_SUFFIX_RE = /\s*\((?:turn off|disable) recaps in \/config\)\s*$/;

export function recapOfEntry(entry: Record<string, unknown>): SessionRecap | null {
  if (entry.type !== 'system' || entry.subtype !== 'away_summary') return null;
  if (typeof entry.content !== 'string') return null;
  const text = entry.content.replace(RECAP_SUFFIX_RE, '').trim();
  if (!text) return null;
  return {
    at: typeof entry.timestamp === 'string' ? entry.timestamp : null,
    text,
    ...(typeof entry.uuid === 'string' ? { uuid: entry.uuid } : {}),
  };
}

export function recapOfLine(line: string): SessionRecap | null {
  if (!line.includes('"subtype":"away_summary"')) return null;
  let entry: Record<string, unknown>;
  try {
    entry = JSON.parse(line) as Record<string, unknown>;
  } catch {
    return null;
  }
  return recapOfEntry(entry);
}

const recapStates = new Map<string, IncrementalState<{ recap: SessionRecap | null }>>();

export const CLAUDE_RECAP: RecapSurface = {
  harness: 'claude',
  async sessionRecap({ transcriptPath }) {
    const state = readIncremental(
      transcriptPath,
      recapStates,
      () => ({ recap: null }),
      (out, line) => {
        const recap = recapOfLine(line);
        if (recap) out.recap = recap;
      },
    );
    return state ? state.recap : null;
  },
  lineParser: recapOfLine,
};
