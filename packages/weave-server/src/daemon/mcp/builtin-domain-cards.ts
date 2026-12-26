import type { McpResourceDef } from './registry.js';
import { cardHtml } from './builtin-card-runtime.js';

export const ARCHITECTURE_PROPOSAL_URI = 'ui://weave/cards/architecture-proposal';
export const RUNTIME_EVIDENCE_LIST_URI = 'ui://weave/cards/runtime-evidence';
export const LAUNCH_STATE_URI = 'ui://weave/cards/launch-state';
export const NOTIFY_COMPOSE_URI = 'ui://weave/cards/notify-compose';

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
    var msg = b.errorText(err);
    var box = el('div', 'error', msg);
    var root = app.querySelector('.card');
    if (!root) root = app;
    root.appendChild(box);
    b.size();
  }
`;

const PROPOSAL_JS = String.raw`
(function () {
${COMMON_HELPERS}
  function render() {
    app.textContent = '';
    var root = el('div', 'card');
    app.appendChild(root);
    if (submitted) { showReceipt(root); return; }
    if (!data) { loading(root); return; }
    var p = data.proposal || {};
    root.appendChild(el('div', 'title', p.title || b.text('Architecture proposal', '架构提案')));
    var meta = el('div', 'row');
    if (p.kind) meta.appendChild(pill(p.kind));
    if (p.status) meta.appendChild(pill(p.status));
    if (p.review && p.review.decision) meta.appendChild(pill(p.review.decision));
    if (p.source) meta.appendChild(pill(p.source));
    root.appendChild(meta);
    if (p.summary) root.appendChild(el('div', 'desc', p.summary));
    if (p.targetRef) root.appendChild(el('div', 'muted', b.text('Target: ', '目标：') + p.targetRef));
    if (p.rationale) {
      root.appendChild(el('div', 'section-title', b.text('Rationale', '理由')));
      root.appendChild(el('div', '', p.rationale));
    }
    if (p.proposedValue && Object.keys(p.proposedValue).length > 0) {
      root.appendChild(el('div', 'section-title', b.text('Proposed value', '提案值')));
      root.appendChild(el('pre', 'pre mono', JSON.stringify(p.proposedValue, null, 2)));
    }
    if (data.currentValue && Object.keys(data.currentValue).length > 0) {
      root.appendChild(el('div', 'section-title', b.text('Current value', '当前值')));
      root.appendChild(el('pre', 'pre mono', JSON.stringify(data.currentValue, null, 2)));
    }
    var note = el('textarea', '');
    note.placeholder = b.text('Optional note...', '可选备注…');
    root.appendChild(el('div', 'section-title', b.text('Note', '备注')));
    root.appendChild(note);
    var err = el('div', 'error', '');
    err.style.display = 'none';
    root.appendChild(err);
    var row = el('div', 'btn-row');
    var buttons = [];
    function addButton(label, key, cls) {
      var btn = el('button', 'btn ' + cls, label);
      btn.type = 'button';
      btn.addEventListener('click', function () { decide(key, note.value.trim(), buttons, err, btn); });
      buttons.push(btn);
      row.appendChild(btn);
    }
    addButton(b.text('Accept', '接受'), 'accept', '');
    addButton(b.text('Reject', '拒绝'), 'reject', 'btn-danger');
    addButton(b.text('Defer', '暂缓'), 'defer', 'btn-secondary');
    root.appendChild(row);
    b.size();
  }
  function decide(decision, note, buttons, err, activeBtn) {
    if (busy) return;
    busy = true;
    buttons.forEach(function (btn) { btn.disabled = true; });
    activeBtn.textContent = b.text('Working...', '处理中…');
    var p = (data && data.proposal) || {};
    var projectId = input.projectId != null ? input.projectId : p.projectId;
    var proposalId = p.id || input.proposalId;
    var args = { projectId: projectId, proposalId: proposalId, decision: decision };
    if (note) args.note = note;
    if (data && data.etag) args.etag = data.etag;
    b.tool('architecture_proposal_decide', args).then(function (res) {
      busy = false;
      var decided = (res && res.proposal) || p;
      var title = decided.title || proposalId;
      var files = res && Array.isArray(res.writtenFiles) && res.writtenFiles.length
        ? '\n' + b.text('Written files: ', '写入文件：') + res.writtenFiles.join(', ')
        : '';
      receipt = '[' + b.text('MCP App architecture proposal decided', 'MCP App 架构提案已裁决') + ']\n' +
        proposalId + ' · ' + decision + ' · ' + title + (note ? '\n' + b.text('Note: ', '备注：') + note : '') + files;
      submitted = true;
      render();
      b.sendUser(receipt).catch(function (e) { fail(e); });
    }).catch(function (e) {
      busy = false;
      buttons.forEach(function (btn) { btn.disabled = false; });
      activeBtn.textContent = b.text('Retry', '重试');
      err.textContent = b.errorText(e);
      err.style.display = 'block';
      b.size();
    });
  }
  b.on('ui/notifications/tool-input', function (p) { input = (p && p.arguments) || {}; if (data) render(); });
  b.on('ui/notifications/tool-result', function (p) { data = b.resultOf(p); render(); });
  b.on('__ready', function () { if (data) render(); else { app.textContent = ''; var r = el('div', 'card'); app.appendChild(r); loading(r); } });
  b.on('__init_error', function (p) { app.textContent = (p && p.message) || b.text('Initialization failed', '初始化失败'); });
  b.init('weave-architecture-proposal');
})();
`;

const RUNTIME_EVIDENCE_JS = String.raw`
(function () {
${COMMON_HELPERS}
  function render() {
    app.textContent = '';
    var root = el('div', 'card');
    app.appendChild(root);
    if (submitted) { showReceipt(root); return; }
    if (!data) { loading(root); return; }
    var items = Array.isArray(data.items) ? data.items : [];
    root.appendChild(el('div', 'title', b.text('Runtime evidence proposals', '运行时证据提案')));
    var counts = data.counts || {};
    var meta = el('div', 'row');
    meta.appendChild(pill(b.text('pending ', '待审 ') + (counts.pending || 0)));
    meta.appendChild(pill(b.text('approved ', '已批准 ') + (counts.approved || 0)));
    meta.appendChild(pill(b.text('rejected ', '已拒绝 ') + (counts.rejected || 0)));
    root.appendChild(meta);
    if (items.length === 0) root.appendChild(el('div', 'empty', b.text('No proposals', '暂无提案')));
    items.forEach(function (item) {
      var box = el('div', 'box');
      var head = el('div', 'row-between');
      head.appendChild(el('div', 'box-title', item.subjectRef || item.proposalId || 'proposal'));
      head.appendChild(pill(item.status || 'pending'));
      box.appendChild(head);
      if (item.predicate) box.appendChild(el('div', 'muted', item.predicate));
      if (item.objectRef) box.appendChild(el('div', 'muted', b.text('Object: ', '对象：') + item.objectRef));
      if (item.location) box.appendChild(el('div', 'muted', b.text('Location: ', '位置：') + item.location));
      if (item.rationale) box.appendChild(el('div', '', item.rationale));
      if (item.status && item.status !== 'pending') {
        if (item.decisionReason) box.appendChild(el('div', 'muted', b.text('Reason: ', '原因：') + item.decisionReason));
        root.appendChild(box);
        return;
      }
      var reason = el('input', '');
      reason.type = 'text';
      reason.placeholder = b.text('Optional reason...', '可选原因…');
      box.appendChild(reason);
      var err = el('div', 'error', '');
      err.style.display = 'none';
      box.appendChild(err);
      var row = el('div', 'btn-row');
      function act(decision, btn) {
        if (busy) return;
        busy = true;
        var all = root.querySelectorAll('button');
        all.forEach(function (b2) { b2.disabled = true; });
        btn.textContent = b.text('Working...', '处理中…');
        var projectId = input.projectId != null ? input.projectId : item.projectId;
        var args = { projectId: projectId, proposalId: item.proposalId, decision: decision };
        if (reason.value.trim()) args.reason = reason.value.trim();
        b.tool('architecture_runtime_evidence_decide', args).then(function (res) {
          busy = false;
          receipt = '[' + b.text('MCP App runtime evidence decided', 'MCP App 运行时证据已裁决') + ']\n' +
            (item.proposalId || '') + ' · ' + decision + ' · ' + (item.subjectRef || '') +
            (reason.value.trim() ? '\n' + b.text('Reason: ', '原因：') + reason.value.trim() : '') +
            (res && res.evidenceId ? '\nEvidence: ' + res.evidenceId : '');
          submitted = true;
          render();
          b.sendUser(receipt).catch(function (e) { fail(e); });
        }).catch(function (e) {
          busy = false;
          all.forEach(function (b2) { b2.disabled = false; });
          btn.textContent = decision === 'approve' ? b.text('Approve', '批准') : b.text('Reject', '拒绝');
          err.textContent = b.errorText(e);
          err.style.display = 'block';
          b.size();
        });
      }
      var approve = el('button', 'btn', b.text('Approve', '批准'));
      approve.type = 'button';
      approve.addEventListener('click', function () { act('approve', approve); });
      var reject = el('button', 'btn btn-danger', b.text('Reject', '拒绝'));
      reject.type = 'button';
      reject.addEventListener('click', function () { act('reject', reject); });
      row.appendChild(approve);
      row.appendChild(reject);
      box.appendChild(row);
      root.appendChild(box);
    });
    b.size();
  }
  b.on('ui/notifications/tool-input', function (p) { input = (p && p.arguments) || {}; if (data) render(); });
  b.on('ui/notifications/tool-result', function (p) { data = b.resultOf(p); render(); });
  b.on('__ready', function () { if (data) render(); else { app.textContent = ''; var r = el('div', 'card'); app.appendChild(r); loading(r); } });
  b.on('__init_error', function (p) { app.textContent = (p && p.message) || b.text('Initialization failed', '初始化失败'); });
  b.init('weave-runtime-evidence');
})();
`;

const LAUNCH_STATE_JS = String.raw`
(function () {
${COMMON_HELPERS}
  function render() {
    app.textContent = '';
    var root = el('div', 'card');
    app.appendChild(root);
    if (submitted) { showReceipt(root); return; }
    if (!data) { loading(root); return; }
    var entries = Array.isArray(data.entries) ? data.entries : [];
    root.appendChild(el('div', 'title', b.text('Launch entries', '启动条目')));
    if (entries.length === 0) root.appendChild(el('div', 'empty', b.text('No launch entries', '暂无启动条目')));
    entries.forEach(function (rowData) {
      var entry = rowData.entry || {};
      var box = el('div', 'box');
      var head = el('div', 'row-between');
      head.appendChild(el('div', 'box-title', entry.name || entry.id || 'entry'));
      var pills = el('div', 'row');
      if (entry.target) pills.appendChild(pill(entry.target));
      if (entry.sandbox) pills.appendChild(pill('sandbox:' + entry.sandbox));
      if (entry.autostart) pills.appendChild(pill(b.text('autostart', '自启')));
      head.appendChild(pills);
      box.appendChild(head);
      if (entry.command) box.appendChild(el('pre', 'pre mono', entry.command));
      if (entry.cwd) box.appendChild(el('div', 'muted', b.text('cwd: ', '目录：') + entry.cwd));
      var live = Array.isArray(rowData.live) ? rowData.live : [];
      if (live.length > 0) {
        box.appendChild(el('div', 'section-title', b.text('Live instances', '运行中实例')));
        live.forEach(function (inst) {
          var line = el('div', 'row-between');
          var info = el('div', 'mono', inst.id + ' · ' + (inst.status || '') + (inst.startedAt ? ' · ' + inst.startedAt : ''));
          line.appendChild(info);
          if (entry.target === 'web') {
            var stop = el('button', 'btn btn-danger', b.text('Stop', '停止'));
            stop.type = 'button';
            stop.addEventListener('click', function () { act('stop', entry, inst, stop, root); });
            line.appendChild(stop);
          } else {
            line.appendChild(el('span', 'muted', b.text('external', '外部终端')));
          }
          box.appendChild(line);
        });
      }
      var run = el('button', 'btn', b.text('Run', '运行'));
      run.type = 'button';
      run.addEventListener('click', function () { act('run', entry, null, run, root); });
      box.appendChild(run);
      root.appendChild(box);
    });
    b.size();
  }
  function act(kind, entry, inst, btn, root) {
    if (busy) return;
    busy = true;
    var all = root.querySelectorAll('button');
    all.forEach(function (b2) { b2.disabled = true; });
    btn.textContent = b.text('Working...', '处理中…');
    var projectId = input.projectId != null ? input.projectId : entry.projectId;
    var call = kind === 'run'
      ? b.tool('launch_run', { projectId: projectId, entryId: entry.id })
      : b.tool('launch_stop', { projectId: projectId, instanceId: inst.id });
    call.then(function (res) {
      busy = false;
      if (kind === 'run') {
        receipt = '[' + b.text('MCP App launch entry started', 'MCP App 已启动条目') + ']\n' +
          (entry.name || entry.id) + ' -> ' + ((res && res.instanceId) || '') + ' (' + ((res && res.target) || entry.target || '') + ')';
      } else {
        receipt = '[' + b.text('MCP App launch instance stopped', 'MCP App 已停止实例') + ']\n' +
          (entry.name || entry.id) + ' -> ' + inst.id;
      }
      submitted = true;
      render();
      b.sendUser(receipt).catch(function (e) { fail(e); });
    }).catch(function (e) {
      busy = false;
      all.forEach(function (b2) { b2.disabled = false; });
      btn.textContent = kind === 'run' ? b.text('Run', '运行') : b.text('Stop', '停止');
      fail(e);
    });
  }
  b.on('ui/notifications/tool-input', function (p) { input = (p && p.arguments) || {}; if (data) render(); });
  b.on('ui/notifications/tool-result', function (p) { data = b.resultOf(p); render(); });
  b.on('__ready', function () { if (data) render(); else { app.textContent = ''; var r = el('div', 'card'); app.appendChild(r); loading(r); } });
  b.on('__init_error', function (p) { app.textContent = (p && p.message) || b.text('Initialization failed', '初始化失败'); });
  b.init('weave-launch-state');
})();
`;

const NOTIFY_COMPOSE_JS = String.raw`
(function () {
${COMMON_HELPERS}
  var channels = null;
  var channelsError = '';
  function sendNow(payload, btn, err) {
    if (busy) return;
    busy = true;
    var all = app.querySelectorAll('button');
    all.forEach(function (b2) { b2.disabled = true; });
    btn.textContent = b.text('Sending...', '发送中…');
    b.tool('notify_send', payload).then(function (res) {
      busy = false;
      var result = (res && res.result) || res || {};
      var ok = result.ok !== false;
      var detail = result.error || result.output || '';
      receipt = '[' + b.text('MCP App notify sent', 'MCP App 通知已发送') + ']\n' +
        (payload.type || 'text') + ' -> ' + (payload.channelId || b.text('broadcast', '广播')) +
        '\n' + b.text('Result: ', '结果：') + (ok ? 'ok' : 'failed') + (detail ? ' · ' + detail : '');
      submitted = true;
      render();
      b.sendUser(receipt).catch(function (e) { fail(e); });
    }).catch(function (e) {
      busy = false;
      all.forEach(function (b2) { b2.disabled = false; });
      btn.textContent = b.text('Send', '发送');
      err.textContent = b.errorText(e);
      err.style.display = 'block';
      b.size();
    });
  }
  function loadChannels() {
    channels = [];
    var args = {};
    if (input.sessionId) args.sessionId = input.sessionId;
    b.tool('notify_channels', args).then(function (res) {
      channels = Array.isArray(res && res.channels) ? res.channels : [];
      if (!submitted) render();
    }).catch(function (e) {
      channelsError = b.errorText(e);
      channels = [];
      if (!submitted) render();
    });
  }
  function render() {
    app.textContent = '';
    var root = el('div', 'card');
    app.appendChild(root);
    if (submitted) { showReceipt(root); return; }
    root.appendChild(el('div', 'title', input.title || b.text('Compose notification', '撰写通知')));
    if (input.description) root.appendChild(el('div', 'desc', input.description));
    var type = input.type || 'text';
    var form = el('div', '');
    root.appendChild(form);
    function field(label, control) {
      var wrap = el('div', 'field');
      wrap.appendChild(el('label', 'label', label));
      wrap.appendChild(control);
      form.appendChild(wrap);
      return control;
    }
    var typeSel = document.createElement('select');
    ['text', 'markdown', 'link', 'card', 'image', 'file'].forEach(function (t) {
      var o = document.createElement('option');
      o.value = t; o.textContent = t;
      if (t === type) o.selected = true;
      typeSel.appendChild(o);
    });
    field(b.text('Type', '类型'), typeSel);
    var channelSel = document.createElement('select');
    var broadcast = document.createElement('option');
    broadcast.value = '';
    broadcast.textContent = b.text('Broadcast (enabled channels)', '广播（全部启用通道）');
    channelSel.appendChild(broadcast);
    (channels || []).forEach(function (ch) {
      var o = document.createElement('option');
      o.value = ch.id;
      o.textContent = (ch.name || ch.id) + ' (' + (ch.kind || '') + ')';
      if (input.channelId && ch.id === input.channelId) o.selected = true;
      channelSel.appendChild(o);
    });
    field(b.text('Channel', '通道'), channelSel);
    if (channelsError) root.appendChild(el('div', 'muted', b.text('Could not load channels: ', '通道列表加载失败：') + channelsError));
    var titleInput = document.createElement('input');
    titleInput.type = 'text';
    titleInput.value = input.title || '';
    titleInput.placeholder = b.text('Optional title', '可选标题');
    field(b.text('Title', '标题'), titleInput);
    var contentInput = document.createElement('textarea');
    contentInput.value = input.content || '';
    contentInput.placeholder = b.text('Message content', '消息正文');
    field(b.text('Content', '正文'), contentInput);
    var urlInput = document.createElement('input');
    urlInput.type = 'text';
    urlInput.value = input.url || '';
    urlInput.placeholder = 'https://...';
    field(b.text('Link URL', '链接地址'), urlInput);
    var attachInput = document.createElement('textarea');
    attachInput.value = Array.isArray(input.attachments) ? input.attachments.join('\n') : '';
    attachInput.placeholder = b.text('One daemon-local absolute path per line', '每行一个 daemon 本机绝对路径');
    field(b.text('Attachments', '附件'), attachInput);
    var err = el('div', 'error', '');
    err.style.display = 'none';
    root.appendChild(err);
    var btn = el('button', 'btn', input.sendLabel || b.text('Send', '发送'));
    btn.type = 'button';
    btn.addEventListener('click', function () {
      err.style.display = 'none';
      var payload = {
        type: typeSel.value,
        content: contentInput.value
      };
      if (input.sessionId) payload.sessionId = input.sessionId;
      if (channelSel.value) payload.channelId = channelSel.value;
      if (titleInput.value.trim()) payload.title = titleInput.value.trim();
      if (urlInput.value.trim()) payload.url = urlInput.value.trim();
      var attachments = attachInput.value.split(/\r?\n/).map(function (x) { return x.trim(); }).filter(Boolean);
      if (attachments.length) payload.attachments = attachments;
      if (Array.isArray(input.fields) && input.fields.length) payload.fields = input.fields;
      if (Array.isArray(input.buttons) && input.buttons.length) payload.buttons = input.buttons;
      if (!payload.content.trim() && !payload.attachments) {
        err.textContent = b.text('Content is required', '请填写正文');
        err.style.display = 'block';
        return;
      }
      sendNow(payload, btn, err);
    });
    root.appendChild(btn);
    b.size();
  }
  b.on('ui/notifications/tool-input', function (p) {
    input = (p && p.arguments) || {};
    render();
    if (channels === null) loadChannels();
  });
  b.on('__ready', function () {
    if (!submitted) {
      app.textContent = '';
      var r = el('div', 'card');
      app.appendChild(r);
      loading(r);
    }
  });
  b.on('__init_error', function (p) { app.textContent = (p && p.message) || b.text('Initialization failed', '初始化失败'); });
  b.init('weave-notify-compose');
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

export const ARCHITECTURE_CARD_RESOURCES: readonly McpResourceDef[] = [
  resource(ARCHITECTURE_PROPOSAL_URI, 'weave-architecture-proposal', 'Architecture proposal decision card', PROPOSAL_JS),
  resource(RUNTIME_EVIDENCE_LIST_URI, 'weave-runtime-evidence', 'Runtime evidence proposals decision card', RUNTIME_EVIDENCE_JS),
];

export const LAUNCH_CARD_RESOURCES: readonly McpResourceDef[] = [
  resource(LAUNCH_STATE_URI, 'weave-launch-state', 'Launch entries and live instances control card', LAUNCH_STATE_JS),
];

export const NOTIFY_CARD_RESOURCES: readonly McpResourceDef[] = [
  resource(NOTIFY_COMPOSE_URI, 'weave-notify-compose', 'Outbound notification compose card', NOTIFY_COMPOSE_JS),
];
