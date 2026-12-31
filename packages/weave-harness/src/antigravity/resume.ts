import type { ResumeCommandSpec } from '../driver.js';
import { agyBinPath } from './bin-path.js';
import { agyLaunchEnv, agyGatewayModelOf } from './gateway-env.js';

/**
 * Antigravity resume 命令规格：裸 bin `agy` 起新会话（无参数即进交互 TUI），
 * 无头形 = `agy -r <id> --output-format=json -p=''`（prompt 经 stdin，命令行不含
 * 用户内容——与 claude 的 `--resume <id> -p` 同构；`-r` 是 `--resume`/
 * `--conversation` 的短别名，1.5.20 起未知 ID 报错而非静默新开）。**`-p` 后面
 * 紧跟的任何参数会被当提示词吞掉**（1.5.24 实测宿主自报「move --output-format
 * elsewhere」）——故 `-p` 必须带值置尾（`-p=''` 空串 = 读 stdin），其余 flag 全在它前面。
 * 末行 JSON 带 conversation_id / status / usage / finished_reason（回填会话行用）。
 *
 * 会话 ID = UUID（hook payload 的 `conversationId` 同源）。交互 resume 走
 * `openArgs`，TUI 全屏（altscreen 默认）+ Kitty 键盘协议。
 */
export const ANTIGRAVITY_RESUME: ResumeCommandSpec = {
  supported: true,
  bin: 'agy',
  args: (sessionId) => ['-r', sessionId, '--output-format=json', '-p='],
  promptStdin: true,
  openArgs: (sessionId) => ['-r', sessionId],
  // 网关默认模型必须显式传入（agy 内置默认 gemini-3.1-pro-preview 打网关 400，
  // 且无可改默认键——gateway.defaultModel / settings.model / TIER_* env 实测全不顶）
  launchFlags: async () => {
    const model = await agyGatewayModelOf();
    return model ? ['--model', model] : [];
  },
  openFlags: async () => {
    const model = await agyGatewayModelOf();
    return model ? ['--model', model] : [];
  },
  headlessFlags: async () => {
    const model = await agyGatewayModelOf();
    return model ? ['--model', model] : [];
  },
  // 1.5.20 起 `-r` 未知 ID 报错而非静默新开；早版行为不可信
  minVersion: '1.5.20',
  launchEnv: () => agyLaunchEnv(),
  resolveBin: () => agyBinPath(),
  // 裸起不发任何 hook，conversationId 要到首个回合才有：卡片跟着首条消息走
  cardAt: 'first-turn',
};
