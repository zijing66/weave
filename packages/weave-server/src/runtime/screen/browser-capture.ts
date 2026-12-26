import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { CaptureConfig, CaptureStatus, ScreenCapture } from './types.js';

/**
 * 浏览器源采集：headless 浏览器 + 页面级 CDP screencast。帧是原始 JPEG，
 * 由 registry 按观察端做 ack 背压与丢旧帧。每实例一个进程、每会话一个 page
 * 由调用方保证（v1 一实例一 page）。
 */

export type { CaptureConfig, CaptureStatus };

export class BrowserCapture implements ScreenCapture {
  private child: ChildProcess | null = null;
  private ws: WebSocket | null = null;
  private nextId = 1;
  private pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  private bindingHandler: ((payload: string) => void) | null = null;
  private screencasting = false;
  private navListeners = new Set<() => void>();
  private lastFrameAt = 0;
  private lastAckAt = 0;
  private destroyed = false;

  constructor(
    readonly browserPath: string,
    readonly url: string,
    private config: CaptureConfig,
    private onFrame: (jpeg: Buffer) => void,
    private onStatus: (status: CaptureStatus, detail?: string) => void,
    /** 给定时附着已有浏览器的调试口（不自起、不导航、关闭不杀进程）。 */
    private attachPort?: number,
  ) {}

  async start(): Promise<void> {
    this.onStatus('starting');
    if (this.attachPort) {
      await this.attach(this.attachPort);
      return;
    }
    const profile = await mkdtemp(path.join(tmpdir(), 'weave-screen-'));
    // 非安全上下文（http 且非回环）没有 navigator.mediaDevices：按 Chrome 的
    // 例外开关放行该 origin，WebRTC 才起得来；自签 https 直接忽略证书错。
    const insecureOrigin = (() => {
      try {
        const u = new URL(this.url);
        return u.protocol === 'http:' && !['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname) ? u.origin : null;
      } catch {
        return null;
      }
    })();
    const child = spawn(
      this.browserPath,
      [
        '--headless=new',
        '--remote-debugging-port=0',
        `--user-data-dir=${profile}`,
        `--window-size=${this.config.maxWidth},${Math.round((this.config.maxWidth * 5) / 8)}`,
        '--ignore-certificate-errors',
        ...(insecureOrigin ? [`--unsafely-treat-insecure-origin-as-secure=${insecureOrigin}`] : []),
        '--disable-background-timer-throttling',
        '--disable-renderer-backgrounding',
        '--disable-backgrounding-occluded-windows',
        '--disable-features=CalculateNativeWinOcclusion,WebRtcHideLocalIpsWithMdns',
        '--disable-ipc-flooding-protection',
        '--disable-frame-rate-limit',
        '--disable-gpu-vsync',
        '--disable-gpu',
        // headless 下 getDisplayMedia 没有可见的源选择框，假 UI 自动接受。
        '--use-fake-ui-for-media-stream',
        '--no-first-run',
        '--no-default-browser-check',
        'about:blank',
      ],
      { stdio: ['ignore', 'ignore', 'pipe'] },
    );
    this.child = child;
    child.once('exit', (code) => {
      this.screencasting = false;
      if (!this.destroyed) this.onStatus('closed', `browser exited (${code ?? 'signal'})`);
    });
    const wsUrl = await this.waitForCdp(child);
    await this.connectPage(new URL(wsUrl).port, true);
  }

  private async attach(port: number): Promise<void> {
    await this.connectPage(String(port), false);
  }

  private async connectPage(port: string, navigate: boolean): Promise<void> {
    const list = (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()) as Array<{
      type: string;
      url: string;
      title?: string;
      webSocketDebuggerUrl: string;
    }>;
    const page =
      list.find(
        (t) =>
          t.type === 'page' &&
          !t.url.startsWith('edge://') &&
          !t.url.startsWith('chrome://') &&
          !t.url.startsWith('devtools://') &&
          !/^DevTools\b/i.test(t.title ?? ''),
      ) ?? list.find((t) => t.type === 'page');
    if (!page) throw new Error('no page target');
    const ws = new WebSocket(page.webSocketDebuggerUrl);
    this.ws = ws;
    await new Promise<void>((resolve, reject) => {
      ws.onopen = () => resolve();
      ws.onerror = () => reject(new Error('CDP websocket failed'));
    });
    ws.onmessage = (ev) => this.onMessage(ev);
    await this.send('Page.enable');
    if (navigate) {
      await this.send('Page.navigate', { url: this.url });
      await new Promise((r) => setTimeout(r, 800));
    }
    // 后台 page 不产帧：焦点模拟 + active 生命周期是 screencast 持续出帧的前提。
    await this.send('Emulation.setFocusEmulationEnabled', { enabled: true });
    await this.send('Page.setWebLifecycleState', { state: 'active' });
    await this.startScreencast();
  }

  private async waitForCdp(child: ChildProcess): Promise<string> {
    return new Promise((resolve, reject) => {
      let buf = '';
      const timer = setTimeout(() => reject(new Error('CDP endpoint did not come up')), 15_000);
      child.stderr?.on('data', (d) => {
        buf += String(d);
        const m = /DevTools listening on (ws:\/\/\S+)/.exec(buf);
        if (m) {
          clearTimeout(timer);
          resolve(m[1]!);
        }
      });
      child.once('exit', () => {
        clearTimeout(timer);
        reject(new Error('browser exited before CDP came up'));
      });
    });
  }

  private send(method: string, params: Record<string, unknown> = {}): Promise<unknown> {
    const ws = this.ws;
    if (!ws || ws.readyState !== WebSocket.OPEN) return Promise.reject(new Error('CDP not connected'));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      ws.send(JSON.stringify({ id, method, params }));
    });
  }

  private onMessage(ev: MessageEvent): void {
    let msg: { id?: number; result?: unknown; error?: { message?: string }; method?: string; params?: Record<string, unknown> };
    try {
      msg = JSON.parse(String(ev.data));
    } catch {
      return;
    }
    if (msg.id && this.pending.has(msg.id)) {
      const p = this.pending.get(msg.id)!;
      this.pending.delete(msg.id);
      if (msg.error) p.reject(new Error(msg.error.message ?? 'CDP error'));
      else p.resolve(msg.result);
      return;
    }
    if (msg.method === 'Runtime.bindingCalled') {
      const params = msg.params as { name?: string; payload?: string };
      if (params.name === '__weaveSend' && typeof params.payload === 'string') this.bindingHandler?.(params.payload);
      return;
    }
    if (msg.method === 'Page.frameNavigated') {
      const params = msg.params as { frame?: { parentId?: string } };
      if (params.frame && !params.frame.parentId) {
        // 导航后页面上下文重置：焦点/生命周期要重设，screencast 可能被宿主停掉。
        void this.send('Emulation.setFocusEmulationEnabled', { enabled: true }).catch(() => {});
        void this.send('Page.setWebLifecycleState', { state: 'active' }).catch(() => {});
        if (this.screencasting) {
          void this.send('Page.stopScreencast')
            .catch(() => {})
            .then(() => {
              this.screencasting = false;
              void this.startScreencast().catch(() => {});
            });
        }
        for (const cb of this.navListeners) cb();
      }
      return;
    }
    if (msg.method === 'Page.screencastFrame') {
      const params = msg.params as { data: string; sessionId: number };
      this.lastFrameAt = Date.now();
      this.lastAckAt = Date.now();
      // ack 恒发（CDP 侧背压），观察端背压由 registry 的丢旧帧负责。
      void this.send('Page.screencastFrameAck', { sessionId: params.sessionId }).catch(() => {});
      this.onFrame(Buffer.from(params.data, 'base64'));
    }
  }

  private async startScreencast(): Promise<void> {
    if (this.screencasting) return;
    this.screencasting = true;
    await this.send('Page.startScreencast', {
      format: 'jpeg',
      quality: this.config.quality,
      maxWidth: this.config.maxWidth,
      everyNthFrame: 1,
    });
    this.onStatus('streaming');
  }

  /** 无观察者时停流（避免空转与内存累积）；再有人看时重开。 */
  async pause(): Promise<void> {
    if (!this.screencasting) return;
    this.screencasting = false;
    await this.send('Page.stopScreencast').catch(() => {});
  }

  async resume(): Promise<void> {
    // 静止页不会自己再出帧：新观察端接上要重开 screencast 才补一帧当前画面。
    if (this.screencasting) {
      this.screencasting = false;
      await this.send('Page.stopScreencast').catch(() => {});
    }
    await this.startScreencast().catch((e) => this.onStatus('failed', e instanceof Error ? e.message : 'resume failed'));
  }

  async setConfig(patch: Partial<CaptureConfig>): Promise<void> {
    this.config = { ...this.config, ...patch };
    if (!this.screencasting) return;
    // 改参数只能重开 screencast（CDP 不支持热改）。
    await this.send('Page.stopScreencast').catch(() => {});
    this.screencasting = false;
    await this.startScreencast().catch(() => {});
  }

  /** 页面内求值（WebRTC 信令脚本用）；returnByValue 由调用方决定。 */
  async evaluate(expression: string, awaitPromise = true): Promise<unknown> {
    const result = (await this.send('Runtime.evaluate', {
      expression,
      awaitPromise,
      returnByValue: true,
    })) as { result?: { value?: unknown }; exceptionDetails?: { text?: string } };
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.text ?? 'page evaluation failed');
    return result.result?.value;
  }

  /** 主框架导航（页面上下文重置，WebRTC 会话作废）。返回退订。 */
  onNavigate(cb: () => void): () => void {
    this.navListeners.add(cb);
    return () => this.navListeners.delete(cb);
  }

  /** 绑定页内 `__weaveSend(payload)` 回调（先 Runtime.enable / addBinding）。 */
  async bindPageChannel(handler: (payload: string) => void): Promise<void> {
    this.bindingHandler = handler;
    await this.send('Runtime.enable');
    await this.send('Runtime.addBinding', { name: '__weaveSend' });
  }

  get lastFrameAgeMs(): number {
    return this.lastFrameAt === 0 ? Number.POSITIVE_INFINITY : Date.now() - this.lastFrameAt;
  }

  get lastAckAgeMs(): number {
    return this.lastAckAt === 0 ? Number.POSITIVE_INFINITY : Date.now() - this.lastAckAt;
  }

  async destroy(): Promise<void> {
    this.destroyed = true;
    this.screencasting = false;
    this.bindingHandler = null;
    this.navListeners.clear();
    try {
      this.ws?.close();
    } catch {
      // ignore
    }
    this.ws = null;
    for (const p of this.pending.values()) p.reject(new Error('capture closed'));
    this.pending.clear();
    const child = this.child;
    this.child = null;
    if (child && child.exitCode === null) {
      child.kill();
      await new Promise((r) => setTimeout(r, 300));
      if (child.exitCode === null) child.kill('SIGKILL');
    }
    const profile = child?.spawnargs.find((a) => a.startsWith('--user-data-dir='))?.slice('--user-data-dir='.length);
    if (profile) void rm(profile, { recursive: true, force: true }).catch(() => {});
  }
}
