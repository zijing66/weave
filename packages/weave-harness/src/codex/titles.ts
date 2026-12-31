import { spawn } from 'node:child_process';
import { readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import type { SessionTitleSurface } from '../driver.js';
import { codexHome } from './home.js';
import { codexCommandLine } from './plugins.js';

/**
 * Codex 会话标题读写面（SessionTitleSurface）：
 * - 读 = `<CODEX_HOME>/session_index.jsonl` 从尾扫（append-only、最新条目胜，
 *   与宿主 `find_thread_name_by_id` 同判据）；清名字时宿主置空串 → null。
 * - 写 = 官方 app-server RPC `thread/name/set`（宿主侧与 TUI rename 同源：
 *   落 sqlite threads.name + session_index append）。
 * 宿主自动名（threads.title）不进 session_index——本面只同步用户自定义名。
 */

const RPC_TIMEOUT_MS = 10_000;

/** 名字里嵌套的 weave 引用表达式（Codex 自动把含 `#` 引用的首条消息截成线程名）。 */
const REF_TOKEN =
  /#(?:peer:[^\s/]+\/)?(?:p\d+|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})「[^「」]*」/gi;

/** 清洗 Codex 线程名：剥掉内嵌引用 token，避免 weave 把自动名当引用名写出嵌套 `「」`。 */
export function cleanCodexThreadName(raw: string): string {
  const base = raw.trim();
  if (!base) return '';
  let hadRef = false;
  let out = base;
  for (let i = 0; i < 4; i += 1) {
    const next = out.replace(REF_TOKEN, () => {
      hadRef = true;
      return ' ';
    });
    if (next === out) break;
    out = next;
  }
  if (!hadRef) return base;
  return out
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/「/g, '『')
    .replace(/」/g, '』');
}

/** mtime+size 指纹缓存：hook ingest 每条事件都会查一次，重读只在文件变化后。 */
const indexCache = new Map<string, { mtimeMs: number; size: number; names: Map<string, string> }>();

/** session_index 全表（mtime+size 不变即复用）；文件缺失/读挂 null。 */
function codexIndexNames(home?: string): Map<string, string> | null {
  const file = path.join(codexHome(home), 'session_index.jsonl');
  let stat;
  try {
    stat = statSync(file);
  } catch {
    return null;
  }
  const cached = indexCache.get(file);
  if (!cached || cached.mtimeMs !== stat.mtimeMs || cached.size !== stat.size) {
    const names = new Map<string, string>();
    try {
      for (const line of readFileSync(file, 'utf8').split('\n')) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          const entry = JSON.parse(trimmed) as { id?: unknown; thread_name?: unknown };
          if (typeof entry.id === 'string' && typeof entry.thread_name === 'string') {
            const clean = cleanCodexThreadName(entry.thread_name);
            if (clean) names.set(entry.id, clean);
            else names.delete(entry.id);
          }
        } catch {
          // 坏行跳过（append-only 中途截断容忍）
        }
      }
    } catch {
      return null;
    }
    indexCache.set(file, { mtimeMs: stat.mtimeMs, size: stat.size, names });
  }
  return indexCache.get(file)!.names;
}

export function codexSessionTitleOf(sessionId: string, home?: string): string | null {
  const name = codexIndexNames(home)?.get(sessionId) ?? null;
  return name != null && name.trim() ? name : null;
}

export function codexSessionTitlesOf(
  sessionIds: readonly string[],
  home?: string,
): Map<string, string> {
  const out = new Map<string, string>();
  const names = codexIndexNames(home);
  if (!names) return out;
  for (const id of sessionIds) {
    const name = names.get(id);
    if (name != null && name.trim()) out.set(id, name);
  }
  return out;
}

/** 与 officialSkills 同款 app-server JSON-RPC：握手后一发一收即杀树。 */
export function codexSetSessionTitle(sessionId: string, name: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const trimmed = name.trim();
    if (!trimmed) {
      reject(new Error('thread name must not be empty'));
      return;
    }
    const win = process.platform === 'win32';
    const child = spawn(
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
        spawn('taskkill', ['/pid', String(child.pid), '/t', '/f'], { windowsHide: true, stdio: 'ignore' }).unref();
      } else {
        child.kill('SIGKILL');
      }
      if (err) reject(err);
      else resolve();
    };
    const timer = setTimeout(() => finish(new Error('codex app-server thread/name/set timed out')), RPC_TIMEOUT_MS);
    const send = (msg: unknown): void => {
      child.stdin?.write(`${JSON.stringify(msg)}\n`);
    };
    child.on('error', () => finish(new Error('failed to spawn codex app-server')));
    child.on('exit', () => finish(new Error('codex app-server exited before thread/name/set')));
    child.stdin?.on('error', () => finish(new Error('codex app-server stdin closed')));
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
        let msg: { id?: unknown; error?: { code?: unknown; message?: unknown }; result?: unknown } | null = null;
        try {
          msg = JSON.parse(line) as { id?: unknown };
        } catch {
          continue;
        }
        if (msg?.id === 1) {
          send({ jsonrpc: '2.0', method: 'initialized', params: {} });
          send({ jsonrpc: '2.0', id: 2, method: 'thread/name/set', params: { threadId: sessionId, name: trimmed } });
          continue;
        }
        if (msg?.id === 2) {
          finish(msg.error ? new Error(String(msg.error.message ?? 'thread/name/set failed')) : null);
        }
      }
    });
  });
}

export function createCodexTitleSurface(deps: { home?: string } = {}): SessionTitleSurface {
  return {
    harness: 'codex',
    sessionTitleOf: (sessionId) => Promise.resolve(codexSessionTitleOf(sessionId, deps.home)),
    sessionTitlesOf: (sessionIds) => Promise.resolve(codexSessionTitlesOf(sessionIds, deps.home)),
    setSessionTitle: (sessionId, name) => codexSetSessionTitle(sessionId, name),
  };
}

export const CODEX_TITLES: SessionTitleSurface = createCodexTitleSurface();
