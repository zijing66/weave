export const CARD_CSS = String.raw`
  * { box-sizing: border-box; }
  html, body { margin: 0; padding: 0; background: transparent; }
  body {
    color: var(--foreground, #e5e5e5);
    font: 12px/1.5 ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif;
  }
  .card { padding: 12px; }
  .title { font-size: 13px; font-weight: 600; margin: 0 0 4px; }
  .desc { color: var(--muted-foreground, #a3a3a3); margin: 0 0 10px; font-size: 11px; }
  .field { margin: 0 0 12px; }
  .label { display: block; font-weight: 500; margin-bottom: 4px; }
  .required { color: var(--danger, #ef4444); margin-left: 2px; }
  .hint { color: var(--muted-foreground, #a3a3a3); font-size: 11px; margin: 2px 0 4px; }
  input[type="text"], input[type="number"], textarea, select {
    width: 100%; min-height: 30px; padding: 5px 8px; border-radius: 6px;
    border: 1px solid var(--border, #525252); background: var(--background, #171717);
    color: var(--foreground, #e5e5e5); font: inherit;
  }
  textarea { min-height: 72px; resize: vertical; }
  .options { display: flex; flex-direction: column; gap: 6px; }
  .option { display: flex; gap: 7px; align-items: flex-start; cursor: pointer; }
  .option input { margin-top: 2px; }
  .option-text { min-width: 0; }
  .option-desc { color: var(--muted-foreground, #a3a3a3); font-size: 11px; }
  .other { margin-top: 6px; }
  .row { display: flex; gap: 8px; align-items: center; }
  .btn {
    border: 1px solid var(--border, #525252); border-radius: 6px; padding: 6px 12px;
    background: var(--primary, #3b82f6); color: var(--primary-foreground, #fafafa);
    font: inherit; font-weight: 500; cursor: pointer;
  }
  .btn:disabled { opacity: .55; cursor: default; }
  .error { color: var(--danger, #ef4444); font-size: 11px; margin: 6px 0; }
  .ok { color: var(--success, #10b981); font-size: 11px; margin: 6px 0; }
  .box {
    border: 1px solid var(--border, #525252); border-radius: 6px;
    padding: 8px; margin-bottom: 10px; background: var(--card, #262626);
  }
  .box-title { font-weight: 600; margin-bottom: 6px; }
  .receipt { white-space: pre-wrap; word-break: break-word; color: var(--foreground, #e5e5e5); }
  .empty { color: var(--muted-foreground, #a3a3a3); }
  .btn-secondary { background: var(--secondary, #262626); color: var(--secondary-foreground, #f5f5f5); }
  .btn-danger { background: var(--danger, #ef4444); color: var(--primary-foreground, #fafafa); }
  .btn-ghost { background: transparent; color: var(--foreground, #e5e5e5); }
  .btn-row { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 10px; }
  .mono { font-family: ui-monospace, SFMono-Regular, Consolas, monospace; font-size: 11px; }
  .pre {
    white-space: pre-wrap; word-break: break-word; background: var(--background, #171717);
    border: 1px solid var(--border, #525252); border-radius: 6px; padding: 6px;
    max-height: 220px; overflow: auto; font-size: 11px;
  }
  .pill {
    display: inline-block; border-radius: 999px; padding: 1px 6px; font-size: 10px;
    background: var(--muted, #262626); color: var(--muted-foreground, #a3a3a3);
  }
  .row-between { display: flex; justify-content: space-between; align-items: center; gap: 8px; }
  .section-title { font-size: 12px; font-weight: 600; margin: 10px 0 4px; }
  .muted { color: var(--muted-foreground, #a3a3a3); font-size: 11px; }
`;

export const BRIDGE_JS = String.raw`
(function () {
  var pending = new Map();
  var nextId = 1;
  var listeners = {};
  function emit(method, params) {
    (listeners[method] || []).forEach(function (fn) { fn(params || {}); });
  }
  window.addEventListener('message', function (ev) {
    var msg = ev.data;
    if (!msg || typeof msg !== 'object' || msg.jsonrpc !== '2.0') return;
    if (msg.id !== undefined) {
      if (msg.method === 'ui/resource-teardown') {
        parent.postMessage({ jsonrpc: '2.0', id: msg.id, result: {} }, '*');
        return;
      }
      var p = pending.get(msg.id);
      if (p) {
        pending.delete(msg.id);
        if (msg.error) p.reject(msg.error);
        else p.resolve(msg.result);
      }
      return;
    }
    if (typeof msg.method === 'string') emit(msg.method, msg.params);
  });
  var bridge = {
    lang: 'en',
    text: function (en) { return en; },
    request: function (method, params) {
      return new Promise(function (resolve, reject) {
        var id = nextId++;
        pending.set(id, { resolve: resolve, reject: reject });
        parent.postMessage({ jsonrpc: '2.0', id: id, method: method, params: params || {} }, '*');
      });
    },
    notify: function (method, params) {
      parent.postMessage({ jsonrpc: '2.0', method: method, params: params || {} }, '*');
    },
    on: function (method, fn) { (listeners[method] = listeners[method] || []).push(fn); },
    init: function (name) {
      bridge.request('ui/initialize', {
        protocolVersion: '2026-01-26',
        appInfo: { name: name, version: '1.0.0' },
        appCapabilities: {}
      }).then(function (res) {
        bridge.host = (res && (res.hostContext || res)) || {};
        var locale = String(bridge.host.locale || navigator.language || '').toLowerCase();
        bridge.lang = locale.indexOf('zh') === 0 ? 'zh' : 'en';
        bridge.text = function (en, zh) { return bridge.lang === 'zh' ? zh : en; };
        document.documentElement.style.colorScheme = bridge.host.theme || 'dark';
        bridge.notify('ui/notifications/initialized', {});
        emit('__ready', {});
      }).catch(function (err) {
        emit('__init_error', { message: (err && err.message) || String(err) });
      });
    },
    size: function () {
      var h = Math.max(document.body.scrollHeight, document.documentElement.scrollHeight);
      bridge.notify('ui/notifications/size-changed', { height: h });
    },
    errorText: function (err) {
      if (!err) return 'Unknown error';
      if (typeof err === 'string') return err;
      return err.message || err.error || JSON.stringify(err);
    },
    resultOf: function (res) {
      if (!res) return null;
      if (res.structuredContent && typeof res.structuredContent === 'object') return res.structuredContent;
      var content = Array.isArray(res.content) ? res.content : [];
      for (var i = 0; i < content.length; i++) {
        if (content[i] && typeof content[i].text === 'string') {
          try { return JSON.parse(content[i].text); } catch (e) { /* plain text */ }
        }
      }
      return res;
    },
    tool: function (name, args) {
      return bridge.request('tools/call', { name: name, arguments: args || {} }).then(function (res) {
        if (res && res.isError) {
          var msg = 'Tool failed';
          if (Array.isArray(res.content) && res.content[0] && contentText(res.content[0])) msg = contentText(res.content[0]);
          throw new Error(msg);
        }
        return bridge.resultOf(res);
      });
    },
    sendUser: function (text) {
      return bridge.request('ui/message', { role: 'user', content: [{ type: 'text', text: text }] }).then(function (res) {
        if (res && res.isError) throw new Error('Submit failed');
        return res;
      });
    }
  };
  function contentText(block) {
    return block && typeof block.text === 'string' ? block.text : '';
  }
  bridge.on('ui/notifications/host-context-changed', function (p) {
    if (p && p.theme) document.documentElement.style.colorScheme = p.theme;
  });
  window.__weaveBridge = bridge;
})();
`;

export function cardHtml(bodyId: string, script: string): string {
  return `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<style>${CARD_CSS}</style>
</head>
<body>
<div id="${bodyId}"></div>
<script>${BRIDGE_JS}\n${script}</script>
</body>
</html>`;
}
