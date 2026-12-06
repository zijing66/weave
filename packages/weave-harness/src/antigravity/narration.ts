import { createReadStream } from 'node:fs';
import { createInterface } from 'node:readline';
import type { NarrationSurface, NarrationText } from '../driver.js';

/**
 * 旁白（antigravity）：模型在一轮里的全部 assistant 正文——hook 域只有 Stop 一
 * 个事件、不带最终消息文本，中间输出只在 transcript.jsonl 的 `PLANNER_RESPONSE`
 * 行（行形 1.5.24 实测：`{step_index, source:'MODEL', type:'PLANNER_RESPONSE',
 * status, created_at, model, content}`）。GENERIC 行是工具/错误明细，不进旁白。
 */

/** 一行 transcript → 一段旁白（全量读与增量监视共用这份文法）。 */
export function narrationOfLine(line: string): NarrationText | null {
  // 预筛：PLANNER_RESPONSE 行才值得 parse
  if (!line.includes('"PLANNER_RESPONSE"')) return null;
  let entry: { type?: string; created_at?: string; content?: string; model?: string };
  try {
    entry = JSON.parse(line) as typeof entry;
  } catch {
    return null;
  }
  if (entry.type !== 'PLANNER_RESPONSE') return null;
  const text = typeof entry.content === 'string' ? entry.content : '';
  if (!text.trim()) return null;
  return {
    at: typeof entry.created_at === 'string' ? entry.created_at : null,
    text,
  };
}

export const ANTIGRAVITY_NARRATION: NarrationSurface = {
  async sessionNarration({ transcriptPath }) {
    if (!transcriptPath) return null;
    const out: NarrationText[] = [];
    const rl = createInterface({
      input: createReadStream(transcriptPath, { encoding: 'utf8' }),
      crlfDelay: Infinity,
    });
    try {
      for await (const line of rl) {
        const seg = narrationOfLine(line);
        if (seg) out.push(seg);
      }
    } catch {
      return null;
    } finally {
      rl.close();
    }
    return out;
  },
  lineParser: narrationOfLine,
};
