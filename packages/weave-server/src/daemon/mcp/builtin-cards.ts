import type { McpResourceDef } from './registry.js';

/** weave 内置 MCP 卡片资源（静态 HTML；View 只走标准 MCP Apps JSON-RPC 桥）。 */
export const REQUEST_USER_INPUT_URI = 'ui://weave/forms/request-user-input';
export const ANSWER_QUESTIONS_URI = 'ui://weave/forms/answer-questions';

const CARD_CSS = String.raw`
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
`;

const BRIDGE_JS = String.raw`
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
    }
  };
  bridge.on('ui/notifications/host-context-changed', function (p) {
    if (p && p.theme) document.documentElement.style.colorScheme = p.theme;
  });
  window.__weaveBridge = bridge;
})();
`;

const REQUEST_USER_INPUT_JS = String.raw`
(function () {
  var b = window.__weaveBridge;
  var app = document.getElementById('app');
  var input = null;
  var submitted = false;
  var submittedText = '';

  function el(tag, cls, text) {
    var e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  }

  function optionList(field) {
    return Array.isArray(field.options) ? field.options : [];
  }

  function inputEl(field) {
    var tag = field.type === 'textarea' ? 'textarea' : 'input';
    var e = el(tag, '');
    if (tag === 'input') e.type = field.type === 'number' ? 'number' : 'text';
    if (field.placeholder) e.placeholder = field.placeholder;
    if (field.default !== undefined && field.default !== null) e.value = String(field.default);
    e.dataset.fieldId = field.id;
    e.dataset.kind = field.type || 'text';
    return e;
  }

  function addOption(container, field, idx, text, cls) {
    var label = el('label', 'option ' + (cls || ''));
    var box = el('input', '');
    box.type = field.type === 'multi-select' || field.type === 'checkbox' ? 'checkbox' : 'radio';
    if (box.type === 'radio' && field.type === 'radio') box.name = 'f_' + field.id;
    box.dataset.fieldId = field.id;
    box.dataset.optionIndex = String(idx);
    box.dataset.kind = field.type;
    if (idx >= 0 && field.default !== undefined && field.default !== null) {
      var opt = field.options && field.options[idx] ? field.options[idx] : null;
      var optVal = opt ? String(opt.value) : String(idx);
      var optLabel = opt ? String(opt.label || opt.value || '') : String(idx);
      if (Array.isArray(field.default)) {
        box.checked = field.default.map(String).indexOf(optVal) >= 0 || field.default.map(String).indexOf(optLabel) >= 0;
      } else {
        box.checked = String(field.default) === optVal || String(field.default) === optLabel || String(field.default) === String(idx);
      }
    }
    if (field.type === 'confirm' && field.default === true) box.checked = true;
    var textWrap = el('span', 'option-text');
    textWrap.appendChild(el('span', '', text));
    if (field.options && field.options[idx] && field.options[idx].description) {
      textWrap.appendChild(el('div', 'option-desc', field.options[idx].description));
    }
    label.appendChild(box);
    label.appendChild(textWrap);
    container.appendChild(label);
    return box;
  }

  function renderField(field) {
    var wrap = el('div', 'field');
    var label = el('label', 'label', field.label || field.id);
    if (field.required) label.appendChild(el('span', 'required', '*'));
    wrap.appendChild(label);
    if (field.description) wrap.appendChild(el('div', 'hint', field.description));
    var type = field.type || 'text';
    if (type === 'select') {
      var select = el('select', '');
      select.dataset.fieldId = field.id;
      select.dataset.kind = 'select';
      select.appendChild(el('option', '', ''));
      select.firstChild.value = '';
      optionList(field).forEach(function (opt, i) {
        var o = el('option', '', opt.label || opt.value || String(i));
        o.value = String(i);
        if (field.default !== undefined && field.default !== null) {
          if (String(field.default) === String(opt.value) || String(field.default) === String(opt.label) || String(field.default) === String(i)) {
            o.selected = true;
          }
        }
        select.appendChild(o);
      });
      wrap.appendChild(select);
      if (field.allowOther) {
        var other = inputEl({ id: field.id, type: 'text', placeholder: field.placeholder || 'Other' });
        other.dataset.otherFor = field.id;
        other.className = 'other';
        wrap.appendChild(other);
      }
    } else if (type === 'radio' || type === 'checkbox' || type === 'multi-select') {
      var boxWrap = el('div', 'options');
      optionList(field).forEach(function (opt, i) { addOption(boxWrap, field, i, opt.label || opt.value || String(i)); });
      if (field.allowOther) {
        var otherOpt = addOption(boxWrap, field, -1, field.placeholder || 'Other', '');
        otherOpt.dataset.other = '1';
        var otherText = inputEl({ id: field.id, type: 'text', placeholder: field.placeholder || 'Other' });
        otherText.dataset.otherFor = field.id;
        otherText.className = 'other';
        wrap.appendChild(boxWrap);
        wrap.appendChild(otherText);
        return wrap;
      }
      wrap.appendChild(boxWrap);
    } else if (type === 'confirm') {
      var confirmWrap = el('div', 'options');
      var confirmBox = addOption(confirmWrap, { id: field.id, type: 'checkbox', options: [], default: field.default === true }, 0, field.placeholder || 'Confirm');
      if (field.default === true) confirmBox.checked = true;
      wrap.appendChild(confirmWrap);
    } else {
      wrap.appendChild(inputEl(field));
    }
    return wrap;
  }

  function readField(field) {
    var type = field.type || 'text';
    var nodes = app.querySelectorAll('[data-field-id="' + String(field.id).replace(/"/g, '\\"') + '"]');
    if (type === 'confirm') {
      var cb = app.querySelector('input[type="checkbox"][data-field-id="' + String(field.id).replace(/"/g, '\\"') + '"]');
      return cb && cb.checked ? { ok: true, text: 'Yes', value: true } : { ok: !field.required, text: 'No', value: false };
    }
    if (type === 'checkbox' || type === 'multi-select' || type === 'radio' || type === 'select') {
      var checked = [];
      nodes.forEach(function (n) {
        if (n.type === 'select-one') {
          if (n.value !== '') checked.push({ index: Number(n.value), node: n });
        } else if (n.checked) {
          checked.push({ index: Number(n.dataset.optionIndex), node: n });
        }
      });
      var other = app.querySelector('[data-other-for="' + String(field.id).replace(/"/g, '\\"') + '"]');
      var otherVal = other && other.value.trim();
      if (otherVal) checked.push({ index: -1, raw: otherVal });
      if (checked.length === 0) {
        if (field.required) return { ok: false, error: (field.label || field.id) + b.text(' is required', ' 为必填项') };
        return { ok: true, text: '' };
      }
      var labels = checked.map(function (item) {
        if (item.raw) return item.raw;
        if (item.index < 0) return b.text('Other', '其他');
        var opt = optionList(field)[item.index];
        return opt ? (opt.label || opt.value || ('#' + (item.index + 1))) : ('#' + (item.index + 1));
      });
      return { ok: true, text: labels.join(', '), value: labels };
    }
    var node = nodes[0];
    var raw = node ? node.value : '';
    var trimmed = String(raw).trim();
    if (field.required && !trimmed) return { ok: false, error: (field.label || field.id) + b.text(' is required', ' 为必填项') };
    if (type === 'number') {
      if (trimmed && !isFinite(Number(trimmed))) return { ok: false, error: (field.label || field.id) + b.text(' must be a number', ' 必须是数字') };
      return { ok: true, text: trimmed, value: trimmed ? Number(trimmed) : null };
    }
    return { ok: true, text: trimmed };
  }

  function render() {
    app.textContent = '';
    var root = el('div', 'card');
    app.appendChild(root);
    if (!input) {
      root.appendChild(el('div', 'empty', b.text('Loading...', '加载中…')));
      return;
    }
    root.appendChild(el('div', 'title', input.title || b.text('Question', '请选择')));
    if (input.description) root.appendChild(el('div', 'desc', input.description));
    if (submitted) {
      root.appendChild(el('div', 'ok', b.text('Submitted', '已提交')));
      root.appendChild(el('div', 'receipt', submittedText));
      b.size();
      return;
    }
    var fields = Array.isArray(input.fields) ? input.fields : [];
    var form = el('div', '');
    fields.forEach(function (field) { form.appendChild(renderField(field)); });
    var err = el('div', 'error', '');
    err.style.display = 'none';
    var btn = el('button', 'btn', input.submitLabel || b.text('Submit', '提交'));
    btn.type = 'button';
    form.appendChild(err);
    form.appendChild(btn);
    btn.addEventListener('click', function () {
      if (submitted) return;
      err.style.display = 'none';
      var answers = [];
      for (var i = 0; i < fields.length; i++) {
        var r = readField(fields[i]);
        if (!r.ok) {
          err.textContent = r.error;
          err.style.display = 'block';
          return;
        }
        answers.push({ field: fields[i], text: r.text, value: r.value });
      }
      var lines = ['[MCP App user input: ' + (input.title || 'Question') + ']'];
      answers.forEach(function (a) {
        lines.push((a.field.label || a.field.id) + ': ' + (a.text || '(empty)'));
      });
      var text = lines.join('\n');
      btn.disabled = true;
      b.request('ui/message', {
        role: 'user',
        content: [{ type: 'text', text: text }]
      }).then(function (res) {
        if (res && res.isError) {
          btn.disabled = false;
          err.textContent = b.text('Failed to submit', '提交失败');
          err.style.display = 'block';
          return;
        }
        submitted = true;
        submittedText = text;
        render();
      }).catch(function (e) {
        btn.disabled = false;
        err.textContent = (e && e.message) || String(e);
        err.style.display = 'block';
      });
    });
    root.appendChild(form);
    b.size();
  }

  b.on('ui/notifications/tool-input', function (p) { input = (p && p.arguments) || {}; render(); });
  b.on('ui/notifications/tool-result', function () { if (input) render(); });
  b.on('__ready', function () { if (input) render(); });
  b.on('__init_error', function (p) { app.textContent = (p && p.message) || b.text('Initialization failed', '初始化失败'); });
  b.init('weave-request-user-input');
})();
`;

const ANSWER_QUESTIONS_JS = String.raw`
(function () {
  var b = window.__weaveBridge;
  var app = document.getElementById('app');
  var entries = [];
  var submitted = false;
  var submittedText = '';

  function el(tag, cls, text) {
    var e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  }

  function parseQuestions(params) {
    if (params && params.structuredContent && Array.isArray(params.structuredContent.questions)) {
      return params.structuredContent.questions;
    }
    var content = params && Array.isArray(params.content) ? params.content : [];
    for (var i = 0; i < content.length; i++) {
      if (content[i] && typeof content[i].text === 'string') {
        try {
          var parsed = JSON.parse(content[i].text);
          if (parsed && Array.isArray(parsed.questions)) return parsed.questions;
        } catch (e) { /* ignore */ }
      }
    }
    return [];
  }

  function renderQuestion(entryIdx, q) {
    var box = el('div', 'box');
    box.appendChild(el('div', 'box-title', q.header || q.question || q.key));
    if (q.header && q.question) box.appendChild(el('div', 'hint', q.question));
    var opts = Array.isArray(q.options) ? q.options : [];
    var wrap = el('div', 'options');
    var textInputs = [];
    opts.forEach(function (opt, idx) {
      var label = el('label', 'option');
      var boxEl = el('input', '');
      boxEl.type = q.multiSelect ? 'checkbox' : 'radio';
      if (!q.multiSelect) boxEl.name = 'q_' + entryIdx + '_' + q.key;
      boxEl.dataset.entry = String(entryIdx);
      boxEl.dataset.qkey = q.key;
      boxEl.dataset.opt = String(idx);
      boxEl.dataset.inputOpt = opt.input ? '1' : '';
      label.appendChild(boxEl);
      var tw = el('span', 'option-text');
      tw.appendChild(el('span', '', opt.label || ('#' + (idx + 1))));
      if (opt.description) tw.appendChild(el('div', 'option-desc', opt.description));
      label.appendChild(tw);
      wrap.appendChild(label);
      if (opt.input) {
        var text = el('input', 'other');
        text.type = 'text';
        text.placeholder = b.text('Enter your answer...', '输入你的回答…');
        text.dataset.entry = String(entryIdx);
        text.dataset.qkey = q.key;
        text.dataset.inputText = '1';
        textInputs.push({ el: text, radio: boxEl });
      }
    });
    box.appendChild(wrap);
    textInputs.forEach(function (item) {
      item.el.addEventListener('focus', function () { item.radio.checked = true; });
      item.el.addEventListener('input', function () { item.radio.checked = true; });
      box.appendChild(item.el);
    });
    return box;
  }

  function render() {
    app.textContent = '';
    var root = el('div', 'card');
    app.appendChild(root);
    if (submitted) {
      root.appendChild(el('div', 'ok', b.text('Submitted', '已提交')));
      root.appendChild(el('div', 'receipt', submittedText));
      b.size();
      return;
    }
    if (!entries.length) {
      root.appendChild(el('div', 'empty', b.text('No pending questions', '暂无待答问题')));
      b.size();
      return;
    }
    var answerable = [];
    entries.forEach(function (entry, entryIdx) {
      var qs = (Array.isArray(entry.questions) ? entry.questions : []).filter(function (q) {
      return !q.submit && Array.isArray(q.options) && q.options.length > 0;
    });
      if (qs.length === 0) return;
      var section = el('div', '');
      section.appendChild(el('div', 'title', (entry.sessionId || 'session') + (entry.kind ? ' · ' + entry.kind : '')));
      qs.forEach(function (q) { section.appendChild(renderQuestion(entryIdx, q)); });
      root.appendChild(section);
      answerable.push({ entry: entry, idx: entryIdx, questions: qs });
    });
    if (answerable.length === 0) {
      root.appendChild(el('div', 'empty', b.text('No answerable questions', '暂无可作答的问题')));
      b.size();
      return;
    }
    var err = el('div', 'error', '');
    err.style.display = 'none';
    var btn = el('button', 'btn', b.text('Submit answers', '提交作答'));
    btn.type = 'button';
    root.appendChild(err);
    root.appendChild(btn);

    function collectEntry(item) {
      var answers = [];
      var labels = [];
      for (var i = 0; i < item.questions.length; i++) {
        var q = item.questions[i];
        var opts = Array.isArray(q.options) ? q.options : [];
        if (opts.length === 0) continue;
        var nodes = app.querySelectorAll('[data-entry="' + item.idx + '"][data-qkey="' + String(q.key).replace(/"/g, '\\"') + '"]');
        var chosen = [];
        var hasInput = false;
        nodes.forEach(function (n) {
          if (n.type === 'checkbox' || n.type === 'radio') {
            if (n.checked) {
              chosen.push(Number(n.dataset.opt));
              if (n.dataset.inputOpt === '1') hasInput = true;
            }
          }
        });
        if (chosen.length === 0) continue;
        var textNode = app.querySelector('[data-input-text="1"][data-entry="' + item.idx + '"][data-qkey="' + String(q.key).replace(/"/g, '\\"') + '"]');
        var text = textNode ? textNode.value.trim() : '';
        if (hasInput && !text) return { ok: false, error: (q.header || q.question || q.key) + b.text(' needs text', ' 需要填写文本') };
        var pick = { questionKey: q.key, options: chosen };
        if (text) pick.text = text;
        answers.push(pick);
        labels.push((q.header || q.question || q.key) + ': ' + chosen.map(function (idx) {
          return opts[idx] ? (opts[idx].label || ('#' + (idx + 1))) : ('#' + (idx + 1));
        }).join(', ') + (text ? ' (' + text + ')' : ''));
      }
      if (answers.length === 0) return { ok: true, skipped: true };
      var submitStep = (item.entry.questions || []).find(function (q) { return q.submit; });
      if (submitStep) {
        if (submitStep.options && submitStep.options.length > 0) {
          answers.push({ questionKey: submitStep.key, options: [0] });
        }
      }
      return { ok: true, sessionId: item.entry.sessionId, answers: answers, labels: labels };
    }

    btn.addEventListener('click', function () {
      if (submitted) return;
      err.style.display = 'none';
      var prepared = [];
      for (var i = 0; i < answerable.length; i++) {
        var r = collectEntry(answerable[i]);
        if (!r.ok) {
          err.textContent = r.error;
          err.style.display = 'block';
          return;
        }
        if (!r.skipped) prepared.push(r);
      }
      if (prepared.length === 0) {
        err.textContent = b.text('Select an answer first', '请先选择答案');
        err.style.display = 'block';
        return;
      }
      btn.disabled = true;
      var lines = ['[MCP App answered questions]'];
      var errors = [];
      var chain = Promise.resolve();
      prepared.forEach(function (item) {
        chain = chain.then(function () {
          return b.request('tools/call', {
            name: 'answer_question',
            arguments: { sessionId: item.sessionId, answers: item.answers }
          }).then(function (res) {
            if (res && res.isError) {
              var msg = b.text('answer failed', '作答失败');
              if (Array.isArray(res.content) && res.content[0] && res.content[0].text) msg = res.content[0].text;
              errors.push(item.sessionId + ': ' + msg);
              return;
            }
            lines.push('session ' + item.sessionId + ': ' + item.labels.join(' | '));
          }).catch(function (e) {
            errors.push(item.sessionId + ': ' + ((e && e.message) || String(e)));
          });
        });
      });
      chain.then(function () {
        if (lines.length === 1) {
          btn.disabled = false;
          err.textContent = errors.join('; ') || b.text('No answer submitted', '未提交作答');
          err.style.display = 'block';
          return;
        }
        var text = lines.join('\n') + (errors.length ? '\n' + b.text('Errors: ', '错误：') + errors.join('; ') : '');
        return b.request('ui/message', {
          role: 'user',
          content: [{ type: 'text', text: text }]
        }).then(function (res) {
          if (res && res.isError) {
            btn.disabled = false;
            err.textContent = b.text('Failed to notify session', '通知会话失败');
            err.style.display = 'block';
            return;
          }
          submitted = true;
          submittedText = text;
          render();
        }).catch(function (e) {
          btn.disabled = false;
          err.textContent = (e && e.message) || String(e);
          err.style.display = 'block';
        });
      });
    });
    b.size();
  }

  b.on('ui/notifications/tool-result', function (p) {
    entries = parseQuestions(p);
    render();
  });
  b.on('__ready', function () { if (entries.length) render(); });
  b.on('__init_error', function (p) { app.textContent = (p && p.message) || b.text('Initialization failed', '初始化失败'); });
  b.init('weave-answer-questions');
})();
`;

function cardHtml(bodyId: string, script: string): string {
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

const REQUEST_USER_INPUT_HTML = cardHtml('app', REQUEST_USER_INPUT_JS);
const ANSWER_QUESTIONS_HTML = cardHtml('app', ANSWER_QUESTIONS_JS);

export const BUILTIN_CARD_RESOURCES: readonly McpResourceDef[] = [
  {
    uri: REQUEST_USER_INPUT_URI,
    name: 'weave-request-user-input',
    description: 'Interactive form card for weave request_user_input',
    mimeType: 'text/html;profile=mcp-app',
    html: REQUEST_USER_INPUT_HTML,
  },
  {
    uri: ANSWER_QUESTIONS_URI,
    name: 'weave-answer-questions',
    description: 'Interactive card for answering pending blocking questions',
    mimeType: 'text/html;profile=mcp-app',
    html: ANSWER_QUESTIONS_HTML,
  },
];
