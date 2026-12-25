import { createHash } from 'node:crypto';
import type { PromptOriginSet, PromptOriginsSurface } from '../driver.js';
import { readIncremental, type IncrementalState } from '../shared/transcript-cursor.js';

/**
 * prompt 来源（claude）：定时任务/跨会话注入的开轮在 hook 载荷里**没有**来源标记
 * （`source` 恒 `claude`），只在转录 user 条目**顶层**——`turnOrigin: "scheduled"`
 * （定时任务触发）vs `"human"`（用户手敲，宿主 2.1.319 实测；peer 会话回执同口径）。
 *
 * 对齐键 = `promptId`（转录行顶层）——hook UPS 载荷的 `raw.prompt_id` 与它**同形
 * 同值**（实测 596644 事件直连转录行）；但运行中插队的补充消息会复用当前轮
 * promptId，故附 `promptDigest` 按正文二次对齐（server 侧同法比 hook raw.prompt）。
 * 只读非 sidechain 的 user 行；`turnOrigin` 缺席的行不入表（缺省 = human）。
 *
 * 按字节游标增量累积：转录 append-only，对话页每次拉事件都会问它，几十 MB 的
 * 转录整份重扫是每请求的固定大头（mtime 缓存只在没有新内容时命中）。
 */
const originsStates = new Map<string, IncrementalState<PromptOriginSet[]>>();

const CROSS_SESSION_RE = /<cross-session-message\b[\s\S]*<\/cross-session-message>/;

function promptTextOf(entry: Record<string, unknown>): string {
  const content = (entry.message as { content?: unknown } | undefined)?.content;
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  let out = '';
  for (const block of content) {
    if (!block || typeof block !== 'object') continue;
    const part = block as { type?: unknown; text?: unknown };
    if (part.type === 'text' && typeof part.text === 'string') out += part.text;
  }
  return out;
}

/** 正文指纹输入：剥掉 claude 自己包在跨会话消息外的说明头尾（hook raw.prompt 只带信封本体）。 */
function originPromptText(entry: Record<string, unknown>): string {
  const text = promptTextOf(entry);
  const wrapped = text.match(CROSS_SESSION_RE);
  return wrapped ? wrapped[0] : text;
}

export function promptOriginDigestOf(entry: Record<string, unknown>): string {
  return createHash('sha256').update(originPromptText(entry)).digest('hex');
}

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
      out.push({ promptId, origin, promptDigest: promptOriginDigestOf(entry) });
    });
  },
};
