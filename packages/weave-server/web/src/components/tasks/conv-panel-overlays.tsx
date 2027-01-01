import { useMemo } from 'react';
import type { MessagingCapability, PendingQuestionEntry, ProjectRow, SessionRow, UploadFile } from '@/lib/api';
import { useSessionProjectContext } from '@/hooks/use-session-project-context';
import type { PickerProject } from './FilePicker';
import type { ActionFeedback } from '@/lib/action-feedback';
import { useT } from '@/i18n/I18nProvider';
import type { SessionStatus } from './session-status';
import type { FederatedPeerBucket } from './federation-buckets';
import type { ConvEntry } from './conv-model';
import type { ConvMenu } from './conv-widgets';
import type { PickTarget } from './FilePicker';
import type { useDraftEditor } from './use-draft-editor';
import { ConfirmDialog } from '@/components/ConfirmDialog';
import { FilePicker } from './FilePicker';
import { SessionShuttlePicker } from './SessionShuttlePicker';
import { ConvMenuPortal } from './conv-menu';
import { ConvLightbox } from './conv-lightbox';
import { ConvPaneAnswer } from './conv-pane-answer';
import { ConvDialogs } from './conv-dialogs';

/** 对话面板的浮层集合：右键/分享菜单、大图、两枚确认框、pane 就地作答、
 *  文件引用选择器、`#` 会话穿梭选择器与会话级弹窗。 */
export function ConvPanelOverlays({
  sessionId,
  projectId,
  label,
  projectLabel,
  pane,
  capability,
  menu,
  menuEntry,
  onEnterSelect,
  onOpenEdits,
  onOpenUsage,
  onCopyPicked,
  onShareImage,
  onExportMarkdown,
  onExportHtml,
  shareViaSheet,
  lightbox,
  setLightbox,
  confirming,
  setConfirming,
  onClose,
  confirmMode,
  setConfirmMode,
  cycleMode,
  paneEntry,
  paneAnswerOpen,
  setPaneAnswerOpen,
  fb,
  refreshRow,
  picker,
  closePicker,
  insertRefs,
  sessionPickerOpen,
  shuttleCandidates,
  shuttleProjects,
  statuses,
  shuttleProjectId,
  federatedPeers,
  onShuttlePick,
  onShuttlePickBatch,
  onShuttlePickProject,
  onShuttlePickProjectsBatch,
  superagentTitle,
  closeSessionPicker,
  editsOpen,
  editsRange,
  onCloseEdits,
  usageOpen,
  usageRange,
  onCloseUsage,
  paneChainOpen,
  onClosePaneChain,
  extExecOpen,
  onCloseExtExec,
  shareOpen,
  onCloseShare,
  rewindOpen,
  onCloseRewind,
  onRewindDone,
  sideOpen,
  onCloseSide,
}: {
  sessionId: string;
  projectId: number;
  label: string;
  projectLabel: string;
  pane?: boolean;
  capability: MessagingCapability;
  menu: ConvMenu | null;
  menuEntry: ConvEntry | undefined;
  onEnterSelect: (key: string) => void;
  onOpenEdits: (key: string) => void;
  onOpenUsage: (key: string) => void;
  onCopyPicked: () => void;
  onShareImage: (to: 'clipboard' | 'share' | 'download') => void;
  onExportMarkdown: () => void;
  onExportHtml: () => void;
  shareViaSheet: () => boolean;
  lightbox: UploadFile | null;
  setLightbox: (file: UploadFile | null) => void;
  confirming: boolean;
  setConfirming: (confirming: boolean) => void;
  onClose?: () => void;
  confirmMode: boolean;
  setConfirmMode: (open: boolean) => void;
  cycleMode: () => void;
  paneEntry: PendingQuestionEntry | null;
  paneAnswerOpen: boolean;
  setPaneAnswerOpen: (open: boolean) => void;
  fb: ActionFeedback;
  refreshRow?: () => Promise<void>;
  picker: { chip: HTMLElement | null; initial?: PickTarget } | null;
  closePicker: () => void;
  insertRefs: ReturnType<typeof useDraftEditor>['insertRefs'];
  sessionPickerOpen: boolean;
  shuttleCandidates: SessionRow[];
  shuttleProjects: ProjectRow[];
  statuses: ReadonlyMap<string, SessionStatus>;
  shuttleProjectId: number;
  federatedPeers?: ReadonlyArray<FederatedPeerBucket>;
  onShuttlePick: (sessionId: string, name: string) => void;
  onShuttlePickBatch?: (picked: ReadonlyArray<{ sessionId: string; name: string }>) => void;
  onShuttlePickProject?: (projectId: number, name: string) => void;
  onShuttlePickProjectsBatch?: (picked: ReadonlyArray<{ projectId: number; name: string }>) => void;
  superagentTitle?: boolean;
  closeSessionPicker: () => void;
  editsOpen: boolean;
  editsRange: { since: string | null; until: string | null };
  onCloseEdits: () => void;
  usageOpen: boolean;
  usageRange: { since: string | null; until: string | null } | null;
  onCloseUsage: () => void;
  paneChainOpen: boolean;
  onClosePaneChain: () => void;
  extExecOpen: boolean;
  onCloseExtExec: () => void;
  shareOpen: boolean;
  onCloseShare: () => void;
  rewindOpen: boolean;
  onCloseRewind: () => void;
  onRewindDone: (prompt: string, cleared: boolean) => void;
  sideOpen: boolean;
  onCloseSide: () => void;
}) {
  const t = useT();
  const pickerContext = useSessionProjectContext(
    sessionId,
    picker != null && superagentTitle === true,
  );
  const pickerProjects = useMemo<PickerProject[] | undefined>(() => {
    if (!superagentTitle) return undefined;
    const out: PickerProject[] = [];
    const seen = new Set<number>();
    const add = (id: number, name: string | null, root: string | null | undefined, available: boolean): void => {
      if (seen.has(id) || !available) return;
      seen.add(id);
      out.push({
        projectId: id,
        name: name ?? `#${id}`,
        rootId: 'main',
        ...(root ? { rootLabel: root } : {}),
        available: true,
      });
    };
    const host = shuttleProjects.find((p) => p.id === projectId);
    add(projectId, host?.name ?? projectLabel, host?.path, true);
    const view = pickerContext.data;
    if (view?.primary) add(view.primary.id, view.primary.name, view.primary.root, view.primary.available);
    for (const row of view?.projects ?? []) add(row.id, row.name, row.root, row.available);
    return out;
  }, [superagentTitle, shuttleProjects, projectId, projectLabel, pickerContext.data]);
  const pickerActiveProjectId =
    pickerContext.data?.primary?.available && pickerContext.data.primary != null
      ? pickerContext.data.primary.id
      : projectId;
  return (
    <>
      {menu && (
        <ConvMenuPortal
          menu={menu}
          menuEntry={menuEntry}
          onEnterSelect={onEnterSelect}
          onOpenEdits={onOpenEdits}
          onOpenUsage={onOpenUsage}
          onCopyPicked={onCopyPicked}
          onShareImage={onShareImage}
          onExportMarkdown={onExportMarkdown}
          onExportHtml={onExportHtml}
          shareViaSheet={shareViaSheet}
        />
      )}

      {/* 大图（缩略图点击）：滚轮/双指缩放 + 拖拽平移 + 重置按钮（ImageLightbox）；
          点空白/关钮即收；拖角/菜单同在 z-60 之上，别被压住 */}
      <ConvLightbox file={lightbox} onClose={() => setLightbox(null)} />

      {/* 关闭确认（非原生）：挂在面板内——面板自己 stopPropagation，
          点确认框的任何一处都不会被背后的遮罩当成「点外面即关」。 */}
      <ConfirmDialog
        open={confirming}
        title={t('tasks.msgCloseConfirmTitle')}
        message={t('tasks.msgCloseConfirm')}
        confirmLabel={t('tasks.messagesClose')}
        onConfirm={() => onClose?.()}
        onClose={() => setConfirming(false)}
      />

      {/* 切模式确认：同上一份弹窗范式（z-50 同层，后渲染的那扇在上）。 */}
      <ConfirmDialog
        open={confirmMode}
        title={t('tasks.modeConfirmTitle')}
        message={t('tasks.modeConfirm')}
        confirmLabel={t('tasks.modeConfirmAction')}
        onConfirm={cycleMode}
        onClose={() => setConfirmMode(false)}
      />

      {/* pane 形态的就地作答弹窗：与主窗（SessionList 挂的那扇）同一组件，
          数据与提交全走独立 API——作答完成重拉清单，待答面没了弹窗自关。 */}
      <ConvPaneAnswer
        sessionId={sessionId}
        label={label}
        entry={paneEntry}
        open={!!pane && paneAnswerOpen}
        onClose={() => setPaneAnswerOpen(false)}
        fb={fb}
        refreshRow={refreshRow}
      />

      {/* 文件引用选择器：选中的表达式由服务端按 harness 文法算好，这里只管贴进输入框；
          带着 `chip` 来的那次是「改这枚胶囊」，落定就地替换 */}
      {picker && (
        <FilePicker
          sessionId={sessionId}
          projectId={projectId}
          rootLabel={projectLabel}
          linesSupported={capability.pathRefLines}
          dirSupported={capability.pathRefKinds.includes('dir')}
          projects={pickerProjects}
          activeProjectId={pickerActiveProjectId}
          initial={picker.initial}
          onPick={insertRefs}
          onClose={closePicker}
        />
      )}

      {/* 会话穿梭选择器（`#` 触发）：挑一个目标会话插成胶囊——发送仍是本会话的
          普通 prompt（胶囊序列化成 `#<名>` 收件人标注），由模型自己转发。候选 =
          全部会话，排除当前会话（自己引用自己没有意义）。 */}
      {sessionPickerOpen && (
        <SessionShuttlePicker
          sessions={shuttleCandidates}
          projects={shuttleProjects}
          statuses={statuses}
          currentProjectId={shuttleProjectId}
          federatedPeers={federatedPeers}
          onPick={onShuttlePick}
          onPickBatch={onShuttlePickBatch}
          onPickProject={onShuttlePickProject}
          onPickProjectsBatch={onShuttlePickProjectsBatch}
          superagentTitle={superagentTitle}
          onClose={closeSessionPicker}
        />
      )}

      <ConvDialogs
        sessionId={sessionId}
        projectId={projectId}
        label={label}
        editsOpen={editsOpen}
        editsRange={editsRange}
        onCloseEdits={onCloseEdits}
        usageOpen={usageOpen}
        usageRange={usageRange}
        onCloseUsage={onCloseUsage}
        pane={pane}
        paneChainOpen={paneChainOpen}
        onClosePaneChain={onClosePaneChain}
        extExecOpen={extExecOpen}
        onCloseExtExec={onCloseExtExec}
        shareOpen={shareOpen}
        onCloseShare={onCloseShare}
        rewindOpen={rewindOpen}
        onCloseRewind={onCloseRewind}
        onRewindDone={onRewindDone}
        sideOpen={sideOpen}
        onCloseSide={onCloseSide}
      />
    </>
  );
}
