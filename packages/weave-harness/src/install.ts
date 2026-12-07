import type { Harness } from '@weavecode/core';

/**
 * 各 harness 的官方安装命令（init 检测到未装时给用户确认后代跑）。安装知识归
 * harness 包——weave 不捆绑宿主二进制，只代跑官方渠道；探测用 bin 复用
 * `HARNESS_DRIVERS[h].resume.bin`，不在此重复。`shell` = 安装通道是否依赖 npm
 * （false = 独立脚本通道，provision 跳过 npm 前置闸）；`website` = 官网链接
 * （配置页安装步直显，web 零 harness 分支）。
 */
export const HARNESS_INSTALL: Record<
  Harness,
  { command: string; shell: boolean; website: string }
> = {
  claude: {
    command: 'npm install -g @anthropic-ai/claude-code',
    shell: true,
    website: 'https://claude.com/product/claude-code',
  },
  codex: {
    command: 'npm install -g @openai/codex',
    shell: true,
    website: 'https://developers.openai.com/codex',
  },
  // agy 官方分发 = 平台安装脚本（win = install.ps1，装到 %LOCALAPPDATA%\agy\bin
  // 并由 `agy install` 接管 PATH；npm 上的 antigravity-cli 是占位假包，别用）。
  antigravity: {
    command: 'irm https://antigravity.google/cli/install.ps1 | iex',
    shell: false,
    website: 'https://antigravity.google',
  },
};
