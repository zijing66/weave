import { useEffect, useState } from 'react';
import { AlertTriangle, ExternalLink, Loader2, X } from 'lucide-react';
import {
  type MessagingCapability,
  type PendingQuestionEntry,
  type PromptLimits,
  type SessionRow,
} from '@/lib/api';
import type { ActionState } from '@/lib/feedback-core';
import { useT } from '@/i18n/I18nProvider';
import { cn } from '@/lib/utils';
import { sessionLabel } from '@/lib/hook-payload';
import { useBackPop } from '@/lib/back-pop';
import { Overlay } from '@/components/ui/overlay';
import { Tooltip } from '@/components/ui/tooltip';
import { focusPopupRecord } from '@/components/popup/core/open';
import type { PopupWindowRecord } from '@/components/popup/core/types';
import { SessionMessages } from '../SessionMessages';
import { SessionChainPanel } from '../SessionChainPanel';
import { SessionStatusIcon } from '../SessionStatusIcon';
import type { SessionStatus } from '../session-status';
import type { ConvTarget, PoppedConvs } from './use-conversations';

export function TasksDetailPane({
  selectedId,
  projectId,
  projectLabel,
  selectedRow,
  convs,
  poppedConvs,
  popupWindows,
  promptLimits,
  questionOf,
  onOpenAnswer,
  onInterrupt,
  interruptStateOf,
  webTerminalEntry,
  handleClosePane,
  popoutConversation,
  reclaimConversation,
  hasConv,
  messagingCaps,
  startupSelected,
  promotedId,
  paneHidden = false,
}: {
  selectedId: string | null;
  projectId: number;
  projectLabel: string;
  selectedRow: SessionRow | undefined;
  convs: ReadonlyMap<string, ConvTarget>;
  poppedConvs: PoppedConvs;
  popupWindows: PopupWindowRecord[];
  promptLimits: PromptLimits | null;
  questionOf: (sessionId: string) => PendingQuestionEntry | undefined;
  onOpenAnswer: (sessionId: string) => void;
  onInterrupt: (sessionId: string) => void;
  interruptStateOf: (sessionId: string) => ActionState;
  webTerminalEntry: (sessionId: string) => { available: boolean; reason?: 'busy' | 'gone'; onOpen: () => void } | null;
  handleClosePane: (sessionId: string) => void;
  popoutConversation: (sessionId: string) => void;
  reclaimConversation: (sessionId: string) => void;
  hasConv: boolean;
  messagingCaps: MessagingCapability[] | null;
  startupSelected: SessionRow | undefined;
  promotedId: string | null;
  /** 移动端抽屉收起时右栏整体隐藏（组件不卸）：对话据此进入「藏起来」态，
   *  重新展开时触发最新页校验。 */
  paneHidden?: boolean;
}) {
  const t = useT();
  /** 事件链弹窗：右栏被对话占着时从对话头部那枚按钮开（右栏没对话面时事件链仍在原位）。 */
  const [chainDialog, setChainDialog] = useState(false);
  useBackPop(chainDialog, () => {
    setChainDialog(false);
    return true;
  });
  // 对话面没了（换到没有对话面的会话）就收掉事件链弹窗，别让它挂在那儿
  useEffect(() => {
    if (!hasConv) setChainDialog(false);
  }, [hasConv]);

  return (
    <div className="flex min-w-0 min-h-0 flex-1 flex-col">
      {/* Web 终端（panel 面）渲染在对话气泡区内（SessionMessages 覆盖层），头部/输入区照常。 */}
      {/* 双开告警：选中会话有多个活实例（Web 终端 PTY + 外部终端 resume）——
          两份进程写同一份转录。处置只给「关闭 Web 实例」：外部那个不是 weave
          起的进程，不碰；关完这里自然消失（下一拍 /sessions 带回新计数）。 */}
      {(() => {
        const row = selectedRow;
        if (!row || (row.liveInstances ?? 0) <= 1) return null;
        return (
          <div className="mb-1 flex shrink-0 flex-wrap items-center gap-2 rounded-md border border-red-400/30 bg-red-500/10 px-2 py-1.5 text-11 text-red-200">
            <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-red-300" />
            <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">
              {t('tasks.duplicateInstancesHint', { n: row.liveInstances ?? 0 })}
            </span>
            {row.webInstanceId && (
              <button
                type="button"
                onClick={() => handleClosePane(row.sessionId)}
                className="shrink-0 rounded border border-red-400/40 bg-red-500/10 px-2 py-0.5 text-11 text-red-200 transition-colors hover:bg-red-500/20"
              >
                {t('tasks.closeWebInstance')}
              </button>
            )}
          </div>
        );
      })()}
      {/* 已挂载的对话全在（非选中项只藏不卸，草稿与已选图片都还在） */}
      <div className="flex min-h-0 min-w-0 flex-1 flex-col">
        {/* 已弹出到独立框架页的对话：占位条 + 切回（对话本体藏不卸，切回零重放）。
            与对话同生命周期——只随**选中的那个**会话显形，切走即让位。 */}
        {selectedId && poppedConvs[selectedId] && (
          <div
            key={selectedId}
            className="flex min-h-0 flex-1 flex-col items-center justify-center gap-2 rounded-md border border-dashed border-edge/[0.12] text-xs text-neutral-500"
          >
            <span className="flex items-center gap-1.5">
              <ExternalLink className="size-3.5 text-neutral-600" />
              {poppedConvs[selectedId]!.label} · {t('tasks.convPoppedOut')}
            </span>
            <span className="flex items-center gap-1.5">
              <button
                type="button"
                onClick={() => {
                  const popped = poppedConvs[selectedId]!;
                  const record = popupWindows.find((r) => r.windowId === popped.windowId);
                  if (record) focusPopupRecord(record, `conversation:${selectedId}`);
                }}
                className="shrink-0 rounded bg-emerald-500/20 px-2 py-0.5 text-xs text-emerald-300 transition-colors hover:bg-emerald-500/30"
              >
                {t('tasks.paneFocus')}
              </button>
              <button
                type="button"
                onClick={() => reclaimConversation(selectedId)}
                className="shrink-0 rounded bg-blue-500/20 px-2 py-0.5 text-xs text-blue-300 transition-colors hover:bg-blue-500/30"
              >
                {t('tasks.paneReclaim')}
              </button>
            </span>
          </div>
        )}
        {[...convs.values()].map((c) => (
          <SessionMessages
            key={c.sessionId}
            embedded
            sessionId={c.sessionId}
            projectId={c.projectId}
            label={c.label}
            projectLabel={projectLabel}
            capability={c.capability}
            promptLimits={promptLimits}
            minimized={paneHidden || c.sessionId !== selectedId || poppedConvs[c.sessionId] != null}
            poppedOut={poppedConvs[c.sessionId] != null}
            answerPending={!!questionOf(c.sessionId)}
            onOpenAnswer={() => onOpenAnswer(c.sessionId)}
            onInterrupt={onInterrupt}
            interruptStateOf={interruptStateOf}
            onOpenChain={() => setChainDialog(true)}
            webTerminal={webTerminalEntry(c.sessionId)}
            onPopout={poppedConvs[c.sessionId] ? undefined : () => popoutConversation(c.sessionId)}
          />
        ))}
        {/* 能力矩阵在途时不摆事件链（openConv 还挂不上对话，摆了必闪一拍）；
            就绪后解不出能力的会话才真回落到事件链。对话已弹出（占位条在）不摆
            ——对话存在，只是不在主窗，加载/事件链与占位条并列会把右栏劈成两半。
            新建会话绑定落地前（选中还是未跟移的启动条目）同样不摆——事件链对
            instanceId 恒空，那个空态是残留（2026-12-10 用户裁决），loading 等对话。 */}
        {!hasConv && !(selectedId && poppedConvs[selectedId]) &&
          (messagingCaps === null || (startupSelected !== null && promotedId === null) ||
          (promotedId !== null && promotedId !== selectedId) ? (
            <p className="flex min-h-0 flex-1 items-center justify-center gap-1.5 text-xs text-neutral-600">
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
              {t('hooks.loading')}
            </p>
          ) : (
            <SessionChainPanel sessionId={selectedId ?? ''} projectId={projectId} />
          ))}
      </div>

      {/* 事件链弹窗：右栏被对话占着时从这里看（右栏没有对话面时事件链仍在原位）。
          z-50 压在 <lg 的全屏右栏（z-40）之上；作答弹窗 z-60 又在它之上。 */}
      <Overlay
        open={chainDialog && hasConv}
        onClose={() => setChainDialog(false)}
        dismissible={false}
        closeOnBackdrop
        zIndex={50}
        containerClassName="inset-0 flex items-center justify-center p-4"
        backdrop="bg-black/60"
      >
        <div className="flex h-[86%] w-full max-w-6xl flex-col overflow-hidden rounded-xl border border-edge/[0.08] bg-neutral-950 p-3 shadow-mac">
          <div className="flex shrink-0 items-center justify-end">
            <Tooltip label={t('app.mobileDrawerClose')} side="top">
              <button
                type="button"
                aria-label={t('app.mobileDrawerClose')}
                onClick={() => setChainDialog(false)}
                className="rounded-lg p-1.5 text-neutral-500 transition-colors hover:bg-neutral-800/60 hover:text-neutral-200"
              >
                <X className="h-4 w-4" />
              </button>
            </Tooltip>
          </div>
          <div className="flex min-h-0 flex-1 flex-col">
            <SessionChainPanel sessionId={selectedId ?? ''} projectId={projectId} />
          </div>
        </div>
      </Overlay>
    </div>
  );
}

/** <lg：点会话 → 右栏全屏右侧滑出（同 paneEl），收起回列表。收起只藏不卸
    ——挂载态跟着走，再展开时草稿与已选图片都还在。 */
export function TasksMobileDrawer({
  selectedId,
  selectedRow,
  activeStatus,
  paneOpen,
  onClose,
  children,
}: {
  selectedId: string;
  selectedRow: SessionRow | undefined;
  activeStatus: SessionStatus;
  paneOpen: boolean;
  onClose: () => void;
  children: React.ReactNode;
}) {
  const t = useT();
  return (
    <Overlay
      open
      onClose={onClose}
      dismissible={false}
      backdrop={false}
      zIndex={40}
      containerClassName={cn('inset-0 z-40', !paneOpen && 'hidden')}
      className="contents"
    >
      <div className="absolute inset-0 flex flex-col bg-neutral-950 drawer-right">
        <div className="h-11 shrink-0 flex items-center gap-2 px-4 border-b border-edge/[0.06] frosted">
          <span className="truncate text-sm font-semibold text-neutral-200">
            {sessionLabel(selectedRow?.title ?? null, selectedId)}
          </span>
          {selectedRow?.harness && (
            <span className="shrink-0">
              <SessionStatusIcon status={activeStatus} harness={selectedRow.harness} />
            </span>
          )}
          <Tooltip label={t('app.mobileDrawerClose')} className="ml-auto" side="top">
            <button
              onClick={onClose}
              className="rounded-lg p-1.5 text-neutral-500 hover:text-neutral-200 hover:bg-neutral-800/60 transition-colors"
            >
              <X className="h-4 w-4" />
            </button>
          </Tooltip>
        </div>
        <div className="flex min-h-0 flex-1 flex-col p-3">{children}</div>
      </div>
    </Overlay>
  );
}
