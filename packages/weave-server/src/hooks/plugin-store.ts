import type {
  LoadedPluginInfo,
  LoadedTransferMedium,
  PluginHandler,
  PluginSubscriber,
} from './plugin-types.js';
import { createPluginLogger } from './plugin-types.js';

/** 已装载插件的内存账：handler / config / 插件行 / 传输介质 / 事件订阅者。 */
export class PluginStore {
  private readonly handlers = new Map<string, PluginHandler>();
  private readonly configs = new Map<string, Record<string, unknown>>();
  private readonly plugins = new Map<string, LoadedPluginInfo>();
  /** ⑧ 传输介质：pluginId → 登记（daemon 启动装配与重载时转成 TransferMedium）。 */
  private readonly transferMediums = new Map<string, LoadedTransferMedium[]>();
  /** ⑦ 事件订阅者：pluginId → {events, subscriber}（disabled/删除时摘除）。 */
  private readonly subscribers = new Map<string, { events: Set<string>; sub: PluginSubscriber }>();

  list(): LoadedPluginInfo[] {
    return [...this.plugins.values()];
  }

  getPlugin(pluginId: string): LoadedPluginInfo | undefined {
    return this.plugins.get(pluginId);
  }

  setPlugin(info: LoadedPluginInfo): void {
    this.plugins.set(info.id, info);
  }

  deletePlugin(pluginId: string): void {
    this.plugins.delete(pluginId);
  }

  getHandler(pluginId: string, handlerType: string): PluginHandler | undefined {
    return this.handlers.get(`${pluginId}:${handlerType}`);
  }

  setHandlers(entries: Map<string, PluginHandler>): void {
    for (const [key, impl] of entries) this.handlers.set(key, impl);
  }

  getConfig(pluginId: string): Record<string, unknown> {
    return this.configs.get(pluginId) ?? {};
  }

  setConfig(pluginId: string, config: Record<string, unknown>): void {
    this.configs.set(pluginId, config);
  }

  deleteConfig(pluginId: string): void {
    this.configs.delete(pluginId);
  }

  listTransferMediums(): LoadedTransferMedium[] {
    return [...this.transferMediums.values()].flat();
  }

  setTransferMediums(pluginId: string, mediums: LoadedTransferMedium[]): void {
    this.transferMediums.set(pluginId, mediums);
  }

  setSubscriber(pluginId: string, entry: { events: Set<string>; sub: PluginSubscriber }): void {
    this.subscribers.set(pluginId, entry);
  }

  /** 卸掉某插件的 handler / 订阅者 / 传输介质。 */
  unloadHandlers(pluginId: string): void {
    for (const key of [...this.handlers.keys()]) {
      if (key.startsWith(`${pluginId}:`)) this.handlers.delete(key);
    }
    this.subscribers.delete(pluginId);
    this.transferMediums.delete(pluginId);
  }

  /**
   * ⑦ 事件订阅转发：每个采集事件通知全部订阅了该事件的插件。
   * fire-and-forget + 吞错——订阅者慢/挂永不阻塞 ingest 响应路径。
   */
  notifyEvent(eventType: string, payload: unknown, sessionId: string | null): void {
    for (const [pluginId, entry] of this.subscribers) {
      if (!entry.events.has(eventType)) continue;
      const cfg = this.configs.get(pluginId) ?? {};
      void (async () => {
        await entry.sub.onEvent({
          eventType,
          payload,
          sessionId,
          config: cfg,
          logger: createPluginLogger(pluginId),
        });
      })().catch(() => {});
    }
  }
}
