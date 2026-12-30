import { useCallback, useEffect, useState, useSyncExternalStore } from 'react';
import { aiStatus, type AiStatus } from '@/lib/ai';
import { registerInvalidator } from '@/lib/sse';
import { DanmakuWallPanel } from '@/components/share/DanmakuWallPanel';
import { TransferPanel } from '@/components/TransferPanel';
import { openPreviewWall } from '@/components/preview-wall-store';
import { usePreviewTargets } from '@/lib/preview-targets-store';
import { previewableTargetCount } from '@/components/preview/preview-target';
import { AiAssistantFab } from '@/components/ai-assistant/AiAssistantFab';
import { AiChatPanel } from '@/components/ai-assistant/AiChatPanel';
import {
  closeTransferPanel,
  openTransferPanel,
  subscribeTransferPanel,
  transferPanelSnapshot,
} from '@/lib/transfer-panel';

/**
 * 右下角浮球与面板组：预览墙、传输（下载/发送接收）、弹幕墙、AI 助手。
 * 传输与下载不依赖 AI 配置；AI 项仅在配置齐时出现。
 *
 * 反馈口径：失败走 toast（不静默）；发送中按钮变「停止」（AbortController）——
 * 这是长动作而非一次性动作，故不用 useActionFeedback 的三态。
 */
export function AiAssistant() {
  const { targets: previewTargets } = usePreviewTargets();
  const previewCount = previewableTargetCount(previewTargets);
  const [status, setStatus] = useState<AiStatus | null>(null);
  const [wallOpen, setWallOpen] = useState(false);
  const [open, setOpen] = useState(false);
  const panel = useSyncExternalStore(
    subscribeTransferPanel,
    transferPanelSnapshot,
    transferPanelSnapshot,
  );
  const aiEnabled = status?.configured === true;

  const refreshStatus = useCallback(() => {
    aiStatus()
      .then(setStatus)
      .catch(() => {
        // 探不到状态（daemon 未起）→ 不显示 AI 项，不打扰
      });
  }, []);

  useEffect(() => {
    refreshStatus();
  }, [refreshStatus]);
  // 设置保存后重探（服务端推 invalidate('settings') 帧）
  useEffect(() => registerInvalidator('settings', refreshStatus), [refreshStatus]);
  useEffect(() => {
    if (!panel.open) return;
    setOpen(false);
    setWallOpen(false);
  }, [panel.open]);

  return (
    <>
      <AiAssistantFab
        previewCount={previewCount}
        aiEnabled={aiEnabled}
        onOpenPreview={() => {
          closeTransferPanel();
          setOpen(false);
          setWallOpen(false);
          openPreviewWall();
        }}
        onOpenClip={() => {
          setOpen(false);
          setWallOpen(false);
          openTransferPanel('downloads');
        }}
        onOpenWall={() => {
          closeTransferPanel();
          setOpen(false);
          setWallOpen(true);
        }}
        onOpenAi={() => {
          closeTransferPanel();
          setWallOpen(false);
          setOpen(true);
        }}
        onCollapsePanels={() => {
          setOpen(false);
          setWallOpen(false);
          closeTransferPanel();
        }}
      />
      {wallOpen && <DanmakuWallPanel onClose={() => setWallOpen(false)} />}
      {panel.open && <TransferPanel onClose={closeTransferPanel} />}
      <AiChatPanel open={open} onClose={() => setOpen(false)} docsFound={status?.docsFound ?? false} />
    </>
  );
}
