import { spawn } from 'node:child_process';
import type { RewindMark, RewindPoint, RewindSurface } from '../driver.js';
import { readIncremental, type IncrementalState } from '../shared/transcript-cursor.js';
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
interface UserEvent {
  ordinal: number;
  at: string | null;
  text: string | null;
  turnId: string | null;
}

interface FileFacts {
  lines: number;
  firstTs: string | null;
  historyBase: HistoryBase | null;
  userEvents: UserEvent[];
}

interface BranchState {
  lineCount: number;
  userEvents: UserEvent[];
}

const fileFactsStates = new Map<string, IncrementalState<FileFacts>>();

/**
 * 每个 rollout 档的增量事实账：按字节游标只读新增行，只留回退判定要用的
 * （首行时间戳 / history_base / UserMessage 序列），不把几十 MB 的行全留在内存。
 */
function factsOf(path: string): FileFacts | null {
  return readIncremental(
    path,
    fileFactsStates,
    () => ({ lines: 0, firstTs: null, historyBase: null, userEvents: [] }),
    (s, line) => {
      const ordinal = s.lines++;
      if (ordinal === 0) {
        try {
          const meta = JSON.parse(line) as {
            type?: unknown;
            timestamp?: unknown;
            payload?: { history_base?: unknown };
          };
          s.firstTs = str(meta.timestamp);
          if (meta.type === 'session_meta') {
            const hb = meta.payload?.history_base;
            s.historyBase = hb && typeof hb === 'object' ? (hb as HistoryBase) : null;
          }
        } catch {
          // 头行坏：没有首行时间戳与 history_base，照常计行
        }
      }
      if (!line.includes('"UserMessage"')) return;
      let j: {
        timestamp?: unknown;
        payload?: { type?: unknown; turn_id?: unknown; item?: { type?: unknown; content?: unknown } };
      };
      try {
        j = JSON.parse(line);
      } catch {
        return;
      }
      if (j.payload?.type !== 'item_completed' || j.payload.item?.type !== 'UserMessage') return;
      s.userEvents.push({
        ordinal,
        at: str(j.timestamp),
        text: textOf(j.payload.item.content),
        turnId: str(j.payload.turn_id),
      });
    },
  );
}

function appendFacts(branch: BranchState, facts: FileFacts, offset: number): void {
  branch.lineCount = offset + facts.lines;
  for (const e of facts.userEvents) branch.userEvents.push({ ...e, ordinal: offset + e.ordinal });
}

function familyAnchor(transcriptPath: string): { dir: string; stem: string } {
  const base = transcriptPath.replace(/\.jsonl$/i, '');
  const slash = Math.max(base.lastIndexOf('/'), base.lastIndexOf('\\'));
  return {
    dir: slash >= 0 ? transcriptPath.slice(0, slash) : '.',
    stem: slash >= 0 ? base.slice(slash + 1) : base,
  };
}

export const CODEX_REWIND: RewindSurface = {
  async sessionRewinds({ transcriptPath }) {
    if (!transcriptPath) return null;
    // 主档 = 当前正被写的这份；续写档与其同 threadId、文件名带 `_windowId` 段，
    // 同目录找它的续写兄弟（`<stem>_<hex>.jsonl`，共享 threadId 段）。
    const { dir, stem } = familyAnchor(transcriptPath);
    const walked = await walkFamily(dir, stem, false);
    return walked ? walked.marks : null;
  },

  /**
   * 回退点 = **当前分支**上的 UserMessage 序列（rollout 驱动）：codex 无 TUI
   * `/rewind` 面板，`index` 按 rollout 顺序自填（面板绝对索引的口径在 codex
   * 没有对应物，weave 前端按此序列渲染）。被退掉的段不在分支账里，天然不出现。
   */
  async sessionRewindPoints({ transcriptPath }) {
    if (!transcriptPath) return null;
    const { dir, stem } = familyAnchor(transcriptPath);
    const walked = await walkFamily(dir, stem, true);
    if (!walked) return null;
    const out: RewindPoint[] = [];
    for (const e of walked.branch.userEvents) {
      if (e.at && e.text) {
        out.push({ index: out.length, text: e.text, at: e.at, ...(e.turnId ? { turnId: e.turnId } : {}) });
      }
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
 * 家族档（主档 + 同 threadId 续写档）按时间序重放出的**当前分支**：续写档的
 * `history_base.end_ordinal_exclusive` 是对前档的截断点——分支账先裁到该处再拼
 * 上续写档。读不到目录 → null；途中不抛。
 */
async function walkFamily(
  dir: string,
  stem: string,
  truncate: boolean,
): Promise<{ marks: RewindMark[]; branch: BranchState } | null> {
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
  const marks: RewindMark[] = [];
  let branch: BranchState = { lineCount: 0, userEvents: [] };
  for (const name of family) {
    const facts = factsOf(`${dir}/${name}`);
    if (!facts || facts.lines === 0) continue;
    const hb = name === `${stem}.jsonl` ? null : facts.historyBase;
    if (!hb) {
      if (name !== `${stem}.jsonl`) continue; // 认不出的旁支文件不碰
      appendFacts(branch, facts, branch.lineCount);
      continue;
    }
    const cut = num(hb.end_ordinal_exclusive);
    if (cut === null || cut < 0 || cut > branch.lineCount) {
      appendFacts(branch, facts, branch.lineCount);
      continue; // 截断点对不上前档（档序被外力打乱等）：不猜，跳过
    }
    // boundaryAt：截断点之前**最后一条** UserMessage 的时刻——被退掉的第一条
    // prompt 在它之后。
    let boundaryAt: string | null = null;
    for (let i = branch.userEvents.length - 1; i >= 0; i--) {
      const e = branch.userEvents[i]!;
      if (e.ordinal >= cut) continue;
      if (e.at) {
        boundaryAt = e.at;
        break;
      }
    }
    const at = facts.firstTs; // 续写档头行 timestamp = 新分支起点
    if (at) marks.push({ at, boundaryAt });
    if (truncate) {
      branch = { lineCount: cut, userEvents: branch.userEvents.filter((e) => e.ordinal < cut) };
      appendFacts(branch, facts, cut);
    } else {
      appendFacts(branch, facts, branch.lineCount);
    }
  }
  return { marks, branch };
}
