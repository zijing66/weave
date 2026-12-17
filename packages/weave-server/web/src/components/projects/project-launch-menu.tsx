import { useCallback, useState } from 'react';
import type { ProjectRow } from '@/lib/api';
import { useBackPop } from '@/lib/back-pop';
import { useLaunchState } from '@/hooks/use-launch-state';
import {
  LaunchMenu,
  type LaunchMenuState,
  type OpenLaunchTerminal,
} from '@/components/LaunchMenu';

/** 启动进程弹层（2026-12-10 计划）：数据面 = useLaunchState（optimistic 账 +
 *  sessions 失效帧），动作面板 = LaunchMenu（portal popover）。 */
export function useProjectLaunchMenu() {
  const [launchMenu, setLaunchMenu] = useState<LaunchMenuState | null>(null);
  const launchState = useLaunchState(launchMenu?.project.id ?? null);
  const openLaunchMenu = (p: ProjectRow, anchor: HTMLElement): void => {
    if (launchMenu?.project.id === p.id) {
      setLaunchMenu(null);
      return;
    }
    setLaunchMenu({ project: p, anchor });
  };
  const closeMenu = useCallback(() => setLaunchMenu(null), []);
  useBackPop(!!launchMenu, () => {
    setLaunchMenu(null);
    return true;
  });
  return { launchMenu, launchState, openLaunchMenu, closeMenu };
}

export type ProjectLaunchMenuController = ReturnType<typeof useProjectLaunchMenu>;

export function ProjectLaunchMenu({
  controller,
  onOpenLaunchTerminal,
  onOpenLaunchPreview,
  onOpenRemotePreview,
}: {
  controller: ProjectLaunchMenuController;
  onOpenLaunchTerminal?: OpenLaunchTerminal;
  onOpenLaunchPreview?: (
    instanceId: string,
    label: string,
    transport?: 'webrtc' | 'jpeg',
    source?: 'browser' | 'desktop',
  ) => void;
  onOpenRemotePreview?: () => void;
}) {
  const { launchMenu, launchState } = controller;
  if (!launchMenu) return null;
  return (
    <LaunchMenu
      menu={launchMenu}
      entries={launchState.entries}
      failedEntryIds={launchState.failedEntryIds}
      onRefresh={launchState.refresh}
      onRunLaunched={(instanceId, label, target, viewExit) => {
        if (target === 'web') onOpenLaunchTerminal?.(instanceId, `${launchMenu.project.name} · ${label}`, viewExit);
      }}
      onPreview={(instanceId, label, transport, source) =>
        onOpenLaunchPreview?.(instanceId, `${launchMenu.project.name} · ${label}`, transport, source)
      }
      onRemotePreview={() => {
        controller.closeMenu();
        onOpenRemotePreview?.();
      }}
      onClose={controller.closeMenu}
    />
  );
}
