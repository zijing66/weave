import type { McpResourceDef } from './registry.js';
import { cardHtml } from './builtin-card-runtime.js';

export const ORCHESTRATION_TRIGGER_URI = 'ui://weave/cards/orchestration-trigger';
export const ORCHESTRATION_RUN_URI = 'ui://weave/cards/orchestration-run';
export const PROCESS_INJECT_URI = 'ui://weave/cards/process-inject';

const COMMON_HELPERS = String.raw`
  var b = window.__weaveBridge;
  var app = document.getElementById('app');
  var input = {};
  var data = null;
  var busy = false;
  var submitted = false;
  var receipt = '';
  function el(tag, cls, text) {
    var e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  }
  function pill(text) { return el('span', 'pill', text); }
  function loading(root) { root.appendChild(el('div', 'empty', b.text('Loading...', '加载中…'))); b.size(); }
  function showReceipt(root) {
    root.appendChild(el('div', 'ok', b.text('Done', '已完成')));
    root.appendChild(el('div', 'pre receipt', receipt));
    b.size();
  }
  function fail(err) {
    var box = el('div', 'error', b.errorText(err));
    var root = app.querySelector('.card') || app;
    root.appendChild(box);
    b.size();
  }
`;

const ORCH_TRIGGER_JS = String.raw`
(function () {
${COMMON_HELPERS}
  function render() {
    app.textContent = '';
    var root = el('div', 'card');
    app.appendChild(root);
    if (submitted) { showReceipt(root); return; }
    if (!data) { loading(root); return; }
    var o = data.orchestration || {};
    root.appendChild(el('div', 'title', o.name || b.text('Orchestration', '编排')));
    var meta = el('div', 'row');
    meta.appendChild(pill(o.enabled ? b.text('enabled', '已启用') : b.text('disabled', '已停用')));
    if (o.cron) meta.appendChild(pill('cron ' + o.cron));
    meta.appendChild(pill((Array.isArray(o.nodes) ? o.nodes.length : 0) + b.text(' nodes', ' 节点')));
    meta.appendChild(pill((Array.isArray(o.edges) ? o.edges.length : 0) + b.text(' edges', ' 边')));
    root.appendChild(meta);
    var nodes = Array.isArray(o.nodes) ? o.nodes : [];
    var edges = Array.isArray(o.edges) ? o.edges : [];
    var incoming = {};
    edges.forEach(function (e) { if (e && e.to) incoming[e.to] = true; });
    var entries = nodes.filter(function (n) {
      return n && (n.kind === 'trigger' || (n.kind === 'session' && !incoming[n.id]));
    });
    var checks = [];
    if (entries.length > 0) {
      root.appendChild(el('div', 'section-title', b.text('Entry nodes', '入口节点')));
      entries.forEach(function (node) {
        var label = el('label', 'option');
        var cb = el('input', '');
        cb.type = 'checkbox';
        cb.checked = true;
        cb.value = node.id;
        label.appendChild(cb);
        label.appendChild(el('span', 'option-text mono', node.id + (node.kind === 'trigger' ? ' (trigger)' : '')));
        root.appendChild(label);
        checks.push(cb);
      });
    } else {
      root.appendChild(el('div', 'muted', b.text('No explicit entry nodes; trigger runs all entry points.', '未发现显式入口节点，将触发全部入口。')));
    }
    root.appendChild(el('div', 'section-title', b.text('Start text (override)', '起始正文（可覆盖）')));
    var textArea = el('textarea', '');
    textArea.value = o.startText || '';
    textArea.placeholder = b.text('Optional text override for this run', '可选：本次运行的起始正文');
    root.appendChild(textArea);
    var err = el('div', 'error', '');
    err.style.display = 'none';
    root.appendChild(err);
    var btn = el('button', 'btn', b.text('Trigger', '触发'));
    btn.type = 'button';
    btn.addEventListener('click', function () {
      if (busy) return;
      if (entries.length > 0) {
        var picked = checks.filter(function (c) { return c.checked; }).map(function (c) { return c.value; });
        if (picked.length === 0) {
          err.textContent = b.text('Select at least one entry node', '请至少选择一个入口节点');
          err.style.display = 'block';
          return;
        }
      }
      busy = true;
      btn.disabled = true;
      btn.textContent = b.text('Working...', '处理中…');
      var id = o.id != null ? o.id : input.id;
      var args = { id: id };
      var picked = checks.filter(function (c) { return c.checked; }).map(function (c) { return c.value; });
      if (entries.length > 0 && picked.length > 0) args.entries = picked;
      if (textArea.value.trim()) args.text = textArea.value.trim();
      b.tool('trigger_orchestration', args).then(function (res) {
        busy = false;
        receipt = '[' + b.text('MCP App orchestration triggered', 'MCP App 已触发编排') + ']\n' +
          (o.name || id) + (res && res.runId != null ? ' · run ' + res.runId : '');
        submitted = true;
        render();
        b.sendUser(receipt).catch(function (e) { fail(e); });
      }).catch(function (e) {
        busy = false;
        btn.disabled = false;
        btn.textContent = b.text('Trigger', '触发');
        err.textContent = b.errorText(e);
        err.style.display = 'block';
        b.size();
      });
    });
    root.appendChild(btn);
    b.size();
  }
  b.on('ui/notifications/tool-input', function (p) { input = (p && p.arguments) || {}; if (data) render(); });
  b.on('ui/notifications/tool-result', function (p) { data = b.resultOf(p); render(); });
  b.on('__ready', function () { if (data) render(); else { app.textContent = ''; var r = el('div', 'card'); app.appendChild(r); loading(r); } });
  b.on('__init_error', function (p) { app.textContent = (p && p.message) || b.text('Initialization failed', '初始化失败'); });
  b.init('weave-orchestration-trigger');
})();
`;

const ORCH_RUN_JS = String.raw`
(function () {
${COMMON_HELPERS}
  function render() {
    app.textContent = '';
    var root = el('div', 'card');
    app.appendChild(root);
    if (submitted) { showReceipt(root); return; }
    if (!data) { loading(root); return; }
    var run = data.run || {};
    root.appendChild(el('div', 'title', (run.name || b.text('Orchestration run', '编排运行')) + (run.id != null ? ' #' + run.id : '')));
    var meta = el('div', 'row');
    meta.appendChild(pill(run.status || 'unknown'));
    if (run.orchestrationId != null) meta.appendChild(pill(b.text('orch ', '编排 ') + run.orchestrationId));
    if (run.createdAt) meta.appendChild(pill(run.createdAt));
    root.appendChild(meta);
    if (run.pendingCounts && typeof run.pendingCounts === 'object') {
      var pending = Object.keys(run.pendingCounts).map(function (k) { return k + '=' + run.pendingCounts[k]; }).join(', ');
      if (pending) root.appendChild(el('div', 'muted', b.text('Pending: ', '待处理：') + pending));
    }
    if (run.error) root.appendChild(el('div', 'error', String(run.error)));
    if (run.status !== 'running') {
      root.appendChild(el('div', 'muted', b.text('This run is not running.', '该运行当前不在运行中。')));
      b.size();
      return;
    }
    var err = el('div', 'error', '');
    err.style.display = 'none';
    root.appendChild(err);
    var btn = el('button', 'btn btn-danger', b.text('Cancel run', '取消运行'));
    btn.type = 'button';
    btn.addEventListener('click', function () {
      if (busy) return;
      busy = true;
      btn.disabled = true;
      btn.textContent = b.text('Working...', '处理中…');
      var id = run.id != null ? run.id : input.id;
      b.tool('cancel_run', { id: id }).then(function (res) {
        busy = false;
        receipt = '[' + b.text('MCP App orchestration run cancelled', 'MCP App 已取消编排运行') + ']\n' +
          'run ' + ((res && res.runId) || id);
        submitted = true;
        render();
        b.sendUser(receipt).catch(function (e) { fail(e); });
      }).catch(function (e) {
        busy = false;
        btn.disabled = false;
        btn.textContent = b.text('Cancel run', '取消运行');
        err.textContent = b.errorText(e);
        err.style.display = 'block';
        b.size();
      });
    });
    root.appendChild(btn);
    b.size();
  }
  b.on('ui/notifications/tool-input', function (p) { input = (p && p.arguments) || {}; if (data) render(); });
  b.on('ui/notifications/tool-result', function (p) { data = b.resultOf(p); render(); });
  b.on('__ready', function () { if (data) render(); else { app.textContent = ''; var r = el('div', 'card'); app.appendChild(r); loading(r); } });
  b.on('__init_error', function (p) { app.textContent = (p && p.message) || b.text('Initialization failed', '初始化失败'); });
  b.init('weave-orchestration-run');
})();
`;

const PROCESS_INJECT_JS = String.raw`
(function () {
${COMMON_HELPERS}
  function render() {
    app.textContent = '';
    var root = el('div', 'card');
    app.appendChild(root);
    if (submitted) { showReceipt(root); return; }
    if (!data) { loading(root); return; }
    var cfg = data.processInject || data || {};
    var rules = Array.isArray(cfg.rules) ? cfg.rules : [];
    root.appendChild(el('div', 'title', b.text('Process injection', '进程注入')));
    root.appendChild(el('div', 'desc', b.text('Rules append args/env to processes launched by agent sessions. Edit as JSON and save the full configuration.', '规则给 agent 会话启动的进程补参数/环境变量；按 JSON 编辑并整份保存。')));
    var master = el('label', 'option');
    var masterBox = el('input', '');
    masterBox.type = 'checkbox';
    masterBox.checked = cfg.enabled !== false;
    master.appendChild(masterBox);
    master.appendChild(el('span', 'option-text', b.text('Enabled', '启用')));
    root.appendChild(master);
    var area = el('textarea', 'mono');
    area.style.minHeight = '180px';
    area.value = JSON.stringify(rules, null, 2);
    root.appendChild(el('div', 'section-title', b.text('Rules (JSON)', '规则（JSON）')));
    root.appendChild(area);
    var err = el('div', 'error', '');
    err.style.display = 'none';
    root.appendChild(err);
    var row = el('div', 'btn-row');
    var save = el('button', 'btn', b.text('Save', '保存'));
    save.type = 'button';
    var reset = el('button', 'btn btn-secondary', b.text('Restore built-in rules', '恢复内置规则'));
    reset.type = 'button';
    function disableAll() {
      save.disabled = true;
      reset.disabled = true;
      masterBox.disabled = true;
      area.disabled = true;
    }
    save.addEventListener('click', function () {
      if (busy) return;
      err.style.display = 'none';
      var parsed;
      try { parsed = JSON.parse(area.value); } catch (e) {
        err.textContent = b.text('Invalid JSON: ', 'JSON 无效：') + b.errorText(e);
        err.style.display = 'block';
        return;
      }
      if (!Array.isArray(parsed)) {
        err.textContent = b.text('Rules must be a JSON array', '规则必须是 JSON 数组');
        err.style.display = 'block';
        return;
      }
      busy = true;
      disableAll();
      save.textContent = b.text('Saving...', '保存中…');
      b.tool('process_inject_save', { enabled: masterBox.checked, rules: parsed }).then(function (res) {
        busy = false;
        receipt = '[' + b.text('MCP App process inject saved', 'MCP App 进程注入已保存') + ']\n' +
          (masterBox.checked ? 'enabled' : 'disabled') + ' · ' + parsed.length + b.text(' rules', ' 条规则');
        submitted = true;
        render();
        b.sendUser(receipt).catch(function (e) { fail(e); });
      }).catch(function (e) {
        busy = false;
        save.disabled = false;
        reset.disabled = false;
        masterBox.disabled = false;
        area.disabled = false;
        save.textContent = b.text('Save', '保存');
        err.textContent = b.errorText(e);
        err.style.display = 'block';
        b.size();
      });
    });
    reset.addEventListener('click', function () {
      if (busy) return;
      busy = true;
      disableAll();
      reset.textContent = b.text('Restoring...', '恢复中…');
      b.tool('process_inject_reset_builtins', {}).then(function (res) {
        busy = false;
        submitted = false;
        var next = res && res.processInject ? res : null;
        receipt = '[' + b.text('MCP App built-in process inject rules restored', 'MCP App 已恢复内置进程注入规则') + ']';
        if (next) data = next;
        render();
      }).catch(function (e) {
        busy = false;
        save.disabled = false;
        reset.disabled = false;
        masterBox.disabled = false;
        area.disabled = false;
        reset.textContent = b.text('Restore built-in rules', '恢复内置规则');
        err.textContent = b.errorText(e);
        err.style.display = 'block';
        b.size();
      });
    });
    row.appendChild(save);
    row.appendChild(reset);
    root.appendChild(row);
    b.size();
  }
  b.on('ui/notifications/tool-input', function (p) { input = (p && p.arguments) || {}; if (data) render(); });
  b.on('ui/notifications/tool-result', function (p) { data = b.resultOf(p); render(); });
  b.on('__ready', function () { if (data) render(); else { app.textContent = ''; var r = el('div', 'card'); app.appendChild(r); loading(r); } });
  b.on('__init_error', function (p) { app.textContent = (p && p.message) || b.text('Initialization failed', '初始化失败'); });
  b.init('weave-process-inject');
})();
`;

function resource(uri: string, name: string, description: string, script: string): McpResourceDef {
  return {
    uri,
    name,
    description,
    mimeType: 'text/html;profile=mcp-app',
    html: cardHtml('app', script),
  };
}

export const ORCHESTRATION_CARD_RESOURCES: readonly McpResourceDef[] = [
  resource(ORCHESTRATION_TRIGGER_URI, 'weave-orchestration-trigger', 'Orchestration entry selection and trigger card', ORCH_TRIGGER_JS),
  resource(ORCHESTRATION_RUN_URI, 'weave-orchestration-run', 'Orchestration run status and cancel card', ORCH_RUN_JS),
];

export const PROCESS_INJECT_CARD_RESOURCES: readonly McpResourceDef[] = [
  resource(PROCESS_INJECT_URI, 'weave-process-inject', 'Process injection rules card', PROCESS_INJECT_JS),
];
