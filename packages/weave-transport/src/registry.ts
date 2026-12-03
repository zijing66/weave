import type { FrameTransport } from './transport/transport.js';

/**
 * 传输实现注册表：插件面（weave 插件/外部宿主）可在此登记自定义传输协议，
 * weave 侧只按名字取用，不感知具体实现（SCP 剪贴板传输、Horizon 音频源等
 * 都以插件形态经此注册——抽象面由插件开发实现的产品口）。
 */
export class TransportRegistry {
  private factories = new Map<string, (options: unknown) => FrameTransport>();

  register(
    name: string,
    factory: (options: unknown) => FrameTransport,
  ): () => void {
    if (this.factories.has(name)) throw new Error(`transport already registered: ${name}`);
    this.factories.set(name, factory);
    return () => {
      if (this.factories.get(name) === factory) this.factories.delete(name);
    };
  }

  create(name: string, options?: unknown): FrameTransport {
    const factory = this.factories.get(name);
    if (!factory) throw new Error(`unknown transport: ${name}`);
    return factory(options);
  }

  names(): string[] {
    return [...this.factories.keys()].sort();
  }

  has(name: string): boolean {
    return this.factories.has(name);
  }
}

/** 全局缺省注册表（插件与宿主共用；测试可另起实例）。 */
export const transportRegistry = new TransportRegistry();
