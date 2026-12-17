import type { CSSProperties, ReactNode } from 'react';
import { useSortable } from '@dnd-kit/sortable';
import type { ProjectRow, ProjectUpdateSummary } from '@/lib/api';
import type { ActionState } from '@/lib/action-feedback';
import type { HarnessSessionCounts } from '@/components/tasks/session-status';
import { AgentBadge } from '@/components/AgentBadge';
import { Badge } from '@/components/ui/badge';
import { CopyPathButton } from '@/components/ui/copy-button';
import { Tooltip } from '@/components/ui/tooltip';
import { cn } from '@/lib/utils';
import { useT } from '@/i18n/I18nProvider';
import { GripVertical } from 'lucide-react';
import { cardSurfaceClass } from './card-surface';
import { ProjectBadges, ProjectResourceBadge } from './project-badges';
import { ProjectQuickActions } from './project-quick-actions';
import { RoleBridgeFold } from './role-bridge-fold';
import type { RoleBridgeRow } from './role-bridge';
import type { ProjectContextMenuController } from './use-project-context-menu';

/**
 * 项目行的 sortable 接线：li 拿 ref/位移样式，主按钮拿激活 attributes/listeners
 * （点选/右键不受影响——PointerSensor 以 5px 位移阈值激活拖拽）。
 */
function SortableProjectLi({
  id,
  children,
}: {
  id: number;
  children: (bind: {
    setNodeRef: (el: HTMLElement | null) => void;
    style: CSSProperties;
    attributes: ReturnType<typeof useSortable>['attributes'];
    listeners: ReturnType<typeof useSortable>['listeners'];
    isDragging: boolean;
  }) => ReactNode;
}) {
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({
    id,
  });
  const style: CSSProperties = {
    transform: transform ? `translate3d(${transform.x}px, ${transform.y}px, 0)` : undefined,
    transition: transition ?? undefined,
    position: 'relative',
  };
  return children({ setNodeRef, style, attributes, listeners, isDragging });
}

export interface ProjectCardProps {
  project: ProjectRow;
  globalActive: boolean;
  selectedId?: number;
  summary: ProjectUpdateSummary | undefined;
  stats: HarnessSessionCounts[];
  shareStats?: { shares: number; viewers: number };
  pendingQuestions: number;
  messageSignal: { kind: 'failed' | 'inflight' | 'draft'; n: number } | null;
  hasUpdate: boolean;
  terminals: number;
  terminalsHidden: number;
  terminalsVisible: number;
  launchLive: number;
  archiving: boolean;
  expeditionBadge: number;
  bridgeRows: RoleBridgeRow[] | null;
  bridgeOpen: boolean;
  bridgeAttentionOf: (roleId: number) => boolean;
  factoryOutdated?: boolean;
  syncState: ActionState;
  factoryState: ActionState;
  openExplorerState: ActionState;
  openTerminalState: ActionState;
  menu: ProjectContextMenuController;
  onSelect: (p: ProjectRow) => void;
  onHoverProject?: (projectId: number) => void;
  onSyncNow?: (p: ProjectRow) => void;
  onRefreshFactory?: (p: ProjectRow) => void;
  onOpenExplorer: (p: ProjectRow) => void;
  onOpenTerminalMenu: (p: ProjectRow, anchor: HTMLElement) => void;
  onOpenLaunchMenu: (p: ProjectRow, anchor: HTMLElement) => void;
  onOpenStorage: (p: ProjectRow) => void;
  onToggleBridge: (projectId: number) => void;
}

/** 单张可拖拽项目卡：主按钮（名字/路径/已接入 harness）+ 徽标簇 + 快捷操作 +
 *  角色折叠区 + 资源徽标。菜单/手势状态归 useProjectContextMenu。 */
export function ProjectCard({
  project: p,
  globalActive,
  selectedId,
  summary,
  stats,
  shareStats,
  pendingQuestions,
  messageSignal,
  hasUpdate,
  terminals,
  terminalsHidden,
  terminalsVisible,
  launchLive,
  archiving,
  expeditionBadge,
  bridgeRows,
  bridgeOpen,
  bridgeAttentionOf,
  factoryOutdated,
  syncState,
  factoryState,
  openExplorerState,
  openTerminalState,
  menu,
  onSelect,
  onHoverProject,
  onSyncNow,
  onRefreshFactory,
  onOpenExplorer,
  onOpenTerminalMenu,
  onOpenLaunchMenu,
  onOpenStorage,
  onToggleBridge,
}: ProjectCardProps) {
  const t = useT();
  return (
    <SortableProjectLi id={p.id}>
      {({ setNodeRef, style, attributes, listeners, isDragging }) => (
        <li
          ref={setNodeRef}
          style={style}
          className={cn(
            'group relative',
            cardSurfaceClass(!globalActive && selectedId === p.id),
            // 归档在途：整卡置灰 + 手势全关（加载态蒙版同款「看得见拦不住」口径，
            // 不拦就不算禁用）；转圈盖角标列右上，不挪动既有布局
            archiving && 'pointer-events-none opacity-50',
            // 消息信号（会话行消息图标同款三态提到项目维度，一次只亮一档）：
            // 与待答同款高亮框——边框换色 + 呼吸，色板与优先级与会话行气泡
            // 完全一致；呼吸色经 --breath-color 档位类覆写（默认 amber）。
            messageSignal?.kind === 'draft' &&
              'border-blue-400/40 hover:border-blue-400/50 weave-question-breath weave-breath-blue',
            messageSignal?.kind === 'inflight' &&
              'border-amber-400/40 hover:border-amber-400/50 weave-question-breath',
            // 待答：amber 打底 + 呼吸动效（只闪边框与光晕，内容不跟着闪）
            pendingQuestions > 0 && 'border-amber-400/60 hover:border-amber-400/70 weave-question-breath',
            // 「有更新」：青色呼吸边框；优先级在错误（failed）之后、待答之前
            hasUpdate &&
              'border-cyan-400/40 hover:border-cyan-400/50 weave-question-breath weave-breath-cyan',
            messageSignal?.kind === 'failed' &&
              'border-red-500/40 hover:border-red-500/50 weave-question-breath weave-breath-red',
            isDragging && 'z-10 opacity-80',
          )}
          onMouseEnter={() => onHoverProject?.(p.id)}
        >
          <div className="flex items-start">
            {/* 拖拽手柄：「这张卡可拖」的显式 affordance；listeners 只挂它，
                行点选/右键不误触（PointerSensor 5px 位移阈值激活）。
                超级代理项目（置顶锁定）不挂 listeners——不可拖。 */}
            <Tooltip label={t('project.dragToReorder')}>
              <span
                {...(p.superagent ? {} : { ...attributes, ...listeners })}
                className={
                  'ml-1 mt-2 shrink-0 touch-none rounded p-0.5 transition-colors ' +
                  (p.superagent
                    ? 'text-neutral-700'
                    : 'cursor-grab text-neutral-600 hover:text-neutral-300 active:cursor-grabbing')
                }
              >
                <GripVertical className="h-3.5 w-3.5" />
              </span>
            </Tooltip>
            <button
              onClick={() => {
                // 长按刚开的菜单：这一击是抬手补的，不当点选
                if (menu.consumeSuppressedClick()) return;
                onSelect(p);
              }}
              onPointerDown={menu.onPressDown(p)}
              onPointerMove={menu.onPressMove}
              onPointerUp={menu.clearPress}
              onPointerCancel={menu.clearPress}
              onContextMenu={(e) => menu.onContextMenu(p, e)}
              className={cn(
                'min-w-0 flex-1 flex flex-col gap-0.5 rounded-lg px-1.5 py-1.5 text-left transition-colors duration-200',
                'hover:bg-edge/[0.04]',
              )}
            >
              {/* 第一行：名字占满可伸缩宽度，统计徽标贴右不收缩 */}
              <span className="flex w-full min-w-0 items-center gap-2">
                <span className="flex min-w-0 flex-1 items-center gap-1.5">
                  <Tooltip
                    label={
                      pendingQuestions > 0
                        ? t('project.questionsPending', { n: pendingQuestions })
                        : messageSignal?.kind === 'failed'
                          ? t('tasks.messageFailed', { n: messageSignal.n })
                          : messageSignal?.kind === 'inflight'
                            ? t('tasks.messageInflight', { n: messageSignal.n })
                            : messageSignal?.kind === 'draft'
                              ? t('tasks.draftUnsent')
                              : p.name
                    }
                    className="min-w-0 flex-1"
                  >
                    <span className="block min-w-0 truncate text-12">{p.name}</span>
                  </Tooltip>
                  {p.superagent && <Badge variant="superagent">superagent</Badge>}
                </span>
                <span className="ml-auto flex shrink-0 items-center gap-1.5">
                  <ProjectBadges
                    projectId={p.id}
                    stats={stats}
                    shareStats={shareStats}
                    expeditionBadge={expeditionBadge}
                    archiving={archiving}
                  />
                </span>
              </span>
              {/* 路径与 harness 徽标各占整卡宽度：挤在文字列里会被右侧统计列
                  压窄——路径过度截断、两枚徽标还没满行就折行 */}
              <span className="flex w-full min-w-0 items-center gap-0.5">
                <Tooltip label={p.path} className="min-w-0 flex-1">
                  <span className="block min-w-0 truncate text-11 text-neutral-500">{p.path}</span>
                </Tooltip>
                <CopyPathButton path={p.path} asSpan />
              </span>
              {/* 已接入 harness（init 选择结果，服务端派生）：起会话的 harness
                  选项同一份事实。 */}
              {(p.harnesses?.some((h) => !h.inferred) ?? false) && (
                <Tooltip label={t('project.harnessesTip')} className="w-full">
                  <span className="flex w-full flex-wrap items-center gap-1">
                    {p.harnesses!.filter((h) => !h.inferred).map((h) => (
                      <AgentBadge key={h.id} agent={h.id} />
                    ))}
                  </span>
                </Tooltip>
              )}
            </button>
          </div>
          <ProjectQuickActions
            project={p}
            summary={summary}
            terminals={terminals}
            terminalsVisible={terminalsVisible}
            terminalsHidden={terminalsHidden}
            launchLive={launchLive}
            bridgeRows={bridgeRows}
            bridgeOpen={bridgeOpen}
            factoryOutdated={factoryOutdated}
            syncState={syncState}
            factoryState={factoryState}
            openExplorerState={openExplorerState}
            openTerminalState={openTerminalState}
            onSyncNow={onSyncNow}
            onRefreshFactory={onRefreshFactory}
            onOpenExplorer={onOpenExplorer}
            onOpenTerminalMenu={onOpenTerminalMenu}
            onOpenLaunchMenu={onOpenLaunchMenu}
            onOpenStorage={onOpenStorage}
            onToggleBridge={onToggleBridge}
          />
          {bridgeRows != null && bridgeOpen && (
            <RoleBridgeFold rows={bridgeRows} attentionOf={bridgeAttentionOf} />
          )}
          {/* 资源徽标：卡内独立一行贴右下角，不与按钮簇同行挤 */}
          <ProjectResourceBadge projectId={p.id} />
        </li>
      )}
    </SortableProjectLi>
  );
}
