#!/usr/bin/env node
/**
 * 测试用 MCP server（stdio，零依赖手写 JSON-RPC）：
 * - tools/list 带 SEP-1865 widget 声明（_meta.ui.resourceUri）
 * - resources/read 回 ui://test/panel.html 的 HTML
 * - echo 工具回显入参（widget→host 工具调用代理的验证靶）
 */
const WIDGET_HTML = `<!doctype html><html><head><meta charset="utf-8"><title>test widget</title></head>
<body><h1 id="t">widget panel</h1><script>
window.addEventListener('message', function (e) {
  var d = e.data || {};
  if (d.jsonrpc === '2.0' && d.method === 'ui/initialize') {
    parent.postMessage({ jsonrpc: '2.0', id: d.id, result: { protocolVersion: '2026-01-26', hostInfo: { name: 'test' }, hostCapabilities: {}, hostContext: { theme: 'dark', displayMode: 'inline', availableDisplayModes: ['inline', 'pip'] } } }, '*');
  }
  if (d.jsonrpc === '2.0' && d.method === 'ui/notifications/tool-result') {
    document.getElementById('t').textContent = 'tool-result';
  }
});
</script></body></html>`;

let buf = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buf += chunk;
  let nl;
  while ((nl = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, nl);
    buf = buf.slice(nl + 1);
    if (!line.trim()) continue;
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      continue;
    }
    handle(msg);
  }
});

function send(msg) {
  process.stdout.write(`${JSON.stringify(msg)}\n`);
}

function handle(msg) {
  const { id, method, params } = msg;
  if (method === 'initialize') {
    send({ jsonrpc: '2.0', id, result: { protocolVersion: '2025-06-18', capabilities: { tools: {}, resources: {} }, serverInfo: { name: 'widget-test', version: '1.0.0' } } });
    return;
  }
  if (method === 'notifications/initialized') return;
  if (method === 'tools/list') {
    send({
      jsonrpc: '2.0',
      id,
      result: {
        tools: [
          {
            name: 'echo',
            description: 'echo args back',
            inputSchema: { type: 'object' },
            _meta: { ui: { resourceUri: 'ui://test/panel.html', visibility: ['model', 'app'] } },
          },
        ],
      },
    });
    return;
  }
  if (method === 'resources/read') {
    if (params.uri === 'ui://test/data.json') {
      send({
        jsonrpc: '2.0',
        id,
        result: { contents: [{ uri: params.uri, mimeType: 'application/json', text: '{"a":1}' }] },
      });
      return;
    }
    if (params.uri === 'ui://test/image.png') {
      send({
        jsonrpc: '2.0',
        id,
        result: { contents: [{ uri: params.uri, mimeType: 'image/png', text: 'not html' }] },
      });
      return;
    }
    if (params.uri !== 'ui://test/panel.html') {
      send({ jsonrpc: '2.0', id, error: { code: -32602, message: `unknown resource: ${params.uri}` } });
      return;
    }
    send({
      jsonrpc: '2.0',
      id,
      result: { contents: [{ uri: params.uri, mimeType: 'text/html;profile=mcp-app', text: WIDGET_HTML }] },
    });
    return;
  }
  if (method === 'tools/call') {
    send({
      jsonrpc: '2.0',
      id,
      result: { content: [{ type: 'text', text: JSON.stringify({ echoed: params.arguments }) }], isError: false },
    });
    return;
  }
  if (id !== undefined) send({ jsonrpc: '2.0', id, error: { code: -32601, message: `unknown method: ${method}` } });
}
