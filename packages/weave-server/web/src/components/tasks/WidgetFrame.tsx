import { useCallback, useEffect, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { api, ApiError } from '@/lib/api';
import type { WidgetBinding, WidgetDownloadFile } from '@/lib/api';
import { ConfirmDialog } from '@/components/ConfirmDialog';
import { themeVarsOf } from '@/lib/visualization';
import {
  HOST_DISPLAY_MODES,
  WIDGET_INLINE_DEFAULT_HEIGHT,
  clampWidgetInlineHeight,
  materializeWidget,
  mcpAppsInitializeResult,
  widgetMessageContentOf,
  widgetToolResultNotifyParams,
} from '@/lib/widget-runtime';
import { useTheme } from '@/lib/theme';
import { useT } from '@/i18n/I18nProvider';
import { cn } from '@/lib/utils';

/**
 * MCP App widget 帧：气泡内联 / 右栏固定面板共用。只走 MCP Apps 标准 JSON-RPC 2.0 桥
 * （2026-01-26）；沙箱只有 allow-scripts。
 */

export interface WidgetFrameProps {
  binding: WidgetBinding;
  sessionId: string;
  harness: string;
  projectId: number;
  /** 实际宿主展示形态：会话气泡内联 = inline；右栏固定/常驻 = pip。 */
  displayMode?: 'inline' | 'pip';
  /** 历史/已提交实例：只读快照，禁止副作用桥接方法。 */
  readOnly?: boolean;
}

export function WidgetFrame({
  binding,
  sessionId,
  harness,
  projectId,
  displayMode = 'inline',
  readOnly = false,
}: WidgetFrameProps) {
  const t = useT();
  const theme = useTheme();
  const queryClient = useQueryClient();
  const widget = binding.widget!;
  const hostMode = displayMode;
  const [html, setHtml] = useState<string | null>(null);
  const [connectDomains, setConnectDomains] = useState<string[]>([]);
  const [doc, setDoc] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [nonce, setNonce] = useState(0);
  const [inlineHeight, setInlineHeight] = useState(WIDGET_INLINE_DEFAULT_HEIGHT);
  const [widgetReady, setWidgetReady] = useState(false);
  const [downloadFiles, setDownloadFiles] = useState<WidgetDownloadFile[] | null>(null);
  const [localConsumed, setLocalConsumed] = useState(false);
  const frameRef = useRef<HTMLIFrameElement | null>(null);
  const lastWindowRef = useRef<Window | null>(null);
  const pendingDownloadRef = useRef<{ id: unknown; files: WidgetDownloadFile[] } | null>(null);
  const bindingRef = useRef(binding);
  const themeRef = useRef(theme);
  const sessionRef = useRef(sessionId);
  const sentInputRef = useRef(false);
  const sentResultRef = useRef<string | null>(null);
  const displayModeRef = useRef<'inline' | 'pip'>(hostMode);
  const readOnlyRef = useRef(readOnly);
  const effectiveReadOnly = readOnly || localConsumed;
  bindingRef.current = binding;
  themeRef.current = theme;
  sessionRef.current = sessionId;
  displayModeRef.current = hostMode;
  readOnlyRef.current = effectiveReadOnly;

  useEffect(() => {
    let cancelled = false;
    setError(null);
    setHtml(null);
    setDoc(null);
    setConnectDomains([]);
    sentInputRef.current = false;
    sentResultRef.current = null;
    setWidgetReady(false);
    api
      .widgetFragment(widget.resourceUri, harness, binding.server, projectId)
      .then((res) => {
        if (cancelled) return;
        if (res.html != null) {
          setHtml(res.html);
          setConnectDomains(res.connectDomains ?? []);
        } else setError(t('tasks.widgetUnavailable'));
      })
      .catch((err: unknown) => {
        if (!cancelled) setError(err instanceof Error ? err.message : String(err));
      });
    return () => {
      cancelled = true;
    };
  }, [widget.resourceUri, harness, binding.server, projectId, nonce, t]);

  useEffect(() => {
    if (!html) {
      setDoc(null);
      return;
    }
    setDoc(
      materializeWidget(html, {
        theme: themeRef.current,
        vars: themeVarsOf(),
        connectDomains: readOnlyRef.current ? [] : connectDomains,
      }),
    );
  }, [html, connectDomains]);

  const postToWidget = useCallback((msg: Record<string, unknown>): void => {
    const win = frameRef.current?.contentWindow ?? lastWindowRef.current;
    if (!win) return;
    lastWindowRef.current = win;
    win.postMessage(msg, '*');
  }, []);

  const sendNotification = useCallback(
    (method: string, params: Record<string, unknown>): void => {
      postToWidget({ jsonrpc: '2.0', method, params });
    },
    [postToWidget],
  );

  const finishDownload = useCallback(
    (approved: boolean): void => {
      const pending = pendingDownloadRef.current;
      if (!pending) return;
      pendingDownloadRef.current = null;
      setDownloadFiles(null);
      if (!approved) {
        postToWidget({ jsonrpc: '2.0', id: pending.id, result: { isError: true } });
        return;
      }
      for (const file of pending.files) {
        const bin = atob(file.data);
        const bytes = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
        const url = URL.createObjectURL(
          new Blob([bytes], { type: file.mimeType || 'application/octet-stream' }),
        );
        const a = document.createElement('a');
        a.href = url;
        a.download = file.name;
        a.style.display = 'none';
        document.body.appendChild(a);
        a.click();
        a.remove();
        window.setTimeout(() => URL.revokeObjectURL(url), 1000);
      }
      postToWidget({ jsonrpc: '2.0', id: pending.id, result: {} });
    },
    [postToWidget],
  );

  const sendInitial = useCallback((): void => {
    const b = bindingRef.current;
    if (!sentInputRef.current) {
      sendNotification('ui/notifications/tool-input', { arguments: b.input ?? {} });
      sentInputRef.current = true;
    }
    if (b.status != null) {
      const key = JSON.stringify([b.status, b.output ?? null]);
      if (sentResultRef.current !== key) {
        sendNotification('ui/notifications/tool-result', widgetToolResultNotifyParams(b.status, b.output));
        sentResultRef.current = key;
      }
    }
  }, [sendNotification]);

  useEffect(() => {
    if (!widgetReady) return;
    sendInitial();
  }, [widgetReady, binding.input, binding.status, binding.output, sendInitial]);

  const teardownWidget = useCallback((reason: string): void => {
    const win = frameRef.current?.contentWindow ?? lastWindowRef.current;
    if (!win) return;
    win.postMessage(
      {
        jsonrpc: '2.0',
        id: `teardown-${Date.now()}`,
        method: 'ui/resource-teardown',
        params: { reason },
      },
      '*',
    );
  }, []);

  const refresh = useCallback(() => {
    teardownWidget('refresh');
    setNonce((n) => n + 1);
  }, [teardownWidget]);

  useEffect(() => () => teardownWidget('host-unmount'), [teardownWidget]);

  useEffect(() => {
    const onMessage = (e: MessageEvent): void => {
      if (e.source !== frameRef.current?.contentWindow) return;
      const data = e.data as {
        jsonrpc?: unknown;
        id?: unknown;
        method?: unknown;
        params?: Record<string, unknown>;
      } | null;
      if (!data || typeof data !== 'object' || data.jsonrpc !== '2.0') return;

      {
        const id = data.id;
        const method = typeof data.method === 'string' ? data.method : '';
        const params = data.params && typeof data.params === 'object' ? data.params : {};
        if (method === 'ping') {
          if (id !== undefined) postToWidget({ jsonrpc: '2.0', id, result: {} });
          return;
        }
        if (method === 'ui/initialize') {
          sentInputRef.current = false;
          sentResultRef.current = null;
          setWidgetReady(false);
          if (id !== undefined) {
            postToWidget({
              jsonrpc: '2.0',
              id,
              result: mcpAppsInitializeResult({
                theme: themeRef.current,
                locale: navigator.language,
                displayMode: displayModeRef.current,
                availableDisplayModes: HOST_DISPLAY_MODES,
              }),
            });
          }
          return;
        }
        if (method === 'ui/notifications/initialized') {
          setWidgetReady(true);
          return;
        }
        if (method === 'ui/notifications/size-changed') {
          const size = params.size && typeof params.size === 'object' ? (params.size as Record<string, unknown>) : null;
          const height =
            typeof params.height === 'number'
              ? params.height
              : typeof size?.height === 'number'
                ? size.height
                : null;
          if (height != null && displayModeRef.current === 'inline') setInlineHeight(clampWidgetInlineHeight(height));
          return;
        }
        if (method === 'ui/open-link') {
          const url = typeof params.url === 'string' ? params.url : '';
          if (!/^https?:\/\//i.test(url)) {
            if (id !== undefined) {
              postToWidget({
                jsonrpc: '2.0',
                id,
                error: { code: -32000, message: 'Invalid URL' },
              });
            }
            return;
          }
          window.open(url, '_blank', 'noopener,noreferrer');
          if (id !== undefined) postToWidget({ jsonrpc: '2.0', id, result: {} });
          return;
        }
        if (method === 'ui/request-display-mode') {
          // 运行时不切布局（内联卡片 / 右栏固定由用户入口决定），按规范回当前实际模式。
          if (id !== undefined) {
            postToWidget({ jsonrpc: '2.0', id, result: { mode: displayModeRef.current } });
          }
          return;
        }
        if (method === 'ui/message') {
          if (id === undefined) return;
          if (readOnlyRef.current) {
            postToWidget({
              jsonrpc: '2.0',
              id,
              error: { code: -32000, message: 'Widget instance is read-only' },
            });
            return;
          }
          if (params.role !== undefined && params.role !== 'user') {
            postToWidget({
              jsonrpc: '2.0',
              id,
              error: { code: -32602, message: 'Only role "user" is supported' },
            });
            return;
          }
          const parsed = widgetMessageContentOf(params.content);
          if (!parsed.ok) {
            postToWidget({ jsonrpc: '2.0', id, error: { code: -32602, message: parsed.error } });
            return;
          }
          void (async () => {
            try {
              const uploads = await Promise.all(
                parsed.images.map((image) =>
                  api.uploadInline({ ...image, projectId }),
                ),
              );
              await api.sendSessionMessage(sessionRef.current, {
                text: parsed.text,
                ...(uploads.length > 0 ? { attachments: uploads.map((u) => u.id) } : {}),
                forceTerminal: true,
                widgetCallId: bindingRef.current.callId,
              });
              try {
                await api.consumeWidgetInstance(sessionRef.current, {
                  callId: bindingRef.current.callId,
                  summary: parsed.text,
                });
                setLocalConsumed(true);
                readOnlyRef.current = true;
              } catch {
                /* 封口失败不重发消息；查询刷新后仍按实例状态收敛 */
              }
              void queryClient.invalidateQueries({
                queryKey: ['conv', sessionRef.current, 'widgets'],
                exact: true,
              });
              postToWidget({ jsonrpc: '2.0', id, result: {} });
            } catch {
              postToWidget({ jsonrpc: '2.0', id, result: { isError: true } });
            }
          })();
          return;
        }
        if (method === 'ui/update-model-context') {
          if (id === undefined) return;
          if (readOnlyRef.current) {
            postToWidget({
              jsonrpc: '2.0',
              id,
              error: { code: -32000, message: 'Widget instance is read-only' },
            });
            return;
          }
          const b = bindingRef.current;
          void api
            .updateWidgetModelContext(sessionRef.current, {
              server: b.server,
              resourceUri: b.widget?.resourceUri ?? widget.resourceUri,
              callId: b.callId,
              ...(params.content !== undefined ? { content: params.content } : {}),
              ...(params.structuredContent !== undefined
                ? { structuredContent: params.structuredContent }
                : {}),
            })
            .then(() => postToWidget({ jsonrpc: '2.0', id, result: {} }))
            .catch((err: unknown) => {
              postToWidget({
                jsonrpc: '2.0',
                id,
                error: { code: -32000, message: err instanceof Error ? err.message : String(err) },
              });
            });
          return;
        }
        if (method === 'ui/download-file') {
          if (id === undefined) return;
          const contents = Array.isArray(params.contents) ? params.contents : null;
          if (!contents || contents.length === 0) {
            postToWidget({
              jsonrpc: '2.0',
              id,
              error: { code: -32602, message: 'Missing "contents" array' },
            });
            return;
          }
          if (pendingDownloadRef.current) {
            postToWidget({
              jsonrpc: '2.0',
              id,
              error: { code: -32000, message: 'Another download is pending' },
            });
            return;
          }
          const b = bindingRef.current;
          void api
            .downloadWidgetFiles(sessionRef.current, {
              server: b.server,
              resourceUri: b.widget?.resourceUri ?? widget.resourceUri,
              contents,
            })
            .then((res) => {
              pendingDownloadRef.current = { id, files: res.files };
              setDownloadFiles(res.files);
            })
            .catch((err: unknown) => {
              postToWidget({
                jsonrpc: '2.0',
                id,
                error: { code: -32000, message: err instanceof Error ? err.message : String(err) },
              });
            });
          return;
        }
        if (method === 'tools/list') {
          if (id === undefined) return;
          const b = bindingRef.current;
          void api
            .listWidgetTools(sessionRef.current, {
              server: b.server,
              resourceUri: b.widget?.resourceUri ?? widget.resourceUri,
            })
            .then((res) => postToWidget({ jsonrpc: '2.0', id, result: { tools: res.tools } }))
            .catch((err: unknown) => {
              postToWidget({
                jsonrpc: '2.0',
                id,
                error: { code: -32000, message: err instanceof Error ? err.message : String(err) },
              });
            });
          return;
        }
        if (method === 'tools/call') {
          if (id === undefined) return;
          if (readOnlyRef.current) {
            postToWidget({
              jsonrpc: '2.0',
              id,
              error: { code: -32000, message: 'Widget instance is read-only' },
            });
            return;
          }
          const name = typeof params.name === 'string' ? params.name : '';
          if (!name) {
            postToWidget({
              jsonrpc: '2.0',
              id,
              error: { code: -32602, message: 'missing tool name', data: { code: 'invalid_params' } },
            });
            return;
          }
          const b = bindingRef.current;
          api
            .callWidgetTool(sessionRef.current, {
              server: b.server,
              tool: name,
              args: params.arguments ?? {},
              resourceUri: b.widget?.resourceUri,
              callId: b.callId,
            })
            .then((res) => postToWidget({ jsonrpc: '2.0', id, result: res.result }))
            .catch((err: unknown) => {
              const apiErr = err instanceof ApiError ? err : null;
              const errData =
                apiErr?.data && typeof apiErr.data === 'object'
                  ? (apiErr.data as { code?: unknown; httpStatus?: unknown; retryAfterSeconds?: unknown })
                  : {};
              const retry = typeof errData.retryAfterSeconds === 'number' ? errData.retryAfterSeconds : 0;
              postToWidget({
                jsonrpc: '2.0',
                id,
                error: {
                  code: -32000,
                  message: err instanceof Error ? err.message : String(err),
                  data: {
                    code: typeof errData.code === 'string' ? errData.code : apiErr?.code ?? '',
                    httpStatus:
                      typeof errData.httpStatus === 'number' ? errData.httpStatus : apiErr?.status ?? 0,
                    ...(retry > 0 ? { retryAfterSeconds: retry } : {}),
                  },
                },
              });
            });
          return;
        }
        if (id !== undefined) {
          postToWidget({
            jsonrpc: '2.0',
            id,
            error: { code: -32601, message: `Method not found: ${method}` },
          });
        }
        return;
      }

    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, [postToWidget, sessionId, projectId, widget.resourceUri, finishDownload, queryClient]);

  const prevTheme = useRef(theme);
  useEffect(() => {
    if (prevTheme.current === theme) return;
    prevTheme.current = theme;
    sendNotification('ui/notifications/host-context-changed', { theme });
  }, [theme, postToWidget, sendNotification]);

  return (
    <div
      className="flex min-h-0 flex-1 flex-col overflow-hidden bg-neutral-900"
      style={hostMode === 'inline' ? { height: inlineHeight } : undefined}
    >
      {!doc && !error && (
        <div className="flex items-center justify-center gap-2 p-6 text-11 text-neutral-500">
          <span className="h-3 w-3 animate-spin rounded-full border border-neutral-600 border-t-neutral-300" />
          {t('tasks.vizLoading')}
        </div>
      )}
      {error && (
        <div className="flex flex-1 items-center justify-center p-4">
          <div className="flex max-w-lg flex-col items-center gap-2 text-center">
            <span className="text-11 text-red-300">{t('tasks.widgetFailed')}</span>
            <span className="max-w-full truncate font-mono text-10 text-neutral-600">{widget.resourceUri}</span>
            <button
              type="button"
              onClick={refresh}
              className="rounded border border-edge/[0.12] px-2 py-0.5 text-10 text-neutral-300 hover:text-neutral-100"
            >
              {t('tasks.vizRetry')}
            </button>
          </div>
        </div>
      )}
      {effectiveReadOnly && (
        <div className="flex shrink-0 items-center gap-1.5 border-b border-edge/[0.08] bg-neutral-950/50 px-2 py-1 text-10 text-neutral-400">
          <span className="shrink-0 rounded bg-neutral-700/60 px-1 py-px text-10 font-medium text-neutral-300">
            {t('tasks.widgetReadOnly')}
          </span>
          {binding.consumedSummary && (
            <span className="min-w-0 truncate text-neutral-500">{binding.consumedSummary}</span>
          )}
        </div>
      )}
      {doc && (
        <div
          className={cn('flex min-h-0 flex-1 flex-col', effectiveReadOnly && 'pointer-events-none')}
          inert={effectiveReadOnly ? true : undefined}
        >
          <iframe
            ref={frameRef}
            key={nonce}
            title={`${binding.server} / ${binding.tool}`}
            sandbox="allow-scripts"
            srcDoc={doc}
            className="block h-full min-h-0 w-full flex-1 border-0"
          />
        </div>
      )}
      {downloadFiles && (
        <ConfirmDialog
          open
          title={t('tasks.widgetDownloadTitle')}
          message={t('tasks.widgetDownloadMessage', {
            files: downloadFiles.map((f) => f.name).join(', '),
          })}
          confirmLabel={t('tasks.widgetDownloadConfirm')}
          onConfirm={() => finishDownload(true)}
          onClose={() => finishDownload(false)}
        />
      )}
    </div>
  );
}
