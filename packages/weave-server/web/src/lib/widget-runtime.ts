/**
 * widget materialize：把 MCP App HTML 包成完整文档喂 sandbox iframe。
 * 与渲染块（visualization.ts）同骨架——CSP meta + 主题注入——但桥是双向的：
 * widget 可调宿主工具（经父页代理到 daemon）、读写会话级 state、请求全屏、
 * 主题热翻。`window.openai` 是 SEP-1865 兼容层：现有 widget 生态的调用零改造。
 */

import { THEME_ALIAS_TOKENS_SHARED } from './visualization';

/** 与渲染块同一份 CDN 白名单（widget 的外部资源面照 viz 口径，v1 不放宽）。 */
const WIDGET_CSP_META =
  '<meta http-equiv="Content-Security-Policy" content="' +
  "default-src 'none'; " +
  "script-src 'unsafe-inline' https://cdnjs.cloudflare.com https://esm.sh https://cdn.jsdelivr.net https://unpkg.com; " +
  "style-src 'unsafe-inline'; " +
  'font-src https://fonts.googleapis.com https://fonts.gstatic.com https://fonts.bunny.net; ' +
  'img-src data: https://cdnjs.cloudflare.com https://cdn.jsdelivr.net https://unpkg.com; ' +
  "connect-src https://cdnjs.cloudflare.com https://esm.sh https://cdn.jsdelivr.net https://unpkg.com\">";

export interface WidgetMaterializeOptions {
  theme: 'dark' | 'light';
  /** weave 令牌名 → 实际色值（themeVarsOf 的产物）。 */
  vars: Record<string, string>;
  /** widget-init 初始数据：displayMode / locale / 已有 state。 */
  init: { displayMode: 'inline' | 'fullscreen' | null; locale: string; state: unknown };
}

/**
 * widget HTML → 完整文档。桥脚本只认 `window.parent`；请求响应以 msgId 关联，
 * 父页按 `widget-*` 前缀分发。
 */
export function materializeWidget(html: string, options: WidgetMaterializeOptions): string {
  const aliasTokens = THEME_ALIAS_TOKENS_SHARED[options.theme];
  const varLines = Object.entries(aliasTokens)
    .map(([name, token]) => {
      const triple = options.vars[token];
      const value = triple ? `rgb(${triple})` : 'transparent';
      return `${name}: ${value};`;
    })
    .join('\n    ');
  const initJson = JSON.stringify(options.init);
  return `<!doctype html>
<html>
<head>
<meta charset="utf-8">
${WIDGET_CSP_META}
<style>
  :root {
    color-scheme: ${options.theme};
    ${varLines}
  }
  html, body { margin: 0; padding: 0; background: transparent; }
  body { color: var(--foreground); }
</style>
<script>
  (function () {
    var seq = 0;
    var pending = {};
    function post(msg) { parent.postMessage(Object.assign({ source: 'weave-widget' }, msg), '*'); }
    function request(type, payload) {
      return new Promise(function (resolve, reject) {
        var id = ++seq;
        pending[id] = { resolve: resolve, reject: reject };
        post(Object.assign({ type: type, msgId: id }, payload || {}));
      });
    }
    window.addEventListener('message', function (e) {
      var data = e.data || {};
      if (data.type === 'widget-init') {
        window.__weaveWidgetInit = data;
        document.dispatchEvent(new CustomEvent('weave:widget-init', { detail: data }));
        return;
      }
      if (data.type === 'widget-theme-changed') {
        document.dispatchEvent(new CustomEvent('weave:theme', { detail: data }));
        return;
      }
      if (data.msgId && pending[data.msgId]) {
        var p = pending[data.msgId];
        delete pending[data.msgId];
        if (data.ok === false) p.reject(new Error(data.error || 'widget request failed'));
        else p.resolve(data.result);
      }
    });
    window.openai = {
      setWidgetState: function (state) { return request('widget-set-state', { state: state }); },
      getWidgetState: function () { return request('widget-get-state', {}); },
      sendFollowUpMessage: function (message) { return request('widget-open-message', { message: message }); },
      callTool: function (name, args) { return request('widget-call-tool', { name: name, args: args }); }
    };
    window.weaveWidget = {
      callTool: function (server, tool, args) { return request('widget-call-tool', { server: server, tool: tool, args: args }); },
      requestFullscreen: function () { post({ type: 'widget-mode-request', mode: 'fullscreen' }); },
      postResize: function (height) { post({ type: 'widget-resize', height: height }); }
    };
    post({ type: 'widget-ready' });
  })();
</script>
<script>
  (function () {
    var last = -1;
    function post() {
      var h = Math.max(
        document.documentElement ? document.documentElement.scrollHeight : 0,
        document.body ? document.body.scrollHeight : 0
      );
      if (h > 0 && h !== last) {
        last = h;
        parent.postMessage({ source: 'weave-widget', type: 'widget-resize', height: h }, '*');
      }
    }
    window.addEventListener('load', post);
    window.addEventListener('resize', post);
    setInterval(post, 400);
  })();
</script>
<script>window.__WEAVE_WIDGET_BOOT = ${initJson.replace(/</g, '\\u003c')};</script>
</head>
<body>
${html}
</body>
</html>`;
}
