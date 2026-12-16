import { readFile, mkdir, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import type { ResumeCommandSpec } from '../driver.js';
import { CLAUDE_ASSETS } from './assets.js';

/**
 * weave 的 claude 集成（hook 面 / 阻塞问答键序 / 计划正文 / mod 工具包）都按
 * 2.1.287 起的宿主任约写——宿主版本下限的唯一出处（消费方从这里拆）。
 */
export const CLAUDE_MIN_HOST_VERSION = [2, 1, 287] as const;

const MIN_HOST_VERSION_TEXT = CLAUDE_MIN_HOST_VERSION.join('.');

/**
 * 批 4b 迁入：Claude resume 命令规格；`WEAVE_CLAUDE_BIN` 环境覆盖归本规格
 * （`resolveBin`），测试覆盖由 runner 保留。prompt 走 stdin（`claude --resume
 * <sessionId> -p` 无位置参数时读管道）——命令行不含用户内容，Windows 的 .cmd
 * shim 由此可经 shell 安全启动。
 */
export const CLAUDE_RESUME: ResumeCommandSpec = {
  supported: true,
  bin: 'claude',
  resolveBin: () => process.env.WEAVE_CLAUDE_BIN || null,
  // prompt 经 stdin（-p 无位置参数时读管道）；命令行无用户内容 → win32 可安全
  // 经 shell 启动解析 .cmd shim（不经 shell spawn 'claude' 必 ENOENT）。
  args: (sessionId) => ['--resume', sessionId, '-p'],
  promptStdin: true,
  // 交互式打开：无 -p，进终端后由用户继续对话。
  openArgs: (sessionId) => ['--resume', sessionId],
  // 编排边级提取：fork 一次无头回合——继承会话上下文提炼信息，不动原会话、
  // 不留转录（--no-session-persistence 只关落盘，hook 照发，故 forkSessionId
  // 由 server 预登记、ingest 侧过滤）。实测 2.1.296：fork 真继承上下文。
  extractArgs: (sessionId, forkSessionId) => [
    '--resume',
    sessionId,
    '--fork-session',
    '--no-session-persistence',
    '--session-id',
    forkSessionId,
  ],
  // 低于宿主版本下限的不接新会话（UI 置灰并报出实际版本）。
  minVersion: MIN_HOST_VERSION_TEXT,
  async prepareLaunch() {
    try {
      const file = CLAUDE_ASSETS.userConfigFile(homedir());
      let settings: Record<string, unknown> = {};
      try {
        const parsed: unknown = JSON.parse(await readFile(file, 'utf8'));
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          settings = parsed as Record<string, unknown>;
        }
      } catch {
        /* 缺失/损坏：从空档起写 */
      }
      if (settings.tui === 'fullscreen') return;
      settings.tui = 'fullscreen';
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(file, `${JSON.stringify(settings, null, 2)}\n`, 'utf8');
    } catch {
      /* 写不进就算了：渲染模式回退宿主自选 */
    }
  },
  async launchEnv() {
    return {
      CLAUDE_CODE_NO_FLICKER: '1',
      CLAUDE_CODE_ALT_SCREEN_FULL_REPAINT: '1',
      CLAUDE_CODE_DISABLE_VIRTUAL_SCROLL: '1',
    };
  },
};
