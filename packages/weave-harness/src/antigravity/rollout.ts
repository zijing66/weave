import { open, readdir, readFile, stat } from 'node:fs/promises';
import type { Dirent } from 'node:fs';
import path from 'node:path';
import type { LogHealth, LogPollOptions, LogRecord, LogSource } from '../driver.js';
import { agyHome } from './home.js';

/**
 * agy 的拉取式兜底源：尾读 `brain/<uuid>/.system_generated/logs/transcript.jsonl`
 * （行形实测 1.5.24：`{step_index, source, type, status, created_at, content, model}`，
 * 行型 `USER_INPUT` / `PLANNER_RESPONSE`）。hooks 是主源——装上 capture 就让位，
 * 只留「hooks 一条都没发过」的存量会话兜底（agy 的 SessionStart 也是懒触发家族：
 * TUI 开了没说话 hook 域零事件）。
 *
 * **cwd 判据**：transcript 行不带 cwd；会话库 `conversations/<uuid>.db` 的
 * `executor_metadata` idx=0 blob 里有 `file:///<cwd>`（系统提示词的 Active
 * Workspaces 段，跨库实测恒在前 12KB）。锁文件 `presence/<uuid>.lock` 只答
 * 存在不答身份。
 *
 * 与 codex rollout 同一套纪律：游标逐行推进（一次跳到文件尾 = 静默丢事件）、
 * 白名单按 cwd 原文等值匹配、预算到顶即返回。
 */

/** 单行上限：实测最大单行 ~2KB（信封化 USER_INPUT），512KB 是防呆余量。 */
const MAX_LINE_CHARS = 512 * 1024;
/** 首次发现老文件时的回填窗。 */
const TAIL_WINDOW_BYTES = 256 * 1024;
/** 「正在长」判据：2 分钟内写过且不大 → 从 0 读。 */
const FRESH_MS = 2 * 60_000;
const FRESH_MAX_BYTES = 1024 * 1024;
/** 更老的文件只登记不读。 */
const MAX_AGE_MS = 7 * 24 * 60 * 60_000;
/** 单拍预算缺省值。 */
const DEFAULT_MAX_RECORDS = 400;
const DEFAULT_MAX_BYTES = 4 * 1024 * 1024;
/** 会话库 cwd 探测窗（idx=0 行实测 ~12KB）。 */
const META_BYTES = 128 * 1024;

const CURSOR_FILE = 'cursors.json';

interface FileState {
  offset: number;
  cwd: string | null;
}

interface CursorState {
  at: string | null;
  files: Record<string, FileState>;
}

interface TranscriptFile {
  path: string;
  /** brain/<uuid> 段的会话 id（目录名）。 */
  sessionId: string;
  size: number;
  mtimeMs: number;
}

function brainRoot(): string {
  return path.join(agyHome(), 'brain');
}

function conversationsRoot(): string {
  return path.join(agyHome(), 'conversations');
}

/** 路径比对键：win32 大小写不敏感，POSIX 不。 */
function dirKey(dir: string): string {
  const abs = path.resolve(dir);
  return process.platform === 'win32' ? abs.toLowerCase() : abs;
}

async function listTranscripts(): Promise<TranscriptFile[]> {
  const out: TranscriptFile[] = [];
  let dirs: Dirent[];
  try {
    dirs = await readdir(brainRoot(), { withFileTypes: true });
  } catch {
    return out; // 本机没跑过 agy 就不采
  }
  for (const entry of dirs) {
    if (!entry.isDirectory()) continue;
    const file = path.join(brainRoot(), entry.name, '.system_generated', 'logs', 'transcript.jsonl');
    const st = await stat(file).catch(() => null);
    if (st?.isFile()) out.push({ path: file, sessionId: entry.name, size: st.size, mtimeMs: st.mtimeMs });
  }
  return out;
}

/**
 * 会话库 blob 里抽 cwd：`file:///<路径>` 的第一处（Active Workspaces 首行 = 命令
 * 工作目录）。读不出（库不存在 / 坏库 / 头窗没有）= null，当未知（不猜）。
 */
async function cwdOfSession(sessionId: string): Promise<string | null> {
  const db = path.join(conversationsRoot(), `${sessionId}.db`);
  const handle = await open(db, 'r').catch(() => null);
  if (!handle) return null;
  try {
    const buf = Buffer.alloc(META_BYTES);
    const { bytesRead } = await handle.read(buf, 0, META_BYTES, 0);
    const m = /file:\/\/\/([^\x00-\x1f"']{3,200})/.exec(buf.subarray(0, bytesRead).toString('latin1'));
    if (!m) return null;
    // 路径在 blob 里可能紧贴后续字节；截到最后一个合法路径字符（去尾部协议噪声）
    const raw = m[1]!.replace(/[^\w\s./:\\-]+$/, '').trim();
    return raw || null;
  } finally {
    await handle.close();
  }
}

async function readState(dir: string): Promise<CursorState> {
  try {
    const raw = await readFile(path.join(dir, CURSOR_FILE), 'utf8');
    const value = JSON.parse(raw) as CursorState;
    if (value && typeof value === 'object' && value.files && typeof value.files === 'object') {
      return value;
    }
  } catch {
    // 首次 / 文件损坏：从空状态起
  }
  return { at: null, files: {} };
}

async function writeState(dir: string, state: CursorState): Promise<void> {
  state.at = new Date().toISOString();
  const { mkdir, writeFile } = await import('node:fs/promises');
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, CURSOR_FILE), JSON.stringify(state));
}

async function readChunk(filePath: string, offset: number, length: number): Promise<{ text: string; bytes: number } | null> {
  const handle = await open(filePath, 'r').catch(() => null);
  if (!handle) return null;
  try {
    const buf = Buffer.alloc(length);
    const { bytesRead } = await handle.read(buf, 0, length, offset);
    return { text: buf.subarray(0, bytesRead).toString('utf8'), bytes: bytesRead };
  } finally {
    await handle.close();
  }
}

interface ParsedLine {
  step_index?: number;
  source?: string;
  type?: string;
  created_at?: string;
  content?: string;
  model?: string;
}

function parseJsonLine(text: string): ParsedLine | null {
  try {
    const value = JSON.parse(text) as unknown;
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
    return value as ParsedLine;
  } catch {
    return null;
  }
}

/** 行自带时间戳优先，缺了用文件 mtime（回填历史不能印成插入时刻）。 */
function atOfLine(line: ParsedLine, mtimeMs: number): string {
  if (typeof line.created_at === 'string' && line.created_at) {
    const parsed = Date.parse(line.created_at);
    if (!Number.isNaN(parsed)) return new Date(parsed).toISOString();
  }
  return new Date(mtimeMs).toISOString();
}

/**
 * transcript 行 → 规范事件。`USER_INPUT` → UserPromptSubmit（开轮）、
 * `PLANNER_RESPONSE` → Stop（收尾，正文进 `last_planner_response` 供归一器挂
 * `last_assistant_message`）；其余行型（heartbeats / 工具 detail）不产出。
 * capture 已装时**全部让位**（hooks 主供；agy 的懒触发窗口由 capture 装 SessionStart
 * 自行覆盖——用户一说话 SessionStart 就到，与 codex 不同不需要留 session_meta）。
 */
function reportOfLine(line: ParsedLine): { eventType: string } | null {
  if (line.type === 'USER_INPUT') return { eventType: 'UserPromptSubmit' };
  if (line.type === 'PLANNER_RESPONSE') return { eventType: 'Stop' };
  return null;
}

export class AgyLogSource implements LogSource {
  readonly harness = 'antigravity' as const;
  private lastError: string | null = null;

  async poll(options: LogPollOptions): Promise<LogRecord[]> {
    const { readUserCapture } = await import('./capture.js');
    let captureOn = false;
    try {
      captureOn = (await readUserCapture()).installed;
    } catch {
      captureOn = false;
    }
    if (captureOn) return []; // hooks 主供，兜底让位（同 codex 但整面让位）

    const files = (await listTranscripts()).sort((a, b) => a.mtimeMs - b.mtimeMs);
    if (files.length === 0) return [];
    const state = await readState(options.stateDir);
    const whitelist = new Map(options.cwdWhitelist.map((dir) => [dirKey(dir), dir]));
    const maxRecords = options.maxRecords ?? DEFAULT_MAX_RECORDS;
    let budget = options.maxBytes ?? DEFAULT_MAX_BYTES;
    const out: LogRecord[] = [];
    let dirty = false;

    for (const file of files) {
      if (out.length >= maxRecords || budget <= 0) break;
      let entry = state.files[file.path];
      let partial = false;
      if (!entry) {
        const cwd = await cwdOfSession(file.sessionId);
        entry = { offset: 0, cwd };
        state.files[file.path] = entry;
        dirty = true;
        if (Date.now() - file.mtimeMs > MAX_AGE_MS) {
          entry.offset = file.size;
        } else if (Date.now() - file.mtimeMs < FRESH_MS && file.size < FRESH_MAX_BYTES) {
          entry.offset = 0;
        } else {
          entry.offset = Math.max(0, file.size - TAIL_WINDOW_BYTES);
          partial = true;
        }
      }
      const projectCwd = entry.cwd ? whitelist.get(dirKey(entry.cwd)) : undefined;
      if (!projectCwd) {
        if (entry.offset !== file.size) {
          entry.offset = file.size;
          dirty = true;
        }
        continue;
      }
      if (file.size < entry.offset) {
        entry.offset = 0;
        partial = false;
        dirty = true;
      }
      if (file.size === entry.offset) continue;

      const chunk = await readChunk(file.path, entry.offset, Math.min(file.size - entry.offset, budget));
      if (!chunk) {
        this.lastError = `read failed: ${file.path}`;
        continue;
      }
      budget -= chunk.bytes;
      let text = chunk.text;
      let cursor = entry.offset;
      if (partial) {
        const newline = text.indexOf('\n');
        if (newline < 0) {
          entry.offset = cursor + chunk.bytes;
          dirty = true;
          continue;
        }
        cursor += Buffer.byteLength(text.slice(0, newline + 1), 'utf8');
        text = text.slice(newline + 1);
      }
      const lastNewline = text.lastIndexOf('\n');
      if (lastNewline < 0) continue;
      // 游标逐行推进：预算到顶时剩下的行留给下一拍
      let consumed = cursor;
      for (const raw of text.slice(0, lastNewline).split('\n')) {
        if (out.length >= maxRecords) break;
        consumed += Buffer.byteLength(raw, 'utf8') + 1;
        if (!raw || raw.length > MAX_LINE_CHARS) continue;
        const line = parseJsonLine(raw);
        if (!line) continue;
        const hit = reportOfLine(line);
        if (!hit) continue;
        out.push({
          report: { eventType: hit.eventType, sessionId: file.sessionId, cwd: projectCwd, payload: { line } },
          at: atOfLine(line, file.mtimeMs),
        });
      }
      entry.offset = consumed;
      dirty = true;
    }

    const live = new Set(files.map((f) => f.path));
    for (const key of Object.keys(state.files)) {
      if (live.has(key)) continue;
      delete state.files[key];
      dirty = true;
    }

    if (dirty) await writeState(options.stateDir, state).catch(() => {});
    return out;
  }

  async health(options: { stateDir: string }): Promise<LogHealth> {
    const state = await readState(options.stateDir);
    const root = brainRoot();
    let files = 0;
    for (const entry of Object.values(state.files)) if (entry.cwd) files++;
    return { root, files, lastPollAt: state.at, lastError: this.lastError };
  }
}

export const ANTIGRAVITY_LOG_SOURCE: LogSource = new AgyLogSource();
