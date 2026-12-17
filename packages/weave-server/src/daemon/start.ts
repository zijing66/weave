import { TERMINAL_LOCATOR_ENV_KEYS } from '@weavecode/core';
import { syncLaunchOnLogin } from './auto-start.js';
import { readDaemonState } from './state.js';
import { bootDaemon } from './boot.js';

// 同 dev-entry：入口剥离 Claude Code child-session 标记与继承来的终端 pane
// 定位键，防污染派生物（后者留着会让新会话把自己报成活在别人的 pane 里）。
delete process.env.CLAUDE_CODE_CHILD_SESSION;
for (const key of TERMINAL_LOCATOR_ENV_KEYS) delete process.env[key];

/**
 * Start the daemon in the current process. Reads port from the daemon state
 * file (written by `weave daemon start`), binds the HTTP server on the
 * configured host (settings `server.bindHost`，默认 0.0.0.0——由 dashboard
 * 密码认证兜底，见 auth.ts), starts watching all registered projects, wires up
 * hook ingestion, and statically hosts the built SPA if present.
 */
export async function startDaemon(): Promise<void> {
  await bootDaemon({
    logPrefix: 'weave',
    resolvePort: async () => {
      const state = readDaemonState();
      if (!state) {
        console.error('Daemon state not found. Run `weave daemon start` first.');
        process.exit(1);
      }
      return { port: state.port, state };
    },
    onListening: () => {
      // 开机自启对账：设置是唯一事实源（开着但系统项被清 → 重建；反之清掉）。
      syncLaunchOnLogin();
    },
  });
}
