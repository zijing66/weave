import { useCallback, useEffect, useRef, useState } from 'react';
import { api, ApiError } from '@/lib/api';
import type { WidgetBinding } from '@/lib/api';
import { themeVarsOf } from '@/lib/visualization';
import {
  HOST_DISPLAY_MODES,
  WIDGET_INLINE_DEFAULT_HEIGHT,
  clampWidgetInlineHeight,
  materializeWidget,
  mcpAppsInitializeResult,
  widgetToolResultNotifyParams,
} from '@/lib/widget-runtime';
import { useTheme } from '@/lib/theme';
import { useT } from '@/i18n/I18nProvider';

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
}

export function WidgetFrame({
  binding,
  sessionId,
  harness,
  projectId,
  displayMode = 'inline',
}: WidgetFrameProps) {
  const t = useT();
  const theme = useTheme();
  const widget = binding.widget!;
  const hostMode = displayMode;
  const [html, setHtml] = useState<string | null>(null);
  const [connectDomains, setConnectDomains] = useState<string[]>([]);
  const [doc, setDoc] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [nonce, setNonce] = useState(0);
  const [inlineHeight, setInlineHeight] = useState(WIDGET_INLINE_DEFAULT_HEIGHT);
  const [widgetReady, setWidgetReady] = useState(false);
  const frameRef = useRef<HTMLIFrameElement | null>(null);
  const lastWindowRef = useRef<Window | null>(null);
  const bindingRef = useRef(binding);
  const themeRef = useRef(theme);
  const sessionRef = useRef(sessionId);
  const sentInputRef = useRef(false);
  const sentResultRef = useRef<string | null>(null);
  const displayModeRef = useRef<'inline' | 'pip'>(hostMode);
  bindingRef.current = binding;
  themeRef.current = theme;
  sessionRef.current = sessionId;
  displayModeRef.current = hostMode;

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
        connectDomains,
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

  const refresh = useCallback(() => {
    sendNotification('ui/notifications/dispose', {});
    setNonce((n) => n + 1);
  }, [sendNotification]);

  useEffect(
    () => () => {
      lastWindowRef.current?.postMessage(
        { jsonrpc: '2.0', method: 'ui/notifications/dispose', params: {} },
        '*',
      );
    },
    [],
  );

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
        if (method === 'ui/notifications/open-links') {
          const url = typeof params.url === 'string' ? params.url : '';
          if (/^https?:\/\//i.test(url)) window.open(url, '_blank', 'noopener,noreferrer');
          if (id !== undefined) postToWidget({ jsonrpc: '2.0', id, result: null });
          return;
        }
        if (method === 'ui/request-display-mode') {
          // 运行时不切布局（内联卡片 / 右栏固定由用户入口决定），按规范回当前实际模式。
          if (id !== undefined) {
            postToWidget({ jsonrpc: '2.0', id, result: { mode: displayModeRef.current } });
          }
          return;
        }
        if (method === 'tools/call') {
          if (id === undefined) return;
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
  }, [postToWidget, sessionId, widget.resourceUri]);

  const prevTheme = useRef(theme);
  useEffect(() => {
    if (prevTheme.current === theme) return;
    prevTheme.current = theme;
    sendNotification('ui/notifications/host-context-changed', {
      hostContext: {
        theme,
        locale: navigator.language,
        displayMode: displayModeRef.current,
        availableDisplayModes: [...HOST_DISPLAY_MODES],
      },
    });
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
      {doc && (
        <iframe
          ref={frameRef}
          key={nonce}
          title={`${binding.server} / ${binding.tool}`}
          sandbox="allow-scripts"
          srcDoc={doc}
          className="block h-full min-h-0 w-full flex-1 border-0"
        />
      )}
    </div>
  );
}
