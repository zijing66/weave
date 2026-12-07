import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

/**
 * agy 网关 env 的 spawn 时兜底：`modelProvider=gemini` 时宿主硬性要求
 * `GEMINI_API_KEY`（缺它 exit 1 秒退，实测 1.5.25）。持久化走 Windows 用户级
 * env（setx），但 setx 后已运行进程链不刷新——daemon 冻结的 env 里可能没有。
 * win32 从 `HKCU\Environment` 补读（仅当进程 env 缺该键）；POSIX env 由
 * shell profile 提供，不兜底。
 */

const execFileAsync = promisify(execFile);

/** agy 起会话必需的网关 env 键（进程 env 缺了才从注册表补）。 */
const GATEWAY_ENV_KEYS = ['GEMINI_API_KEY', 'GOOGLE_GEMINI_BASE_URL'] as const;

async function readUserEnvWin32(): Promise<Record<string, string>> {
  try {
    const { stdout } = await execFileAsync('reg', ['query', 'HKCU\\Environment']);
    const out: Record<string, string> = {};
    // reg query 行形：`    GEMINI_API_KEY    REG_SZ    <value>`
    for (const m of stdout.matchAll(/^(\s*)(\w[\w ]*\w)\s+REG(?:_EXPAND)?_SZ\s+(.*)$/gm)) {
      out[m[2]!.trim()] = m[3]!.trim();
    }
    return out;
  } catch {
    return {};
  }
}

/** 产出 agy launchEnv：进程 env 缺的网关键从用户级补（win32），齐了返回空对象。 */
export async function agyLaunchEnv(): Promise<Record<string, string>> {
  if (process.platform !== 'win32') return {};
  const missing = GATEWAY_ENV_KEYS.filter((k) => !process.env[k]);
  if (missing.length === 0) return {};
  const userEnv = await readUserEnvWin32();
  const out: Record<string, string> = {};
  for (const k of missing) {
    if (userEnv[k]) out[k] = userEnv[k];
  }
  return out;
}
