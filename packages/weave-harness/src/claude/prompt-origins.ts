import type { PromptOriginSet, PromptOriginsSurface } from '../driver.js';
import { readIncremental, type IncrementalState } from '../shared/transcript-cursor.js';

/**
 * prompt 来源（claude）：定时任务/跨会话注入的开轮在 hook 载荷里**没有**来源标记
 * （`source` 恒 `claude`），只在转录 user 条目**顶层**——`turnOrigin: "scheduled"`
 * （定时任务触发）vs `"human"`（用户手敲，宿主 2.1.319 实测；peer 会话回执同口径）。
 *
 * 对齐键 = `promptId`（转录行顶层）——hook UPS 载荷的 `raw.prompt_id` 与它**同形
 * 同值**（实测 596644 事件直连转录行），server 按 promptId 对齐零猜估。
 * 只读非 sidechain 的 user 行；`turnOrigin` 缺席的行不入表（缺省 = human）。
 *
 * 按字节游标增量累积：转录 append-only，对话页每次拉事件都会问它，几十 MB 的
 * 转录整份重扫是每请求的固定大头（mtime 缓存只在没有新内容时命中）。
 */
const originsStates = new Map<string, IncrementalState<PromptOriginSet[]>>();

export const CLAUDE_PROMPT_ORIGINS: PromptOriginsSurface = {
  async sessionPromptOrigins({ transcriptPath }) {
    return readIncremental(transcriptPath, originsStates, () => [], (out, line) => {
      if (!line.includes('"type":"user"') || !line.includes('"turnOrigin"')) return;
      let entry: Record<string, unknown>;
      try {
        entry = JSON.parse(line) as Record<string, unknown>;
      } catch {
        return; // 半行/坏行跳过
      }
      if (entry.type !== 'user' || entry.isSidechain === true) return;
      const promptId = typeof entry.promptId === 'string' ? entry.promptId : null;
      const origin = typeof entry.turnOrigin === 'string' ? entry.turnOrigin : null;
      if (!promptId || !origin || origin === 'human') return;
      out.push({ promptId, origin });
    });
  },
};
