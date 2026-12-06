import { createReadStream } from 'node:fs';
import { createInterface } from 'node:readline';
import { spawn } from 'node:child_process';
import type { RewindMark, RewindPoint, RewindSurface } from '../driver.js';
import { codexCommandLine } from './plugins.js';

/**
 * 会话回退（codex）：回退是 **app-server RPC 面**（`thread/revert`），TUI 没有
 * `/rewind` 面板（rollout 94 档零面板痕迹）⇒ picker 如实缺席、`sessionRewinds`
 * 读落盘痕迹。痕迹 = **续写 rollout 文件**（0.167 实测，桌面端 0.166 期双档）：
 * revert 落盘是「按窗口另起新文件、从截断点续写」——文件名
 * `rollout-<ts>-<threadId>_<windowId>.jsonl`（同 threadId 双下划线段），
 * 头行 `session_meta` 带 `history_base: {thread_id, end_ordinal_exclusive,
 * end_byte_offset}`（截断点：原档第 N 行之前 + 字节偏移）。同 threadId 的多档
 * 按文件名时间序排，第 2 档起的 `history_base.end_ordinal_exclusive` < 前档
 * 实际行数 = 中间被退掉了一段。
 *
 * RewindMark 的区间以 **rollout timestamp** 为准：boundaryAt = 被退掉的第一条
 * prompt 的时刻（在原档 `end_ordinal_exclusive` 之前最后一条 UserMessage 上找，
 * 找不到 = 从会话开头退起 → null）；at = 续写档头行 timestamp（新分支起点，
 * 不含）。续写档自身也是「当前分支」的账——此后再 revert 就在其上继续分层，
 * 故按文件序逐档对账：每档的 `history_base` 对着**前档累计的当前行位**判亏空。
 */

interface HistoryBase {
  thread_id?: unknown;
  end_ordinal_exclusive?: unknown;
  end_byte_offset?: unknown;
}

const str = (v: unknown): string | null => (typeof v === 'string' ? v : null);
const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);

const REVERT_TIMEOUT_MS = 30_000;

type SpawnFn = typeof spawn;

/** revert 的 RPC 执行体（spawn 可注入，测试用）。 */
export function createCodexRevert(deps: { spawnImpl?: SpawnFn } = {}) {
  const doSpawn = deps.spawnImpl ?? spawn;
  return async (req: { sessionId: string; point: RewindPoint }): Promise<void> => {
    const { sessionId, point } = req;
    const turnId = point.turnId;
    if (!turnId) throw new Error('回退点没有执行键（旧转录缺 turn_id），请在终端里回退');
    await new Promise<void>((resolve, reject) => {
      const win = process.platform === 'win32';
      const child = doSpawn(
        win ? process.env['ComSpec'] || 'cmd.exe' : 'codex',
        win ? ['/d', '/s', '/c', codexCommandLine(['app-server'])] : ['app-server'],
        { windowsHide: true, windowsVerbatimArguments: win, stdio: ['pipe', 'pipe', 'pipe'] },
      );
      let settled = false;
      let buf = '';
      const finish = (err: Error | null): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        // win32 只杀得到 cmd.exe 外壳：孙进程会吊住管道，必须杀树
        if (win && child.pid !== undefined) {
          spawn('taskkill', ['/pid', String(child.pid), '/t', '/f'], {
            windowsHide: true,
            stdio: 'ignore',
          }).unref();
        } else {
          child.kill('SIGKILL');
        }
        if (err) reject(err);
        else resolve();
      };
      const timer = setTimeout(() => finish(new Error('thread/revert 超时')), REVERT_TIMEOUT_MS);
      const send = (msg: unknown): void => {
        child.stdin?.write(`${JSON.stringify(msg)}\n`);
      };
      child.on('error', (e) => finish(e instanceof Error ? e : new Error(String(e))));
      child.on('exit', () => finish(new Error('app-server 在 revert 完成前退出了')));
      child.stdin?.on('error', (e) => finish(e instanceof Error ? e : new Error(String(e))));
      send({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { clientInfo: { name: 'weave', title: 'weave', version: '1.0.0' } },
      });
      child.stdout?.setEncoding('utf8');
      child.stdout?.on('data', (chunk: string) => {
        buf += chunk;
        let nl: number;
        while ((nl = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, nl);
          buf = buf.slice(nl + 1);
          if (!line.trim()) continue;
          let msg: { id?: number; error?: { message?: unknown } } | null = null;
          try {
            msg = JSON.parse(line) as { id?: number; error?: { message?: unknown } } | null;
          } catch {
            continue;
          }
          if (msg?.id === 1) {
            send({ jsonrpc: '2.0', method: 'initialized', params: {} });
            send({
              jsonrpc: '2.0',
              id: 2,
              method: 'thread/revert',
              params: { threadId: sessionId, beforeTurnId: turnId },
            });
            continue;
          }
          if (msg?.id === 2) {
            if (msg.error) {
              finish(new Error(String(msg.error.message ?? 'thread/revert 被宿主拒绝')));
            } else {
              finish(null);
            }
            continue;
          }
        }
      });
    });
  };
}
async function readLines(path: string): Promise<string[]> {
  const out: string[] = [];
  const rl = createInterface({
    input: createReadStream(path, { encoding: 'utf8' }),
    crlfDelay: Infinity,
  });
  try {
    for await (const line of rl) out.push(line);
  } catch {
    return [];
  } finally {
    rl.close();
  }
  return out;
}

/** 该档头行的 `history_base`（非续写档 = null）；解析失败 → null。 */
async function historyBaseOf(path: string): Promise<HistoryBase | null> {
  const lines = await readLines(path);
  if (lines.length === 0) return null;
  try {
    const meta = JSON.parse(lines[0]!) as { type?: unknown; payload?: { history_base?: unknown } };
    if (meta.type !== 'session_meta') return null;
    const hb = meta.payload?.history_base;
    return hb && typeof hb === 'object' ? (hb as HistoryBase) : null;
  } catch {
    return null;
  }
}

/** 该档第 N 行（ordinal）时刻；ordinal 从 0 计，越界/坏行 → null。 */
function tsAt(lines: string[], ordinal: number): string | null {
  const raw = lines[ordinal];
  if (raw === undefined) return null;
  try {
    const j = JSON.parse(raw) as { timestamp?: unknown };
    return str(j.timestamp);
  } catch {
    return null;
  }
}

export const CODEX_REWIND: RewindSurface = {
  async sessionRewinds({ transcriptPath }) {
    if (!transcriptPath) return null;
    // 主档 = 当前正被写的这份；续写档与其同 threadId、文件名带 `_windowId` 段，
    // 同目录找它的续写兄弟（`<stem>_<hex>.jsonl`，共享 threadId 段）。
    const base = transcriptPath.replace(/\.jsonl$/i, '');
    const slash = Math.max(base.lastIndexOf('/'), base.lastIndexOf('\\'));
    const dir = slash >= 0 ? transcriptPath.slice(0, slash) : '.';
    const stem = slash >= 0 ? base.slice(slash + 1) : base;
    return walk(dir, stem);
  },

  /**
   * 回退点 = **当前分支**上的 UserMessage 序列（rollout 驱动）：codex 无 TUI
   * `/rewind` 面板，`index` 按 rollout 顺序自填（面板绝对索引的口径在 codex
   * 没有对应物，weave 前端按此序列渲染）。被退掉的段不在分支账里，天然不出现。
   */
  async sessionRewindPoints({ transcriptPath }) {
    if (!transcriptPath) return null;
    const base = transcriptPath.replace(/\.jsonl$/i, '');
    const slash = Math.max(base.lastIndexOf('/'), base.lastIndexOf('\\'));
    const dir = slash >= 0 ? transcriptPath.slice(0, slash) : '.';
    const stem = slash >= 0 ? base.slice(slash + 1) : base;
    const branch = await branchLines(dir, stem);
    if (branch === null) return null;
    const out: RewindPoint[] = [];
    for (const raw of branch) {
      if (!raw.includes('"UserMessage"')) continue;
      let j: {
        timestamp?: unknown;
        payload?: { type?: unknown; turn_id?: unknown; item?: { type?: unknown; content?: unknown } };
      };
      try {
        j = JSON.parse(raw);
      } catch {
        continue;
      }
      if (j.payload?.type !== 'item_completed' || j.payload.item?.type !== 'UserMessage') continue;
      const at = str(j.timestamp);
      const text = textOf(j.payload.item.content);
      const turnId = str(j.payload.turn_id);
      if (at && text) out.push({ index: out.length, text, at, ...(turnId ? { turnId } : {}) });
    }
    return out;
  },

  /**
   * 执行回退：app-server `thread/revert`（一次性子进程，与 forkExtract 同一
   * spawn 范式）。point.turnId 必须来自 `sessionRewindPoints` 的本源输出——
   * web 送回的是不透明字符串，这里不重验它与转录的对应（rollout 是唯一真源）。
   * revert 只裁持久对话历史、不动本地文件；宿主落「续写 rollout」痕迹， Marks
   * 由 `sessionRewinds` 照常读出。任何失败抛错，绝不静默半途。
   */
  revert: createCodexRevert(),
};

/** UserMessage 的 content 数组里的纯文本拼合（input_text 条目；空 = 不算回退点）。 */
function textOf(content: unknown): string | null {
  if (!Array.isArray(content)) return null;
  const parts: string[] = [];
  for (const raw of content) {
    if (!raw || typeof raw !== 'object') continue;
    const seg = raw as { type?: unknown; text?: unknown };
    if (seg.type === 'text' && typeof seg.text === 'string') parts.push(seg.text);
  }
  const text = parts.join('\n').trim();
  return text || null;
}

/**
 * 家族档（主档 + 同 threadId 续写档）按时间序重放出的**当前分支行账**：
 * 续写档的 `history_base.end_ordinal_exclusive` 是对前档的截断点——分支账先裁到
 * 该处再拼上续写档。读不到目录 / 家族空 → null；途中不抛。
 */
async function branchLines(dir: string, stem: string): Promise<string[] | null> {
  const fs = await import('node:fs/promises');
  let names: string[];
  try {
    names = await fs.readdir(dir);
  } catch {
    return null;
  }
  // 家族档：同 stem 开头（`rollout-<ts>-<threadId>`）的 .jsonl；续写档多 `_windowId` 段
  const family = names
    .filter((n) => n.endsWith('.jsonl') && (n === `${stem}.jsonl` || n.startsWith(`${stem}_`)))
    .sort(); // 文件名自带时间戳，字典序 = 时间序
  if (family.length === 0) return null;
  let branch: string[] = [];
  for (const name of family) {
    const path = `${dir}/${name}`;
    const lines = await readLines(path);
    if (lines.length === 0) continue;
    const hb = name === `${stem}.jsonl` ? null : await historyBaseOf(path);
    if (!hb) {
      if (name !== `${stem}.jsonl`) continue; // 认不出的旁支文件不碰
      branch = branch.concat(lines);
      continue;
    }
    const cut = num(hb.end_ordinal_exclusive);
    if (cut === null || cut < 0 || cut > branch.length) {
      branch = branch.concat(lines);
      continue; // 截断点对不上前档（档序被外力打乱等）：不猜，跳过
    }
    branch = branch.slice(0, cut).concat(lines);
  }
  return branch;
}

async function walk(dir: string, stem: string): Promise<RewindMark[] | null> {
  const family = await familyOf(dir, stem);
  if (family === null) return null;
  const marks: RewindMark[] = [];
  /** 当前分支的累计行账：续写档的 history_base 拿它判亏空、boundaryAt 从它倒找。 */
  let branch: string[] = [];
  for (const { name, lines } of family) {
    const path = `${dir}/${name}`;
    const hb = name === `${stem}.jsonl` ? null : await historyBaseOf(path);
    if (!hb) {
      if (name !== `${stem}.jsonl`) continue; // 认不出的旁支文件不碰
      branch = branch.concat(lines);
      continue;
    }
    const cut = num(hb.end_ordinal_exclusive);
    if (cut === null || cut < 0 || cut > branch.length) {
      branch = branch.concat(lines);
      continue; // 截断点对不上前档（档序被外力打乱等）：不猜，跳过
    }
    // boundaryAt：截断点之前**最后一条** UserMessage 的时刻——被退掉的第一条
    // prompt 在它之后。倒序找 `item_completed` 的 UserMessage（与 edits/images 同族）。
    let boundaryAt: string | null = null;
    for (let i = cut - 1; i >= 0; i--) {
      const raw = branch[i]!;
      if (!raw.includes('"UserMessage"')) continue;
      try {
        const j = JSON.parse(raw) as {
          timestamp?: unknown;
          payload?: { type?: unknown; item?: { type?: unknown } };
        };
        if (
          j.payload?.type === 'item_completed' &&
          j.payload.item?.type === 'UserMessage' &&
          str(j.timestamp)
        ) {
          boundaryAt = str(j.timestamp);
          break;
        }
      } catch {
        continue;
      }
    }
    const at = tsAt(lines, 0); // 续写档头行 timestamp = 新分支起点
    if (at) marks.push({ at, boundaryAt });
    // 续写档自己也成为「当前分支」的账，行位累加
    branch = branch.concat(lines);
  }
  return marks;
}

/** 家族档清单（名称 + 行账），文件名时间序；读不到 → null。 */
async function familyOf(
  dir: string,
  stem: string,
): Promise<Array<{ name: string; lines: string[] }> | null> {
  const fs = await import('node:fs/promises');
  let names: string[];
  try {
    names = await fs.readdir(dir);
  } catch {
    return null;
  }
  const family = names
    .filter((n) => n.endsWith('.jsonl') && (n === `${stem}.jsonl` || n.startsWith(`${stem}_`)))
    .sort();
  if (family.length === 0) return null;
  const out: Array<{ name: string; lines: string[] }> = [];
  for (const name of family) {
    const lines = await readLines(`${dir}/${name}`);
    if (lines.length > 0) out.push({ name, lines });
  }
  return out;
}
