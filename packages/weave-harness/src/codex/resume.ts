import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import type { ResumeCommandSpec } from '../driver.js';
import { codexCommandLine } from './plugins.js';

/**
 * Codex resume 命令规格：裸 bin `codex` 起新会话（宿主无子命令即进交互 CLI），
 * 无头形 = `codex exec resume <id> -`（prompt 走 stdin，命令行不含用户内容），
 * 交互形 = `codex resume <id>`（`codex resume --help`：位置参数收 UUID）。
 *
 * 交互 resume 要的就是 codex 自己的 session id——rollout 的 `session_meta.session_id`
 * 即它（`weave-harness/src/codex/rollout.ts` 尾读采集），故 `openArgs` 给得出。
 */
export const codexPrecreateSession = createCodexPrecreate();

export const CODEX_RESUME: ResumeCommandSpec = {
  supported: true,
  bin: 'codex',
  args: (sessionId) => ['exec', 'resume', sessionId, '-'],
  promptStdin: true,
  openArgs: (sessionId) => ['resume', sessionId],
  // 懒建档破局：/rename 是本地命令（不过模型），对无线程 TUI 注入即建 rollout
  bootstrapText: (projectName) => `/rename ${projectName}`,
  precreate: codexPrecreateSession,
};

/** 预建链的 app-server RPC 预算（thread/start 数秒 + 两记 read，实测全程 <10s）。 */
const PRECREATE_TIMEOUT_MS = 30_000;

interface RpcMessage {
  id?: number;
  result?: { thread?: { id?: unknown; path?: unknown } } | null;
  error?: { message?: unknown };
}

/**
 * Codex 新会话的确定性身份预建（headless new-session 消费）：短命 app-server 里
 * `thread/start {cwd}` 拿 thread id（codex 0.174 实测：新线程 rollout 懒物化，
 * 首回合才落盘——fork/跨进程都读不到）；同进程 `thread/read {includeTurns:true}`
 * 触发 persist_thread 立即物化（0.174 的 turns 水化本身报 -32601，但物化先于
 * 报错完成），再 `thread/read` 取活线程的 rollout 路径、`existsSync` 验物化
 * 落盘。任一步失败/超时 = null（调用方回落裸起）；成功 = 宿主可
 * `codex resume <id>` 的 thread id。
 */
export function createCodexPrecreate(deps: { timeoutMs?: number; spawnImpl?: typeof spawn } = {}) {
  const doSpawn = deps.spawnImpl ?? spawn;
  return async (cwd: string): Promise<string | null> => {
    const limit = deps.timeoutMs ?? PRECREATE_TIMEOUT_MS;
    return new Promise<string | null>((resolve) => {
      const win = process.platform === 'win32';
      const child = doSpawn(
        win ? process.env['ComSpec'] || 'cmd.exe' : 'codex',
        win ? ['/d', '/s', '/c', codexCommandLine(['app-server'])] : ['app-server'],
        { windowsHide: true, windowsVerbatimArguments: win, cwd, stdio: ['pipe', 'pipe', 'pipe'] },
      );
      let settled = false;
      let buf = '';
      let threadId: string | null = null;
      const finish = (value: string | null): void => {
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
        resolve(value);
      };
      const timer = setTimeout(() => finish(null), limit);
      const send = (msg: unknown): void => {
        child.stdin?.write(`${JSON.stringify(msg)}\n`);
      };
      child.on('error', () => finish(null));
      child.on('exit', () => finish(null));
      child.stdin?.on('error', () => finish(null));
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
          let msg: RpcMessage | null = null;
          try {
            msg = JSON.parse(line) as RpcMessage;
          } catch {
            continue;
          }
          if (msg?.id === 1) {
            send({ jsonrpc: '2.0', method: 'initialized', params: {} });
            send({ jsonrpc: '2.0', id: 2, method: 'thread/start', params: { cwd } });
            continue;
          }
          if (msg?.id === 2) {
            const tid = msg.result?.thread?.id;
            threadId = typeof tid === 'string' ? tid : null;
            if (!threadId) {
              finish(null);
              continue;
            }
            // 物化触发记：turns 水化报错也已完成 persist_thread，结果不看。
            send({ jsonrpc: '2.0', id: 3, method: 'thread/read', params: { threadId, includeTurns: true } });
            continue;
          }
          if (msg?.id === 3) {
            // 活线程不带 turns 的 read：取 rollout 路径验物化落盘。
            send({ jsonrpc: '2.0', id: 4, method: 'thread/read', params: { threadId } });
            continue;
          }
          if (msg?.id === 4) {
            const rollout = msg.result?.thread?.path;
            finish(threadId && typeof rollout === 'string' && existsSync(rollout) ? threadId : null);
          }
        }
      });
    });
  };
}
