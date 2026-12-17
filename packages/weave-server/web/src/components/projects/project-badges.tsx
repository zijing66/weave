import { useQuery } from '@tanstack/react-query';
import { api, type HarnessCheck } from '@/lib/api';
import { useT } from '@/i18n/I18nProvider';
import type { MessageKey } from '@/i18n/dict';
import { Tooltip } from '@/components/ui/tooltip';
import { cn } from '@/lib/utils';
import { HarnessIcon } from '@/components/tasks/HarnessIcon';
import { useMetrics } from '@/hooks/use-metrics';
import { Cpu, HardDrive, Loader2, MemoryStick, Share2, TriangleAlert } from 'lucide-react';
import type { HarnessSessionCounts } from '@/components/tasks/session-status';

/**
 * 项目行会话徽标：按 harness 分桶合并**一枚**——图标（有运行中带动效，否则
 * 静态形）+ 「运行中/已打开总数」（分母含运行中）。计数与状态由全局状态总线
 * 统一推导。
 */
function SessionBadges({ counts }: { counts: HarnessSessionCounts[] }) {
  const t = useT();
  return (
    <>
      {counts.map((c) => {
        const opened = c.running + c.open;
        return (
          <Tooltip
            key={c.harness ?? 'unknown'}
            label={
              c.running > 0
                ? t('project.sessionsRunning', { n: c.running, total: opened })
                : t('project.sessionsOpen', { n: opened })
            }
          >
            <span className="flex shrink-0 items-center gap-0.5">
              <HarnessIcon harness={c.harness} running={c.running > 0} />
              <span
                className={cn(
                  'text-10 font-medium',
                  c.running > 0 ? 'text-orange-300' : 'text-neutral-400',
                )}
              >
                {c.running}/{opened}
              </span>
            </span>
          </Tooltip>
        );
      })}
    </>
  );
}

/** check id → web 词典 key（core 只回结构，文案由词典渲染）。 */
const HEALTH_KEYS: Record<string, MessageKey> = {
  'instruction-link-not-materialised': 'health.check.instructionLinkNotMaterialised',
  'instruction-files-duplicated': 'health.check.instructionFilesDuplicated',
  'instruction-link-dangling': 'health.check.instructionLinkDangling',
  'statusline-path-unresolved': 'health.check.statuslinePathUnresolved',
  'statusline-path-foreign': 'health.check.statuslinePathForeign',
  'statusline-script-missing': 'health.check.statuslineScriptMissing',
};

/**
 * 健康徽标（批 8）：全 ok → 绿点；有 fail → 警示图标 + tooltip 列出失败项。
 * 请求失败（daemon 未运行 / 端点 500）→ 静默不显示，不打扰。
 *
 * 走 TanStack 缓存：行重挂载原先每行重拉一次（实测 966 次），而这道检查探的是
 * 「文件在不在」——60s 内的变化不值得为它挂帧，一分钟一次绰绰有余。
 */
function HealthBadge({ projectId }: { projectId: number }) {
  const t = useT();
  const { data } = useQuery({
    queryKey: ['harnessChecks', projectId],
    queryFn: () => api.getHarnessChecks(projectId),
    staleTime: 60_000,
  });
  const fails: HarnessCheck[] | null = data ? data.checks.filter((c) => !c.ok) : null;

  if (fails === null) return null;

  if (fails.length === 0) {
    return (
      <Tooltip label={t('health.okTip')}>
        <span className="h-2 w-2 shrink-0 rounded-full bg-emerald-500" />
      </Tooltip>
    );
  }

  const tip = [
    t('health.badgeTip', { count: fails.length }),
    ...fails.flatMap((c) => {
      const key = HEALTH_KEYS[c.id];
      return key ? [t(key, c.params)] : [];
    }),
  ].join('\n');

  return (
    <Tooltip label={tip}>
      <span className="shrink-0">
        <TriangleAlert className="h-3.5 w-3.5 text-amber-400" />
      </span>
    </Tooltip>
  );
}

/** 项目卡右上角状态徽标簇：分享 / 会话 / 健康 / 出征 / 归档在途。 */
export function ProjectBadges({
  projectId,
  stats,
  shareStats,
  expeditionBadge,
  archiving,
}: {
  projectId: number;
  stats: HarnessSessionCounts[];
  shareStats?: { shares: number; viewers: number };
  expeditionBadge: number;
  archiving: boolean;
}) {
  const t = useT();
  return (
    <>
      {shareStats && (shareStats.viewers > 0 || shareStats.shares > 0) && (
        <Tooltip
          label={
            shareStats.viewers > 0
              ? t('share.viewing', { n: shareStats.viewers })
              : t('share.sharedBadge', { n: shareStats.shares })
          }
        >
          <span
            className={cn(
              'inline-flex items-center gap-0.5 rounded-full px-1.5 text-10 leading-4',
              shareStats.viewers > 0
                ? 'bg-sky-900/40 text-sky-300'
                : 'bg-edge/[0.06] text-neutral-400',
            )}
          >
            <Share2 className="h-3 w-3" />
            {shareStats.viewers > 0 ? shareStats.viewers : shareStats.shares}
          </span>
        </Tooltip>
      )}
      <SessionBadges counts={stats} />
      <HealthBadge projectId={projectId} />
      {expeditionBadge > 0 && (
        <Tooltip label={t('project.expeditionsTip', { n: String(expeditionBadge) })}>
          <span className="rounded-full bg-orange-900/40 px-1.5 text-10 leading-4 text-orange-300">
            ⚔ {expeditionBadge}
          </span>
        </Tooltip>
      )}
      {archiving && (
        <Tooltip label={t('project.archive')}>
          <span className="inline-flex shrink-0 items-center">
            <Loader2 className="h-3.5 w-3.5 animate-spin text-neutral-300" />
          </span>
        </Tooltip>
      )}
    </>
  );
}

/** 项目卡资源徽标：本项目 Agent 进程的 CPU / 内存 / 磁盘 IO 合计（同一份 metrics
 *  帧切出，60s 粒度；没有活实例不摆空壳）。 */
export function ProjectResourceBadge({ projectId }: { projectId: number }) {
  const metrics = useMetrics();
  const agents = metrics?.agents.filter((a) => a.projectId === projectId) ?? [];
  if (agents.length === 0) return null;
  const cpu = agents.some((a) => a.cpuPercent !== undefined)
    ? Math.round(agents.reduce((s, a) => s + (a.cpuPercent ?? 0), 0) * 10) / 10
    : null;
  const anyMem = agents.some((a) => a.memRssBytes !== undefined);
  const mem = anyMem ? agents.reduce((s, a) => s + (a.memRssBytes ?? 0), 0) : null;
  const anyIo = agents.some((a) => a.diskBytesPerSec !== undefined);
  const io = anyIo ? Math.round(agents.reduce((s, a) => s + (a.diskBytesPerSec ?? 0), 0)) : null;
  return (
    <div className="flex min-w-0 justify-end px-2 pb-1">
      <span className="flex max-w-full items-center gap-2 truncate rounded-full bg-edge/[0.06] px-2 text-10 leading-5 tabular-nums">
        <span className="inline-flex min-w-0 items-center gap-1 text-neutral-500">
          <Cpu className="h-3 w-3 shrink-0" aria-hidden="true" />
          <span className="truncate">{cpu === null ? '—' : `${cpu}%`}</span>
        </span>
        <span className="inline-flex min-w-0 items-center gap-1 text-emerald-400">
          <MemoryStick className="h-3 w-3 shrink-0" aria-hidden="true" />
          <span className="truncate">{mem === null ? '—' : fmtMem(mem)}</span>
        </span>
        <span className="inline-flex min-w-0 items-center gap-1 text-violet-300">
          <HardDrive className="h-3 w-3 shrink-0" aria-hidden="true" />
          <span className="truncate">{io === null ? '—' : fmtIo(io)}</span>
        </span>
      </span>
    </div>
  );
}

function fmtMem(bytes: number): string {
  if (bytes < 1024) return `${Math.max(1, Math.round(bytes))} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(0)} MB`;
  return `${(bytes / 1024 / 1024 / 1024).toFixed(1)} GB`;
}

function fmtIo(bytesPerSec: number): string {
  if (bytesPerSec < 1024) return `${bytesPerSec} B/s`;
  if (bytesPerSec < 1024 * 1024) return `${(bytesPerSec / 1024).toFixed(1)} KB/s`;
  return `${(bytesPerSec / 1024 / 1024).toFixed(1)} MB/s`;
}
