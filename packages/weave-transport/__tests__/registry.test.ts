import { describe, expect, it } from 'vitest';
import { TransportRegistry, transportRegistry } from '../src/registry.js';
import { LoopbackTransport } from '../src/transport/loopback.js';
import type { MediaFrame } from '../src/types.js';
import type { FrameTransport } from '../src/transport/transport.js';

describe('TransportRegistry（插件插槽）', () => {
  it('注册 → 按名创建 → 退订', () => {
    const reg = new TransportRegistry();
    const off = reg.register('my-transport', () => new LoopbackTransport());
    expect(reg.has('my-transport')).toBe(true);
    expect(reg.create('my-transport').name).toBe('waframe-loopback');
    off();
    expect(reg.has('my-transport')).toBe(false);
    expect(() => reg.create('my-transport')).toThrow('unknown transport');
  });

  it('重名注册拒绝（防插件间静默覆盖）', () => {
    const reg = new TransportRegistry();
    reg.register('dup', () => new LoopbackTransport());
    expect(() => reg.register('dup', () => new LoopbackTransport())).toThrow('already registered');
  });

  it('工厂参数透传', () => {
    const reg = new TransportRegistry();
    reg.register('scoped', (opts) => new LoopbackTransport((opts as { dropRate?: number }) ?? {}));
    const t = reg.create('scoped', { dropRate: 0.5 }) as LoopbackTransport;
    expect(t.framesSent).toBe(0);
  });

  it('names 排序列举（供 tools/list 类发现面渲染）', () => {
    const reg = new TransportRegistry();
    reg.register('b', () => new LoopbackTransport());
    reg.register('a', () => new LoopbackTransport());
    expect(reg.names()).toEqual(['a', 'b']);
  });

  it('自定义 FrameTransport 实现可注册（插件侧只实现接口）', async () => {
    class PluginTransport implements FrameTransport {
      readonly name = 'plugin-x';
      sent: MediaFrame[] = [];
      async open() {}
      async close() {}
      send(frame: MediaFrame): void {
        this.sent.push(frame);
      }
      onFrame(): () => void {
        return () => {};
      }
    }
    const reg = new TransportRegistry();
    reg.register('plugin-x', () => new PluginTransport());
    const t = reg.create('plugin-x') as PluginTransport;
    t.send({ streamId: 1, seq: 0, timestampMs: 0, payload: new Uint8Array(1) });
    expect(t.sent.length).toBe(1);
  });

  it('全局缺省注册表存在且可写', () => {
    const off = transportRegistry.register('global-probe', () => new LoopbackTransport());
    expect(transportRegistry.has('global-probe')).toBe(true);
    off();
  });
});
