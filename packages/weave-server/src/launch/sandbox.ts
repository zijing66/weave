/**
 * sandbox 能力探测（server 单点，2026-12-10 计划 §9）：平台 × koffi 可载性 ×
 * systemd user 实例 + 机器规格（总内存/逻辑核——agent 与 UI 据此评估 strict
 * 数值：cpuRate 是占全机总容量的万分比，内存是绝对字节）。前端只渲染这里答
 * 的档位，不自判平台。
 */
export async function sandboxCapabilities(): Promise<{
  platform: string;
  light: boolean;
  strict: boolean;
  reasons: { light?: string; strict?: string };
  totalMemoryBytes: number;
  logicalCores: number;
}> {
  const platform = process.platform;
  const machine = await machineSpecs();
  if (platform === 'win32') {
    try {
      const { koffiAvailable } = await import('../runtime/adapters/windows-job.js');
      if (koffiAvailable()) return { platform, light: true, strict: true, reasons: {}, ...machine };
      return {
        platform,
        light: false,
        strict: false,
        reasons: { light: 'koffi unavailable', strict: 'koffi unavailable' },
        ...machine,
      };
    } catch {
      return {
        platform,
        light: false,
        strict: false,
        reasons: { light: 'koffi unavailable', strict: 'koffi unavailable' },
        ...machine,
      };
    }
  }
  if (platform === 'linux') {
    const ok = await systemdUserAvailable();
    return ok
      ? { platform, light: true, strict: true, reasons: {}, ...machine }
      : {
          platform,
          light: false,
          strict: false,
          reasons: { light: 'systemd user session unavailable', strict: 'systemd user session unavailable' },
          ...machine,
        };
  }
  return {
    platform,
    light: false,
    strict: false,
    reasons: {
      light: `sandbox is not supported on ${platform} yet`,
      strict: `sandbox is not supported on ${platform} yet`,
    },
    ...machine,
  };
}

/** 机器规格（评估 strict 数值的基准；拿不到回 0——调用方按「未知」渲染）。 */
async function machineSpecs(): Promise<{ totalMemoryBytes: number; logicalCores: number }> {
  try {
    const si = (await import('systeminformation')).default;
    const [mem, cpu] = await Promise.all([si.mem(), si.cpu()]);
    return { totalMemoryBytes: mem.total, logicalCores: cpu.cores };
  } catch {
    return { totalMemoryBytes: 0, logicalCores: 0 };
  }
}

/** systemd user 实例探测：`systemd-run --user --scope true` 一次跑通即在。 */
async function systemdUserAvailable(): Promise<boolean> {
  try {
    const { execFile } = await import('node:child_process');
    await new Promise<void>((resolve, reject) => {
      execFile('systemd-run', ['--user', '--scope', 'true'], { timeout: 5_000 }, (err) =>
        err ? reject(err) : resolve(),
      );
    });
    return true;
  } catch {
    return false;
  }
}
