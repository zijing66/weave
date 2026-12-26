import { memo } from 'react';
import type { ProjectRow } from '@/lib/api';
import { SettingsModal } from '@/components/SettingsModal';
import { GlobalSettingsModal } from '@/components/GlobalSettingsModal';
import { CommandPalette } from '@/components/CommandPalette';
import { FileBrowserModal } from '@/components/FileBrowserModal';
import { TerminalPanesOverlay } from '@/components/tasks/term-panes/TerminalPanes';
import { RemotePreviewPicker } from '@/components/RemotePreviewPicker';
import { PreviewWall } from '@/components/PreviewWall';
import { PopupWindowChooser } from '@/components/popup/compose/PopupWindowChooser';
import { AiAssistant } from '@/components/AiAssistant';
import { DanmakuOverlay } from '@/components/share/DanmakuOverlay';
import { addPreviewTarget } from '@/components/preview-wall-store';
import type { DashboardDialogs } from './use-dashboard-dialogs';

/** Dashboard 全局弹层/浮层的组合根：设置、命令面板、文件浏览器、终端 overlay、
 *  远程预览选择器、实时画面墙、弹窗选择器、AI 助手、弹幕层。 */
export const GlobalModals = memo(function GlobalModals({
  dialogs,
  projects,
  selected,
}: {
  dialogs: DashboardDialogs;
  projects: ProjectRow[];
  selected: ProjectRow | null;
}) {
  return (
    <>
      <SettingsModal
        open={dialogs.settingsOpen}
        initialSection={dialogs.settingsSection}
        onClose={dialogs.closeSettings}
      />
      <GlobalSettingsModal
        open={dialogs.globalSettingsOpen}
        onClose={dialogs.closeGlobalSettings}
      />
      <CommandPalette
        open={dialogs.paletteOpen}
        onClose={dialogs.closePalette}
        onOpenFile={({ projectId, path }) => dialogs.openFileBrowser(projectId, path)}
      />
      {/* 项目文件浏览器（只读）：定位信息随打开时的项目名现查（projects 已在手） */}
      {dialogs.fileBrowser && (
        <FileBrowserModal
          projectId={dialogs.fileBrowser.projectId}
          projectName={projects.find((p) => p.id === dialogs.fileBrowser!.projectId)?.name ?? ''}
          path={dialogs.fileBrowser.path}
          onClose={dialogs.closeFileBrowser}
        />
      )}
      {/* 全项目文件浏览器：FileBrowserModal 的全项目模式——中栏第一屏列项目
          （顺序与左栏一致），点项目就地切进；归档的不列（浏览的是工作区文件）。
          初始聚焦 = 打开时所在的项目页面（从哪进聚焦谁），全局视图无选中才回落
          第一个活跃项目。 */}
      {dialogs.browserPickerOpen && (
        <FileBrowserModal
          projectId={selected?.id ?? projects.find((p) => !p.archivedAt)?.id ?? 0}
          projectName={selected?.name ?? projects.find((p) => !p.archivedAt)?.name ?? ''}
          projects={projects.filter((p) => !p.archivedAt)}
          onClose={dialogs.closeBrowserPicker}
        />
      )}
      {/* 项目级 Web 终端（Web 预设的「在终端中打开」）与启动条目的终端：全屏弹层 =
          overlay pane 面（主窗内可分屏），里面只有终端。这一层只隐藏、不结束进程，
          按钮一律「—」：pane 头「—」把这块终端移出这一层（进程照跑，再看它走启动
          菜单 / 终端卡片列表），弹层右上角「—」收起整个弹层（在跑的 pane 账保留，
          再点终端按钮即恢复）。实例正常退出（码 0）pane 即移除；异常退出/实例失联
          保留退出现场（pane 头 X 关闭，弹层收起时清掉；「查看退出现场」同此）。真正
          停掉进程在启动菜单的「停止」/ 终端卡片列表的 X。 */}
      <TerminalPanesOverlay open={dialogs.overlayOpen} onClose={dialogs.closeOverlay} />
      <RemotePreviewPicker
        open={dialogs.remotePreviewOpen}
        onPick={(target) => {
          dialogs.closeRemotePreview();
          addPreviewTarget(target);
        }}
        onClose={dialogs.closeRemotePreview}
      />
      {/* 实时画面墙（监控大屏）：全机目标统一在这里看，入口在右下角浮球 */}
      <PreviewWall />
      <PopupWindowChooser />
      {/* 右下角 AI 助手（配置齐才显示按钮；系统上下文由服务端注入） */}
      <AiAssistant />
      {/* 全屏弹幕层（B 站式氛围件）：分享弹幕全网可见，随机轨道横飞不挡操作 */}
      <DanmakuOverlay />
    </>
  );
});
