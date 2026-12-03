import { describe, expect, it } from 'vitest';
import { StateEmitter, WalkieGate } from '../src/transport/walkie.js';
import { LoopbackTransport } from '../src/transport/loopback.js';
import type { TransportState } from '../src/types.js';

describe('WalkieGate（半双工走谈门）', () => {
  it('half-duplex：local 获授权后 remote 请求被拒', () => {
    const gate = new WalkieGate('half-duplex');
    expect(gate.requestLocal()).toBe(true);
    expect(gate.currentHolder).toBe('local');
    // remote 侧模拟：先交还才能换手
    gate.release('local');
    gate.notifyRemote();
    expect(gate.currentHolder).toBe('remote');
    expect(gate.requestLocal()).toBe(false);
  });

  it('grant 事件触发（事件驱动）', () => {
    const gate = new WalkieGate('half-duplex');
    const grants: string[] = [];
    gate.onGrant((who) => grants.push(who));
    gate.requestLocal();
    gate.requestLocal(); // 重复请求不重复发事件
    expect(grants).toEqual(['local']);
  });

  it('duplex 恒放行（门不参与）', () => {
    const gate = new WalkieGate('duplex');
    expect(gate.isActive).toBe(false);
    expect(gate.requestLocal()).toBe(true);
    gate.notifyRemote();
    expect(gate.currentHolder).toBeNull();
  });

  it('simplex 不归门管（isActive false）', () => {
    const gate = new WalkieGate('simplex');
    expect(gate.isActive).toBe(false);
  });
});

describe('StateEmitter（transport 状态事件）', () => {
  it('订阅 → 发射 → 退订后不再收', () => {
    const emitter = new StateEmitter();
    const seen: TransportState[] = [];
    const off = emitter.onStateChange((s) => seen.push(s));
    emitter.emit('open');
    off();
    emitter.emit('closed');
    expect(seen).toEqual(['open']);
  });
});

describe('LoopbackTransport 双工形态', () => {
  it('direction 构造声明（simplex/half-duplex/duplex）', () => {
    expect(new LoopbackTransport({}, 'simplex').direction).toBe('simplex');
    expect(new LoopbackTransport({}, 'half-duplex').direction).toBe('half-duplex');
    expect(new LoopbackTransport().direction).toBe('duplex');
  });
});
