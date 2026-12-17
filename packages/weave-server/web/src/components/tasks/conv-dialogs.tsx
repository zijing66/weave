import { X } from 'lucide-react';
import { api } from '@/lib/api';
import { errorText } from '@/lib/action-feedback';
import { useToast } from '@/components/Toast';
import { useT } from '@/i18n/I18nProvider';
import { Overlay } from '@/components/ui/overlay';
import { SessionChainPanel } from './SessionChainPanel';
import { SessionEditsDialog } from './SessionEditsDialog';
import { SessionUsageDialog } from './SessionUsageDialog';
import { SessionExtensionExecutionsDialog } from '@/components/extensions/SessionExtensionExecutionsDialog';
import { ShareDialog } from './ShareDialog';
import { RewindPicker } from './RewindPicker';
import { SideQuestionDialog } from './SideQuestionDialog';

/** 对话面板的会话级弹窗：改动汇总 / 用量 / 事件链（pane）/ 扩展执行日志 /
 *  只读分享 / 回退选择器 / 旁路会话。 */
export function ConvDialogs({
  sessionId,
  projectId,
  label,
  editsOpen,
  editsRange,
  onCloseEdits,
  usageOpen,
  usageRange,
  onCloseUsage,
  pane,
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
  editsOpen: boolean;
  editsRange: { since: string | null; until: string | null };
  onCloseEdits: () => void;
  usageOpen: boolean;
  usageRange: { since: string | null; until: string | null } | null;
  onCloseUsage: () => void;
  pane?: boolean;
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
  const { show } = useToast();
  return (
    <>
      {/* 改动汇总：默认这一轮的文件（取数归 harness 能力面，diff 在本页算） */}
      <SessionEditsDialog
        sessionId={sessionId}
        range={editsRange}
        open={editsOpen}
        onClose={onCloseEdits}
      />

      {/* 会话用量：各轮 token 计量（取数归 harness 能力面，纯只读）；
          默认只看右键那一轮（与改动汇总同一条轮界），「全部」在弹窗里切。 */}
      <SessionUsageDialog
        sessionId={sessionId}
        open={usageOpen}
        onClose={onCloseUsage}
        scope={usageRange}
      />

      {/* pane 形态的事件链弹窗：同一份 SessionChainPanel（数据自持），与主窗链弹窗同款 */}
      {pane && (
        <Overlay
          open={paneChainOpen}
          onClose={onClosePaneChain}
          zIndex={50}
          containerClassName="inset-0 flex items-center justify-center p-4"
          backdrop="bg-black/60"
        >
          <div className="flex h-[86%] w-full max-w-6xl flex-col overflow-hidden rounded-xl border border-edge/[0.08] bg-neutral-950 p-3 shadow-mac">
            <div className="flex shrink-0 items-center justify-end">
              <button
                type="button"
                aria-label={t('app.mobileDrawerClose')}
                onClick={onClosePaneChain}
                className="rounded-lg p-1.5 text-neutral-500 transition-colors hover:bg-neutral-800/60 hover:text-neutral-200"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <div className="flex min-h-0 flex-1 flex-col">
              <SessionChainPanel sessionId={sessionId} projectId={projectId} />
            </div>
          </div>
        </Overlay>
      )}

      {/* 扩展执行日志：生效绑定（叠加）+ 逐拍记录；SSE extension.execution 驱动刷新 */}
      <SessionExtensionExecutionsDialog
        sessionId={sessionId}
        projectId={projectId}
        open={extExecOpen}
        onClose={onCloseExtExec}
      />

      {/* 只读分享：创建链接 + 一次性密码 / 管理已有分享 */}
      {shareOpen && <ShareDialog sessionId={sessionId} onClose={onCloseShare} />}

      {/* 回退选择器（`/rewind`）：列表与范围都在这里选，服务端读屏驱动宿主面板 */}
      {rewindOpen && (
        <RewindPicker
          sessionId={sessionId}
          onClose={onCloseRewind}
          onDone={onRewindDone}
        />
      )}

      {/* 旁路会话（claude = /btw）：问句只有 weave 自己记，回答由采集事件认领回来。
          关弹窗即知会服务端发 Esc 收掉 TUI 里的 btw 面板（读屏验证；没关掉/失败都
          明说——静默会让面板滞留无解）。 */}
      {sideOpen && (
        <SideQuestionDialog
          sessionId={sessionId}
          label={label}
          onClose={() => {
            onCloseSide();
            void api
              .closeSideQuestion(sessionId)
              .then((r) => {
                if (r.confirmed === false) show('info', t('tasks.sideCloseUnconfirmed'));
              })
              .catch((err: unknown) => {
                show('error', t('tasks.sideCloseFailed', { error: errorText(err) }));
              });
          }}
        />
      )}
    </>
  );
}
