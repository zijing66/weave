/**
 * 独立对话组件（分屏第二批）：SessionMessages 的自包含包装——框架页（弹出窗）
 * 里渲染一扇对话所需的全部数据源都自己拉（capability / promptLimits 走 messaging
 * capabilities，中断直接走 api），不依赖 TasksPanel 的回调链，架构解耦。
 * 嵌入态右栏的对话仍由 TasksPanel 直挂 SessionMessages（共享同一条 SSE 与
 * Query 缓存域，两边天然同源）。
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { Loader2, X } from 'lucide-react';
import { cn } from '@/lib/utils';
import { useT } from '@/i18n/I18nProvider';
import { api } from '@/lib/api';
import type { MessagingCapability, PromptLimits } from '@/lib/api';
import { useActionFeedback, errorText } from '@/lib/action-feedback';
import { SessionMessages } from '../SessionMessages';
import { SessionScopeProvider, useSessionScope } from '../session-scope';
import { webTerminalAvailabilityOf } from '../conv-model';
import { clearPresence, setPresence } from '@/components/popup/core/presence';
import { useSessionGitForeground } from '@/hooks/use-session-git-foreground';

export function ConversationPane({
  sessionId,
  projectId,
  label,
  projectLabel,
  onClose,
  onFrameReclaim,
  headerCursor,
  initialTermInstance,
  onTermInstanceChange,
}: {
  sessionId: string;
  projectId: number;
  label: string;
  projectLabel: string;
  /** 关闭这扇 pane（头部右上角最右）：给了才摆关闭按钮。 */
  onClose?: () => void;
  /** 切回（头部右上角、关闭左侧）：视图归还主窗（主窗留空壳占位）。 */
  onFrameReclaim?: () => void;
  /** 头部拖拽把手 cursor（PaneFramePage 拖拽态驱动）。 */
  headerCursor?: 'grab' | 'grabbing';
  initialTermInstance?: string;
  onTermInstanceChange?: (instanceId: string | null) => void;
}) {
  // provider 包在 caps 判空之外：caps 拉取/失败不阻塞会话域首拉
  return (
    <SessionScopeProvider sessionId={sessionId}>
      <ConversationPaneInner
        sessionId={sessionId}
        projectId={projectId}
        label={label}
        projectLabel={projectLabel}
        onClose={onClose}
        onFrameReclaim={onFrameReclaim}
        headerCursor={headerCursor}
        initialTermInstance={initialTermInstance}
        onTermInstanceChange={onTermInstanceChange}
      />
    </SessionScopeProvider>
  );
}

function ConversationPaneInner({
  sessionId,
  projectId,
  label,
  projectLabel,
  onClose,
  onFrameReclaim,
  headerCursor,
  initialTermInstance,
  onTermInstanceChange,
}: {
  sessionId: string;
  projectId: number;
  label: string;
  projectLabel: string;
  onClose?: () => void;
  onFrameReclaim?: () => void;
  headerCursor?: 'grab' | 'grabbing';
  initialTermInstance?: string;
  onTermInstanceChange?: (instanceId: string | null) => void;
}) {
  const t = useT();
  const fb = useActionFeedback();
  useSessionGitForeground(projectId, [sessionId]);
  const scope = useSessionScope();
  const [caps, setCaps] = useState<{ capability: MessagingCapability; promptLimits: PromptLimits | null } | null>(
    null,
  );
  const webInstance = scope.sessionRow?.webInstanceId ?? null;
  const pidAlive = scope.sessionRow?.pidAlive ?? null;
  /** 会话行已不存在（被清扫/删除）：弹窗独立挂载，没人替它退场——自己认领空态。 */
  const sessionGone = scope.settled && scope.fetchError == null && scope.sessionRow == null;

  useEffect(() => {
    let alive = true;
    api
      .messagingCapabilities()
      .then((r) => {
        if (!alive) return;
        // 项目里同 harness 的能力行只有一份（矩阵按 harness 收敛）；拉不到就不
        // 渲染（对话面板自身对能力缺失有占位说明，不猜缺省）。
        const capability = r.capabilities[0] ?? null;
        if (capability) setCaps({ capability, promptLimits: r.promptLimits });
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [projectId, sessionId]);

  /** 停止会话：与 TasksPanel 同一端点（interrupt 域归 server，帧域知识不重复）。 */
  const onInterrupt = useCallback(
    (sid: string): void => {
      void fb.run(
        `interrupt:${sid}`,
        async () => {
          await api.interruptSession(sid);
        },
        { fail: (e) => t('tasks.stopFail', { error: errorText(e) }) },
      );
    },
    [fb, t],
  );
  const interruptStateOf = useCallback((sid: string) => fb.stateOf(`interrupt:${sid}`), [fb]);

  // 点终端 = 本扇就地切到 Web 终端覆盖视图（与主窗对话一致：只留标题行，终端
  // 盖住下方整块）；再点/收起回对话。不再是布局树加一格（用户裁决）。
  const [termInstance, setTermInstance] = useState<string | null>(initialTermInstance ?? null);
  const carryKey = `weave:pane-term-carry:${sessionId}`;
  const onTermChangeRef = useRef(onTermInstanceChange);
  onTermChangeRef.current = onTermInstanceChange;

  useEffect(() => {
    onTermChangeRef.current?.(termInstance);
  }, [termInstance]);

  useEffect(() => {
    const key = `conv:${sessionId}`;
    setPresence(key, termInstance ? [termInstance] : []);
    return () => clearPresence(key);
  }, [sessionId, termInstance]);

  const handleClose = useCallback((): void => {
    try {
      localStorage.removeItem(carryKey);
    } catch {
      /* ignore */
    }
    onClose?.();
  }, [carryKey, onClose]);

  const handleReclaim = useCallback((): void => {
    try {
      if (termInstance) localStorage.setItem(carryKey, termInstance);
      else localStorage.removeItem(carryKey);
    } catch {
      /* ignore */
    }
    onFrameReclaim?.();
  }, [carryKey, termInstance, onFrameReclaim]);

  if (sessionGone) {
    return (
      <div className="flex min-h-0 flex-1 flex-col">
        {/* 会话没了也得留头部：否则这扇 pane 没有关闭入口（框架页无外层窗头，
            最后一扇关掉才整窗收尾） */}
        <div
          className={cn(
            'flex shrink-0 items-center gap-2 border-b border-edge/[0.06] bg-neutral-900/80 px-2 py-1 text-10 text-neutral-500',
            headerCursor === 'grabbing' ? 'cursor-grabbing' : headerCursor === 'grab' ? 'cursor-grab' : null,
          )}
        >
          <span className="min-w-0 truncate">{label}</span>
          {onClose && (
            <button
              type="button"
              aria-label={t('tasks.paneClose')}
              onClick={onClose}
              className="ml-auto inline-flex shrink-0 items-center rounded p-1 text-neutral-400 transition-colors hover:bg-edge/[0.06] hover:text-neutral-200"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          )}
        </div>
        <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-1 text-xs text-neutral-600">
          <p>{t('tasks.paneSessionGone')}</p>
          <p className="text-10 text-neutral-700">{sessionId.slice(0, 8)}</p>
        </div>
      </div>
    );
  }

  if (!caps) {
    return (
      <div className="flex min-h-0 flex-1 items-center justify-center gap-1.5 text-xs text-neutral-600">
        <Loader2 className="h-3.5 w-3.5 animate-spin" />
        {t('hooks.loading')}
      </div>
    );
  }

  // 可用性照嵌入态同判据，但框架页只认 live（有活实例才贴得进来）：resume 要经
  // daemon 就地恢复，那条路在主窗——没活实例时置灰不摆假入口。
  const avail = webTerminalAvailabilityOf({
    webInstanceId: webInstance,
    pidAlive,
    transcriptPresent: null,
  });
  // 点终端 = 本扇就地切到 Web 终端覆盖视图（与主窗对话一致：只留标题行，终端
  // 盖住下方整块）；再点/收起回对话。不再是布局树加一格（用户裁决）。
  const webTerminal = {
    available: avail === 'live',
    reason: avail === 'busy' ? ('busy' as const) : avail === 'gone' ? ('gone' as const) : undefined,
    onOpen: () => webInstance && setTermInstance(webInstance),
  };

  return (
    <SessionMessages
      embedded
      sessionId={sessionId}
      projectId={projectId}
      label={label}
      projectLabel={projectLabel}
      capability={caps.capability}
      promptLimits={caps.promptLimits}
      minimized={false}
      onInterrupt={onInterrupt}
      interruptStateOf={interruptStateOf}
      webTerminal={webTerminal}
      onClose={handleClose}
      onFrameReclaim={handleReclaim}
      onFrameClose={handleClose}
      pane
      headerCursor={headerCursor}
      paneTerminal={termInstance ? { instanceId: termInstance, onClose: () => setTermInstance(null) } : null}
    />
  );
}
