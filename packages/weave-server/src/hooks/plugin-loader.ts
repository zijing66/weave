import { existsSync, type Dirent } from 'node:fs';
import { readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { watch as fsWatch } from 'chokidar';
import { builtinRulesDir } from '../market/builtin.js';
import {
  HARNESS_EVENT_UNION,
  HookRuleSchema,
  PluginRuleEntrySchema,
  WEAVE_PLUGIN_MANIFEST,
  WeavePluginManifestSchema,
  type HookRule,
  type WeavePluginManifest,
} from '@weavecode/core';
import { getDataRoot, getPluginsDir } from '../db/paths.js';
import type { HookRuleRepository } from '../repositories/hook-rules.js';
import type { LibraryRepository } from '../repositories/libraries.js';
import type { PluginStateRepository } from '../repositories/plugin-states.js';
import { marketLibraryRoots } from '../market/resolve.js';
import type { HookEventBus } from './bus.js';
import { validateHandler, type HookRuleRegistry } from './registry.js';
import { builtinToolkitRoot, discoverToolkitSources, discoverWeavePackDirs } from './toolkit-scan.js';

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

/** `@file:` 模板引用前缀：handler.template 写 `@file:prompts/x.md`，加载时内联。 */
const FILE_TEMPLATE_PREFIX = '@file:';

/** 内置工具包根的解析形（loadRoot 跳过该容器子目录用）。 */
function builtinToolkitRootResolved(): string {
  return path.resolve(builtinToolkitRoot());
}

export class WeavePluginLoader implements PluginHost {
  private readonly handlers = new Map<string, PluginHandler>();
  private readonly configs = new Map<string, Record<string, unknown>>();
  private readonly plugins = new Map<string, LoadedPluginInfo>();
  /** ⑧ 传输介质：pluginId → 登记（daemon 启动装配与重载时转成 TransferMedium）。 */
  private readonly transferMediums = new Map<string, LoadedTransferMedium[]>();
  /** ⑦ 事件订阅者：pluginId → {events, subscriber}（disabled/删除时摘除）。 */
  private readonly subscribers = new Map<string, { events: Set<string>; sub: PluginSubscriber }>();
  /** 已登记的扫描根 → 作用域（热重载时按根重扫用；deep = 批 10 工具包深度根）。 */
  private readonly roots = new Map<
    string,
    { scope: 'builtin' | 'user' | 'project'; projectId: number | null; deep?: boolean }
  >();
  private watchStop: (() => void) | undefined;

  constructor(
    private readonly deps: {
      rules: HookRuleRepository;
      registry: HookRuleRegistry;
      states: PluginStateRepository;
      /** 可选：插件变更帧（plugin.reloaded/plugin.toggled）推送源。 */
      bus?: HookEventBus;
    },
  ) {}

  list(): LoadedPluginInfo[] {
    return [...this.plugins.values()];
  }

  getHandler(pluginId: string, handlerType: string): PluginHandler | undefined {
    return this.handlers.get(`${pluginId}:${handlerType}`);
  }

  getConfig(pluginId: string): Record<string, unknown> {
    return this.configs.get(pluginId) ?? {};
  }

  /** ⑧ 传输介质读面：全部已装载插件声明的介质登记（daemon 装配 TransferMedium 用）。 */
  listTransferMediums(): LoadedTransferMedium[] {
    return [...this.transferMediums.values()].flat();
  }

  /**
   * 扫描一个插件根目录（其一级子目录各为一个插件包）并加载全部插件。
   * 单个插件失败（校验/重复/handler 加载）只标记 rejected，不影响其他插件。
   * 幂等：同 id 再次加载 = 覆盖式重载（规则 upsert，handler map 替换）；
   * **上次在、本次消失的插件**（目录删除/改坏）规则级联删除、handler 卸载。
   */
  async loadRoot(
    root: string,
    scope: 'builtin' | 'user' | 'project',
    projectId: number | null,
  ): Promise<LoadedPluginInfo[]> {
    const normalizedRoot = path.resolve(root);
    this.roots.set(normalizedRoot, { scope, projectId });

    let entries: Dirent[];
    try {
      entries = await readdir(normalizedRoot, { withFileTypes: true });
    } catch {
      return []; // 目录不存在 = 无插件，正常
    }

    const priorIds = this.priorIdsUnder(normalizedRoot);

    const loaded: LoadedPluginInfo[] = [];
    for (const entry of entries) {
      // 扫描根里混着的文件（installer 的 installed.json/sources.json 与插件同根）
      // 不作包位，否则 loadOne 读 <file>/weave-plugin.json 必 ENOENT → 幽灵 rejected。
      if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
      const dir = path.join(normalizedRoot, entry.name);
      // 已登记的更深扫描根（批 10：工具包深度根）不作包位，
      // 否则会生成幽灵 rejected 条目并误删深度根注册的插件。
      if (this.roots.has(path.resolve(dir)) || path.resolve(dir) === builtinToolkitRootResolved()) {
        continue;
      }
      const info = await this.loadOne(dir, scope, projectId, entry.name);
      this.plugins.set(info.id, info);
      loaded.push(info);
    }

    return this.finalizeScan(priorIds, loaded);
  }

  /**
   * 批 10：工具包深度扫描根（内置仓 `plugins/<scope>/<pack>/` 与 managed
   * 市场资源根）。单层 readdir 见不到 depth-3 嵌套——先递归发现含
   * `weave-plugin.json` 的包位再逐包装载；其余成分（CC 原生/裸表面）由
   * toolkit 服务走文件管线，不进本加载器。
   * 首见的 weave 成分行默认 **停用**（工具包 opt-in：包开关 = plugin_states
   * 级联事实，用户 enable 后才生效）；已有状态行（用户/既有安装）保持不变。
   */
  async loadToolkitRoot(
    root: string,
    scope: 'builtin' | 'user' | 'project',
    projectId: number | null,
  ): Promise<LoadedPluginInfo[]> {
    const normalizedRoot = path.resolve(root);
    this.roots.set(normalizedRoot, { scope, projectId, deep: true });

    const packDirs = await discoverWeavePackDirs(normalizedRoot);
    const priorIds = this.priorIdsUnder(normalizedRoot);

    const loaded: LoadedPluginInfo[] = [];
    for (const dir of packDirs) {
      await this.ensureToolkitDefaultDisabled(dir);
      const info = await this.loadOne(dir, scope, projectId, path.basename(dir));
      this.plugins.set(info.id, info);
      loaded.push(info);
    }
    return this.finalizeScan(priorIds, loaded);
  }

  /** 工具包 weave 成分首见即落 `enabled=false`（无状态行时）。 */
  private async ensureToolkitDefaultDisabled(dir: string): Promise<void> {
    try {
      const raw = JSON.parse(await readFile(path.join(dir, WEAVE_PLUGIN_MANIFEST), 'utf8')) as {
        id?: unknown;
      };
      if (typeof raw.id === 'string' && !this.deps.states.get(raw.id)) {
        this.deps.states.setEnabled(raw.id, false);
      }
    } catch {
      // manifest 坏 → 交给 loadOne 标 rejected
    }
  }

  /** 本根上次注册的插件 id（更深注册根名下的不归本根管，防深度/浅层互删）。 */
  private priorIdsUnder(normalizedRoot: string): Set<string> {
    const nested = [...this.roots.keys()].filter(
      (r) => r !== normalizedRoot && r.startsWith(normalizedRoot + path.sep),
    );
    return new Set(
      [...this.plugins.values()]
        .filter((p) => {
          if (!p.dir.startsWith(normalizedRoot + path.sep)) return false;
          return !nested.some((n) => p.dir.startsWith(n + path.sep));
        })
        .map((p) => p.id),
    );
  }

  /** 扫描收尾：消失插件级联删规则/卸 handler，刷新索引并推送重载帧。 */
  private finalizeScan(
    priorIds: Set<string>,
    loaded: LoadedPluginInfo[],
  ): LoadedPluginInfo[] {
    const seenIds = new Set(loaded.map((p) => p.id));
    let removedAny = false;
    for (const id of priorIds) {
      if (seenIds.has(id)) continue;
      this.deps.rules.removeByPlugin(id);
      this.unloadHandlers(id);
      this.configs.delete(id);
      this.plugins.delete(id);
      removedAny = true;
      this.emitReload({ pluginId: id, status: 'rejected', ruleCount: 0, removed: true });
    }

    // 规则变更（upsert/删除/rejected 回滚）后刷新内存索引。
    if (removedAny || loaded.length > 0) this.deps.registry.load();
    for (const info of loaded) {
      this.emitReload({
        pluginId: info.id,
        status: info.status,
        ruleCount: info.ruleCount,
        at: new Date().toISOString(),
      });
    }
    return loaded;
  }

  /**
   * 热重载：watch 全部已登记根目录，文件/目录变更防抖后按根重扫。
   * 深度根（批 10 工具包）用更大 watch depth——pack 在 level 2，其内容在 level 3+。
   * 返回 stop 函数。daemon 关闭时调用。
   */
  watchRoots(debounceMs = 1000): () => void {
    if (this.watchStop) return this.watchStop;
    const timers = new Map<string, NodeJS.Timeout>();
    // 不存在的根不挂 watcher：chokidar 对不存在的路径会改挂到最近存在的祖先上
    //（已删项目根上溯可达 %TEMP%，`<dataDir>/plugins` 上溯可达数据目录），祖先
    // 目录每变一次就被整目录重列一次。根后来被创建由安装/卸载 API 的 reloadAll
    // 兜底——与 WatchService 跳过磁盘上已消失的项目目录同口径。
    const watchers = [...this.roots.entries()]
      .filter(([root]) => existsSync(root))
      .map(([root, meta]) => {
        // 浅根只需 2 层（manifest/rules 都在一二层）；项目根多要一层——模板源可落
        // `skills/<name>/SKILL.md`（相对根深度 3），只到 2 会漏掉这类改动，项目行
        // 的「有更新待同步」角标就不亮。
        const depth = meta.deep ? 6 : meta.projectId !== null ? 3 : 2;
        const w = fsWatch(root, { ignoreInitial: true, depth });
        w.on('all', () => {
          const existing = timers.get(root);
          if (existing) clearTimeout(existing);
          timers.set(
            root,
            setTimeout(() => {
              timers.delete(root);
              const current = this.roots.get(root);
              if (!current) return;
              const scan = current.deep
                ? this.loadToolkitRoot(root, current.scope, current.projectId)
                : this.loadRoot(root, current.scope, current.projectId);
              void scan.catch(() => {});
            }, debounceMs),
          );
        });
        w.on('error', () => {}); // 监听失败不崩 daemon
        return w;
      });
    this.watchStop = () => {
      for (const t of timers.values()) clearTimeout(t);
      timers.clear();
      for (const w of watchers) void w.close();
      this.watchStop = undefined;
    };
    return this.watchStop;
  }

  /** 重扫全部已登记根（安装/卸载 API 调用；不等热重载防抖窗口）。 */
  async reloadAll(): Promise<void> {
    for (const [root, meta] of [...this.roots]) {
      const scan = meta.deep
        ? this.loadToolkitRoot(root, meta.scope, meta.projectId)
        : this.loadRoot(root, meta.scope, meta.projectId);
      await scan.catch(() => {});
    }
  }

  /** 停掉当前一代 watcher（重新监听前、daemon 关闭时调用；可重复调用）。 */
  stopWatching(): void {
    this.watchStop?.();
  }

  /**
   * 重新监听（dashboard 手动「重新扫描」）：按当前项目集重登记根 → 停旧 watcher
   * → 重扫 → 对当前存在的根重挂。启动时不存在的根挂不上 watcher（chokidar 会上溯
   * 到祖先目录，见 watchRoots），运行期才建起来的根靠这一下重新纳管；项目集也重读，
   * 运行期新登记项目的 `.weave/plugins` 否则要等重启才被登记。
   */
  async rescanRoots(
    projects: ReadonlyArray<{ id: number; path: string }>,
    libraries?: Pick<LibraryRepository, 'list'>,
  ): Promise<void> {
    await registerPluginRoots(this, { libraries }, projects);
    this.stopWatching();
    await this.reloadAll();
    this.watchRoots();
  }

  /** 插件级开关：写 plugin_states 并级联启停其全部规则（保留规则级差异）。 */
  setPluginEnabled(pluginId: string, enabled: boolean): boolean {    const info = this.plugins.get(pluginId);
    if (!info) return false;
    this.deps.states.setEnabled(pluginId, enabled);
    for (const rule of this.deps.rules.listByPlugin(pluginId)) this.deps.rules.setEnabled(rule.id, enabled);
    this.deps.registry.load();
    // rejected 插件即使 enable 也保持 rejected（校验失败不因开关消失）
    const status: LoadedPluginInfo['status'] = enabled
      ? info.error
        ? 'rejected'
        : 'active'
      : 'disabled';
    this.plugins.set(pluginId, { ...info, status });
    this.deps.bus?.emit({ kind: 'plugin.toggled', pluginId, enabled, at: new Date().toISOString() });
    return true;
  }

  private unloadHandlers(pluginId: string): void {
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

  private emitReload(frame: {
    pluginId: string;
    status: 'active' | 'rejected' | 'disabled';
    ruleCount: number;
    removed?: boolean;
    at?: string;
  }): void {
    this.deps.bus?.emit({ kind: 'plugin.reloaded', at: new Date().toISOString(), ...frame });
  }

  private async loadOne(
    dir: string,
    scope: 'builtin' | 'user' | 'project',
    projectId: number | null,
    dirName: string,
  ): Promise<LoadedPluginInfo> {
    const reject = (id: string, error: string, name = dirName, version = '0.0.0'): LoadedPluginInfo => {
      // 重载失败 = 整体禁用：仅当该 id 上次由本目录注册时，清理其旧规则/handler/
      // 订阅（重复 id 场景 reject 的是别人，绝不能误删已注册插件）。
      const prior = this.plugins.get(id);
      if (prior && prior.dir === dir) {
        this.deps.rules.removeByPlugin(id);
        this.unloadHandlers(id);
        this.configs.delete(id);
      }
      return { id, name, version, dir, scope, projectId, status: 'rejected', error, ruleCount: 0 };
    };

    // 1. manifest 解析与校验
    let manifest: WeavePluginManifest;
    try {
      const raw = JSON.parse(await readFile(path.join(dir, WEAVE_PLUGIN_MANIFEST), 'utf8'));
      const parsed = WeavePluginManifestSchema.safeParse(raw);
      if (!parsed.success) {
        return reject(dirName, `manifest 校验失败: ${parsed.error.issues[0]?.message ?? ''}`);
      }
      manifest = parsed.data;
    } catch (err) {
      return reject(dirName, `manifest 读取失败: ${err instanceof Error ? err.message : String(err)}`);
    }

    // 2. 内置命名空间保留 + 重复 id
    const state = this.deps.states.get(manifest.id);
    if (scope !== 'builtin' && manifest.id.startsWith('weave-')) {
      return reject(manifest.id, 'id 以 weave- 开头为内置预设命名空间保留', manifest.name, manifest.version);
    }
    const prior = this.plugins.get(manifest.id);
    if (prior && prior.status !== 'rejected' && prior.dir !== dir) {
      return reject(manifest.id, `重复的插件 id（已由 ${prior.dir} 注册）`, manifest.name, manifest.version);
    }

    // 3. requires.events 必须是采集面全集的子集
    const required = manifest.requires?.events ?? [];
    const unknownEvents = required.filter((e) => !HARNESS_EVENT_UNION.includes(e));
    if (unknownEvents.length > 0) {
      return reject(manifest.id, `requires.events 含未知事件: ${unknownEvents.join(', ')}`, manifest.name, manifest.version);
    }

    // 4. 规则文件解析（任一条坏 → 整插件 rejected，不做部分注册）
    const entries: unknown[] = [];
    for (const rel of manifest.rules) {
      try {
        const raw = JSON.parse(await readFile(this.resolveWithin(dir, rel), 'utf8'));
        if (!Array.isArray(raw)) throw new Error(`${rel} 不是数组`);
        entries.push(...raw);
      } catch (err) {
        return reject(manifest.id, `规则文件 ${rel}: ${err instanceof Error ? err.message : String(err)}`, manifest.name, manifest.version);
      }
    }

    // 5. handler 入口加载（路径必须留在插件目录内；失败 → 整插件 rejected）
    const pendingHandlers = new Map<string, PluginHandler>();
    for (const h of manifest.handlers) {
      try {
        const entryAbs = this.resolveWithin(dir, h.entry);
        // 查询串破除 ESM 模块缓存，热重载（批 3）时同 URL 不会拿到旧模块。
        const mod = (await import(`${pathToFileURL(entryAbs).href}?t=${Date.now()}`)) as {
          default?: PluginHandler;
        };
        const impl = mod.default;
        if (!impl || typeof impl.execute !== 'function') {
          throw new Error(`${h.entry} 的 default 导出缺少 execute 函数`);
        }
        if (impl.type !== h.type) {
          throw new Error(`${h.entry} 导出 type="${impl.type}" 与 manifest 声明 "${h.type}" 不符`);
        }
        pendingHandlers.set(`${manifest.id}:${h.type}`, impl);
      } catch (err) {
        return reject(manifest.id, `handler ${h.type} 加载失败: ${err instanceof Error ? err.message : String(err)}`, manifest.name, manifest.version);
      }
    }

    // 5b. 事件订阅入口（扩展点⑦）：events 须为采集面子集，entry 导出 onEvent
    let pendingSubscriber: { events: Set<string>; sub: PluginSubscriber } | undefined;
    if (manifest.subscribe) {
      const subEvents = manifest.subscribe.events.filter(
        (e) => !HARNESS_EVENT_UNION.includes(e),
      );
      if (subEvents.length > 0) {
        return reject(manifest.id, `subscribe.events 含未知事件: ${subEvents.join(', ')}`, manifest.name, manifest.version);
      }
      try {
        const entryAbs = this.resolveWithin(dir, manifest.subscribe.entry);
        const mod = (await import(`${pathToFileURL(entryAbs).href}?t=${Date.now()}`)) as {
          default?: PluginSubscriber;
        };
        const impl = mod.default;
        if (!impl || typeof impl.onEvent !== 'function') {
          throw new Error(`${manifest.subscribe.entry} 的 default 导出缺少 onEvent 函数`);
        }
        pendingSubscriber = { events: new Set(manifest.subscribe.events), sub: impl };
      } catch (err) {
        return reject(manifest.id, `subscriber 加载失败: ${err instanceof Error ? err.message : String(err)}`, manifest.name, manifest.version);
      }
    }

    // 5c. 传输介质入口（扩展点⑧）：entry 存在性校验，装载留待 daemon 消费（动态 import 在注册时做）
    const pendingMediums: LoadedTransferMedium[] = [];
    for (const m of manifest.transferMediums ?? []) {
      try {
        const entryAbs = this.resolveWithin(dir, m.entry);
        if (!existsSync(entryAbs)) throw new Error(`入口文件不存在: ${m.entry}`);
        pendingMediums.push({
          key: `${manifest.id}:${m.id}`,
          pluginId: manifest.id,
          mediumId: m.id,
          label: m.label,
          pluginDir: dir,
          entry: entryAbs,
          config: { ...(m.config ?? {}), ...(state?.config ?? {}) },
        });
      } catch (err) {
        return reject(manifest.id, `transferMedium ${m.id}: ${err instanceof Error ? err.message : String(err)}`, manifest.name, manifest.version);
      }
    }

    // 6. 规则条目校验 + @file: 模板内联 + handler 交叉引用检查
    const rules: HookRule[] = [];
    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i];
      // rules.json 里的 plugin handler 省略 pluginId（由加载器从 manifest 填入）
      const withPluginId =
        typeof entry === 'object' && entry !== null && 'handler' in entry
          ? {
              ...(entry as Record<string, unknown>),
              handler: patchPluginHandler(
                (entry as { handler: unknown }).handler,
                manifest.id,
              ),
            }
          : entry;
      const parsed = PluginRuleEntrySchema.safeParse(withPluginId);
      if (!parsed.success) {
        return reject(manifest.id, `规则 #${i} 校验失败: ${parsed.error.issues[0]?.message ?? ''}`, manifest.name, manifest.version);
      }
      const entry2 = parsed.data;

      let handler = entry2.handler;
      if (handler.type === 'plugin') {
        if (!pendingHandlers.has(`${manifest.id}:${handler.handlerType}`)) {
          return reject(manifest.id, `规则 #${i} 引用未声明的 handler "${handler.handlerType}"`, manifest.name, manifest.version);
        }
      }

      // @file: 模板内联（落库的是展开文本，HookRuleSchema 零改动）
      if ((handler.type === 'inject' || handler.type === 'manual') && handler.template.startsWith(FILE_TEMPLATE_PREFIX)) {
        const rel = handler.template.slice(FILE_TEMPLATE_PREFIX.length);
        try {
          const text = await readFile(this.resolveWithin(dir, rel), 'utf8');
          handler = { ...handler, template: text };
        } catch (err) {
          return reject(manifest.id, `规则 #${i} 模板 ${rel}: ${err instanceof Error ? err.message : String(err)}`, manifest.name, manifest.version);
        }
      }

      let rule: HookRule;
      try {
        rule = HookRuleSchema.parse({
          ...entry2,
          handler,
          id: `plugin:${manifest.id}:${i}`,
          projectId,
          enabled: entry2.enabled ?? true,
          priority: entry2.priority ?? 0,
          origin: scope === 'builtin' ? 'builtin' : 'plugin',
          pluginId: manifest.id,
        });
        validateHandler(rule.source, rule.handler);
      } catch (err) {
        return reject(manifest.id, `规则 #${i}: ${err instanceof Error ? err.message : String(err)}`, manifest.name, manifest.version);
      }
      rules.push(rule);
    }

    // 7. 落库：先 upsert 全部规则（失败回滚该插件规则），再应用插件级开关
    try {
      for (const rule of rules) this.deps.rules.upsertPluginRule(rule);
    } catch (err) {
      this.deps.rules.removeByPlugin(manifest.id);
      return reject(manifest.id, `规则入库失败: ${err instanceof Error ? err.message : String(err)}`, manifest.name, manifest.version);
    }
    if (state && !state.enabled) {
      for (const rule of this.deps.rules.listByPlugin(manifest.id)) {
        this.deps.rules.setEnabled(rule.id, false);
      }
    }

    // 8. 接管 handler/config/subscriber（同 id 重载时替换旧实现；
    //    disabled 插件不注册 subscriber——没有规则门槛，必须显式抑制）
    for (const [key, impl] of pendingHandlers) this.handlers.set(key, impl);
    this.configs.set(manifest.id, { ...(manifest.config ?? {}), ...(state?.config ?? {}) });
    if (pendingSubscriber && !(state && !state.enabled)) {
      this.subscribers.set(manifest.id, pendingSubscriber);
    }
    this.transferMediums.set(manifest.id, pendingMediums);

    return {
      id: manifest.id,
      name: manifest.name,
      version: manifest.version,
      dir,
      scope,
      projectId,
      status: state && !state.enabled ? 'disabled' : 'active',
      ruleCount: rules.length,
    };
  }

  /** 相对路径解析 + 越界拒绝（entry/规则/模板文件统一走这里防路径穿越）。 */
  private resolveWithin(dir: string, rel: string): string {
    const root = path.resolve(dir);
    const abs = path.resolve(root, rel);
    if (abs !== root && !abs.startsWith(root + path.sep)) {
      throw new Error(`路径越出插件目录: ${rel}`);
    }
    return abs;
  }
}

/** rules.json 的 plugin handler 允许省略 pluginId；此处补上（显式给了且不匹配则保留原值让 schema 校验报错）。 */
function patchPluginHandler(handler: unknown, pluginId: string): unknown {
  if (typeof handler !== 'object' || handler === null) return handler;
  const h = handler as Record<string, unknown>;
  if (h.type !== 'plugin' || h.pluginId !== undefined) return handler;
  return { ...h, pluginId };
}

/**
 * 登记并扫描全部插件根：工具包扫描根（内置仓 `plugins/` + M3 managed 市场资源根，批 10/
 * 装载桥）→ 内置规则包根（内置仓 `rules/`）→ 全局 `<configDir>/weave/plugins/`
 * → 各注册项目 `<project>/.weave/plugins/`。放在约定位置即被识别（用户决策的接入形态）。
 * 工具包根先注册：浅层根扫描据此跳过已登记的深度根（不生成幽灵包位）。
 * 任一根目录失败不抛（loadRoot 内部已吞 readdir 错误）。
 * 启动装载与运行期「重新扫描」共用这一份派生——分两处必然漂移。
 */
export async function registerPluginRoots(
  loader: WeavePluginLoader,
  deps: { libraries?: Pick<LibraryRepository, 'list'> },
  projects: ReadonlyArray<{ id: number; path: string }>,
): Promise<LoadedPluginInfo[]> {
  const loaded: LoadedPluginInfo[] = [];

  // 批 10：工具包深度根（内置 + 市场）——weave 成分走本加载器，天然停用待开关。
  const toolkitSources = discoverToolkitSources();
  if (deps.libraries) {
    for (const root of marketLibraryRoots(deps.libraries)) {
      toolkitSources.push({ root, provenance: 'market' });
    }
  }
  const seenRoots = new Set<string>(); // 幂等：同根只装一次
  for (const source of toolkitSources) {
    const key = path.resolve(source.root);
    if (seenRoots.has(key)) continue;
    seenRoots.add(key);
    loaded.push(
      ...(await loader.loadToolkitRoot(
        source.root,
        source.provenance === 'builtin' ? 'builtin' : 'user',
        null,
      )),
    );
  }

  // 内置规则包随 `@weavecode/templates` 的仓发货，启动时落地到数据目录
  // （见 market/builtin.ts 的 ensureBuiltinMarket）。
  loaded.push(...(await loader.loadRoot(builtinRulesDir(getDataRoot()), 'builtin', null)));
  loaded.push(...(await loader.loadRoot(getPluginsDir(), 'user', null)));
  for (const project of projects) {
    loaded.push(
      ...(await loader.loadRoot(
        path.join(project.path, '.weave', 'plugins'),
        'project',
        project.id,
      )),
    );
  }
  return loaded;
}

/** SPI 全量加载：建 loader + 登记全部根（见 registerPluginRoots）。 */
export async function loadAllPlugins(
  deps: {
    rules: HookRuleRepository;
    registry: HookRuleRegistry;
    states: PluginStateRepository;
    bus?: HookEventBus;
    /** managed 市场资源（M3 装载桥）；缺省不装载市场根。 */
    libraries?: Pick<LibraryRepository, 'list'>;
  },
  projects: ReadonlyArray<{ id: number; path: string }>,
): Promise<{ loader: WeavePluginLoader; loaded: LoadedPluginInfo[] }> {
  const loader = new WeavePluginLoader(deps);
  const loaded = await registerPluginRoots(loader, deps, projects);
  return { loader, loaded };
}
