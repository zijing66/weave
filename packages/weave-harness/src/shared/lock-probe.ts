import path from 'node:path';

/**
 * Windows 独占锁探针（跨 harness 共享平台机制；codex thread-writer-locks /
 * agy presence 锁同款判定）：活进程全程独占持有锁文件（PowerShell 以
 * `Open/ReadWrite/None` 打开，撞 IOException = HELD），退出进程的锁残留但可
 * 独占打开 = FREE。消费方拿 HELD 集合配宽限窗合成三态——失败语义由消费方
 * 定（现状约定：探针失败回空集 = 只损失 true 当未知，绝不产生错误的「死」）。
 */

/**
 * 单枪锁数上限：锁目录会积残留（宿主不清，每会话/每回合一把），锁名拼一条
 * PowerShell 命令超 win32 32K argv 上限 → spawn ENAMETOOLONG 恒败回空集 →
 * 判活恒未知、会话卡「就绪」（2026-12-08 实测 agy 148 把锁踩中）。分枪扫。
 */
const PROBE_BATCH_LOCKS = 40;

/** 批量锁探针的注入口（测试注入假实现）；缺省 win32 PowerShell 分枪扫。 */
export type LockProbe = (lockNames: readonly string[]) => Promise<Set<string>>;

export async function probeHeldLocksWin32(lockNames: readonly string[], dir: string): Promise<Set<string>> {
  const out = new Set<string>();
  for (let i = 0; i < lockNames.length; i += PROBE_BATCH_LOCKS) {
    for (const name of await probeBatchHeldLocks(lockNames.slice(i, i + PROBE_BATCH_LOCKS), dir)) {
      out.add(name);
    }
  }
  return out;
}

async function probeBatchHeldLocks(lockNames: readonly string[], dir: string): Promise<Set<string>> {
  const { spawn } = await import('node:child_process');
  // 单引号 here-string 传路径（PS 单引号内无插值；路径不含单引号——Windows 文件名禁之）
  const psQuote = (p: string) => p.replace(/'/g, "''");
  const script = [
    '$results = @()',
    ...lockNames.map((name) => {
      const full = path.win32.join(dir, name);
      return (
        `try { [void][IO.File]::Open('${psQuote(full)}','Open','ReadWrite','None') } ` +
        `catch [IO.IOException] { $results += '${psQuote(name)}' }`
      );
    }),
    '$results -join "`n"',
  ].join('; ');
  return new Promise((resolve) => {
    let out = '';
    const child = spawn(
      'powershell',
      ['-NoProfile', '-NonInteractive', '-Command', script],
      { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] },
    );
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      resolve(new Set());
    }, 5000);
    child.stdout?.on('data', (d: Buffer) => (out += d.toString()));
    child.on('error', () => {
      clearTimeout(timer);
      resolve(new Set());
    });
    child.on('close', () => {
      clearTimeout(timer);
      resolve(
        new Set(
          out
            .split(/\r?\n/)
            .map((l) => l.trim())
            .filter(Boolean),
        ),
      );
    });
  });
}

/** 非 win32 的锁探针：flock 语义不同，v1 不实现（空集 = 全不判）。 */
export async function probeHeldLocksUnsupported(): Promise<Set<string>> {
  return new Set();
}
