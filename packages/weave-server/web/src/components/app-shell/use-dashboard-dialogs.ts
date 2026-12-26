import { useCallback, useMemo, useState } from 'react';
import { closeExitedPanes, openPane } from '@/components/tasks/term-panes/term-pane-store';

/**
 * Dashboard 全局弹层开关状态：系统/功能设置、命令面板、文件浏览器（单项目与
 * 全项目）、终端 overlay 面、远程预览选择器。渲染归 GlobalModals。
 */
export function useDashboardDialogs() {
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settingsSection, setSettingsSection] = useState<string | undefined>(undefined);
  const openSettings = useCallback((section?: string) => {
    setSettingsSection(section);
    setSettingsOpen(true);
  }, []);
  const closeSettings = useCallback(() => {
    setSettingsOpen(false);
    setSettingsSection(undefined);
  }, []);

  const [globalSettingsOpen, setGlobalSettingsOpen] = useState(false);
  const openGlobalSettings = useCallback(() => setGlobalSettingsOpen(true), []);
  const closeGlobalSettings = useCallback(() => setGlobalSettingsOpen(false), []);

  /** 全局搜索弹层（Ctrl/Cmd+K；顶栏按钮是移动端入口）。 */
  const [paletteOpen, setPaletteOpen] = useState(false);
  const openPalette = useCallback(() => setPaletteOpen(true), []);
  const closePalette = useCallback(() => setPaletteOpen(false), []);
  const togglePalette = useCallback(() => setPaletteOpen((v) => !v), []);

  /** 项目文件浏览器（只读 modal）：全局搜索的文件结果与全项目浏览器共用。 */
  const [fileBrowser, setFileBrowser] = useState<{ projectId: number; path?: string } | null>(null);
  const openFileBrowser = useCallback((projectId: number, path?: string) => {
    setFileBrowser({ projectId, path });
  }, []);
  const closeFileBrowser = useCallback(() => setFileBrowser(null), []);

  /** 全项目文件浏览器（Ctrl+B / 顶栏按钮）：FileBrowserModal 的全项目模式。 */
  const [browserPickerOpen, setBrowserPickerOpen] = useState(false);
  const openBrowserPicker = useCallback(() => setBrowserPickerOpen(true), []);
  const closeBrowserPicker = useCallback(() => setBrowserPickerOpen(false), []);
  const toggleBrowserPicker = useCallback(() => setBrowserPickerOpen((v) => !v), []);

  /** 项目级 Web 终端（Web 预设下「在终端中打开」= Runtime Host 的 headless shell
   *  实例）：全屏弹层 = 终端 pane 的 overlay 面（可分屏/可弹出独立窗口），pane 头
   *  「—」把这块视图移出弹层，shell 进程照跑。pane 账在窗口级 store 里。 */
  const [overlayOpen, setOverlayOpen] = useState(false);
  const openOverlayPane = useCallback(
    (instanceId: string, label: string, autoCommand?: string, viewExit?: boolean) => {
      openPane({ instanceId, label, slot: 'overlay', initialCommand: autoCommand, viewExit });
      setOverlayOpen(true);
    },
    [],
  );
  const closeOverlay = useCallback(() => {
    closeExitedPanes('overlay');
    setOverlayOpen(false);
  }, []);

  const [remotePreviewOpen, setRemotePreviewOpen] = useState(false);
  const openRemotePreview = useCallback(() => setRemotePreviewOpen(true), []);
  const closeRemotePreview = useCallback(() => setRemotePreviewOpen(false), []);

  return useMemo(
    () => ({
      settingsOpen,
      settingsSection,
      openSettings,
      closeSettings,
      globalSettingsOpen,
      openGlobalSettings,
      closeGlobalSettings,
      paletteOpen,
      openPalette,
      closePalette,
      togglePalette,
      fileBrowser,
      openFileBrowser,
      closeFileBrowser,
      browserPickerOpen,
      openBrowserPicker,
      closeBrowserPicker,
      toggleBrowserPicker,
      overlayOpen,
      openOverlayPane,
      closeOverlay,
      remotePreviewOpen,
      openRemotePreview,
      closeRemotePreview,
    }),
    [
      settingsOpen,
      settingsSection,
      openSettings,
      closeSettings,
      globalSettingsOpen,
      openGlobalSettings,
      closeGlobalSettings,
      paletteOpen,
      openPalette,
      closePalette,
      togglePalette,
      fileBrowser,
      openFileBrowser,
      closeFileBrowser,
      browserPickerOpen,
      openBrowserPicker,
      closeBrowserPicker,
      toggleBrowserPicker,
      overlayOpen,
      openOverlayPane,
      closeOverlay,
      remotePreviewOpen,
      openRemotePreview,
      closeRemotePreview,
    ],
  );
}

export type DashboardDialogs = ReturnType<typeof useDashboardDialogs>;
