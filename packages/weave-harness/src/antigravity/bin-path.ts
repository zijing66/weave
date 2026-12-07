import { existsSync } from 'node:fs';
import path from 'node:path';

/**
 * agy 可执行文件的绝对路径解析（spawn 时现查）：官方安装器固定落
 * `%LOCALAPPDATA%\agy\bin\agy.exe`（POSIX = `~/.agy/bin/agy`，安装器同参）。
 * daemon 冻结的 PATH 可能没有该目录（后装 + 进程链未刷新），裸名 spawn 秒退。
 * 找不到 = null（调用方回落裸名）。
 */
export function agyBinPath(): string | null {
  if (process.platform === 'win32') {
    const p = path.join(process.env.LOCALAPPDATA ?? path.join(process.env.USERPROFILE ?? '', 'AppData', 'Local'), 'agy', 'bin', 'agy.exe');
    return existsSync(p) ? p : null;
  }
  const p = path.join(process.env.HOME ?? '', '.agy', 'bin', 'agy');
  return existsSync(p) ? p : null;
}
