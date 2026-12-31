import os from 'node:os';
import path from 'node:path';

function baseOf(explicit: string | undefined, env: string | undefined): string {
  if (explicit && explicit !== os.homedir()) return explicit;
  if (env && env.trim()) return env;
  return explicit ?? os.homedir();
}

/**
 * agy 的家目录（`~/.gemini/antigravity-cli/`）。参数 = 用户家目录（与 claude 面
 * 同约定：调用方传 `os.homedir()`，`.gemini` 段在函数内拼）；缺省走 `AGY_HOME`
 * （测试隔离，同样指用户家目录替身）；共享面（hooks/permissions）在
 * `~/.gemini/config/`，由各面自拼（形态不同）。真实家目录时 `AGY_HOME` 优先，
 * 与 spawn 侧 agyHome() 解析同一份文件。
 */
export function agyHome(homedir?: string): string {
  const base = path.join(baseOf(homedir, process.env.AGY_HOME), '.gemini');
  return path.join(base, 'antigravity-cli');
}

/** 共享配置面（`~/.gemini/config/`：hooks.json / permissions / projects）。 */
export function agySharedConfigDir(homedir?: string): string {
  return path.join(baseOf(homedir, process.env.AGY_SHARED_HOME), '.gemini', 'config');
}
