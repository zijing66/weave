import { createReadStream } from 'node:fs';
import { createInterface } from 'node:readline';
import type { EditHunk, EditsSurface, FileEdit } from '../driver.js';

/**
 * 会话改动（codex）：文件改动只有 `apply_patch` 一条路，rollout 落两条账——
 * `event_msg/item_completed` 的 `FileChange` 条目（`changes[path]` 带
 * `{type:'add', content}` 全文或 `{type:'update', unified_diff}` 补丁）与
 * `response_item/function_call`（`name:'apply_patch'`，arguments 是 V4A 文本，
 * 无结构化 changes）——FileChange 是唯一结构化源，只认它。
 *
 * 实样（rollout-2026-04-14，codex 0.147 期）：
 *   {"type":"FileChange","changes":{"D:\\...\\AGENTS.md":{"type":"add","content":"..."}},
 *    "status":"completed",...}
 *   {"type":"FileChange","changes":{"D:\\...\\AGENTS.md":{"type":"update",
 *    "unified_diff":"@@ -21,4 +21,4 @@\n ##...\n-旧\n+新\n"},"move_path":null},...}
 * 条目外层是 `event_msg/item_completed` 的 `item`，时刻在 rollout 行的 `timestamp`。
 */

const str = (v: unknown): string | null => (typeof v === 'string' ? v : null);
const obj = (v: unknown): Record<string, unknown> =>
  v && typeof v === 'object' ? (v as Record<string, unknown>) : {};

/**
 * unified_diff → before/after 文本对：`-` 行进 before、`+` 行进 after、
 * ` `（上下文）与文件头（`---`/`+++`/`@@`）两边都带——上下文行是 diff 的
 * 定位骨架，丢了对不齐位置；`@@` 行是 hunk 头不是内容，剥掉。
 * `\ No newline at end of file` 标记无对应文本，跳过。
 */
function hunkOfUnifiedDiff(diff: string): EditHunk {
  const before: string[] = [];
  const after: string[] = [];
  for (const raw of diff.split('\n')) {
    if (raw.startsWith('@@') || raw.startsWith('--- ') || raw.startsWith('+++ ')) continue;
    if (raw.startsWith('\\')) continue;
    if (raw.startsWith('-')) before.push(raw.slice(1));
    else if (raw.startsWith('+')) after.push(raw.slice(1));
    else if (raw.startsWith(' ')) {
      before.push(raw.slice(1));
      after.push(raw.slice(1));
    }
  }
  return { before: before.join('\n'), after: after.join('\n') };
}

export const CODEX_EDITS: EditsSurface = {
  async sessionEdits({ transcriptPath }) {
    if (!transcriptPath) return null;
    const out: FileEdit[] = [];
    // 中断/重开后同一批条目会被重放，FileChange 的 call id 是它自己的身份
    const seen = new Set<string>();
    const rl = createInterface({
      input: createReadStream(transcriptPath, { encoding: 'utf8' }),
      crlfDelay: Infinity,
    });
    try {
      for await (const line of rl) {
        if (!line.includes('"FileChange"')) continue;
        let entry: {
          timestamp?: unknown;
          type?: unknown;
          payload?: { type?: unknown; item?: unknown };
        };
        try {
          entry = JSON.parse(line) as typeof entry;
        } catch {
          continue; // 写崩的半行自弃（每条 rollout 行自包含，不牵连其余行）
        }
        if (entry.type !== 'event_msg') continue;
        const payload = obj(entry.payload);
        if (payload.type !== 'item_completed') continue;
        const item = obj(payload.item);
        if (item.type !== 'FileChange') continue;
        const id = str(item.id);
        if (id) {
          if (seen.has(id)) continue;
          seen.add(id);
        }
        const changes = obj(item.changes);
        const at = str(entry.timestamp);
        for (const [path, raw] of Object.entries(changes)) {
          const change = obj(raw);
          const kind = str(change.type);
          // delete 无文本（文件消失）——改动数不能少，给空对
          let hunk: EditHunk | null = null;
          if (kind === 'add') {
            const content = str(change.content);
            if (content !== null) hunk = { before: '', after: content };
          } else if (kind === 'update') {
            const diff = str(change.unified_diff);
            if (diff !== null) hunk = hunkOfUnifiedDiff(diff);
          } else if (kind === 'delete') {
            hunk = { before: '', after: '' };
          }
          if (hunk) out.push({ path, hunk, at });
        }
      }
    } catch {
      return null; // 读到一半断了：不交半份
    } finally {
      rl.close();
    }
    return out;
  },
};
