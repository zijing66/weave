import { open, readdir, readFile, stat } from 'node:fs/promises';
import type { Dirent } from 'node:fs';
import path from 'node:path';
import type { LogHealth, LogPollOptions, LogRecord, LogSource, TranscriptProbeSurface } from '../driver.js';
import { agyEffortOfModelName, stripUserRequest } from './event-source.js';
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
/** 会话库 cwd 探测窗上限（防御异常巨型库；实测库 425–524KB）。 */
const META_BYTES = 2 * 1024 * 1024;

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
 * 会话库 blob 里抽 cwd：`file:///<路径>` 的第一处（Active Workspaces 段，命令
 * 工作目录）。**blob 位置随库而变**（12 库实测首偏移 156,676–163,796、库
 * 425–524KB——旧 128KB 头窗一个都覆盖不到，兜底轮询全落空），故整文件扫到
 * 上限为止：库量级几百 KB，全读成本可接受；纯文件读不碰 SQLite 锁（TUI 占锁
 * 照常读）。读不出（库不存在 / 坏库 / 窗内没有）= null，当未知（不猜）。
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
    // 路径在 blob 里可能紧贴后续字节：高位噪声先按字符类截掉；ASCII 合法字符
    // （protobuf 字段标记等）截不掉——从最长候选逐字回缩，第一个真实存在的
    // 目录即 cwd（真路径存在时最长候选即命中；回缩错误也不冒险，白名单等值
    // 闸兜住）。返回 null 当未知（不猜）。
    const raw = m[1]!.replace(/[^\w\s./:\\-]+$/, '').trim();
    for (let end = raw.length; end >= 3; end--) {
      const slice = raw.slice(0, end).trim();
      if (slice.length < 3) break;
      const st = await stat(slice).catch(() => null);
      if (st?.isDirectory()) return slice;
    }
    return null;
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
  /** ERROR_MESSAGE 行的错文。 */
  error?: string;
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
 * `last_assistant_message`）、`ERROR_MESSAGE` → ErrorMessage（错误行，重试逐条
 * 落行、弃回合连 Stop 都没有——它是失败回合的唯一证据）；其余行型（heartbeats /
 * 工具 detail）不产出。
 * capture 已装时**收尾行让位**（hooks 主供，同一事件不入库两份）；**UPS 与错误行
 * 不让位**——TUI 的 hook 域没有 UserPromptSubmit（用户输入只在 Stop 载荷里）与
 * ErrorMessage（hooks 无此事件），它们只有兜底这一条路，且 UPS 是生命周期关键
 * 事件（last_ups 判据挂它，让位 = 会话落 promptless 1h 快过期档被误清）。
 */
function reportOfLine(line: ParsedLine): { eventType: string } | null {
  if (line.type === 'USER_INPUT') return { eventType: 'UserPromptSubmit' };
  if (line.type === 'PLANNER_RESPONSE') return { eventType: 'Stop' };
  if (line.type === 'ERROR_MESSAGE') return { eventType: 'ErrorMessage' };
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
    // hooks 主供但**部分让位**：Stop（hook 域有，同一事件不入库两份）让位；
    // UPS / ErrorMessage 是 hook 域没有的生命周期与错误事件，兜底是唯一来源，
    // 让位 = agy 会话落 promptless 1h 快过期档被误清 + 失败回合隐形（见 reportOfLine 注）。
    if (captureOn) {
      const records = await this.pollAll(options);
      return records.filter((record) => record.report.eventType !== 'Stop');
    }

    return this.pollAll(options);
  }

  private async pollAll(options: LogPollOptions): Promise<LogRecord[]> {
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
      } else if (entry.cwd == null) {
        // 存量条目 cwd 提取失败过（旧版头窗摸不到 blob 的 111 条 null 账）：
        // offset 已推进到文件尾、白名单永远不中——不重算这些文件就永远沉默。
        // 只补 cwd 不动 offset（读过的行不重采），重算仍失败保持 null 下拍再试。
        entry.cwd = await cwdOfSession(file.sessionId);
        if (entry.cwd) dirty = true;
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

/** transcript 尾部最后一个 PLANNER_RESPONSE 的模型与时刻。 */
function lastPlannerModel(tail: string): { model: string; at: string | null } | null {
  let newest: { model: string; at: string | null } | null = null;
  for (const line of tail.split('\n')) {
    if (!line.includes('"PLANNER_RESPONSE"')) continue;
    const parsed = parseJsonLine(line);
    if (!parsed || parsed.type !== 'PLANNER_RESPONSE') continue;
    if (typeof parsed.model !== 'string' || !parsed.model) continue;
    newest = {
      model: parsed.model,
      at: typeof parsed.created_at === 'string' && parsed.created_at ? parsed.created_at : null,
    };
  }
  return newest;
}

/** 一行 transcript → 对白正文（USER_INPUT 剥信封、PLANNER_RESPONSE 取正文；其余行型返回 null）。 */
function conversationTextOfLine(line: string): string | null {
  if (!line.includes('"USER_INPUT"') && !line.includes('"PLANNER_RESPONSE"')) return null;
  const parsed = parseJsonLine(line);
  if (!parsed) return null;
  if (parsed.type === 'USER_INPUT') return stripUserRequest(parsed.content);
  if (parsed.type === 'PLANNER_RESPONSE') {
    return typeof parsed.content === 'string' && parsed.content.trim() ? parsed.content : null;
  }
  return null;
}

/** 转录探测面：模型与档位来自 PLANNER_RESPONSE 行的 model 字段。 */
export const ANTIGRAVITY_TRANSCRIPT_PROBE: TranscriptProbeSurface = {
  harness: 'antigravity',
  modelAt: (tail) => lastPlannerModel(tail)?.model ?? null,
  effortAt(tail) {
    const hit = lastPlannerModel(tail);
    if (!hit) return null;
    const level = agyEffortOfModelName(hit.model);
    return level ? { level, at: hit.at } : null;
  },
  effortFromModelName: agyEffortOfModelName,
  conversationTextOfLine,
  conversationLineFilter: () => '(?=^.{0,500}?"type":"(?:USER_INPUT|PLANNER_RESPONSE)")',
};
