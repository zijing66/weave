import { randomUUID } from 'node:crypto';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
} from 'node:fs';
import path from 'node:path';
import { getAiConversationsDir } from '../db/paths.js';

/**
 * AI 助手会话存储（dashboard 右下角浮层）：一会话一 JSONL 追加文件，零 DB 表
 * （对齐 harness 转录实践：claude JSONL / codex rollout，纯追加、元数据行后行
 * 覆盖前行）。落 `<data>/ai-conversations/<id>.jsonl`（用户数据，随迁移）。
 *
 * 行形三种：
 *   {"type":"meta","id","title","createdAt","updatedAt"} — 创建时首行；标题/时刻
 *     变更追加新行，读侧取最后一行生效（绝不重写已有内容）。
 *   {"type":"summary","seq","text"} — 后台压缩摘要行：覆盖 1..seq；取最后一条。
 *   {"type":"msg","seq","role","content","meta","at"} — 消息行；role 不限枚举
 *     （后续 harness SDK 工具调用收 tool/system），meta 预留 tool_calls/附件。
 *
 * 崩溃面：appendFileSync 单行一次 write，最多留半行——读侧 JSON.parse 失败跳行即兜。
 */

/** 单会话消息条数上限：到顶拒绝 append（不静默丢弃）。 */
export const AI_MESSAGES_LIMIT = 200;
/** 标题 = 首条 user 消息截断长度。 */
const TITLE_CHARS = 30;

const DEFAULT_TITLE = '新对话';

export interface AiConvMeta {
  id: string;
  title: string;
  createdAt: string;
  updatedAt: string;
}

export interface AiConvSummary {
  /** 摘要覆盖到哪条（含）。 */
  seq: number;
  text: string;
}

export interface AiConvMessage {
  seq: number;
  role: string;
  content: string;
  meta: unknown;
  at: string;
}

export interface AiConversation {
  meta: AiConvMeta;
  summary: AiConvSummary | null;
  messages: AiConvMessage[];
}

type Line =
  | { type: 'meta'; id: string; title: string; createdAt: string; updatedAt: string }
  | { type: 'summary'; seq: number; text: string }
  | { type: 'msg'; seq: number; role: string; content: string; meta: unknown; at: string };

/** id 只认 UUID 形状才拼路径——HTTP 入参/模型产物绝不直接进路径（防穿越）。 */
const ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export function isConversationId(value: string): value is string {
  return ID_RE.test(value);
}

function fileOf(id: string): string {
  return path.join(getAiConversationsDir(), `${id}.jsonl`);
}

function appendLine(id: string, line: Line): void {
  mkdirSync(getAiConversationsDir(), { recursive: true });
  appendFileSync(fileOf(id), `${JSON.stringify(line)}\n`, { encoding: 'utf8', mode: 0o600 });
}

function parseLines(id: string): { meta: AiConvMeta | null; summary: AiConvSummary | null; messages: AiConvMessage[] } {
  let text: string;
  try {
    text = readFileSync(fileOf(id), 'utf8');
  } catch {
    return { meta: null, summary: null, messages: [] };
  }
  let meta: AiConvMeta | null = null;
  let summary: AiConvSummary | null = null;
  const messages: AiConvMessage[] = [];
  for (const line of text.split('\n')) {
    if (line.trim() === '') continue;
    let parsed: Line;
    try {
      parsed = JSON.parse(line) as Line;
    } catch {
      continue; // 半行/坏行：跳过（崩溃残尾）
    }
    if (parsed.type === 'meta') {
      meta = { id: parsed.id, title: parsed.title, createdAt: parsed.createdAt, updatedAt: parsed.updatedAt };
    } else if (parsed.type === 'summary') {
      summary = { seq: parsed.seq, text: parsed.text };
    } else if (parsed.type === 'msg') {
      messages.push({ seq: parsed.seq, role: parsed.role, content: parsed.content, meta: parsed.meta, at: parsed.at });
    }
  }
  return { meta, summary, messages };
}

export function createConversation(): AiConvMeta {
  const id = randomUUID();
  const now = new Date().toISOString();
  const meta: AiConvMeta = { id, title: DEFAULT_TITLE, createdAt: now, updatedAt: now };
  appendLine(id, { type: 'meta', ...meta });
  return meta;
}

export function listConversations(): AiConvMeta[] {
  const dir = getAiConversationsDir();
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return [];
  }
  const out: AiConvMeta[] = [];
  for (const entry of entries) {
    if (!entry.endsWith('.jsonl')) continue;
    const id = entry.slice(0, -'.jsonl'.length);
    if (!isConversationId(id)) continue;
    const { meta } = parseLines(id);
    if (meta) out.push(meta);
  }
  return out.sort((a, b) => (a.updatedAt === b.updatedAt ? b.id.localeCompare(a.id) : b.updatedAt.localeCompare(a.updatedAt)));
}

export function deleteConversation(id: string): boolean {
  if (!isConversationId(id)) return false;
  try {
    rmSync(fileOf(id), { force: false });
    return true;
  } catch {
    return false;
  }
}

export function loadConversation(id: string): AiConversation | null {
  if (!isConversationId(id)) return null;
  const { meta, summary, messages } = parseLines(id);
  return meta ? { meta, summary, messages } : null;
}

/**
 * 追加一条消息。返回 null = 会话不存在或条数到顶（不静默丢弃）。
 * 首条 user 消息把「新对话」顶成提问截断（追加 meta 行，后行覆盖前行）。
 */
export function appendMessage(
  id: string,
  role: string,
  content: string,
  meta?: unknown,
): AiConvMessage | null {
  if (!isConversationId(id)) return null;
  const conversation = loadConversation(id);
  if (!conversation) return null;
  if (conversation.messages.length >= AI_MESSAGES_LIMIT) return null;
  const seq = (conversation.messages.at(-1)?.seq ?? 0) + 1;
  const at = new Date().toISOString();
  appendLine(id, { type: 'msg', seq, role, content, meta: meta ?? null, at });
  if (conversation.meta.title === DEFAULT_TITLE && role === 'user') {
    touchMeta(id, conversation.meta, content.slice(0, TITLE_CHARS));
  } else {
    touchMeta(id, conversation.meta, conversation.meta.title);
  }
  return { seq, role, content, meta: meta ?? null, at };
}

/** updatedAt 刷新与标题变更都走追加 meta 行（不重写文件）。 */
function touchMeta(id: string, previous: AiConvMeta, title: string): void {
  try {
    appendLine(id, { type: 'meta', id, title, createdAt: previous.createdAt, updatedAt: new Date().toISOString() });
  } catch {
    // 盘满等写失败不冒泡：消息行已落，meta 旧一刻无害
  }
}

export function saveSummary(id: string, seq: number, text: string): void {
  if (!isConversationId(id) || !existsSync(fileOf(id))) return;
  try {
    appendLine(id, { type: 'summary', seq, text });
  } catch {
    // 压缩摘要落不了就下次再试，不冒泡
  }
}
