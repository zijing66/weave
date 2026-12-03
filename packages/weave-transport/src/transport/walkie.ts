import type { TransportDirection, TransportState } from '../types.js';

/**
 * 走谈门（walkie-talkie gate，半双工仲裁）：同刻只允许一侧发送，对标
 * WebRTC sendrecv/sendonly 切换与 PTT（push-to-talk）模式。事件驱动：
 * grant/revoke 经回调通知，请求被拒不排队（调用方自己重试）。
 */
export class WalkieGate {
  private holder: 'local' | 'remote' | null = null;
  private grantHandler: ((who: 'local' | 'remote') => void) | null = null;

  constructor(readonly direction: TransportDirection) {}

  /** 门只对 half-duplex 有意义；duplex 恒 grant local、simplex 不归门管。 */
  get isActive(): boolean {
    return this.direction === 'half-duplex';
  }

  get currentHolder(): 'local' | 'remote' | null {
    return this.holder;
  }

  onGrant(handler: (who: 'local' | 'remote') => void): void {
    this.grantHandler = handler;
  }

  /** 本端请求发言权。返回 false = 对端持有中（不排队）。 */
  requestLocal(): boolean {
    if (!this.isActive) return true;
    if (this.holder === 'remote') return false;
    if (this.holder === 'local') return true;
    this.holder = 'local';
    this.grantHandler?.('local');
    return true;
  }

  /** 对端声明发言权（经线上控制帧/信令到达）。 */
  notifyRemote(): void {
    if (!this.isActive || this.holder === 'remote') return;
    this.holder = 'remote';
    this.grantHandler?.('remote');
  }

  /** 持有方交还发言权。 */
  release(who: 'local' | 'remote'): void {
    if (this.holder === who) this.holder = null;
  }

  /** 会话收尾。 */
  reset(): void {
    this.holder = null;
  }
}

/** 状态事件样例实现（transport 可复用）：观察者集合 + 一次性发射。 */
export class StateEmitter {
  private handlers = new Set<(state: TransportState) => void>();

  onStateChange(handler: (state: TransportState) => void): () => void {
    this.handlers.add(handler);
    return () => this.handlers.delete(handler);
  }

  emit(state: TransportState): void {
    for (const h of [...this.handlers]) h(state);
  }
}
