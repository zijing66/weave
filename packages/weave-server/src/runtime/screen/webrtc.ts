import { networkInterfaces } from 'node:os';
import nodeDataChannel, { type PeerConnection } from 'node-datachannel';
import type { BrowserCapture } from './browser-capture.js';

/**
 * 浏览器源 WebRTC 路：页面内 getDisplayMedia 自捕获 + 页面当 offerer，Node 当
 * answerer（只收）。媒体直连，零转码。页面候选可能是 mDNS/回环，过信令前
 * 改写成 A 的虚拟网卡地址（端口不变）。
 */

export interface WebRtcSignal {
  (msg: Record<string, unknown>): void;
}

const PAGE_SCRIPT = (maxWidth: number, fps: number): string => `(async () => {
  try {
    const stream = await navigator.mediaDevices.getDisplayMedia({
      video: { frameRate: ${fps}, width: { max: ${maxWidth} } },
      audio: false,
      preferCurrentTab: true,
    });
    const pc = new RTCPeerConnection({ iceServers: [] });
    window.__weavePc = pc;
    window.__weaveStream = stream;
    for (const track of stream.getVideoTracks()) {
      track.onended = () => __weaveSend(JSON.stringify({ type: 'track-ended' }));
      pc.addTrack(track, stream);
    }
    pc.onicecandidate = (e) => {
      if (e.candidate) __weaveSend(JSON.stringify({ type: 'candidate', candidate: e.candidate.toJSON() }));
    };
    pc.onconnectionstatechange = () => __weaveSend(JSON.stringify({ type: 'pcstate', state: pc.connectionState }));
    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    return JSON.stringify({ type: 'offer', sdp: pc.localDescription.sdp });
  } catch (e) {
    return JSON.stringify({ type: 'failed', error: (e && e.name) + ':' + (e && e.message) });
  }
})()`;

let cachedAddress: string | null = null;

/** A 的虚拟网卡地址（候选改写用；取不到回 null = 不改写）。 */
export function lanAddress(): string | null {
  if (cachedAddress) return cachedAddress;
  for (const list of Object.values(networkInterfaces())) {
    for (const info of list ?? []) {
      if (info.family === 'IPv4' && !info.internal) {
        cachedAddress = info.address;
        return cachedAddress;
      }
    }
  }
  return null;
}

function rewriteCandidate(candidate: string): string {
  const address = lanAddress();
  if (!address) return candidate;
  const parts = candidate.split(' ');
  if (parts.length < 6) return candidate;
  const addr = parts[4]!;
  if (addr.endsWith('.local') || addr === '127.0.0.1' || addr === '::1') parts[4] = address;
  return parts.join(' ');
}

export class WebRtcSession {
  private pc: PeerConnection | null = null;
  private closed = false;
  private offNavigate: (() => void) | null = null;

  constructor(
    private readonly capture: BrowserCapture,
    private readonly send: WebRtcSignal,
    private readonly onState: (state: string) => void,
  ) {}

  async start(maxWidth: number, fps: number): Promise<void> {
    await this.capture.bindPageChannel((payload) => this.onPageMessage(payload));
    // 主框架导航会重置页面上下文（pc / stream 全没了）：如实报失败，观看端切 JPEG。
    this.offNavigate = this.capture.onNavigate(() => {
      if (this.closed) return;
      this.send({ type: 'failed', error: 'page navigated' });
      this.close();
    });
    // getDisplayMedia 在无桌面/锁屏下可能既不 resolve 也不 reject，必须有闸。
    let timer: NodeJS.Timeout | null = null;
    let offerJson: unknown;
    try {
      offerJson = await Promise.race([
        this.capture.evaluate(PAGE_SCRIPT(maxWidth, fps)),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error('getDisplayMedia timed out')), 15_000);
          timer.unref();
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
    if (this.closed) {
      this.stopPageStream();
      return;
    }
    if (typeof offerJson !== 'string') {
      this.stopPageStream();
      throw new Error('page did not produce an offer');
    }
    let offer: { type?: string; sdp?: string; error?: string };
    try {
      offer = JSON.parse(offerJson) as { type?: string; sdp?: string; error?: string };
    } catch (e) {
      this.stopPageStream();
      throw e;
    }
    if (offer.type === 'failed' || !offer.sdp) {
      this.stopPageStream();
      throw new Error(offer.error ?? 'page did not produce an offer');
    }

    const pc = new nodeDataChannel.PeerConnection('weave-screen', { iceServers: [] });
    this.pc = pc;
    pc.onLocalCandidate((candidate, mid) => {
      if (!this.closed) this.send({ type: 'candidate', candidate, mid });
    });
    pc.onStateChange((state) => {
      this.onState(state);
      if (state === 'failed' || state === 'closed') this.close();
    });
    // offerer 是页面：setRemoteDescription 后 libdatachannel 自动出 answer。
    pc.onLocalDescription((sdp, type) => {
      if (!this.closed) this.send({ type: 'answer', sdp, kind: type });
    });
    pc.setRemoteDescription(offer.sdp, 'offer');
  }

  private stopPageStream(): void {
    void this.capture.evaluate('window.__weaveStream?.getTracks().forEach(t=>t.stop()); window.__weavePc?.close();', false).catch(() => {});
  }

  private onPageMessage(payload: string): void {
    if (this.closed) return;
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(payload) as Record<string, unknown>;
    } catch {
      return;
    }
    if (msg.type === 'candidate' && this.pc) {
      const candidate = msg.candidate as { candidate?: string; sdpMid?: string } | undefined;
      if (candidate?.candidate) {
        this.pc.addRemoteCandidate(rewriteCandidate(candidate.candidate), candidate.sdpMid ?? '0');
      }
      return;
    }
    if (msg.type === 'pcstate') this.onState(String(msg.state ?? ''));
    if (msg.type === 'track-ended') {
      this.send({ type: 'failed', error: 'capture track ended' });
      this.close();
    }
  }

  /** 观看端回传的 answer/候选。 */
  accept(msg: { type?: string; sdp?: string; candidate?: string; mid?: string }): void {
    const pc = this.pc;
    if (!pc || this.closed) return;
    if (msg.type === 'answer' && msg.sdp) {
      pc.setRemoteDescription(msg.sdp, 'answer');
      return;
    }
    if (msg.type === 'candidate' && msg.candidate) {
      pc.addRemoteCandidate(msg.candidate, msg.mid ?? '0');
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.offNavigate?.();
    try {
      this.pc?.close();
    } catch {
      // ignore
    }
    this.pc = null;
    this.stopPageStream();
  }
}
