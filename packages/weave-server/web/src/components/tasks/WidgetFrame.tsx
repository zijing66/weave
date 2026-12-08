import { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Maximize2, RefreshCw, X } from 'lucide-react';
import { api } from '@/lib/api';
import type { WidgetRef, WidgetBinding } from '@/lib/api';
import { themeVarsOf, visualizationHeightCap, CONV_SCROLLER_ATTR, VIZ_MIN_HEIGHT, VIZ_MAX_HEIGHT } from '@/lib/visualization';
import { materializeWidget } from '@/lib/widget-runtime';
import { useTheme } from '@/lib/theme';
import { useT } from '@/i18n/I18nProvider';
import { Tooltip } from '@/components/ui/tooltip';

/**
 * MCP App widget 帧：SEP-1865 widget 的宿主渲染面。与 VisualizationFrame 同骨架
 * （srcdoc sandbox iframe + 主题注入 + 高度 clamp），但桥是双向的——widget 经
 * postMessage 调宿主工具（父页代理到 daemon）、读写 state、请求全屏。沙箱只有
 * allow-scripts（opaque origin），widget 拿不到 daemon 地址与令牌。
 */

const WIDGET_MSG_PREFIX = 'widget-';

export interface WidgetFrameProps {
  binding: WidgetBinding;
  sessionId: string;
  harness: string;
  projectPath: string;
}

export function WidgetFrame({ binding, sessionId, harness, projectPath }: WidgetFrameProps) {
  const t = useT();
  const theme = useTheme();
  const widget = binding.widget!;
  const [html, setHtml] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [height, setHeight] = useState<number | null>(null);
  const [cap, setCap] = useState(VIZ_MAX_HEIGHT);
  const [nonce, setNonce] = useState(0);
  const [expanded, setExpanded] = useState(false);
  const frameRef = useRef<HTMLIFrameElement | null>(null);
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const stateRef = useRef<unknown>(null);

  useEffect(() => {
    const scroller =
      wrapRef.current?.closest<HTMLElement>(`[${CONV_SCROLLER_ATTR}]`) ?? document.documentElement;
    const measure = (): void => setCap(visualizationHeightCap(scroller.clientHeight));
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(scroller);
    return () => ro.disconnect();
  }, []);

  useEffect(() => {
    let cancelled = false;
    setError(null);
    setHtml(null);
    api
      .widgetFragment(widget.resourceUri, harness, binding.server, projectPath)
      .then((res) => {
        if (cancelled) return;
        if (res.html != null) setHtml(res.html);
        else setError(t('tasks.widgetUnavailable'));
      })
      .catch((err: unknown) => {
        if (!cancelled) setError(err instanceof Error ? err.message : String(err));
      });
    return () => {
      cancelled = true;
    };
  }, [widget.resourceUri, harness, binding.server, projectPath, nonce, t]);

  // 已有 state 预取：widget-init 时随 init 一起下发（widget 不用先 get 一轮）
  useEffect(() => {
    api
      .getWidgetState(sessionId, widget.resourceUri)
      .then((res) => {
        stateRef.current = res.state;
      })
      .catch(() => {});
  }, [sessionId, widget.resourceUri]);

  const postToWidget = useCallback((msg: Record<string, unknown>): void => {
    frameRef.current?.contentWindow?.postMessage(msg, '*');
  }, []);

  useEffect(() => {
    const onMessage = (e: MessageEvent): void => {
      if (e.source !== frameRef.current?.contentWindow) return;
      const data = e.data as {
        type?: unknown;
        msgId?: unknown;
        height?: unknown;
        server?: unknown;
        tool?: unknown;
        name?: unknown;
        args?: unknown;
        state?: unknown;
        message?: unknown;
        mode?: unknown;
      } | null;
      if (!data || typeof data.type !== 'string' || !data.type.startsWith(WIDGET_MSG_PREFIX)) return;
      const msgId = typeof data.msgId === 'number' ? data.msgId : null;
      switch (data.type) {
        case 'widget-ready':
          postToWidget({
            type: 'widget-init',
            theme,
            vars: {},
            displayMode: widget.displayMode,
            locale: navigator.language,
            state: stateRef.current,
          });
          break;
        case 'widget-resize':
          if (typeof data.height === 'number') {
            setHeight(Math.min(Math.max(Math.round(data.height), VIZ_MIN_HEIGHT), VIZ_MAX_HEIGHT));
          }
          break;
        case 'widget-call-tool': {
          const server = typeof data.server === 'string' ? data.server : binding.server;
          const tool = typeof data.name === 'string' ? data.name : typeof data.tool === 'string' ? data.tool : '';
          if (!tool) {
            if (msgId != null) postToWidget({ type: 'widget-tool-result', msgId, ok: false, error: 'missing tool name' });
            break;
          }
          api
            .callWidgetTool(sessionId, { server, tool, args: data.args ?? {} })
            .then((res) => postToWidget({ type: 'widget-tool-result', msgId, ok: true, result: res.result }))
            .catch((err: unknown) =>
              postToWidget({ type: 'widget-tool-result', msgId, ok: false, error: err instanceof Error ? err.message : String(err) }),
            );
          break;
        }
        case 'widget-set-state': {
          stateRef.current = data.state;
          if (msgId != null) {
            api
              .putWidgetState(sessionId, widget.resourceUri, data.state)
              .then(() => postToWidget({ type: 'widget-state-result', msgId, ok: true, result: data.state }))
              .catch((err: unknown) =>
                postToWidget({ type: 'widget-state-result', msgId, ok: false, error: err instanceof Error ? err.message : String(err) }),
              );
          }
          break;
        }
        case 'widget-get-state':
          if (msgId != null) postToWidget({ type: 'widget-state-result', msgId, ok: true, result: stateRef.current });
          break;
        case 'widget-open-message':
          // shim sendFollowUpMessage：只填输入框草稿不自动发送（v1 保守）
          window.dispatchEvent(
            new CustomEvent('weave:widget-draft', { detail: typeof data.message === 'string' ? data.message : JSON.stringify(data.message ?? '') }),
          );
          if (msgId != null) postToWidget({ type: 'widget-tool-result', msgId, ok: true, result: null });
          break;
        case 'widget-mode-request':
          if (data.mode === 'fullscreen') setExpanded(true);
          break;
        default:
          break;
      }
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, [theme, widget.displayMode, widget.resourceUri, binding.server, sessionId, postToWidget, t]);

  useEffect(() => {
    if (!expanded) return;
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') setExpanded(false);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [expanded]);

  const refresh = useCallback(() => setNonce((n) => n + 1), []);

  // 主题热翻：不重载 iframe（viz 是 key 重挂，widget 走桥广播）
  const prevTheme = useRef(theme);
  useEffect(() => {
    if (prevTheme.current === theme) return;
    prevTheme.current = theme;
    postToWidget({ type: 'widget-theme-changed', theme, vars: {} });
  }, [theme, postToWidget]);

  const doc = html
    ? materializeWidget(html, {
        theme,
        vars: themeVarsOf(),
        init: { displayMode: widget.displayMode, locale: navigator.language, state: stateRef.current },
      })
    : null;
  const label = `${binding.server} / ${binding.tool}`;

  return (
    <div ref={wrapRef} className="overflow-hidden rounded-md border border-edge/[0.12] bg-neutral-950/40">
      <div className="flex items-center gap-2 border-b border-edge/[0.06] px-2 py-1">
        <Tooltip label={widget.resourceUri} className="min-w-0">
          <span className="block truncate text-10 font-medium text-neutral-500">{label}</span>
        </Tooltip>
        <div className="ml-auto flex shrink-0 items-center gap-1">
          <Tooltip label={t('tasks.vizExpand')}>
            <button
              type="button"
              onClick={() => setExpanded(true)}
              className="rounded border border-edge/[0.1] p-1 text-neutral-500 hover:text-neutral-200"
            >
              <Maximize2 className="h-3 w-3" />
            </button>
          </Tooltip>
          <Tooltip label={t('tasks.vizRefresh')}>
            <button type="button" onClick={refresh} className="rounded border border-edge/[0.1] p-1 text-neutral-500 hover:text-neutral-200">
              <RefreshCw className="h-3 w-3" />
            </button>
          </Tooltip>
        </div>
      </div>
      {!doc && !error && (
        <div className="flex items-center gap-2 px-3 py-4 text-11 text-neutral-500">
          <RefreshCw className="h-3 w-3 animate-spin" />
          {t('tasks.vizLoading')}
        </div>
      )}
      {error ? (
        <div className="flex items-center justify-between gap-2 px-3 py-3">
          <span className="min-w-0 text-11 text-red-300">
            {t('tasks.widgetFailed')}
            <span className="block truncate font-mono text-10 text-neutral-600">{widget.resourceUri}</span>
          </span>
          <button
            type="button"
            onClick={refresh}
            className="shrink-0 rounded border border-edge/[0.12] px-1.5 py-0.5 text-10 text-neutral-400 hover:text-neutral-200"
          >
            {t('tasks.vizRetry')}
          </button>
        </div>
      ) : null}
      {doc && (
        <iframe
          ref={frameRef}
          key={`${nonce}-${theme}`}
          title={label}
          sandbox="allow-scripts"
          srcDoc={doc}
          className="block w-full border-0"
          style={{ height: Math.min(Math.max(height ?? 160, VIZ_MIN_HEIGHT), cap) }}
        />
      )}
      {expanded && doc
        ? createPortal(
            <div
              className="fixed inset-0 z-[65] flex items-center justify-center bg-black/60 p-3"
              onClick={() => setExpanded(false)}
            >
              <div
                className="relative flex h-[88vh] w-[min(1024px,92vw)] flex-col overflow-hidden rounded-xl border border-edge/[0.12] bg-neutral-900 shadow-mac"
                onClick={(e) => e.stopPropagation()}
              >
                <div className="flex h-10 shrink-0 items-center justify-between gap-2 border-b border-edge/[0.06] px-3">
                  <span className="truncate text-11 text-neutral-400">{label}</span>
                  <Tooltip label={t('tasks.vizClose')}>
                    <button
                      type="button"
                      onClick={() => setExpanded(false)}
                      className="shrink-0 rounded p-1 text-neutral-500 hover:text-neutral-200"
                    >
                      <X className="h-3.5 w-3.5" />
                    </button>
                  </Tooltip>
                </div>
                <iframe title={label} sandbox="allow-scripts" srcDoc={doc} className="min-h-0 w-full flex-1 border-0" />
              </div>
            </div>,
            document.body,
          )
        : null}
    </div>
  );
}

/** 气泡附着区：绑定成功的调用渲染 WidgetFrame，绑定不出的一行降级占位。 */
export function WidgetBubbles({ bindings, sessionId, harness, projectPath }: {
  bindings: readonly WidgetBinding[];
  sessionId: string;
  harness: string;
  projectPath: string;
}) {
  return (
    <div className="flex flex-col gap-1.5">
      {bindings.map((b) =>
        b.widget ? (
          <WidgetFrame
            key={b.callId}
            binding={b}
            sessionId={sessionId}
            harness={harness}
            projectPath={projectPath}
          />
        ) : (
          <div key={b.callId} className="rounded-md border border-edge/[0.12] bg-neutral-950/40 px-3 py-2 text-11 text-neutral-500">
            {`${b.server}/${b.tool} — `}
            <span className="text-neutral-600">{`MCP App widget`}</span>
          </div>
        ),
      )}
    </div>
  );
}

export type { WidgetRef };
