import { execFile } from 'node:child_process';
import { readFile, readdir } from 'node:fs/promises';

/** 单 pid 采集结果（差分前的原始读数）。 */
export interface PidReading {
  cpuSeconds: number;
  memRssBytes: number;
  /** 进程磁盘 IO 累计（读+写字节）；采不到 = undefined。 */
  diskBytes?: number;
}

export interface ProcessTreeReading extends PidReading {
  pid: number;
  parentPid: number;
  /** 同一 PID 生命周期身份；防 PID 复用或归属进程变化时拿旧累计 CPU 做差。 */
  processKey: string;
  wrapper?: boolean;
}

/** 全进程树读数（Windows = 一枪 PowerShell CIM；Linux = /proc 零开销）。 */
export async function readProcessTree(opts: {
  platform: NodeJS.Platform;
  powershell: string;
  processTree?: () => Promise<Map<number, ProcessTreeReading>>;
}): Promise<Map<number, ProcessTreeReading>> {
  if (opts.processTree) return opts.processTree();
  const out = new Map<number, ProcessTreeReading>();
  if (opts.platform === 'win32') {
    const text = await new Promise<string>((resolve, reject) => {
      execFile(
        opts.powershell,
        [
          '-NoProfile', '-Command',
          'Get-CimInstance Win32_Process | ForEach-Object { "$($_.ProcessId) $($_.ParentProcessId) $($_.UserModeTime + $_.KernelModeTime) $($_.WorkingSetSize) $($_.CreationDate.ToFileTime()) $($_.ReadTransferCount + $_.WriteTransferCount) $([int]($_.Name -ieq \'cmd.exe\' -and $_.CommandLine -match \'(?i)\\s/c\\s\'))" }',
        ],
        { timeout: 15_000, windowsHide: true },
        (err, stdout) => (err ? reject(err) : resolve(String(stdout))),
      );
    });
    for (const line of text.split(/\r?\n/)) {
      const [pid, ppid, cpu100ns, rss, created, ioBytes, wrapper] = line.trim().split(/\s+/);
      const n = Number(pid);
      if (Number.isInteger(n) && n > 0) {
        out.set(n, {
          pid: n,
          parentPid: Number(ppid) || 0,
          processKey: created ?? String(n),
          wrapper: wrapper === '1',
          // Win32_Process 的 *ModeTime 单位是 100ns
          cpuSeconds: (Number(cpu100ns) || 0) / 1e7,
          memRssBytes: Number(rss) || 0,
          ...(ioBytes !== undefined ? { diskBytes: Number(ioBytes) || 0 } : {}),
        });
      }
    }
    return out;
  }
  for (const pid of await readdir('/proc')) {
    if (!/^\d+$/.test(pid)) continue;
    try {
      const stat = await readFile(`/proc/${pid}/stat`, 'utf8');
      const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
      // 字段从 state 起：ppid=第 2、utime=第 11、stime=第 12（clk_tck 恒 100，Linux ABI）
      const io = await readFile(`/proc/${pid}/io`, 'utf8').catch(() => '');
      out.set(Number(pid), {
        pid: Number(pid),
        parentPid: Number(fields[1] ?? 0) || 0,
        processKey: `${pid}:${fields[18] ?? ''}`,
        cpuSeconds: (Number(fields[10] ?? 0) + Number(fields[11] ?? 0)) / 100,
        memRssBytes: Number(/VmRSS:\s+(\d+)/.exec(await readFile(`/proc/${pid}/status`, 'utf8'))?.[1] ?? 0) * 1024,
        ...(io ? { diskBytes: Number(/read_bytes:\s+(\d+)/.exec(io)?.[1] ?? 0) + Number(/write_bytes:\s+(\d+)/.exec(io)?.[1] ?? 0) } : {}),
      });
    } catch {
      /* 进程没了：缺席 */
    }
  }
  return out;
}

export function resolveAgentReading(rootPid: number, tree: Map<number, ProcessTreeReading>): ProcessTreeReading | undefined {
  let current = tree.get(rootPid);
  const seen = new Set<number>();
  while (current?.wrapper) {
    if (seen.has(current.pid)) return undefined;
    seen.add(current.pid);
    const parent = current.pid;
    const children = [...tree.values()].filter((p) => p.parentPid === parent);
    if (children.length !== 1) return undefined;
    current = children[0];
  }
  return current;
}
