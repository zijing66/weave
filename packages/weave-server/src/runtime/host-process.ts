import { execFile, spawn } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dataRoots, getAuthPath } from '../db/paths.js';
import { spawnOutsideJob } from '../daemon/spawn-outside-job.js';
import { runtimePipePath } from './protocol.js';
import { RuntimeHostClient } from './runtime-host-client.js';

/** Runtime Host 进程管理：入口解析、本机令牌读取、断链 spawn 与僵尸 Host 清理。 */

const delay = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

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
}

function normalizeDir(dir: string): string {
  return process.platform === 'win32' ? dir.replace(/\//g, '\\').toLowerCase() : dir;
}

function matchesHostCommand(cmdline: string, dataDir: string): boolean {
  if (!cmdline.includes('host-entry')) return false;
  const norm = process.platform === 'win32' ? cmdline.replace(/\//g, '\\').toLowerCase() : cmdline;
  return norm.includes(normalizeDir(dataDir));
}

/** 命令行含 host-entry 且指向本数据目录的 node 进程（异步；不阻塞事件循环）。 */
async function scanHostPids(dataDir: string, log: (msg: string) => void): Promise<number[]> {
  try {
    if (process.platform === 'win32') {
      const stdout = await new Promise<string>((resolve, reject) => {
        execFile(
          'powershell.exe',
          [
            '-NoProfile',
            '-Command',
            "Get-CimInstance Win32_Process | Where-Object { $_.Name -eq 'node.exe' -and $_.CommandLine -like '*host-entry*' } | ForEach-Object { \"$($_.ProcessId)`t$($_.CommandLine)\" }",
          ],
          { timeout: 10_000, windowsHide: true },
          (err, out) => (err ? reject(err) : resolve(out)),
        );
      });
      const pids: number[] = [];
      for (const line of stdout.split(/\r?\n/)) {
        const tab = line.indexOf('\t');
        if (tab <= 0) continue;
        const pid = Number(line.slice(0, tab).trim());
        if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) continue;
        if (matchesHostCommand(line.slice(tab + 1), dataDir)) pids.push(pid);
      }
      return pids;
    }
    const pids: number[] = [];
    for (const name of readdirSync('/proc')) {
      if (!/^\d+$/.test(name)) continue;
      const pid = Number(name);
      if (pid === process.pid) continue;
      try {
        const cmd = readFileSync(`/proc/${pid}/cmdline`, 'utf8');
        if (matchesHostCommand(cmd, dataDir)) pids.push(pid);
      } catch {
        /* 进程没了 */
      }
    }
    return pids;
  } catch (err) {
    log(`runtime host scan failed: ${err instanceof Error ? err.message : String(err)}`);
    return [];
  }
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** 先走 pipe 请 Host 优雅退出（不硬杀活实例）；连不上/没响应/等不到退出才按命令行兜底清。 */
export async function killStaleHostProcess(dataDir: string, log: (msg: string) => void): Promise<void> {
  const pids = await scanHostPids(dataDir, log);
  if (pids.length === 0) return;
  let graceful = false;
  try {
    const client = new RuntimeHostClient(
      runtimePipePath(dataRoots(dataDir).data),
      readLocalToken(dataDir),
    );
    try {
      await client.connect(1_000);
      await client.request('shutdown.graceful', undefined, undefined, 2_000);
      graceful = true;
    } catch {
      /* 连不上或没应答：走兜底清 */
    } finally {
      client.disconnect();
    }
  } catch {
    /* auth 缺失：直接走兜底清 */
  }
  // graceful 应答早于 killAll 完成：给实例收尾留窗口，等不到退场再硬清。
  const gracePolls = graceful ? 15 : 2;
  for (let i = 0; i < gracePolls; i++) {
    if (!pids.some(pidAlive)) return;
    await delay(200);
  }
  const alive = pids.filter(pidAlive);
  if (alive.length === 0) return;
  log(`killing unresponsive runtime host (pid ${alive.join(', ')})`);
  for (const pid of alive) {
    try {
      process.kill(pid);
    } catch {
      /* 已退：无所谓 */
    }
  }
  for (let i = 0; i < 10; i++) {
    await delay(200);
    if (!alive.some(pidAlive)) return;
  }
}
