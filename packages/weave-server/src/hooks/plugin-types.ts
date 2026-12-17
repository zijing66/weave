import type { HookRule } from '@weavecode/core';

/** plugin 处理器返回值：prompt 入池（pending），additionalContext 注入当前会话。 */
export interface PluginHandlerResult {
  additionalContext?: string;
  prompt?: string;
}

/** handler.mjs 的执行上下文（A2 扩展点②的最小服务面）。 */
export interface PluginHandlerContext {
  event: unknown;
  rule: HookRule;
  config: Record<string, unknown>;
  logger: {
    debug: (msg: string) => void;
    info: (msg: string) => void;
    warn: (msg: string) => void;
    error: (msg: string) => void;
  };
}

/** handler.mjs default 导出形状。 */
export interface PluginHandler {
  type: string;
  execute(
    ctx: PluginHandlerContext,
  ): Promise<PluginHandlerResult | void> | PluginHandlerResult | void;
}

/** 插件日志器：统一 `[plugin:<id>]` 前缀（loader 订阅转发与 dispatcher 处理器共用）。 */
export function createPluginLogger(pluginId: string): PluginHandlerContext['logger'] {
  return {
    debug: (msg: string) => console.debug(`[plugin:${pluginId}] ${msg}`),
    info: (msg: string) => console.info(`[plugin:${pluginId}] ${msg}`),
    warn: (msg: string) => console.warn(`[plugin:${pluginId}] ${msg}`),
    error: (msg: string) => console.error(`[plugin:${pluginId}] ${msg}`),
  };
}

/** 订阅模块（扩展点⑦）default 导出形状：只读观察采集事件流。 */
export interface PluginSubscriber {
  onEvent(ctx: {
    eventType: string;
    payload: unknown;
    sessionId: string | null;
    config: Record<string, unknown>;
    logger: PluginHandlerContext['logger'];
  }): void | Promise<void>;
}

/** 传输介质工厂（扩展点⑧）default 导出形状：create 返回 SCP 介质板。 */
export interface PluginTransferMedium {
  create(options?: { dir?: string }): unknown;
}

/** 已装载的传输介质登记（daemon 消费面：转成 TransferMedium 注册进服务）。 */
export interface LoadedTransferMedium {
  /** 注册键 = `<pluginId>:<mediumId>`（插件命名空间，防跨插件撞名）。 */
  key: string;
  pluginId: string;
  mediumId: string;
  label: string;
  pluginDir: string;
  entry: string;
  /** 合并 config（manifest 缺省 + plugin_states 覆写）。 */
  config: Record<string, unknown>;
}

/** dispatcher 侧的插件宿主接口（解耦 loader 具体实现，便于测试注入）。 */
export interface PluginHost {
  getHandler(pluginId: string, handlerType: string): PluginHandler | undefined;
  getConfig(pluginId: string): Record<string, unknown>;
  /** ⑦ 事件订阅转发：每个采集事件 fire-and-forget 通知（可选，测试可不实现）。 */
  notifyEvent?(eventType: string, payload: unknown, sessionId: string | null): void;
}

export type PluginLoadStatus = 'active' | 'rejected' | 'disabled';

/** HTTP 路由面的插件管理接口（loader 异步就绪前返回空/失败，不阻塞 daemon 启动）。 */
export interface PluginManager {
  list(): LoadedPluginInfo[];
  setPluginEnabled(pluginId: string, enabled: boolean): boolean;
  /** 重扫全部已登记根（安装/卸载后立即生效，不等热重载防抖）。 */
  reloadAll(): Promise<void>;
  /** 手动重新扫描（dashboard 按钮）：重登记当前项目集的插件根 → 重扫 → 重挂 watcher。 */
  rescan(): Promise<void>;
}

export interface LoadedPluginInfo {
  /** manifest.id（manifest 校验失败时回退为目录名）。 */
  id: string;
  name: string;
  version: string;
  dir: string;
  /** 扫描根的安装档（ToolScope 词表：user = 数据目录/市场根，无 local 档）。 */
  scope: 'builtin' | 'user' | 'project';
  projectId: number | null;
  status: PluginLoadStatus;
  /** rejected/disabled 的原因（校验错误、重复 id、handler 加载失败等）。 */
  error?: string;
  ruleCount: number;
}
