// POC: headless Edge + CDP screencast -> SSE -> canvas. 一次性验证脚本，不接 daemon。
// 用法: node scripts/poc-browser-stream.mjs [--url http://127.0.0.1:7333/demo]
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const EDGE = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const WIDTH = 1280;
const HEIGHT = 800;
let SSE_PORT = 7333;

const args = process.argv.slice(2);
const headed = args.includes('--headed');
const startUrl = args.includes('--url') ? args[args.indexOf('--url') + 1] : `http://127.0.0.1:${SSE_PORT}/demo`;

const profile = mkdtempSync(path.join(tmpdir(), 'weave-poc-'));
const stats = { frames: 0, e2e: [], startedAt: Date.now(), lastSecond: 0, fps: 0, fpsBase: 0 };
const clients = new Set();

let wsUrl = null;
const edge = spawn(
  EDGE,
  [
    ...(headed ? ['--window-position=-2400,0'] : ['--headless=new']),
    '--remote-debugging-port=0',
    `--user-data-dir=${profile}`,
    `--window-size=${WIDTH},${HEIGHT}`,
    '--disable-background-timer-throttling',
    '--disable-renderer-backgrounding',
    '--disable-backgrounding-occluded-windows',
    '--disable-features=CalculateNativeWinOcclusion',
    '--disable-ipc-flooding-protection',
    '--disable-frame-rate-limit',
    '--disable-gpu-vsync',
    '--disable-gpu',
    '--run-all-compositor-stages-before-draw',
    '--disable-new-content-rendering-timeout',
    '--no-first-run',
    '--no-default-browser-check',
    'about:blank',
  ],
  { stdio: ['ignore', 'ignore', 'pipe'] },
);
edge.stderr.on('data', (d) => {
  const m = /DevTools listening on (ws:\/\/\S+)/.exec(String(d));
  if (m) wsUrl = m[1];
});

function cleanup() {
  try { edge.kill(); } catch {}
  try { rmSync(profile, { recursive: true, force: true }); } catch {}
  server.close();
  process.exit(0);
}
process.on('SIGINT', cleanup);
process.on('SIGTERM', cleanup);

for (let i = 0; i < 150 && !wsUrl; i++) await new Promise((r) => setTimeout(r, 100));
if (!wsUrl) throw new Error('CDP endpoint did not come up');
const cdpPort = new URL(wsUrl).port;
await new Promise((r) => setTimeout(r, 800));
const list = await (await fetch(`http://127.0.0.1:${cdpPort}/json/list`)).json();
let page =
  list.find((t) => t.type === 'page' && t.url === 'about:blank') ??
  list.find((t) => t.type === 'page' && !t.url.startsWith('edge://'));
if (!page) {
  page = await (await fetch(`http://127.0.0.1:${cdpPort}/json/new?about:blank`, { method: 'PUT' })).json();
}
console.log('page:', page.url, page.webSocketDebuggerUrl);
const ws = new WebSocket(page.webSocketDebuggerUrl);
await new Promise((resolve, reject) => {
  ws.onopen = resolve;
  ws.onerror = reject;
});

let nextId = 1;
const pending = new Map();
ws.onmessage = (ev) => {
  const msg = JSON.parse(ev.data);
  if (msg.id && pending.has(msg.id)) {
    const { resolve, reject, method } = pending.get(msg.id);
    pending.delete(msg.id);
    if (msg.error) reject(new Error(`${method}: ${msg.error.message}`));
    else resolve(msg.result);
    return;
  }
  if (msg.method === 'Page.screencastFrame') {
    const recv = Date.now();
    stats.frames++;
    const sec = Math.floor((recv - stats.startedAt) / 1000);
    if (sec !== stats.lastSecond) {
      stats.fps = stats.frames - (stats.fpsBase ?? 0);
      stats.fpsBase = stats.frames;
      stats.lastSecond = sec;
    }
    const payload = JSON.stringify({ t: recv, img: msg.params.data });
    for (const res of clients) res.write(`data: ${payload}\n\n`);
    send('Page.screencastFrameAck', { sessionId: msg.params.sessionId }).catch((e) => console.log('ack err', e.message));
  }
};

function send(method, params = {}) {
  const id = nextId++;
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject, method });
    ws.send(JSON.stringify({ id, method, params }));
  });
}

await send('Page.enable');

const HTML = `<!doctype html><meta charset="utf-8"><title>POC</title>
<style>html,body{margin:0;background:#111;color:#ddd;font:12px monospace}canvas{display:block;width:100%;max-width:${WIDTH}px;background:#000}#hud{position:fixed;top:4px;left:4px;background:#000a;padding:4px 8px;border-radius:4px;white-space:pre}</style>
<canvas id="c" width="${WIDTH}" height="${HEIGHT}"></canvas><div id="hud">--</div>
<script>
const c=document.getElementById('c'),ctx=c.getContext('bitmaprenderer'),hud=document.getElementById('hud');
let n=0,frames=0,last=performance.now(),e2e=[];
new EventSource('/events').onmessage=async(ev)=>{
  const m=JSON.parse(ev.data);
  const d=Date.now()-m.t; e2e.push(d); if(e2e.length>120)e2e.shift();
  fetch('/latency',{method:'POST',body:String(d)});
  const b=await (await fetch('data:image/jpeg;base64,'+m.img)).blob();
  ctx.transferFromImageBitmap(await createImageBitmap(b));
  frames++;n++;
  const now=performance.now();
  if(now-last>500){hud.textContent='fps '+(frames*1000/(now-last)).toFixed(1)+'\\nframes '+n+'\\ne2e '+(e2e.reduce((a,b)=>a+b,0)/e2e.length).toFixed(1)+'ms';frames=0;last=now;}
};
</script>`;

const DEMO = `<!doctype html><meta charset="utf-8"><title>demo</title>
<style>body{margin:0;background:#0b1020;color:#fff;font:16px system-ui;display:grid;place-items:center;height:100vh}
.box{width:220px;height:220px;border-radius:24px;background:linear-gradient(135deg,#4f46e5,#06b6d4);animation:spin 3s linear infinite}
@keyframes spin{to{transform:rotate(360deg)}}p{position:fixed;bottom:24px;width:100%;text-align:center;color:#8b9}</style>
<div class="box"></div><p>CDP screencast POC — <span id="t">0</span>s</p>
<script>let s=0;setInterval(()=>document.getElementById('t').textContent=++s,1000)</script>`;

const server = createServer((req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  if (url.pathname === '/') {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(HTML);
  } else if (url.pathname === '/demo') {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(DEMO);
  } else if (url.pathname === '/events') {
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
    res.flushHeaders();
    clients.add(res);
    req.on('close', () => clients.delete(res));
  } else if (url.pathname === '/goto' && req.method === 'POST') {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', async () => {
      try {
        await send('Page.navigate', { url: JSON.parse(body).url });
        res.end('ok');
      } catch (e) {
        res.statusCode = 500;
        res.end(String(e));
      }
    });
  } else if (url.pathname === '/stats') {
    const avg = stats.e2e.length ? stats.e2e.reduce((a, b) => a + b, 0) / stats.e2e.length : 0;
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ frames: stats.frames, fps: stats.fps, e2eAvg: avg, clients: clients.size }));
  } else if (url.pathname === '/latency' && req.method === 'POST') {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      const v = Number(body);
      if (Number.isFinite(v)) { stats.e2e.push(v); if (stats.e2e.length > 600) stats.e2e.shift(); }
      res.end('ok');
    });
  } else {
    res.statusCode = 404;
    res.end();
  }
});
await new Promise((resolve, reject) => {
  const tryListen = (port, left) => {
    const onError = (e) => {
      server.removeListener('error', onError);
      if (e.code === 'EADDRINUSE' && left > 0) tryListen(port + 1, left - 1);
      else reject(e);
    };
    server.once('error', onError);
    server.listen(port, '127.0.0.1', () => {
      server.removeListener('error', onError);
      SSE_PORT = port;
      resolve();
    });
  };
  tryListen(SSE_PORT, 10);
});
await send('Page.navigate', { url: startUrl.includes('7333') ? startUrl.replace('7333', String(SSE_PORT)) : startUrl });
await new Promise((r) => setTimeout(r, 1200));
// 后台页不产帧：焦点模拟 + active 生命周期是 screencast 持续出帧的前提。
await send('Emulation.setFocusEmulationEnabled', { enabled: true });
await send('Page.setWebLifecycleState', { state: 'active' });
await send('Page.startScreencast', { format: 'jpeg', quality: 60 });
console.log(`view: http://127.0.0.1:${SSE_PORT}/  (headless Edge pid ${edge.pid})`);
