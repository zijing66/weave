import { execFileSync, spawn } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { getAuthPath } from '../db/paths.js';
import { spawnOutsideJob } from '../daemon/spawn-outside-job.js';

/** Runtime Host 进程管理：入口解析、本机令牌读取、断链 spawn 与僵尸 Host 清理。 */

function resolveHostEntry(): { path: string; isTs: boolean } {
  const js = fileURLToPath(new URL('./host-entry.js', import.meta.url));
  if (existsSync(js)) return { path: js, isTs: false };
  const ts = fileURLToPath(new URL('./host-entry.ts', import.meta.url));
  return { path: ts, isTs: true };
}

export function readLocalToken(dataDir: string): string {
  const authPath = getAuthPath(dataDir);
  const auth = existsSync(authPath)
    ? (JSON.parse(readFileSync(authPath, 'utf8')) as { localToken?: string })
    : null;
  if (!auth?.localToken) throw new Error('auth.json missing localToken — daemon has not initialized auth yet');
  return auth.localToken;
}

export async function spawnHostProcess(
  dataDir: string,
  log: (msg: string) => void,
): Promise<void> {
  const entry = resolveHostEntry();
  // dataDir 走 argv 而非 env：WMI Create 的进程环境来自 WmiPrvSE，不继承
  // 调用方——env 传不进去（实测 2026-11-20）。
  const args = entry.isTs
    ? ['--import', 'tsx', entry.path, dataDir]
    : [entry.path, dataDir];
  log(`spawning runtime host outside job: node ${args.join(' ')}`);
  if (!(await spawnOutsideJob(process.execPath, args))) {
    const child = spawn(process.execPath, args, {
      detached: true,
      stdio: 'ignore',
    });
    child.unref();
  }
  // Host 起来要几秒（tsx 冷加载 + node-pty 原生模块，实测 >1.5s 才监听
  // pipe）——给足 8s。
  await new Promise((r) => setTimeout(r, 8_000));
}

/** 命令行含 host-entry 且指向本数据目录的 node 进程（同步；只在恢复路径跑）。 */
function scanHostPids(dataDir: string): number[] {
  const needle = 'host-entry';
  const dir = dataDir;
  try {
    if (process.platform === 'win32') {
      const out = execFileSync(
        'powershell.exe',
        [
          '-NoProfile',
          '-Command',
          `Get-CimInstance Win32_Process | Where-Object { $_.Name -eq 'node.exe' -and $_.CommandLine -like '*${needle}*' -and $_.CommandLine -like '*${dir}*' } | ForEach-Object { $_.ProcessId }`,
        ],
        { timeout: 10_000, windowsHide: true },
      ).toString();
      return out
        .split(/\r?\n/)
        .map((s) => Number(s.trim()))
        .filter((n) => Number.isInteger(n) && n > 0);
    }
    const pids: number[] = [];
    for (const name of readdirSync('/proc')) {
      if (!/^\d+$/.test(name)) continue;
      const pid = Number(name);
      if (pid === process.pid) continue;
      try {
        const cmd = readFileSync(`/proc/${pid}/cmdline`, 'utf8');
        if (cmd.includes(needle) && cmd.includes(dir)) pids.push(pid);
      } catch {
        /* 进程没了 */
      }
    }
    return pids;
  } catch {
    return [];
  }
}

/** 僵尸 Host 占着 pipe（收不到 shutdown、也不自退）时按 pid 清掉，新 Host 才绑得上。
 *  只认命令行含 host-entry 且指向本数据目录的进程——落盘 pid 可能已被系统复用
 *  给别的进程，光看 pid 判活会误杀。一个都找不到 = 静默。 */
export async function killStaleHostProcess(dataDir: string, log: (msg: string) => void): Promise<void> {
  const pids = scanHostPids(dataDir);
  if (pids.length === 0) return;
  log(`killing unresponsive runtime host (pid ${pids.join(', ')})`);
  for (const pid of pids) {
    try {
      process.kill(pid);
    } catch {
      /* 已退：无所谓 */
    }
  }
  // 让内核放开 pipe 再起新进程
  await new Promise((r) => setTimeout(r, 1_000));
}
