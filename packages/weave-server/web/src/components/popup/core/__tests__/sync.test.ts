import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { popupSync, type DropOffer } from '../sync';
import type { PopupPane } from '../types';

class FakeChannel {
  static instances: FakeChannel[] = [];
  onmessage: ((event: { data: unknown }) => void) | null = null;
  sent: unknown[] = [];
  constructor(public name: string) {
    FakeChannel.instances.push(this);
  }
  postMessage(data: unknown): void {
    this.sent.push(data);
  }
  close(): void {}
  receive(data: unknown): void {
    this.onmessage?.({ data });
  }
}

const pane: PopupPane = {
  paneId: 't1',
  kind: 'terminal',
  instanceId: 'i1',
  label: 'i1',
  projectId: 1,
  projectLabel: 'p',
};

const offer = (from = 'peer'): DropOffer & { type: 'offer' } => ({
  type: 'offer',
  offerId: 'o1',
  from,
  to: 'self',
  screenX: 10,
  screenY: 10,
  kind: 'terminal',
  pane,
});

describe('弹窗跨窗同步', () => {
  let channel: FakeChannel;
  let selfId: string;

  beforeAll(() => {
    vi.stubGlobal('BroadcastChannel', FakeChannel);
    vi.stubGlobal('window', {
      innerWidth: 1200,
      innerHeight: 800,
      outerWidth: 1200,
      outerHeight: 800,
      screenX: 0,
      screenY: 0,
      matchMedia: () => ({ matches: false }),
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => true,
    });
    popupSync.start();
    channel = FakeChannel.instances.at(-1)!;
    const presence = channel.sent.find((m) => (m as { type?: string }).type === 'presence') as { winId: string };
    selfId = presence.winId;
  });

  beforeEach(() => {
    channel.sent = [];
  });

  it('多订阅者：一个 kind 不符另一个接受，offer 被接受并走 commit', () => {
    const commits: string[] = [];
    const offA = popupSync.onDropOffer(() => ({ ok: false, reason: 'kind-mismatch' }));
    const offB = popupSync.onDropOffer((incoming) => ({
      ok: true,
      commit: () => {
        commits.push(incoming.offerId);
        return true;
      },
    }));
    channel.receive({ ...offer(), to: selfId });
    expect(channel.sent).toContainEqual(expect.objectContaining({ type: 'ack', accepted: true, to: 'peer' }));
    channel.receive({ type: 'commit', offerId: 'o1', from: 'peer', to: selfId });
    expect(commits).toEqual(['o1']);
    expect(channel.sent).toContainEqual(expect.objectContaining({ type: 'commit-ack', accepted: true, to: 'peer' }));
    offA();
    offB();
  });

  it('目标拒绝（满窗）回 ack false 与原因', () => {
    const off = popupSync.onDropOffer(() => ({ ok: false, reason: 'limit' }));
    channel.receive({ ...offer(), to: selfId });
    expect(channel.sent).toContainEqual(
      expect.objectContaining({ type: 'ack', accepted: false, reason: 'limit', to: 'peer' }),
    );
    off();
  });

  it('offerDrop 两阶段：ack 后发 commit，commit-ack 后成功', async () => {
    const promise = popupSync.offerDrop('peer', { screenX: 1, screenY: 2, kind: 'terminal', pane });
    const sentOffer = channel.sent.find((m) => (m as { type?: string }).type === 'offer') as { offerId: string };
    expect(sentOffer).toBeTruthy();
    channel.receive({ type: 'ack', offerId: sentOffer.offerId, from: 'peer', to: selfId, accepted: true });
    expect(channel.sent).toContainEqual(
      expect.objectContaining({ type: 'commit', offerId: sentOffer.offerId, from: selfId, to: 'peer' }),
    );
    channel.receive({ type: 'commit-ack', offerId: sentOffer.offerId, from: 'peer', to: selfId, accepted: true });
    await expect(promise).resolves.toEqual({ ok: true });
  });

  it('offerDrop 被拒绝直接返回原因', async () => {
    const promise = popupSync.offerDrop('peer', { screenX: 1, screenY: 2, kind: 'terminal', pane });
    const sentOffer = channel.sent.find((m) => (m as { type?: string }).type === 'offer') as { offerId: string };
    channel.receive({
      type: 'ack',
      offerId: sentOffer.offerId,
      from: 'peer',
      to: selfId,
      accepted: false,
      reason: 'kind-mismatch',
    });
    await expect(promise).resolves.toEqual({ ok: false, reason: 'kind-mismatch' });
  });
});
