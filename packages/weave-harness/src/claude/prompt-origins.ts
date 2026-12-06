import { createReadStream } from 'node:fs';
import { createInterface } from 'node:readline';
import type { PromptOriginSet, PromptOriginsSurface } from '../driver.js';

/**
 * prompt 来源（claude）：定时任务/跨会话注入的开轮在 hook 载荷里**没有**来源标记
 * （`source` 恒 `claude`），只在转录 user 条目**顶层**——`turnOrigin: "scheduled"`
 * （定时任务触发）vs `"human"`（用户手敲，宿主 2.1.319 实测；peer 会话回执同口径）。
 *
 * 对齐键 = `promptId`（转录行顶层）——hook UPS 载荷的 `raw.prompt_id` 与它**同形
 * 同值**（实测 596644 事件直连转录行），server 按 promptId 对齐零猜估。
 * 只读非 sidechain 的 user 行；`turnOrigin` 缺席的行不入表（缺省 = human）。
 */
export const CLAUDE_PROMPT_ORIGINS: PromptOriginsSurface = {
  async sessionPromptOrigins({ transcriptPath }) {
    if (!transcriptPath) return null;
    const out: PromptOriginSet[] = [];
    const rl = createInterface({
      input: createReadStream(transcriptPath, { encoding: 'utf8' }),
      crlfDelay: Infinity,
    });
    try {
      for await (const line of rl) {
        if (!line.includes('"type":"user"')) continue;
        let entry: Record<string, unknown>;
        try {
          entry = JSON.parse(line) as Record<string, unknown>;
        } catch {
          continue; // 半行/坏行跳过
        }
        if (entry.type !== 'user' || entry.isSidechain === true) continue;
        const promptId = typeof entry.promptId === 'string' ? entry.promptId : null;
        const origin = typeof entry.turnOrigin === 'string' ? entry.turnOrigin : null;
        if (!promptId || !origin || origin === 'human') continue;
        out.push({ promptId, origin });
      }
    } catch {
      return null; // 转录读不了（被清/占用）= 如实缺席，不猜
    } finally {
      rl.close();
    }
    return out;
  },
};
