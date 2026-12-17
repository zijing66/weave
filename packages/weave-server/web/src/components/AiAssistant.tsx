import { useCallback, useEffect, useState } from 'react';
import { aiStatus, type AiStatus } from '@/lib/ai';
import { registerInvalidator } from '@/lib/sse';
import { DanmakuWallPanel } from '@/components/share/DanmakuWallPanel';
import { ClipboardTransferPanel } from '@/components/ClipboardTransferPanel';
import { openPreviewWall } from '@/components/preview-wall-store';
import { usePreviewTargets } from '@/lib/preview-targets-store';
import { previewableTargetCount } from '@/components/preview/preview-target';
import { AiAssistantFab } from '@/components/ai-assistant/AiAssistantFab';
import { AiChatPanel } from '@/components/ai-assistant/AiChatPanel';

/**
 * 右下角 AI 助手浮层：**配置齐（地址 + 模型 + key）才出现按钮**，点开是与 weave
 * 资料对话的流式弹窗。系统上下文（功能文档 + 内置技能）由服务端注入，前端只发
 * 会话历史——密钥与资料都不经浏览器。
 *
 * 反馈口径：失败走 toast（不静默）；发送中按钮变「停止」（AbortController）——
 * 这是长动作而非一次性动作，故不用 useActionFeedback 的三态。
 */
export function AiAssistant() {
  const { targets: previewTargets } = usePreviewTargets();
  const previewCount = previewableTargetCount(previewTargets);
  const [status, setStatus] = useState<AiStatus | null>(null);
  const [wallOpen, setWallOpen] = useState(false);
  const [clipOpen, setClipOpen] = useState(false);
  const [open, setOpen] = useState(false);

  const refreshStatus = useCallback(() => {
    aiStatus()
      .then(setStatus)
      .catch(() => {
        // 探不到状态（daemon 未起）→ 不显示按钮，不打扰
      });
  }, []);

  useEffect(() => {
    refreshStatus();
  }, [refreshStatus]);
  // 设置保存后重探（服务端推 invalidate('settings') 帧）
  useEffect(() => registerInvalidator('settings', refreshStatus), [refreshStatus]);

  if (status?.configured !== true) return null;

  return (
    <>
      <AiAssistantFab
        previewCount={previewCount}
        onOpenPreview={openPreviewWall}
        onOpenClip={() => setClipOpen(true)}
        onOpenWall={() => setWallOpen(true)}
        onOpenAi={() => setOpen(true)}
        onCollapsePanels={() => {
          setOpen(false);
          setWallOpen(false);
          setClipOpen(false);
        }}
      />
      {wallOpen && <DanmakuWallPanel onClose={() => setWallOpen(false)} />}
      {clipOpen && <ClipboardTransferPanel onClose={() => setClipOpen(false)} />}
      <AiChatPanel open={open} onClose={() => setOpen(false)} docsFound={status.docsFound} />
    </>
  );
}
