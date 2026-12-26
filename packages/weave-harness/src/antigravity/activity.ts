import { statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type {
  ActivityAgentRow,
  ActivitySurface,
  NarrationText,
} from '../driver.js';
import { readIncremental, readNewLines, readTail, transcriptSize, type IncrementalState, type LineCursor } from '../shared/transcript-cursor.js';
import { agyHome } from './home.js';

/**
 * 会话活动（agy）：子 agent 的文件面事实（2026-12-08 活体取证定案）。
 *
 * agy 的子 agent = **独立完整会话**：父回合 `invoke_subagent` 出生、各有自己的
 * `brain/<子uuid>/transcript.jsonl`，父转录以 `conversationId` 引用。文件面判据：
 * - **出生回执** = 父转录 `GENERIC` 行的 `Created the following subagent:`
 *   JSON 块（`conversationId` / `logAbsoluteUri`(file:///…) / `workspaceUris`）；
 *   出生调用 = `PLANNER_RESPONSE.tool_calls[]` 的 `invoke_subagent`（args 值是
 *   **字符串化 JSON 字面量**，role 提示词在里头，剥层取值）。
 * - **回传** = 父转录 `SYSTEM_MESSAGE` 行（`[Message] … sender=<子cid> content=…`）
 *   与生命周期通知（`sender=system`，"Subagent <id> has gone idle"）。
 * - **状态** = 子转录 mtime 静默期兜底（文件面无 running/completed 结构化信号；
 *   running/completed 的翻转归 server 事件账，账上缺时 server 用 updatedAt 判——
 *   与 claude 同一合账纪律）。
 *
 * tasks/shell/crons/backgroundSessions/workflows 四类如事实缺（agy 无对应落盘
 * 概念，2026-12-08 定案）——返回 null/[]，前端不摆空壳。
 */

/** GENERIC 行的出生回执头（JSON 块紧跟其后）。 */
const SPAWN_RECEIPT = 'Created the following subagent:';

interface SpawnReceipt {
  conversationId?: unknown;
  logAbsoluteUri?: unknown;
}

function str(v: unknown): string | null {
  return typeof v === 'string' && v !== '' ? v : null;
}

/** 子转录最后一条 PLANNER_RESPONSE 的 model。 */
function lastPlannerModelOf(path: string): string | undefined {
  const tail = readTail(path, 64 * 1024);
  if (!tail) return undefined;
  let model: string | undefined;
  for (const line of tail.split('\n')) {
    if (!line.includes('"PLANNER_RESPONSE"')) continue;
    try {
      const entry = JSON.parse(line) as { type?: string; model?: unknown };
      if (entry.type === 'PLANNER_RESPONSE' && typeof entry.model === 'string' && entry.model) {
        model = entry.model;
      }
    } catch {
      // 截断行跳过
    }
  }
  return model;
}

/** 转录最后写入时刻（server 判「账上没有、但文件久未动」的静默期）。 */
function mtimeOf(path: string): string | null {
  try {
    return statSync(path).mtime.toISOString();
  } catch {
    return null;
  }
}

interface SpawnReceiptRow {
  agentId: string;
  transcriptPath: string | null;
  at: string | null;
}

const receiptStates = new Map<string, IncrementalState<{ rows: SpawnReceiptRow[]; seen: Set<string> }>>();

/**
 * 从父转录扫出生回执（字节游标增量累积）。转录 append-only，逐行 JSON；GENERIC
 * 行的 content 里回执头后跟一个多行 JSON 对象——按行累积到花括号配平再 parse。
 */
function spawnReceiptsOf(transcriptPath: string): SpawnReceiptRow[] {
  const state = readIncremental(
    transcriptPath,
    receiptStates,
    () => ({ rows: [], seen: new Set<string>() }),
    (s, line) => {
      if (!line.includes('"GENERIC"') || !line.includes(SPAWN_RECEIPT)) return;
      let entry: { type?: string; created_at?: string; content?: string };
      try {
        entry = JSON.parse(line) as typeof entry;
      } catch {
        return;
      }
      if (entry.type !== 'GENERIC') return;
      const content = typeof entry.content === 'string' ? entry.content : '';
      const head = content.indexOf(SPAWN_RECEIPT);
      if (head < 0) return;
      const brace = content.indexOf('{', head);
      if (brace < 0) return;
      // 花括号配平截出 JSON 块（回执块里无字符串花括号陷阱，深度计数足够）
      let depth = 0;
      let end = -1;
      for (let i = brace; i < content.length; i++) {
        if (content[i] === '{') depth++;
        else if (content[i] === '}') {
          depth--;
          if (depth === 0) {
            end = i;
            break;
          }
        }
      }
      if (end < 0) return;
      let receipt: SpawnReceipt;
      try {
        receipt = JSON.parse(content.slice(brace, end + 1)) as SpawnReceipt;
      } catch {
        return;
      }
      const cid = str(receipt.conversationId);
      if (!cid || s.seen.has(cid)) return;
      s.seen.add(cid);
      // logAbsoluteUri = file:/// URL 指向子转录；路径判据以「brain/<子uuid>/」下的
      // 同名文件为准（URI 的盘符大小写/斜杠方向随宿主，归一后再信）。
      const logUri = str(receipt.logAbsoluteUri);
      let subPath: string | null = null;
      if (logUri && logUri.startsWith('file:///')) {
        const candidate = decodeURIComponent(logUri.slice('file:///'.length)).replace(/\//g, '\\');
        const norm = candidate.toLowerCase();
        const brainSeg = norm.indexOf('\\brain\\');
        if (brainSeg >= 0) {
          subPath = join(agyHome(), 'brain', candidate.slice(brainSeg + '\\brain\\'.length));
        }
      }
      if (!subPath) subPath = join(agyHome(), 'brain', cid, '.system_generated', 'logs', 'transcript.jsonl');
      s.rows.push({ agentId: cid, transcriptPath: subPath, at: str(entry.created_at) });
    },
  );
  return state?.rows ?? [];
}

export const ANTIGRAVITY_ACTIVITY: ActivitySurface = {
  // agy 只报子 agent（2026-12-08 取证定案：tasks/shell/crons/bgSessions/
  // workflows/messages 无对应落盘或事件面概念）。
  kinds: ['agents'],
  async sessionActivity({ transcriptPath }) {
    const agents: ActivityAgentRow[] = [];
    if (transcriptPath) {
      for (const receipt of spawnReceiptsOf(transcriptPath)) {
        const model = receipt.transcriptPath ? lastPlannerModelOf(receipt.transcriptPath) : undefined;
        agents.push({
          agentId: receipt.agentId,
          ...(model ? { model } : {}),
          status: 'running', // 终态由 server 的事件账/静默期兜底翻转（claude 同一合账纪律）
          transcriptPath: receipt.transcriptPath,
          startedAt: receipt.at,
          updatedAt: receipt.transcriptPath ? mtimeOf(receipt.transcriptPath) : null,
        });
      }
    }
    return {
      agents,
      tasks: null,
      crons: [],
      backgroundSessions: [],
      workflows: [],
    };
  },

  async agentTranscript({ transcriptPath, offset }) {
    // 子转录与主转录同文法（行形一致），增量读 + PLANNER_RESPONSE 正文段。
    const size = transcriptSize(transcriptPath);
    if (size === null) return null;
    const cur: LineCursor = { offset: offset ?? 0 };
    const lines = readNewLines(transcriptPath, cur, size);
    if (lines === null) return null;
    const segs: NarrationText[] = [];
    for (const line of lines) {
      if (!line.includes('"PLANNER_RESPONSE"')) continue;
      let entry: { type?: string; created_at?: string; content?: string };
      try {
        entry = JSON.parse(line) as typeof entry;
      } catch {
        continue;
      }
      if (entry.type !== 'PLANNER_RESPONSE') continue;
      const body = typeof entry.content === 'string' ? entry.content : '';
      if (!body.trim()) continue;
      segs.push({ at: typeof entry.created_at === 'string' ? entry.created_at : null, text: body });
    }
    return { segs, nextOffset: lines.length > 0 ? cur.offset : null };
  },

  async shellOutput() {
    // agy 无后台 shell 输出文件概念（2026-12-08 定案）。
    return null;
  },

  subagentsDirOf(transcriptPath) {
    // agy 的子转录在 brain/<子uuid>/（全局 brain 根，不在父转录旁）——白名单
    // 判据 = 路径落在 brain 根内；主转录路径未知 = null。
    if (!transcriptPath) return null;
    const brainRoot = join(agyHome(), 'brain');
    const abs = transcriptPath;
    if (!abs.startsWith(dirname(brainRoot))) return null;
    return brainRoot;
  },
};
