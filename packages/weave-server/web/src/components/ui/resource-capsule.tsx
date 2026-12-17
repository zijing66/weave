import { Cpu, HardDrive, MemoryStick } from 'lucide-react';
import { cn } from '@/lib/utils';

/**
 * 资源监控胶囊（项目卡 / 会话卡共用）：CPU / 内存 / 磁盘 IO 速率。
 * active = false（未启动 / 无进程指标）：图标全灰、数值占位「—」。
 */
export function ResourceCapsule({
  cpu,
  mem,
  io,
  active,
  className,
}: {
  cpu: string | null;
  mem: string | null;
  io: string | null;
  active: boolean;
  className?: string;
}) {
  const text = (v: string | null): string => (active && v !== null ? v : '—');
  return (
    <span
      className={cn(
        'inline-flex max-w-full min-w-0 items-center gap-2 rounded-full border border-edge/[0.06] bg-edge/[0.04] px-2 py-1 text-10 leading-none tabular-nums',
        className,
      )}
    >
      <span className="inline-flex min-w-0 items-center gap-1 text-neutral-500">
        <Cpu className="h-3 w-3 shrink-0" aria-hidden="true" />
        <span className="truncate">{text(cpu)}</span>
      </span>
      <span
        className={cn(
          'inline-flex min-w-0 items-center gap-1',
          active ? 'text-emerald-400' : 'text-neutral-500',
        )}
      >
        <MemoryStick className="h-3 w-3 shrink-0" aria-hidden="true" />
        <span className="truncate">{text(mem)}</span>
      </span>
      <span
        className={cn(
          'inline-flex min-w-0 items-center gap-1',
          active ? 'text-violet-300' : 'text-neutral-500',
        )}
      >
        <HardDrive className="h-3 w-3 shrink-0" aria-hidden="true" />
        <span className="truncate">{text(io)}</span>
      </span>
    </span>
  );
}

export function fmtMem(bytes: number): string {
  if (bytes < 1024) return `${Math.max(1, Math.round(bytes))} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(0)} MB`;
  return `${(bytes / 1024 / 1024 / 1024).toFixed(1)} GB`;
}

export function fmtIo(bytesPerSec: number): string {
  if (bytesPerSec < 1024) return `${bytesPerSec} B/s`;
  if (bytesPerSec < 1024 * 1024) return `${(bytesPerSec / 1024).toFixed(1)} KB/s`;
  return `${(bytesPerSec / 1024 / 1024).toFixed(1)} MB/s`;
}
