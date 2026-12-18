import { access, constants } from 'node:fs/promises';
import { sidecarBinaryPath } from './binary.js';
import { spawn } from 'node:child_process';
import { createSocket } from 'node:dgram';
import { tmpdir } from 'node:os';
import path from 'node:path';

/**
 * 实时预览的能力探测（server 单点）：浏览器可执行文件、平台捕获、硬件编码器、
 * UDP 入站前景、headless getDisplayMedia 探针。前端只渲染这里答的结果。
 */

export interface PreviewCapabilities {
  platform: string;
  browser: { available: boolean; name?: string; path?: string; reason?: string };
  windowCapture: { available: boolean; reason?: string };
  hardwareEncoder: { available: boolean; kind?: string };
  udp: boolean;
  /** unknown = 还没探过；探针结果进程内缓存 10 分钟。 */
  displayMedia: 'unknown' | 'ok' | 'unavailable';
  displayMediaReason?: string;
}

const WIN_BROWSERS: Array<{ name: string; paths: string[] }> = [
  { name: 'edge', paths: ['C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe', 'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe'] },
  { name: 'chrome', paths: ['C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe', 'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe', path.join(process.env.LOCALAPPDATA ?? '', 'Google\\Chrome\\Application\\chrome.exe')] },
  { name: 'chromium', paths: [path.join(process.env.LOCALAPPDATA ?? '', 'Chromium\\Application\\chrome.exe')] },
];

const POSIX_BROWSERS: Array<{ name: string; paths: string[] }> = [
  { name: 'chrome', paths: ['/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'] },
  { name: 'chromium', paths: ['/usr/bin/chromium', '/usr/bin/chromium-browser', '/Applications/Chromium.app/Contents/MacOS/Chromium'] },
  { name: 'edge', paths: ['/usr/bin/microsoft-edge', '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge'] },
];

export async function findBrowser(): Promise<{ name: string; path: string } | null> {
  for (const b of process.platform === 'win32' ? WIN_BROWSERS : POSIX_BROWSERS) {
    for (const p of b.paths) {
      if (!p) continue;
      try {
        await access(p, constants.X_OK);
        return { name: b.name, path: p };
      } catch {
        // 下一个
      }
    }
  }
  return null;
}

async function hardwareEncoder(): Promise<{ available: boolean; kind?: string }> {
  if (process.platform === 'darwin') return { available: true, kind: 'videotoolbox' };
  if (process.platform === 'linux') {
    for (const dev of ['/dev/dri/renderD128', '/dev/dri/renderD129']) {
      try {
        await access(dev, constants.R_OK);
        return { available: true, kind: 'vaapi' };
      } catch {
        // 继续
      }
    }
    return { available: false };
  }
  const sys32 = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32');
  for (const [dll, kind] of [
    ['nvEncodeAPI64.dll', 'nvenc'],
    ['amfrt64.dll', 'amf'],
    ['mfx_mft_h264ve_64.dll', 'qsv'],
  ] as const) {
    try {
      await access(path.join(sys32, dll));
      return { available: true, kind };
    } catch {
      // 继续
    }
  }
  return { available: false };
}

function udpBindable(): Promise<boolean> {
  return new Promise((resolve) => {
    const sock = createSocket('udp4');
    sock.once('error', () => resolve(false));
    sock.bind(0, '0.0.0.0', () => sock.close(() => resolve(true)));
  });
}

/** 已探过的 getDisplayMedia 结果（没探过 = unknown；不触发探测）。 */
export function cachedDisplayMedia(): 'unknown' | 'ok' | 'unavailable' {
  return gdmCache?.value ?? 'unknown';
}

let gdmCache: { at: number; value: 'ok' | 'unavailable'; reason?: string } | null = null;
const GDM_TTL_MS = 10 * 60_000;

/**
 * headless getDisplayMedia 探针：起一次临时浏览器，页面内 await 调用并回传结果。
 * Windows 上它走 OS 屏幕捕获，断开的 RDP/无桌面会话会失败——失败即浏览器源默认 JPEG。
 */
export async function probeDisplayMedia(browserPath: string, force = false): Promise<{ value: 'ok' | 'unavailable'; reason?: string }> {
  if (!force && gdmCache && Date.now() - gdmCache.at < GDM_TTL_MS) return gdmCache;
  const result = await runGdmProbe(browserPath);
  gdmCache = { at: Date.now(), ...result };
  return result;
}

async function runGdmProbe(browserPath: string): Promise<{ value: 'ok' | 'unavailable'; reason?: string }> {
  const profile = path.join(tmpdir(), `weave-gdm-${Date.now().toString(36)}`);
  const child = spawn(
    browserPath,
    [
      '--headless=new',
      '--remote-debugging-port=0',
      `--user-data-dir=${profile}`,
      '--use-fake-ui-for-media-stream',
      '--no-first-run',
      '--no-default-browser-check',
      'about:blank',
    ],
    { stdio: ['ignore', 'ignore', 'pipe'] },
  );
  let wsUrl = '';
  child.stderr.on('data', (d) => {
    const m = /DevTools listening on (ws:\/\/\S+)/.exec(String(d));
    if (m) wsUrl = m[1]!;
  });
  const timer = setTimeout(() => child.kill(), 10_000);
  let ws: WebSocket | null = null;
  try {
    for (let i = 0; i < 100 && !wsUrl; i++) await new Promise((r) => setTimeout(r, 100));
    if (!wsUrl) return { value: 'unavailable', reason: 'browser did not expose CDP' };
    const port = new URL(wsUrl).port;
    const list = (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()) as Array<{ type: string; url: string; webSocketDebuggerUrl: string }>;
    const page = list.find((t) => t.type === 'page');
    if (!page) return { value: 'unavailable', reason: 'no page target' };
    ws = new WebSocket(page.webSocketDebuggerUrl);
    const socket = ws;
    await new Promise<void>((resolve, reject) => {
      socket.onopen = () => resolve();
      socket.onerror = () => reject(new Error('ws open failed'));
    });
    let seq = 0;
    const send = (
      method: string,
      params: object,
      timeoutMs = 3_000,
    ): Promise<{ result?: { result?: { value?: unknown } }; error?: { message?: string } }> =>
      new Promise((resolve, reject) => {
        const id = ++seq;
        let settled = false;
        const finish = (fn: () => void): void => {
          if (settled) return;
          settled = true;
          clearTimeout(reqTimer);
          socket.removeEventListener('message', onMessage);
          fn();
        };
        const onMessage = (ev: MessageEvent): void => {
          const msg = JSON.parse(String(ev.data)) as { id?: number; result?: { result?: { value?: unknown } }; error?: { message?: string } };
          if (msg.id !== id) return;
          finish(() => resolve(msg));
        };
        const reqTimer = setTimeout(() => finish(() => reject(new Error(`${method} timed out`))), timeoutMs);
        socket.addEventListener('message', onMessage);
        socket.send(JSON.stringify({ id, method, params }));
      });
    // about:blank 是不透明源，navigator.mediaDevices 为 undefined；localhost 是
    // 安全上下文，借调试端口自己的 HTTP 页把探针跑在可用的源上。
    await send('Page.navigate', { url: `http://127.0.0.1:${port}/` }).catch(() => null);
    for (let i = 0; i < 20; i++) {
      const ready = await send('Runtime.evaluate', { expression: 'Boolean(navigator.mediaDevices)', returnByValue: true }, 8_000).catch(() => null);
      if (ready?.result?.result?.value === true) break;
      await new Promise((r) => setTimeout(r, 150));
    }
    const expression = `(async()=>{try{const s=await navigator.mediaDevices.getDisplayMedia({video:true});const t=s.getVideoTracks()[0];const w=t.getSettings().width;t.stop();return 'ok:'+w}catch(e){return 'err:'+(e&&e.name)+':'+(e&&e.message)}})()`;
    const reply = String((await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, 15_000)).result?.result?.value ?? '');
    ws.close();
    if (reply.startsWith('ok:')) return { value: 'ok' };
    return { value: 'unavailable', reason: reply.replace(/^err:/, '') || 'getDisplayMedia failed' };
  } catch (e) {
    return { value: 'unavailable', reason: e instanceof Error ? e.message : 'probe failed' };
  } finally {
    clearTimeout(timer);
    try {
      ws?.close();
    } catch {
      // ignore
    }
    child.kill();
    const { rm } = await import('node:fs/promises');
    void rm(profile, { recursive: true, force: true }).catch(() => {});
  }
}

export async function previewCapabilities(probe = false): Promise<PreviewCapabilities> {
  const platform = process.platform;
  const browser = await findBrowser();
  const encoder = await hardwareEncoder();
  const udp = await udpBindable();
  let windowCapture: PreviewCapabilities['windowCapture'];
  if (!sidecarBinaryPath()) windowCapture = { available: false, reason: 'screen capture binary is missing' };
  else if (platform === 'win32' || platform === 'darwin') windowCapture = { available: true };
  else if (platform === 'linux') {
    windowCapture = process.env.DISPLAY
      ? { available: true }
      : { available: false, reason: 'no X11 display (Wayland is not supported yet)' };
  } else windowCapture = { available: false, reason: `unsupported platform: ${platform}` };

  let displayMedia: PreviewCapabilities['displayMedia'] = gdmCache?.value ?? 'unknown';
  let displayMediaReason = gdmCache?.reason;
  if (browser && (probe || displayMedia === 'unknown')) {
    const r = await probeDisplayMedia(browser.path, probe);
    displayMedia = r.value;
    displayMediaReason = r.reason;
  }
  return {
    platform,
    browser: browser
      ? { available: true, name: browser.name, path: browser.path }
      : { available: false, reason: 'no supported browser found' },
    windowCapture,
    hardwareEncoder: encoder,
    udp,
    displayMedia,
    ...(displayMediaReason ? { displayMediaReason } : {}),
  };
}
