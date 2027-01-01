import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { GitBranch, RefreshCw, Share2, Trash2 } from 'lucide-react';
import type { SessionGitSummary, SessionRow } from '@/lib/api';
import { cssRect } from '@/lib/font-scale';
import { api } from '@/lib/api';
import { cn } from '@/lib/utils';
import { useToast } from '@/components/Toast';
import { ConfirmDialog } from '@/components/ConfirmDialog';
import { AnchorPopover } from '@/components/ui/anchor-popover';
import { Badge } from '@/components/ui/badge';
import { Tooltip } from '@/components/ui/tooltip';
import { errorText } from '@/lib/action-feedback';
import { useT } from '@/i18n/I18nProvider';
import { useAgentMetrics } from '@/hooks/use-metrics';
import { ResourceCapsule, fmtIo, fmtMem } from '@/components/ui/resource-capsule';

const WORKTREE_BADGE_STYLE: Record<NonNullable<SessionRow['worktree']>['status'], string> = {
  active: 'bg-sky-900/40 text-sky-300',
  merged: 'bg-emerald-900/40 text-emerald-300',
  conflict: 'bg-amber-900/40 text-amber-300',
  error: 'bg-red-900/40 text-red-300',
};

type GitCountKind = 'modified' | 'added' | 'deleted' | 'renamed' | 'untracked' | 'conflicted';

const GIT_COUNT_ORDER: readonly GitCountKind[] = [
  'modified',
  'added',
  'deleted',
  'renamed',
  'untracked',
  'conflicted',
];

const GIT_STATUS_STYLE: Record<GitCountKind, string> = {
  modified: 'bg-amber-900/40 text-amber-300',
  added: 'bg-emerald-900/40 text-emerald-300',
  deleted: 'bg-rose-900/40 text-rose-300',
  renamed: 'bg-sky-900/40 text-sky-300',
  untracked: 'bg-neutral-800/80 text-neutral-300',
  conflicted: 'bg-red-900/40 text-red-300',
};

export function WorktreeBadge({ worktree }: { worktree: NonNullable<SessionRow['worktree']> }) {
  const t = useT();
  const label = t(`tasks.worktreeStatus.${worktree.status}` as Parameters<typeof t>[0]);
  const tip =
    worktree.status === 'conflict' || worktree.status === 'error'
      ? worktree.message ?? worktree.branch
      : worktree.branch;
  return (
    <Tooltip label={tip}>
      <Badge className={cn('shrink-0 gap-1', WORKTREE_BADGE_STYLE[worktree.status])}>
        <GitBranch className="h-3 w-3" />
        {label}
      </Badge>
    </Tooltip>
  );
}

function SessionGitStatusPopover({
  sessionId,
  git,
  anchor,
  onClose,
}: {
  sessionId: string;
  git: SessionGitSummary;
  anchor: HTMLElement;
  onClose: () => void;
}) {
  const t = useT();
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [latest, setLatest] = useState<SessionGitSummary>(git);
  const latestPending = latest.pending === true;
  const gitPending = git.pending === true;
  const view =
    latestPending !== gitPending
      ? latestPending
        ? git
        : latest
      : Date.parse(latest.checkedAt) >= Date.parse(git.checkedAt)
        ? latest
        : git;
  const pending = view.pending === true;
  const branchLabel = view.detached ? t('tasks.gitDetached') : gitBranchLabel(t, view.branch);
  const counts = GIT_COUNT_ORDER.map((kind) => [kind, view.counts[kind]] as const).filter(([, n]) => n > 0);
  const refresh = (): void => {
    if (refreshing) return;
    setRefreshing(true);
    setError(null);
    void api
      .refreshSessionGitStatus(sessionId)
      .then((status) => setLatest(status))
      .catch((e) => setError(errorText(e)))
      .finally(() => setRefreshing(false));
  };
  return (
    <AnchorPopover anchor={anchor} onClose={onClose} className="w-72 max-w-[calc(100vw-16px)] p-2">
      <div className="space-y-2 text-xs text-neutral-200" onClick={(e) => e.stopPropagation()}>
        <div className="flex items-center gap-1.5">
          <GitBranch className="h-3.5 w-3.5 shrink-0 text-neutral-400" />
          <span className="min-w-0 truncate font-medium">{branchLabel}</span>
          <button
            type="button"
            aria-label={t('tasks.gitRefresh')}
            disabled={refreshing}
            onClick={refresh}
            className="ml-auto inline-flex shrink-0 items-center gap-1 rounded px-1.5 py-0.5 text-10 text-neutral-300 hover:bg-neutral-800 disabled:opacity-50"
          >
            <RefreshCw className={cn('h-3 w-3', refreshing && 'animate-spin')} />
            {t('tasks.gitRefresh')}
          </button>
        </div>
        {error && <p className="text-11 text-rose-300">{`${t('tasks.gitLoadFailed')}: ${error}`}</p>}
        {pending && <p className="text-11 text-neutral-500">{t('hooks.loading')}</p>}
        {!pending && view.clean && <p className="text-11 text-neutral-500">{t('tasks.gitClean')}</p>}
        {!pending && !view.clean && (
          <div className="flex flex-wrap gap-1">
            {counts.map(([kind, n]) => (
              <Badge key={kind} className={cn('px-1 py-0 text-9', GIT_STATUS_STYLE[kind])}>
                {t(`tasks.gitStatus.${kind}` as Parameters<typeof t>[0])} {n}
              </Badge>
            ))}
          </div>
        )}
      </div>
    </AnchorPopover>
  );
}

function gitBranchLabel(t: ReturnType<typeof useT>, branch: string | null): string {
  return branch ?? t('tasks.gitBranchUnknown');
}

export function SessionGitBadge({
  sessionId,
  git,
}: {
  sessionId: string;
  git?: SessionGitSummary | null;
}) {
  const t = useT();
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  if (!git) return null;
  const pending = git.pending === true;
  const label = git.detached ? t('tasks.gitDetached') : gitBranchLabel(t, git.branch);
  return (
    <>
      <Tooltip label={t('tasks.gitBadgeTip')}>
        <button
          type="button"
          aria-label={label}
          onClick={(e) => {
            e.stopPropagation();
            setAnchor(anchor ? null : e.currentTarget);
          }}
          className="min-w-0 shrink-0"
        >
          <Badge
            className={cn(
              'max-w-48 gap-1',
              pending || git.clean
                ? 'bg-neutral-800/80 text-neutral-400'
                : 'bg-amber-900/40 text-amber-300',
            )}
          >
            <GitBranch className="h-3 w-3 shrink-0" />
            <span className="min-w-0 truncate">{label}</span>
            {!pending && !git.clean && <span className="shrink-0">{git.counts.total}</span>}
          </Badge>
        </button>
      </Tooltip>
      {anchor && (
        <SessionGitStatusPopover
          sessionId={sessionId}
          git={git}
          anchor={anchor}
          onClose={() => setAnchor(null)}
        />
      )}
    </>
  );
}

/** 分享徽标小菜单：管理分享（开 ShareDialog）/ 取消全部（二次确认后清该会话
 *  所有分享）。**portal + fixed 贴锚**（锚 = 触发按钮矩形，右缘对齐、下侧偏移）
 *  ——徽标在 overflow/滚动容器里，文档流 absolute 会被裁、坐标不随根 zoom 校正
 *  （与 Tooltip 同一套两步定位：渲染后量实际尺寸，越界夹回视口）。点外面收起。 */
export function ShareBadgeMenu({
  sessionId,
  shareCount,
  onManage,
  onCleared,
}: {
  sessionId: string;
  shareCount: number;
  onManage: () => void;
  onCleared: () => void;
}) {
  const t = useT();
  const { show } = useToast();
  const ref = useRef<HTMLDivElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  // 锚 = 触发它的按钮（菜单挂进按钮相邻位置，向前找兄弟拿不到就退回父行）
  const anchorRect = (): DOMRect | null => {
    const el = ref.current?.parentElement?.querySelector<HTMLElement>('[data-share-badge-anchor]');
    return el?.getBoundingClientRect() ?? null;
  };
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null);
  useLayoutEffect(() => {
    const rect = anchorRect();
    if (!rect) return;
    // 全程 CSS 域（量纲纪律见 lib/font-scale.ts）。
    const r = cssRect(rect);
    const w = 160;
    const h = 76; // 两行菜单的毛估；越界夹回已按视口算
    const left = Math.min(Math.max(r.right - w, 8), window.innerWidth - w - 8);
    const top = r.bottom + 6 + h <= window.innerHeight - 8 ? r.bottom + 6 : r.top - 6 - h;
    setPos({ left, top });
  }, []);
  // 点外面收起（弹确认框期间不收——ConfirmDialog 在 portal，会误判在外面）。
  // contains 必须连 **portal 菜单本体**一起判：它挂在 document.body，不在 ref
  // 的子树里——只查 ref 的话点菜单第一下就被当「点外面」收起，按钮永远点不到。
  useEffect(() => {
    if (confirming) return;
    const onDown = (e: MouseEvent): void => {
      const target = e.target as Node;
      const inMenu = menuRef.current?.contains(target) ?? false;
      const inAnchor = ref.current?.parentElement?.contains(target) ?? false;
      if (!inMenu && !inAnchor) onCleared();
    };
    window.addEventListener('mousedown', onDown);
    return () => window.removeEventListener('mousedown', onDown);
  }, [confirming, onCleared]);
  const revokeAll = async (): Promise<void> => {
    setBusy(true);
    try {
      const r = await api.revokeSessionShares(sessionId);
      show('success', t('share.clearedAll', { n: r.removed }));
      onCleared();
    } catch (e) {
      show('error', errorText(e));
    }
    setBusy(false);
  };
  return (
    <>
      <div ref={ref} />
      {createPortal(
          <div
            ref={menuRef}
            style={{ position: 'fixed', left: pos?.left ?? -9999, top: pos?.top ?? -9999, width: 160 }}
            className="z-30 overflow-hidden rounded-lg border border-edge/[0.1] bg-neutral-900 shadow-mac"
          >
            <button
              type="button"
              onClick={onManage}
              className="flex w-full items-center gap-1.5 px-2.5 py-1.5 text-left text-xs text-neutral-200 transition-colors hover:bg-edge/[0.06]"
            >
              <Share2 className="h-3 w-3 text-neutral-400" />
              {t('share.manage')}
            </button>
            <button
              type="button"
              disabled={busy || shareCount === 0}
              onClick={() => setConfirming(true)}
              className="flex w-full items-center gap-1.5 border-t border-edge/[0.06] px-2.5 py-1.5 text-left text-xs text-red-300 transition-colors hover:bg-red-500/10 disabled:cursor-not-allowed disabled:opacity-40"
            >
              <Trash2 className="h-3 w-3" />
              {t('share.revokeAll')}
            </button>
          </div>,
          document.body,
        )}
      {confirming && (
        <ConfirmDialog
          open
          title={t('share.revokeAllTitle')}
          message={t('share.revokeAllMessage', { n: shareCount })}
          confirmLabel={t('share.revokeAll')}
          onConfirm={() => void revokeAll()}
          onClose={() => setConfirming(false)}
        />
      )}
    </>
  );
}

/** 会话卡资源芯片：该会话 Agent 进程的 CPU / 内存 / 磁盘 IO 速率（同一份 metrics
 *  帧切出，60s 粒度；未启动/没采到也常驻，图标全灰、数值「—」占位）。 */
export function SessionResourceChip({ sessionId }: { sessionId: string }) {
  const agent = useAgentMetrics(sessionId);
  const active = !!agent && (agent.cpuPercent !== undefined || agent.memRssBytes !== undefined);
  const mem = agent?.memRssBytes ?? 0;
  return (
    <ResourceCapsule
      className="ml-auto"
      active={active}
      cpu={agent?.cpuPercent === undefined ? null : `${agent.cpuPercent}%`}
      mem={mem > 0 ? fmtMem(mem) : null}
      io={agent?.diskBytesPerSec === undefined ? null : fmtIo(agent.diskBytesPerSec)}
    />
  );
}
