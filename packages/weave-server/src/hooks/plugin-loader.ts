import { existsSync, type Dirent } from 'node:fs';
import { readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import { watch as fsWatch } from 'chokidar';
import { WEAVE_PLUGIN_MANIFEST } from '@weavecode/core';
import type { HookRuleRepository } from '../repositories/hook-rules.js';
import type { LibraryRepository } from '../repositories/libraries.js';
import type { PluginStateRepository } from '../repositories/plugin-states.js';
import type { HookEventBus } from './bus.js';
import type { HookRuleRegistry } from './registry.js';
import { builtinToolkitRoot, discoverWeavePackDirs } from './toolkit-scan.js';
import { PluginStore } from './plugin-store.js';
import { loadPluginPackage } from './plugin-package.js';
import { registerPluginRoots } from './plugin-roots.js';
import type {
  LoadedPluginInfo,
  LoadedTransferMedium,
  PluginHandler,
  PluginHost,
} from './plugin-types.js';

export * from './plugin-types.js';
export { registerPluginRoots, type PluginRootLoader } from './plugin-roots.js';

/** 内置工具包根的解析形（loadRoot 跳过该容器子目录用）。 */
function builtinToolkitRootResolved(): string {
  return path.resolve(builtinToolkitRoot());
}

export class WeavePluginLoader implements PluginHost {
  private readonly store = new PluginStore();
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
    return this.store.list();
  }

  getHandler(pluginId: string, handlerType: string): PluginHandler | undefined {
    return this.store.getHandler(pluginId, handlerType);
  }

  getConfig(pluginId: string): Record<string, unknown> {
    return this.store.getConfig(pluginId);
  }

  /** ⑧ 传输介质读面：全部已装载插件声明的介质登记（daemon 装配 TransferMedium 用）。 */
  listTransferMediums(): LoadedTransferMedium[] {
    return this.store.listTransferMediums();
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
      const info = await loadPluginPackage(this.store, this.deps, dir, scope, projectId, entry.name);
      this.store.setPlugin(info);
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
      const info = await loadPluginPackage(
        this.store,
        this.deps,
        dir,
        scope,
        projectId,
        path.basename(dir),
      );
      this.store.setPlugin(info);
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
      this.store
        .list()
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
      this.store.unloadHandlers(id);
      this.store.deleteConfig(id);
      this.store.deletePlugin(id);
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
  setPluginEnabled(pluginId: string, enabled: boolean): boolean {
    const info = this.store.getPlugin(pluginId);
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
    this.store.setPlugin({ ...info, status });
    this.deps.bus?.emit({ kind: 'plugin.toggled', pluginId, enabled, at: new Date().toISOString() });
    return true;
  }

  /**
   * ⑦ 事件订阅转发：每个采集事件通知全部订阅了该事件的插件。
   * fire-and-forget + 吞错——订阅者慢/挂永不阻塞 ingest 响应路径。
   */
  notifyEvent(eventType: string, payload: unknown, sessionId: string | null): void {
    this.store.notifyEvent(eventType, payload, sessionId);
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
