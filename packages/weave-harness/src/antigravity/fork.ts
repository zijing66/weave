import { spawn } from 'node:child_process';
import type { ForkExtractSpec } from '../driver.js';

/**
 * Antigravity 边级提取的 fork 面（编排判提合一消费）：一次性 `agy acp` 子进程
 * 走 ACP 标准 JSON-RPC——`session/fork`（1.5.23 起 `sessionCapabilities.fork`，
 * 新会话 id 即刻回执、不 replay 源历史）→ `session/prompt`（fork 上一轮提炼
 * prompt）→ 收 `session/update` 的 `agent_message_chunk` 至 id 回执（stopReason
 * 在 prompt 的最终 response 里）。
 *
 * **fork 前必须先 `session/load` 源会话**（1.5.24 实测：不 load 直接 fork，
 * prompt 受理后回合静默；load 后同形 prompt 立即有 chunk 流）。
 *
 * 会话 id = UUID，与 hook 载荷 `conversationId` 同源（零映射）。`onForkId` 在
 * fork 回执落地、prompt 发出**之前**回调——server 先登记合成会话名单再放行。
 * 任何失败（spawn / RPC 错误 / 超时）= null，调用方回落 `{upstream}`；绝不
 * throw（hook 采集与编排推进都不因提炼失败受阻）。
 *
 * 认证：ACP 走宿主自身认证态（本机 OAuth 凭据在 Windows 凭据管理器
 * `com.google.antigravity/agy`）；网关部署经 settings.json 的 modelProvider+
 * customModels+env（与 TUI 同一份）。本进程不注入凭据。
 */

const DEFAULT_TIMEOUT_MS = 180_000;

type AcpMessage = {
  id?: number;
  method?: string;
  result?: { sessionId?: unknown };
  error?: unknown;
  params?: { sessionId?: unknown; update?: { sessionUpdate?: unknown; content?: { text?: unknown } } };
};

function agyCommandLine(args: string[]): string {
  // agy 是裸 .exe（非 npm shim），但保持同一手艺：不经 shell、参数原样
  return ['agy', ...args].join(' ');
}

export function createAgyForkExtract(
  deps: { timeoutMs?: number; spawnImpl?: typeof spawn } = {},
): ForkExtractSpec {
  const doSpawn = deps.spawnImpl ?? spawn;
  return {
    run({ sessionId, prompt, timeoutMs, onForkId }) {
      const limit = timeoutMs ?? deps.timeoutMs ?? DEFAULT_TIMEOUT_MS;
      const runPrompt = prompt.trim();
      if (!runPrompt) return Promise.resolve(null);
      return new Promise<string | null>((resolve) => {
        const win = process.platform === 'win32';
        const args = ['acp'];
        const child = doSpawn(
          win ? process.env['ComSpec'] || 'cmd.exe' : 'agy',
          win ? ['/d', '/s', '/c', agyCommandLine(args)] : args,
          { windowsHide: true, windowsVerbatimArguments: win, stdio: ['pipe', 'pipe', 'pipe'] },
        );
        let settled = false;
        let buf = '';
        let forkId: string | null = null;
        const chunks: string[] = [];
        const finish = (value: string | null): void => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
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
        const send = (out: unknown): void => {
          child.stdin?.write(`${JSON.stringify(out)}\n`);
        };
        child.on('error', () => finish(null));
        child.on('exit', () => finish(null));
        child.stdin?.on('error', () => finish(null));
        send({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          // protocolVersion 是 **int**（1）——字符串 "acp" 报 -32602 unmarshal
          params: { protocolVersion: 1, clientCapabilities: {} },
        });
        child.stdout?.setEncoding('utf8');
        child.stdout?.on('data', (chunk: string) => {
          buf += chunk;
          let nl: number;
          while ((nl = buf.indexOf('\n')) >= 0) {
            const line = buf.slice(0, nl);
            buf = buf.slice(nl + 1);
            if (!line.trim()) continue;
            let msg: AcpMessage | null = null;
            try {
              msg = JSON.parse(line) as AcpMessage;
            } catch {
              continue;
            }
            if (msg?.id === 1) {
              // load 源会话（fork 的前置：不 load，fork 出的会话 prompt 静默）
              send({
                jsonrpc: '2.0',
                id: 2,
                method: 'session/load',
                params: { sessionId, cwd: process.cwd() },
              });
              continue;
            }
            if (msg?.id === 2) {
              if (msg.error) {
                finish(null);
                continue;
              }
              send({ jsonrpc: '2.0', id: 3, method: 'session/fork', params: { sessionId } });
              continue;
            }
            if (msg?.id === 3) {
              if (msg.error) {
                finish(null);
                continue;
              }
              forkId = typeof msg.result?.sessionId === 'string' ? msg.result.sessionId : null;
              if (!forkId) {
                finish(null);
                continue;
              }
              try {
                onForkId(forkId);
              } catch {
                // 登记失败不拦回合
              }
              send({
                jsonrpc: '2.0',
                id: 4,
                method: 'session/prompt',
                params: { sessionId: forkId, prompt: [{ type: 'text', text: runPrompt }] },
              });
              continue;
            }
            if (msg?.id === 4) {
              // prompt 的最终回执（stopReason）= 回合收尾
              if (msg.error) {
                finish(null);
                continue;
              }
              const text = chunks.join('').trim();
              finish(text || null);
              continue;
            }
            if (msg?.method === 'session/update' && forkId) {
              if (msg.params?.sessionId !== forkId) continue;
              const update = msg.params.update;
              if (update?.sessionUpdate === 'agent_message_chunk') {
                const text = update.content?.text;
                if (typeof text === 'string') chunks.push(text);
              }
              continue;
            }
          }
        });
      });
    },
  };
}

export const ANTIGRAVITY_FORK_EXTRACT: ForkExtractSpec = createAgyForkExtract();
