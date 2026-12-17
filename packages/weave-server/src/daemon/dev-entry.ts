/**
 * Foreground dev entry for `pnpm dev:server`.
 *
 * Unlike the production entry (spawned by `weave daemon start`, which reads
 * the daemon state file), this binds the default port and logs to stdout so
 * `tsx watch` can hot-reload during development. Binding host follows the same
 * `server.bindHost` setting (default 0.0.0.0) and the same dashboard auth as
 * production — 前台运行，首启的初始密码直接打在屏幕上。
 */
import { TERMINAL_LOCATOR_ENV_KEYS } from '@weavecode/core';
import { DEFAULT_PORT, DAEMON_HOST, isPortFree } from './port.js';
import { writeDaemonState } from './state.js';
import { bootDaemon } from './boot.js';

// daemon 若启于 Claude Code 会话内，环境携带的 CLAUDE_CODE_CHILD_SESSION 会
// 传染给一切派生物（「在终端中打开」的终端、resume 出的子会话——表现为
// 「Transcript saving is off」提示且 transcript 不落盘）。入口统一剥离，
// 下游 spawn 无需各自防御。
const hadChildMarker = 'CLAUDE_CODE_CHILD_SESSION' in process.env;
delete process.env.CLAUDE_CODE_CHILD_SESSION;

// 同理剥掉**继承来的终端 pane 定位键**：daemon 从某个会话的 pane 里起时，
// 这些键会随 env 传给 weave 开的新终端（wt 原样转交调用方 env），新会话遂把
// 自己报成活在**别人的 pane** 里——停止/作答的击键打进别人的会话。daemon 自己
// 从不在任何 pane 里（wezterm 后端新 pane 的 WEZTERM_* 由 wezterm 自己注入）。
for (const key of TERMINAL_LOCATOR_ENV_KEYS) delete process.env[key];

// 冷启动耗时打点（诊断用）：main() 各装配段之间的墙钟差，重启一次日志即出真凶。
const T0 = Date.now();
let lastStep = T0;
function step(label: string): void {
  const now = Date.now();
  console.log(`[dev-timing] +${now - lastStep}ms (累计 ${((now - T0) / 1000).toFixed(1)}s) ${label}`);
  lastStep = now;
}

/**
 * 端口语义（dev）：6420 被占不静默漂到 6421——漂走会与占着 6420 的 daemon
 * 开同一个 SQLite（双写者）。占用多半是 tsx watch 热重载窗口里旧进程还在收尾
 * （3s 兜底 + WS/SSE 排空），等它让出；超窗仍被占 = 真有另一个 daemon 在跑，
 * 明确报错退出，让用户裁决。
 */
async function acquirePort(): Promise<number> {
  if (await isPortFree(DEFAULT_PORT)) return DEFAULT_PORT;
  for (let waited = 0; waited < 20_000; waited += 500) {
    await new Promise((r) => setTimeout(r, 500));
    if (await isPortFree(DEFAULT_PORT)) {
      console.log('[dev] default port released after reload window — rebinding');
      return DEFAULT_PORT;
    }
  }
  console.error(
    `[dev] port ${DEFAULT_PORT} is held by another process (likely a running weave daemon). ` +
      'Refusing to start a second daemon on the same data directory — stop the other one first.',
  );
  process.exit(1);
}

async function main(): Promise<void> {
  await bootDaemon({
    logPrefix: 'dev',
    step,
    syncScheduler: false,
    // SIGTERM = tsx watch 改码重启（热重载，终端要续——不杀 Host）；
    // SIGINT = 用户 Ctrl+C（`pnpm dev:server` 的收工手势，= 显式停机，杀）。
    killHostOnSignal: (signal) => signal !== 'SIGTERM',
    resolvePort: async () => {
      const port = await acquirePort();
      const startedAt = new Date().toISOString();
      writeDaemonState({ pid: process.pid, port, startedAt });
      return { port, state: { pid: process.pid, port, startedAt } };
    },
    onListening: ({ port, bindHost, staticDir }) => {
      console.log(`[dev] weave daemon listening on https://${bindHost}:${port}`);
      console.log(`[dev] cli/dashboard local url: https://${DAEMON_HOST}:${port}`);
      console.log(`[dev] child-session marker stripped: ${hadChildMarker}`);
      if (staticDir) console.log(`[dev] static: ${staticDir}`);
      else console.log('[dev] static: (web/dist not built — run pnpm build:web)');
    },
  });
}

main();
