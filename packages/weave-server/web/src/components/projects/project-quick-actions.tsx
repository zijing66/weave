import type { ReactNode } from 'react';
import type { ProjectRow, ProjectUpdateSummary } from '@/lib/api';
import type { ActionState } from '@/lib/action-feedback';
import type { MessageKey } from '@/i18n/dict';
import { useT } from '@/i18n/I18nProvider';
import { FeedbackIcon } from '@/components/FeedbackIcon';
import { cn } from '@/lib/utils';
import {
  FolderOpen,
  RefreshCw,
  Rocket,
  Settings,
  Terminal,
  Users,
  Wrench,
} from 'lucide-react';
import { QuickButton } from './quick-button';
import type { RoleBridgeRow } from './role-bridge';

/**
 * 「立即同步」按钮的 tooltip（ReactNode，三态）：
 * - 有更新 → 红字列分类计数（每类须手动点更新或全部同步）
 * - init 落后 → 琥珀警示行（去终端跑 weave init，同步不代写）
 * - 无更新 → k: v 说明（待同步 / init 版本）+ 覆盖范围一句
 */
function syncTooltipOf(
  t: (key: MessageKey, p?: Record<string, string | number | boolean>) => string,
  summary: ProjectUpdateSummary | undefined,
): ReactNode {
  const cats = summary?.cats;
  const hasUpdates = (summary?.available ?? 0) > 0;
  const initLag = summary?.initVersionBehind === true;
  const needsInit = summary?.needsInit === true;
  const missingFiles = summary?.missingFiles ?? [];
  const kv = (
    <>
      <div className="text-neutral-400">
        {t('project.syncKvUpdates', { n: summary?.available ?? 0 })}
      </div>
      <div className="text-neutral-400">
        {t('project.syncKvInit', {
          v: initLag ? (summary?.initVersion ?? '—') : (summary?.initVersion ?? '—'),
          suffix: initLag ? '' : '',
        })}
      </div>
    </>
  );
  return (
    <div className="space-y-1">
      {hasUpdates && cats ? (
        <div className="text-red-400">
          {(
            [
              ['skills', cats.skills],
              ['mcp', cats.mcp],
              ['files', cats.files],
              ['templates', cats.templates],
              ['init', cats.init],
            ] as const
          )
            .filter(([, n]) => n > 0)
            .map(([k, n]) => (
              <div key={k}>
                {t(`project.syncCat.${k}` as MessageKey, { n })}
              </div>
            ))}
          <div className="mt-0.5 text-neutral-400">{t('project.syncManualHint')}</div>
        </div>
      ) : (
        kv
      )}
      {missingFiles.length > 0 && (
        <div className="text-red-400">
          {t('project.syncMissingFiles', { files: missingFiles.join(', ') })}
        </div>
      )}
      {needsInit && (
        <div className="text-amber-300">
          {t('project.needsInitTip')}
        </div>
      )}
      {initLag && (
        <div className="text-amber-300">
          {t('project.initVersionLagTip')}
        </div>
      )}
      <div className="text-neutral-500">{t('app.scopeCoverageTooltip')}</div>
    </div>
  );
}

export interface ProjectQuickActionsProps {
  project: ProjectRow;
  summary: ProjectUpdateSummary | undefined;
  terminals: number;
  terminalsVisible: number;
  terminalsHidden: number;
  launchLive: number;
  bridgeRows: RoleBridgeRow[] | null;
  bridgeOpen: boolean;
  factoryOutdated?: boolean;
  syncState: ActionState;
  factoryState: ActionState;
  openExplorerState: ActionState;
  openTerminalState: ActionState;
  onSyncNow?: (p: ProjectRow) => void;
  onRefreshFactory?: (p: ProjectRow) => void;
  onOpenExplorer: (p: ProjectRow) => void;
  onOpenTerminalMenu: (p: ProjectRow, anchor: HTMLElement) => void;
  onOpenLaunchMenu: (p: ProjectRow, anchor: HTMLElement) => void;
  onOpenStorage: (p: ProjectRow) => void;
  onToggleBridge: (projectId: number) => void;
}

/** 快捷操作簇（批 8）：卡内独立一行换行展示，不与文字同行重叠。
 *  stopPropagation 在 QuickButton 内双保险。提醒全收在同步图标的角标与 tooltip 上
 *  （用户裁决）：待同步 = 橙色脉动点（既有）、init 落后 = 琥珀色常亮点，两者并存并排；胶囊退役。 */
export function ProjectQuickActions({
  project: p,
  summary,
  terminals,
  terminalsVisible,
  terminalsHidden,
  launchLive,
  bridgeRows,
  bridgeOpen,
  factoryOutdated,
  syncState,
  factoryState,
  openExplorerState,
  openTerminalState,
  onSyncNow,
  onRefreshFactory,
  onOpenExplorer,
  onOpenTerminalMenu,
  onOpenLaunchMenu,
  onOpenStorage,
  onToggleBridge,
}: ProjectQuickActionsProps) {
  const t = useT();
  const pending = summary?.available;
  const initVersionLag = summary?.initVersionBehind;
  const initAttention =
    initVersionLag === true ||
    summary?.needsInit === true ||
    (summary?.missingFiles?.length ?? 0) > 0;
  return (
    <div className="flex items-center gap-1 px-2 pb-1 pl-9">
      <span className="relative inline-flex">
        <QuickButton tooltip={syncTooltipOf(t, summary)} onClick={() => onSyncNow?.(p)}>
          <FeedbackIcon
            state={syncState}
            className="h-3.5 w-3.5"
            icon={
              <RefreshCw
                className={cn(
                  'h-3.5 w-3.5',
                  initAttention
                    ? 'text-amber-300'
                    : pending
                      ? 'text-orange-300'
                      : 'text-neutral-400',
                )}
              />
            }
          />
        </QuickButton>
        {Boolean(pending) && (
          <span className="pointer-events-none absolute -right-0.5 -top-0.5 h-1.5 w-1.5 animate-pulse rounded-full bg-orange-500" />
        )}
        {initAttention && (
          <span
            className={cn(
              'pointer-events-none absolute h-1.5 w-1.5 rounded-full bg-amber-400',
              pending ? '-left-0.5 -top-0.5' : '-right-0.5 -top-0.5',
            )}
          />
        )}
      </span>
      {/* 超级代理仓出厂内容没更新成功：点击手动重试 */}
      {p.superagent && factoryOutdated && (
        <QuickButton
          tooltip={t('project.refreshFactoryTip')}
          onClick={() => onRefreshFactory?.(p)}
        >
          <FeedbackIcon
            state={factoryState}
            className="h-3.5 w-3.5"
            icon={<Wrench className="h-3.5 w-3.5 text-amber-400" />}
          />
        </QuickButton>
      )}
      <QuickButton tooltip={t('project.openInExplorer')} onClick={() => onOpenExplorer(p)}>
        <FeedbackIcon
          state={openExplorerState}
          className="h-3.5 w-3.5"
          icon={<FolderOpen className="h-3.5 w-3.5" />}
        />
      </QuickButton>
      {/* 终端：点开是一张卡片列表（本项目已开的终端 + 末尾一枚「+」），
          点卡片 = 把那个终端切到前台，点「+」= 照旧开新终端；没有终端时
          列表里只剩那张「+」。图标转绿 + 角标示数仍是窗口级口径（分屏
          pane 与会话都不计）。 */}
      <span className="relative inline-flex">
        <QuickButton
          tooltip={
            terminals > 0
              ? `${t('project.terminalsSplit', { visible: terminalsVisible, hidden: terminalsHidden })}\n\n${t('project.terminalMenu')}`
              : t('project.openInTerminal')
          }
          onClick={(e) => onOpenTerminalMenu(p, e.currentTarget)}
        >
          <FeedbackIcon
            state={openTerminalState}
            className="h-3.5 w-3.5"
            icon={
              <Terminal
                className={cn('h-3.5 w-3.5', terminals > 0 && 'text-emerald-400')}
              />
            }
          />
        </QuickButton>
        {terminalsVisible > 0 && (
          <span className="pointer-events-none absolute -top-1 -right-1.5 rounded-full bg-emerald-900/80 px-1 text-9 leading-3 text-emerald-300">
            {terminalsVisible}
          </span>
        )}
        {terminalsHidden > 0 && (
          <span className="pointer-events-none absolute -bottom-1 -right-1.5 rounded-full bg-neutral-700/80 px-1 text-9 leading-3 text-neutral-300">
            {terminalsHidden}
          </span>
        )}
      </span>
      {/* 启动进程（2026-12-10 计划）：点开条目列表弹层。角标 = 运行中
          实例数（绿，与终端按钮同形）；空闲态与其他按钮同色。 */}
      <span className="relative inline-flex">
        <QuickButton tooltip={t('launch.menuButton')} onClick={(e) => onOpenLaunchMenu(p, e.currentTarget)}>
          <Rocket className={cn('h-3.5 w-3.5', launchLive > 0 && 'text-emerald-400')} />
        </QuickButton>
        {launchLive > 0 && (
          <span className="pointer-events-none absolute -top-1 -right-1.5 rounded-full bg-emerald-900/80 px-1 text-9 leading-3 text-emerald-300">
            {launchLive}
          </span>
        )}
      </span>
      <QuickButton
        tooltip={t('project.storageButton')}
        onClick={() => onOpenStorage(p)}
      >
        <Settings className="h-3.5 w-3.5" />
      </QuickButton>
      {/* G6 角色可见桥：有房才摆（badge = 出征中的成员数；点击开折叠区）。 */}
      {bridgeRows != null && (
        <QuickButton
          tooltip={t('project.bridgeTip', { n: String(bridgeRows.filter((r) => r.expedition).length) })}
          onClick={() => onToggleBridge(p.id)}
        >
          <Users
            className={cn(
              'h-3.5 w-3.5',
              bridgeRows.some((r) => r.expedition) ? 'text-orange-300' : 'text-neutral-400',
              bridgeOpen && 'bg-edge/10 rounded',
            )}
          />
        </QuickButton>
      )}
    </div>
  );
}
