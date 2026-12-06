import os from 'node:os';
import path from 'node:path';

/**
 * agy 的家目录（`~/.gemini/antigravity-cli/`）。参数 = 用户家目录（与 claude 面
 * 同约定：调用方传 `os.homedir()`，`.gemini` 段在函数内拼）；缺省走 `AGY_HOME`
 * （测试隔离，同样指用户家目录替身）；共享面（hooks/permissions）在
 * `~/.gemini/config/`，由各面自拼（形态不同）。
 */
export function agyHome(homedir?: string): string {
  const base = path.join(homedir ?? process.env.AGY_HOME ?? os.homedir(), '.gemini');
  return path.join(base, 'antigravity-cli');
}

/** 共享配置面（`~/.gemini/config/`：hooks.json / permissions / projects）。 */
export function agySharedConfigDir(homedir?: string): string {
  return path.join(homedir ?? process.env.AGY_SHARED_HOME ?? os.homedir(), '.gemini', 'config');
}
