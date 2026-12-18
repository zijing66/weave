import { contentBounds, type ScreenBounds } from './pane-layout';
import type { PopupKind, PopupPane } from './types';

export interface DropOffer {
  offerId: string;
  from: string;
  to: string;
  screenX: number;
  screenY: number;
  kind: PopupKind;
  pane: PopupPane;
  sourceWindowId?: string;
}

export interface DropDecision {
  ok: boolean;
  reason?: 'kind-mismatch' | 'limit' | 'closed' | 'timeout' | 'duplicate';
  commit?: () => boolean;
  abort?: () => void;
}

export interface RemoteDrag {
  winId: string;
  screenX: number;
  screenY: number;
  kind: PopupKind;
}

interface PeerInfo {
  winId: string;
  bounds: ScreenBounds;
  instances: string[];
}

type Msg =
  | { type: 'presence'; winId: string; bounds: ScreenBounds; instances: string[] }
  | { type: 'hello'; winId: string }
  | { type: 'bye'; winId: string }
  | { type: 'drag'; winId: string; screenX: number; screenY: number; kind: PopupKind }
  | { type: 'drag-end'; winId: string }
  | { type: 'offer'; offerId: string; from: string; to: string; screenX: number; screenY: number; kind: PopupKind; pane: PopupPane; sourceWindowId?: string }
  | { type: 'ack'; offerId: string; from: string; to: string; accepted: boolean; reason?: string }
  | { type: 'commit'; offerId: string; from: string; to: string }
  | { type: 'commit-ack'; offerId: string; from: string; to: string; accepted: boolean }
  | { type: 'abort'; offerId: string; from: string; to: string }
  | { type: 'flash-pane'; winId: string; paneKey: string };

const CHANNEL = 'weave:popup-sync';
const OFFER_TIMEOUT_MS = 1500;

function uuid(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') return crypto.randomUUID();
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

class PopupSync {
  readonly winId = uuid();
  private channel: BroadcastChannel | null = null;
  private peers = new Map<string, PeerInfo>();
  private instances: string[] = [];
  private dragCbs = new Set<(drag: RemoteDrag | null) => void>();
  private dropOfferCbs = new Set<(offer: DropOffer) => DropDecision>();
  private flashCbs = new Set<(paneKey: string) => void>();
  private pendingOffers = new Map<
    string,
    { offer: DropOffer; decision: DropDecision; timer: ReturnType<typeof setTimeout> }
  >();
  private pendingAck = new Map<string, { resolve: (value: { accepted: boolean; reason?: string }) => void; timer: ReturnType<typeof setTimeout> }>();
  private pendingCommit = new Map<string, { resolve: (accepted: boolean) => void; timer: ReturnType<typeof setTimeout> }>();

  start(): void {
    if (this.channel || typeof BroadcastChannel === 'undefined') return;
    this.channel = new BroadcastChannel(CHANNEL);
    this.channel.onmessage = (event: MessageEvent<Msg>) => this.onMsg(event.data);
    if (typeof window !== 'undefined') {
      window.addEventListener('pagehide', () => {
        for (const pending of this.pendingOffers.values()) {
          clearTimeout(pending.timer);
          pending.decision.abort?.();
        }
        this.pendingOffers.clear();
        for (const pending of this.pendingAck.values()) {
          clearTimeout(pending.timer);
          pending.resolve({ accepted: false, reason: 'closed' });
        }
        this.pendingAck.clear();
        for (const pending of this.pendingCommit.values()) {
          clearTimeout(pending.timer);
          pending.resolve(false);
        }
        this.pendingCommit.clear();
        this.post({ type: 'bye', winId: this.winId });
      });
    }
    this.sendPresence();
  }

  private onMsg(msg: Msg): void {
    if (!msg) return;
    const sender = 'winId' in msg ? msg.winId : msg.from;
    if (sender === this.winId) return;
    if (msg.type === 'presence') {
      this.peers.set(msg.winId, { winId: msg.winId, bounds: msg.bounds, instances: msg.instances });
    } else if (msg.type === 'hello') {
      this.sendPresence();
    } else if (msg.type === 'bye') {
      this.peers.delete(msg.winId);
    } else if (msg.type === 'drag') {
      for (const cb of this.dragCbs) cb({ winId: msg.winId, screenX: msg.screenX, screenY: msg.screenY, kind: msg.kind });
    } else if (msg.type === 'drag-end') {
      for (const cb of this.dragCbs) cb(null);
    } else if (msg.type === 'offer') {
      if (msg.to !== this.winId) return;
      const offer: DropOffer = {
        offerId: msg.offerId,
        from: msg.from,
        to: msg.to,
        screenX: msg.screenX,
        screenY: msg.screenY,
        kind: msg.kind,
        pane: msg.pane,
        sourceWindowId: msg.sourceWindowId,
      };
      const decision = this.decideOffer(offer);
      if (!decision.ok) {
        this.post({ type: 'ack', offerId: offer.offerId, from: this.winId, to: msg.from, accepted: false, reason: decision.reason });
        return;
      }
      const timer = setTimeout(() => {
        const pending = this.pendingOffers.get(offer.offerId);
        if (!pending) return;
        this.pendingOffers.delete(offer.offerId);
        pending.decision.abort?.();
      }, OFFER_TIMEOUT_MS);
      this.pendingOffers.set(offer.offerId, { offer, decision, timer });
      this.post({ type: 'ack', offerId: offer.offerId, from: this.winId, to: msg.from, accepted: true });
    } else if (msg.type === 'ack') {
      const pending = this.pendingAck.get(msg.offerId);
      if (!pending || msg.to !== this.winId) return;
      clearTimeout(pending.timer);
      this.pendingAck.delete(msg.offerId);
      pending.resolve({ accepted: msg.accepted, reason: msg.reason });
    } else if (msg.type === 'commit') {
      if (msg.to !== this.winId) return;
      const pending = this.pendingOffers.get(msg.offerId);
      if (!pending) {
        this.post({ type: 'commit-ack', offerId: msg.offerId, from: this.winId, to: msg.from, accepted: false });
        return;
      }
      clearTimeout(pending.timer);
      this.pendingOffers.delete(msg.offerId);
      const accepted = pending.decision.commit?.() ?? false;
      if (!accepted) pending.decision.abort?.();
      this.post({ type: 'commit-ack', offerId: msg.offerId, from: this.winId, to: msg.from, accepted });
    } else if (msg.type === 'commit-ack') {
      const pending = this.pendingCommit.get(msg.offerId);
      if (!pending || msg.to !== this.winId) return;
      clearTimeout(pending.timer);
      this.pendingCommit.delete(msg.offerId);
      pending.resolve(msg.accepted);
    } else if (msg.type === 'abort') {
      if (msg.to !== this.winId) return;
      const pending = this.pendingOffers.get(msg.offerId);
      if (!pending) return;
      clearTimeout(pending.timer);
      this.pendingOffers.delete(msg.offerId);
      pending.decision.abort?.();
    } else if (msg.type === 'flash-pane') {
      for (const cb of this.flashCbs) cb(msg.paneKey);
    }
  }

  private decideOffer(offer: DropOffer): DropDecision {
    let best: DropDecision = { ok: false, reason: 'closed' };
    for (const cb of this.dropOfferCbs) {
      const decision = cb(offer);
      if (decision.ok) return decision;
      if (decision.reason && decision.reason !== 'kind-mismatch') best = decision;
      else if (decision.reason === 'kind-mismatch' && best.reason === 'closed') best = decision;
    }
    return best;
  }

  setInstances(instances: string[]): void {
    const same = instances.length === this.instances.length && instances.every((id, i) => id === this.instances[i]);
    if (same) return;
    this.instances = instances;
    this.sendPresence();
  }

  private sendPresence(): void {
    if (typeof window === 'undefined') return;
    this.post({ type: 'presence', winId: this.winId, bounds: contentBounds(), instances: this.instances });
  }

  discover(): void {
    this.post({ type: 'hello', winId: this.winId });
    this.sendPresence();
  }

  instanceShownElsewhere(instanceId: string): boolean {
    for (const peer of this.peers.values()) {
      if (peer.instances.includes(instanceId)) return true;
    }
    return false;
  }

  onRemoteDrag(cb: (drag: RemoteDrag | null) => void): () => void {
    this.dragCbs.add(cb);
    return () => {
      this.dragCbs.delete(cb);
    };
  }

  broadcastDragPoint(screenX: number, screenY: number, kind: PopupKind): void {
    this.post({ type: 'drag', winId: this.winId, screenX, screenY, kind });
  }

  endDrag(): void {
    this.post({ type: 'drag-end', winId: this.winId });
  }

  onDropOffer(cb: (offer: DropOffer) => DropDecision): () => void {
    this.dropOfferCbs.add(cb);
    return () => {
      this.dropOfferCbs.delete(cb);
    };
  }

  flashPane(paneKey: string): void {
    this.post({ type: 'flash-pane', winId: this.winId, paneKey });
  }

  onFlashPane(cb: (paneKey: string) => void): () => void {
    this.flashCbs.add(cb);
    return () => {
      this.flashCbs.delete(cb);
    };
  }

  offerDrop(
    to: string,
    payload: { screenX: number; screenY: number; kind: PopupKind; pane: PopupPane; sourceWindowId?: string },
  ): Promise<{ ok: boolean; reason?: string }> {
    return new Promise((resolve) => {
      if (!this.channel) {
        resolve({ ok: false, reason: 'closed' });
        return;
      }
      const offerId = uuid();
      const ackTimer = setTimeout(() => {
        this.pendingAck.delete(offerId);
        this.post({ type: 'abort', offerId, from: this.winId, to });
        resolve({ ok: false, reason: 'timeout' });
      }, OFFER_TIMEOUT_MS);
      this.pendingAck.set(offerId, {
        timer: ackTimer,
        resolve: (ack) => {
          if (!ack.accepted) {
            resolve({ ok: false, reason: ack.reason ?? 'closed' });
            return;
          }
          const commitTimer = setTimeout(() => {
            this.pendingCommit.delete(offerId);
            this.post({ type: 'abort', offerId, from: this.winId, to });
            resolve({ ok: false, reason: 'timeout' });
          }, OFFER_TIMEOUT_MS);
          this.pendingCommit.set(offerId, {
            timer: commitTimer,
            resolve: (accepted) => resolve(accepted ? { ok: true } : { ok: false, reason: 'closed' }),
          });
          this.post({ type: 'commit', offerId, from: this.winId, to });
        },
      });
      this.post({
        type: 'offer',
        offerId,
        from: this.winId,
        to,
        screenX: payload.screenX,
        screenY: payload.screenY,
        kind: payload.kind,
        pane: payload.pane,
        sourceWindowId: payload.sourceWindowId,
      });
    });
  }

  windowAt(screenX: number, screenY: number): { winId: string; self: boolean } | null {
    if (typeof window === 'undefined') return null;
    const self = contentBounds();
    if (hit(screenX, screenY, self)) return { winId: this.winId, self: true };
    for (const peer of this.peers.values()) {
      if (hit(screenX, screenY, peer.bounds)) return { winId: peer.winId, self: false };
    }
    return null;
  }

  private post(msg: Msg): void {
    try {
      this.channel?.postMessage(msg);
    } catch {
      /* 通道异常不影响本窗功能 */
    }
  }
}

function hit(px: number, py: number, b: ScreenBounds): boolean {
  return px >= b.x && px <= b.x + b.w && py >= b.y && py <= b.y + b.h;
}

export const popupSync = new PopupSync();
