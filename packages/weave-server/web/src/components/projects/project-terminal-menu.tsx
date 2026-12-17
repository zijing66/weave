import { useCallback, useState } from 'react';
import {
  api,
  type AgentInstanceRow,
  type ProjectRow,
  type TerminalTarget,
} from '@/lib/api';
import { useT } from '@/i18n/I18nProvider';
import { useToast } from '@/components/Toast';
import { errorText } from '@/lib/action-feedback';
import { useBackPop } from '@/lib/back-pop';
import { useSessionStatus } from '@/components/tasks/session-status-store';
import { AnchorPopover } from '@/components/ui/anchor-popover';
import { Tooltip } from '@/components/ui/tooltip';
import { cn } from '@/lib/utils';
import {
  ArrowUpRight,
  Bot,
  Eye,
  EyeOff,
  Loader2,
  Plus,
  Power,
  Terminal,
  X,
} from 'lucide-react';
import { QuickButton } from './quick-button';

interface TermMenuState {
  project: ProjectRow;
  anchor: HTMLElement;
  /** null = 还在拉；[] = 拉回来了，一个终端都没有 */
  targets: TerminalTarget[] | null;
  instances: AgentInstanceRow[];
  /** 勾选的卡片 id（只收可关的那些）——顶部批量关闭按钮按它算。 */
  selected: string[];
  /** 各目标所在 OS 窗口的可见性（targetId → visible/hidden/null；null = 探不到不摆态）。 */
  visibility: Record<string, 'visible' | 'hidden' | null>;
  /** 正在切可见性的目标（loading 态；防重复点——Win32 那枪要一两秒）。 */
  visBusy: string | null;
  /** 正在关的目标（关闭请求在途：卡片还在、Power 钮转圈——窗口真没了卡片才摘）。 */
  closeBusy: string[];
}

/**
 * 项目行的终端弹层数据面：点终端按钮不再直接开窗，而是先摆出本项目已开的
 * 终端卡片（点卡片 = 勾选，右上角图标切到前台 / 关掉这一张），末尾常驻一张
 * 「+」开新终端——没有终端时只剩那张「+」。卡片数据每次现拉（实时枚举，缓存
 * 会把刚关掉的终端列出来）。
 */
export function useProjectTerminalMenu({
  onOpenWebTerminal,
  onOpenTerminal,
  onCloseTerminal,
}: {
  onOpenWebTerminal?: (project: ProjectRow, instance: AgentInstanceRow) => void;
  onOpenTerminal: (p: ProjectRow) => void;
  onCloseTerminal?: (p: ProjectRow, paneIds: string[]) => void;
}) {
  const t = useT();
  const { show } = useToast();
  const [termMenu, setTermMenu] = useState<TermMenuState | null>(null);

  const openTermMenu = (p: ProjectRow, anchor: HTMLElement): void => {
    if (termMenu?.project.id === p.id) {
      setTermMenu(null);
      return;
    }
    setTermMenu({
      project: p,
      anchor,
      targets: null,
      instances: [],
      selected: [],
      visibility: {},
      visBusy: null,
      closeBusy: [],
    });
    Promise.all([api.listProjectTerminals(p.id), api.listAgentInstances(p.id)])
      .then(([targets, rows]) => {
        const instances = rows.filter((r) => r.status === 'running' || r.status === 'starting');
        setTermMenu((cur) => (cur && cur.project.id === p.id ? { ...cur, targets, instances } : cur));
        // 逐目标查窗口可见性（火力全开也只是一枪 powershell/目标；失败项留 null 不摆态）。
        for (const target of targets) {
          api
            .getProjectTerminalVisibility(p.id, target.id)
            .then((r) =>
              setTermMenu((cur) =>
                cur && cur.project.id === p.id
                  ? { ...cur, visibility: { ...cur.visibility, [target.id]: r.visibility } }
                  : cur,
              ),
            )
            .catch(() => {});
        }
      })
      .catch((e: unknown) => {
        setTermMenu(null);
        show('error', t('errors.listTerminalsFailed', { error: errorText(e) }));
      });
  };

  /** 卡片上的「隐藏/显示」系统级窗口切换；回实况就地摆态，失败如实报因。
   *  切换期间该卡按钮转圈（visBusy）：Win32 那枪 powershell 要一两秒，不挡重复点。 */
  const toggleTerminalVisibility = (project: ProjectRow, targetId: string): void => {
    if (termMenu?.visBusy === targetId) return;
    const cur = termMenu?.visibility[targetId];
    const next = cur === 'hidden' ? 'show' : 'hide';
    setTermMenu((c) => (c ? { ...c, visBusy: targetId } : c));
    api
      .setProjectTerminalVisibility(project.id, targetId, next)
      .then((r) =>
        setTermMenu((c) =>
          c && c.project.id === project.id
            ? {
                ...c,
                visibility: { ...c.visibility, [targetId]: r.visibility },
                visBusy: null,
              }
            : c,
        ),
      )
      .catch((e: unknown) => {
        setTermMenu((c) => (c && c.project.id === project.id ? { ...c, visBusy: null } : c));
        show('error', t('errors.terminalVisibilityFailed', { error: errorText(e) }));
      });
  };

  /** 卡片上的「切到前台」；失败（终端已关 / preset 没这条通道）如实报因，不假装唤出了。 */
  const focusTerminal = (project: ProjectRow, targetId: string): void => {
    setTermMenu(null);
    api
      .focusProjectTerminal(project.id, targetId)
      .catch((e: unknown) =>
        show('error', t('errors.focusTerminalFailed', { error: errorText(e) })),
      );
  };

  /** Runtime Host 实例卡右上角的 X：温和关掉用户点名的这一实例（宿主 PTY kill，
   *  落库走 daemon 事件泵）；后端只认本项目还活的实例，不活 409 如实报因。 */
  const closeInstance = (project: ProjectRow, instanceId: string): void => {
    setTermMenu((cur) =>
      cur && cur.project.id === project.id
        ? { ...cur, closeBusy: [...new Set([...cur.closeBusy, instanceId])] }
        : cur,
    );
    api
      .closeAgentInstances(project.id, [instanceId])
      .then(() => {
        setTermMenu((cur) =>
          cur && cur.project.id === project.id
            ? {
                ...cur,
                instances: cur.instances.filter((i) => i.id !== instanceId),
                closeBusy: cur.closeBusy.filter((id) => id !== instanceId),
              }
            : cur,
        );
      })
      .catch((e: unknown) => {
        setTermMenu((cur) =>
          cur && cur.project.id === project.id
            ? { ...cur, closeBusy: cur.closeBusy.filter((id) => id !== instanceId) }
            : cur,
        );
        show('error', t('errors.closeTerminalFailed', { error: errorText(e) }));
      });
  };

  /** 点卡片 = 勾选/取消（只收可关的卡：后端给不出 pane 的卡片勾了也关不掉）。 */
  const toggleTarget = (id: string): void => {
    setTermMenu((cur) => {
      if (!cur) return cur;
      const selected = cur.selected.includes(id)
        ? cur.selected.filter((x) => x !== id)
        : [...cur.selected, id];
      return { ...cur, selected };
    });
  };

  /** 关掉这些卡片上属于本项目的 pane（loading / 角标对账 / toast 都归 App）；
   *  卡片在关闭完成（后端 killed 回来）后才摘——关闭中转圈置灰，窗口真消失与
   *  卡片消失同拍，不再「点了按钮卡片先没、窗还挂着」。 */
  const closeTargets = (project: ProjectRow, targets: TerminalTarget[]): void => {
    const paneIds = targets.flatMap((target) => target.paneIds ?? []);
    if (paneIds.length === 0) return;
    const busyIds = targets.map((target) => target.id);
    setTermMenu((cur) =>
      cur && cur.project.id === project.id
        ? {
            ...cur,
            closeBusy: [...new Set([...cur.closeBusy, ...busyIds])],
            selected: cur.selected.filter((id) => !busyIds.includes(id)),
          }
        : cur,
    );
    api
      .closeProjectTerminal(project.id, paneIds)
      .then(() => {
        const gone = new Set(busyIds);
        setTermMenu((cur) =>
          cur && cur.project.id === project.id
            ? {
                ...cur,
                targets: (cur.targets ?? []).filter((t) => !gone.has(t.id)),
                closeBusy: cur.closeBusy.filter((id) => !gone.has(id)),
              }
            : cur,
        );
      })
      .catch((e: unknown) => {
        setTermMenu((cur) =>
          cur && cur.project.id === project.id
            ? { ...cur, closeBusy: cur.closeBusy.filter((id) => !busyIds.includes(id)) }
            : cur,
        );
        show('error', t('errors.closeTerminalFailed', { error: errorText(e) }));
      });
  };

  useBackPop(!!termMenu, () => {
    setTermMenu(null);
    return true;
  });

  const closeMenu = useCallback(() => setTermMenu(null), []);

  return {
    termMenu,
    openTermMenu,
    closeMenu,
    toggleTerminalVisibility,
    focusTerminal,
    closeInstance,
    toggleTarget,
    closeTargets,
    onOpenWebTerminal,
    onOpenTerminal,
    onCloseTerminal,
  };
}

export type ProjectTerminalMenuController = ReturnType<typeof useProjectTerminalMenu>;

/**
 * 终端弹层 — portal 到 body（侧栏的 backdrop-filter 会裁剪）。
 * 卡片 = 本项目已开的终端：点卡片 = 勾选（蓝框），角上两枚图标分别「切到前台」与
 * 「关掉这一张」；勾中后标题行右侧冒出批量关闭。末尾「+」= 新开一个；列不出来
 * （角标说有、列表空 = 该 preset 不能枚举已开窗口）如实说一句，不装作没有。
 */
export function ProjectTerminalMenu({
  controller,
  terminalsOf,
}: {
  controller: ProjectTerminalMenuController;
  terminalsOf?: (projectId: number) => number;
}) {
  const t = useT();
  const { terminalVisibility } = useSessionStatus();
  const { termMenu } = controller;
  if (!termMenu) return null;
  const pickedTargets = termMenu.targets?.filter((x) => termMenu.selected.includes(x.id)) ?? [];
  const pickedPaneCount = pickedTargets.reduce((n, x) => n + (x.paneIds?.length ?? 0), 0);
  const { onOpenWebTerminal, onOpenTerminal, onCloseTerminal } = controller;
  return (
    <AnchorPopover anchor={termMenu.anchor} onClose={controller.closeMenu}>
      <div className="flex items-center gap-1.5 px-2 pb-1 pt-0.5">
        <Tooltip label={termMenu.project.path} className="min-w-0 flex-1">
          <p className="truncate text-10 text-neutral-500">{termMenu.project.name}</p>
        </Tooltip>
        {pickedPaneCount > 0 && onCloseTerminal && (
          <button
            type="button"
            disabled={termMenu.closeBusy.length > 0}
            onClick={() => {
              controller.closeTargets(termMenu.project, pickedTargets);
              controller.closeMenu();
            }}
            className="flex shrink-0 items-center gap-1 rounded-lg bg-red-600 px-2 py-1 text-xs text-white transition-colors hover:bg-red-500 disabled:opacity-60"
          >
            {termMenu.closeBusy.length > 0 ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <Power className="h-3.5 w-3.5" />
            )}
            {t('tasks.closeTerminalConfirmLabel', { n: pickedPaneCount })}
          </button>
        )}
      </div>
      {termMenu.instances.length > 0 && (
        <ul className="space-y-1 pb-1">
          {termMenu.instances.map((instance) => (
            <li key={instance.id}>
              <div
                className={cn(
                  'flex w-full min-w-0 items-center gap-2 rounded-lg border px-2 py-2',
                  instance.harnessSessionId
                    ? 'border-blue-500/30 bg-blue-500/[0.06]'
                    : 'border-edge/[0.08]',
                )}
              >
                <button
                  type="button"
                  onClick={() => {
                    onOpenWebTerminal?.(termMenu.project, instance);
                    controller.closeMenu();
                  }}
                  className="flex min-w-0 flex-1 items-center gap-2 text-left"
                >
                  {instance.harnessSessionId ? (
                    <Bot className="h-3.5 w-3.5 shrink-0 text-blue-300" />
                  ) : (
                    <Terminal className="h-3.5 w-3.5 shrink-0 text-emerald-400" />
                  )}
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-xs text-neutral-200">{instance.command}</span>
                    <span className="block truncate text-10 text-neutral-500">{instance.harnessSessionId ?? instance.id}</span>
                  </span>
                  <ArrowUpRight className="h-3.5 w-3.5 shrink-0" />
                </button>
                <QuickButton
                  tooltip={t('tasks.terminalTargetClose')}
                  disabled={termMenu.closeBusy.includes(instance.id)}
                  onClick={() => controller.closeInstance(termMenu.project, instance.id)}
                >
                  {termMenu.closeBusy.includes(instance.id) ? (
                    <Loader2 className="h-3 w-3 animate-spin" />
                  ) : (
                    <X className="h-3 w-3" />
                  )}
                </QuickButton>
              </div>
            </li>
          ))}
        </ul>
      )}
      {termMenu.targets === null ? (
        <p className="px-2 py-2 text-11 text-neutral-500">{t('common.loading')}</p>
      ) : termMenu.targets.length === 0 ? (
        termMenu.instances.length === 0 && (terminalsOf?.(termMenu.project.id) ?? 0) > 0 && (
          <p className="px-2 pb-1 text-11 text-neutral-500">
            {t('project.terminalListUnavailable')}
          </p>
        )
      ) : (
        <ul className="space-y-1 pb-1">
          {termMenu.targets.map((target) => {
            const picked = termMenu.selected.includes(target.id);
            const closable = (target.paneIds?.length ?? 0) > 0 && onCloseTerminal !== undefined;
            return (
              <li key={target.id}>
                <div
                  className={cn(
                    'flex items-start gap-1 rounded-lg border px-1 py-1 transition-colors',
                    picked
                      ? 'border-blue-500 bg-blue-500/10'
                      : 'border-edge/[0.06] bg-edge/[0.02]',
                    // 与会话列表终端分块同一套显隐语言：隐藏窗 = 网格透明背景。
                    // 背景走全局快照（开层即有、零延迟）；逐目标的现查慢一拍，
                    // 只留给眼睛图标作落定后的权威态。
                    (termMenu.visibility[target.id] ??
                      terminalVisibility.get(`${termMenu.project.id}|${target.id}`)) ===
                      'hidden' && 'terminal-block-hidden',
                  )}
                >
                  <Tooltip
                    label={closable ? undefined : t('tasks.terminalTargetNoClose')}
                    className="min-w-0 flex-1"
                  >
                    <button
                      type="button"
                      disabled={!closable}
                      onClick={() => controller.toggleTarget(target.id)}
                      className={cn(
                        'w-full rounded px-1.5 py-1 text-left transition-colors',
                        closable && 'hover:bg-edge/[0.06]',
                      )}
                    >
                      <span className="flex items-center gap-1.5">
                        <span className="min-w-0 flex-1 truncate text-xs text-neutral-200">
                          {target.title ??
                            t('tasks.terminalTargetFallback', {
                              w: target.windowId,
                              t: target.tabId,
                            })}
                        </span>
                        {target.active && (
                          <span className="shrink-0 rounded bg-emerald-900/40 px-1 text-10 text-emerald-300">
                            {t('tasks.terminalTargetActive')}
                          </span>
                        )}
                      </span>
                      <span className="mt-0.5 block truncate text-10 text-neutral-500">
                        {t('tasks.terminalTargetDetail', {
                          match: target.matchCount,
                          total: target.paneCount,
                        })}
                      </span>
                    </button>
                  </Tooltip>
                  <span className="flex shrink-0 items-center gap-1 pt-1">
                    {(() => {
                      const vis = termMenu.visibility[target.id];
                      if (vis === null) return null;
                      const busy = termMenu.visBusy === target.id;
                      return (
                        <QuickButton
                          tooltip={t(
                            vis === 'hidden'
                              ? 'tasks.terminalTargetShow'
                              : 'tasks.terminalTargetHide',
                          )}
                          disabled={busy}
                          onClick={() => controller.toggleTerminalVisibility(termMenu.project, target.id)}
                        >
                          {busy ? (
                            <Loader2 className="h-3.5 w-3.5 animate-spin" />
                          ) : vis === 'hidden' ? (
                            <Eye className="h-3.5 w-3.5" />
                          ) : (
                            <EyeOff className="h-3.5 w-3.5" />
                          )}
                        </QuickButton>
                      );
                    })()}
                    <QuickButton
                      tooltip={t('tasks.terminalTargetFocus')}
                      onClick={() => controller.focusTerminal(termMenu.project, target.id)}
                    >
                      <ArrowUpRight className="h-3.5 w-3.5" />
                    </QuickButton>
                    {closable && (
                      <QuickButton
                        danger
                        tooltip={t('tasks.terminalTargetClose')}
                        disabled={termMenu.closeBusy.includes(target.id)}
                        onClick={() => controller.closeTargets(termMenu.project, [target])}
                      >
                        {termMenu.closeBusy.includes(target.id) ? (
                          <Loader2 className="h-3.5 w-3.5 animate-spin" />
                        ) : (
                          <Power className="h-3.5 w-3.5" />
                        )}
                      </QuickButton>
                    )}
                  </span>
                </div>
              </li>
            );
          })}
        </ul>
      )}
      <button
        type="button"
        onClick={() => {
          const { project } = termMenu;
          controller.closeMenu();
          onOpenTerminal(project);
        }}
        className="flex w-full items-center justify-center gap-1.5 rounded-lg border border-dashed border-edge/[0.16] px-2.5 py-2 text-xs text-neutral-300 transition-colors hover:border-edge/[0.3] hover:bg-edge/[0.06] hover:text-neutral-100"
      >
        <Plus className="h-3.5 w-3.5" />
        {t('project.openInTerminal')}
      </button>
    </AnchorPopover>
  );
}
