import { execFile } from 'node:child_process';
import os from 'node:os';
import { readFile } from 'node:fs/promises';
import si from 'systeminformation';

/** 全局系统即时读数（整机口径，与 daemon/Host 进程口径分开）。 */
export interface SystemSample {
  /** 整机 CPU 占用 %（跨核合计，>100 = 多核）。 */
  cpuPercent: number;
  /** 物理内存 总/已用 字节。 */
  memTotalBytes: number;
  memUsedBytes: number;
  /** 各逻辑盘分区 总/已用 字节。 */
  disks: Array<{ mount: string; totalBytes: number; usedBytes: number }>;
  /** 机器整体磁盘繁忙度 %（性能占用，非空间）；采不到缺席。 */
  diskActivePercent?: number;
  /** 机器整体磁盘吞吐（读+写字节/秒）；采不到缺席。 */
  diskBytesPerSec?: number;
}

export interface SystemHistoryPoint {
  at: string;
  cpuPercent: number;
  memUsedBytes: number;
  memTotalBytes: number;
  /** 全部分区已用合计（时序只看总量，明细取即时值 disks）。 */
  diskUsedBytes: number;
  diskTotalBytes: number;
  /** 磁盘吞吐（读+写字节/秒）；旧种子点/采不到缺席。 */
  diskBytesPerSec?: number;
}

/** 平台读数中间形：CPU 差分原料 + 内存 + 盘（systeminformation 全平台统一产出）。 */
export interface SystemReading {
  cpuPercent: number;
  cpuIdle: number;
  cpuTotal: number;
  memTotalBytes: number;
  memUsedBytes: number;
  disks: Array<{ mount: string; totalBytes: number; usedBytes: number }>;
  /** 机器整体磁盘繁忙度 %（两次采样间 IO 活跃时间占比）；采不到 = undefined。 */
  diskActivePercent?: number;
  /** 机器整体磁盘吞吐（读+写字节/秒）；采不到 = undefined。 */
  diskBytesPerSec?: number;
}

export function round1(n: number): number {
  return Math.round(n * 10) / 10;
}

/**
 * 系统读数：CPU 用 Node 内建 os.cpus() 的累计 ticks（跨平台、真单调——实测
 * si.currentLoad 的 raw 值每调用自测短窗后归零，跨拍差分会出负值）；内存/磁盘
 * 仍用 systeminformation（mem() / fsSize()）。
 */
export async function readSystemSi(): Promise<SystemReading> {
  const [mem, disksSi, diskStats] = await Promise.all([
    si.mem(),
    si.fsSize(),
    readDiskStats(),
  ]);
  let idle = 0;
  let total = 0;
  for (const c of os.cpus()) {
    idle += c.times.idle;
    total += c.times.user + c.times.nice + c.times.sys + c.times.idle + c.times.irq;
  }
  return {
    cpuPercent: 0,
    cpuIdle: idle,
    cpuTotal: total,
    memTotalBytes: mem.total,
    memUsedBytes: mem.used,
    disks: disksSi
      .filter((d) => d.size > 0)
      .map((d) => ({ mount: d.mount, totalBytes: d.size, usedBytes: d.used })),
    diskActivePercent: diskStats.activePercent,
    diskBytesPerSec: diskStats.bytesPerSec,
  };
}

/** 磁盘性能读数：繁忙度 % + 吞吐（读+写字节/秒）。Windows = PerfCounter 一次三计数
 *  （单次采样即区间平均，与手按资源监视器同口径）；POSIX = /proc/diskstats 的
 *  io_ticks 与扇区差分（扇区恒 512B 计）。采不到 = undefined。 */
async function readDiskStats(): Promise<{ activePercent?: number; bytesPerSec?: number }> {
  try {
    if (process.platform === 'win32') {
      const out = await new Promise<string>((resolve, reject) => {
        execFile(
          'powershell.exe',
          ['-NoProfile', '-Command',
            "(Get-Counter '\\PhysicalDisk(_Total)\\% Disk Time','\\PhysicalDisk(_Total)\\Disk Read Bytes/sec','\\PhysicalDisk(_Total)\\Disk Write Bytes/sec').CounterSamples | ForEach-Object { \"$($_.Path)|$($_.CookedValue)\" }"],
          { timeout: 5_000 },
          (err, stdout) => (err ? reject(err) : resolve(String(stdout))),
        );
      });
      let activePercent: number | undefined;
      let bytesPerSec: number | undefined;
      for (const line of out.trim().split(/\r?\n/)) {
        const [p, v] = line.split('|');
        const n = Number(v);
        if (!Number.isFinite(n)) continue;
        if (p?.includes('% disk time')) activePercent = clampPct(n);
        else if (p?.includes('bytes/sec')) bytesPerSec = (bytesPerSec ?? 0) + Math.max(0, n);
      }
      return { activePercent, bytesPerSec };
    }
    const raw = await readFile('/proc/diskstats', 'utf8');
    let ioTicks = 0;
    let sectors = 0;
    for (const line of raw.split('\n')) {
      const f = line.trim().split(/\s+/);
      // 字段 5/9 = 读/写扇区累计，字段 12 = io_ticks_ms；只取主盘（分区会重复计入）
      if (f.length >= 13 && isWholeDisk(f[2] ?? '')) {
        sectors += Number(f[5] ?? 0) + Number(f[9] ?? 0);
        ioTicks += Number(f[12] ?? 0);
      }
    }
    const now = Date.now();
    const prev = prevDiskStats;
    prevDiskStats = { ioTicks, sectors, at: now };
    if (!prev || now <= prev.at || ioTicks < prev.ioTicks || sectors < prev.sectors) return {};
    const elapsed = now - prev.at;
    return {
      activePercent: clampPct(((ioTicks - prev.ioTicks) / elapsed) * 100),
      bytesPerSec: Math.round(((sectors - prev.sectors) * 512 * 1000) / elapsed),
    };
  } catch {
    return {};
  }
}

/** 主盘设备名（排除分区：sda1 / nvme0n1p1 / mmcblk0p1 等）。 */
function isWholeDisk(name: string): boolean {
  return /^(sd[a-z]+|vd[a-z]+|hd[a-z]+|xvd[a-z]+|mmcblk\d+|nvme\d+n\d+|md\d+|dm-\d+)$/.test(name);
}

function clampPct(n: number): number {
  return round1(Math.min(100, Math.max(0, n)));
}
let prevDiskStats: { ioTicks: number; sectors: number; at: number } | null = null;
