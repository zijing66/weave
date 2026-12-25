import type { DatabaseSync } from 'node:sqlite';
import type { ProjectRepository } from '../repositories/projects.js';
import type { HookEventRepository } from '../repositories/hook-events.js';
import type { SessionRepository } from '../repositories/sessions.js';
import type { LibraryRepository } from '../repositories/libraries.js';
import type { OrchestrationRepository } from '../repositories/orchestrations.js';
import type { RpgRoleRepository } from '../rpg/roles.js';
import type { HookRuleRegistry } from '../hooks/registry.js';
import type { HookEventBus } from '../hooks/bus.js';
import type { PluginHost, PluginManager, WeavePluginLoader } from '../hooks/plugin-loader.js';
import type { DataBus } from './data-bus.js';
import type { SessionProbe } from './session-probe.js';
import type { NarrationWatcher } from './narration-watcher.js';
import type { ArchitectureService } from './architecture/service.js';
import { startBuiltinMarketWatch } from '../market/builtin.js';
import { runStartupLifecycle } from './startup-lifecycle.js';
import { loadAllPlugins } from '../hooks/plugin-loader.js';
import { registerPluginTransferMediums } from './clipboard-transfer.js';
import { HookRuleRepository } from '../repositories/hook-rules.js';
import { PluginStateRepository } from '../repositories/plugin-states.js';
import type { BootScope, BootTree } from './boot-tree.js';

export interface BackgroundBootDeps {
  db: DatabaseSync;
  tag: string;
  tree?: BootTree;
  projects: ProjectRepository;
  libraries: LibraryRepository;
  roles: RpgRoleRepository;
  orchestrations: OrchestrationRepository;
  hookEvents: HookEventRepository;
  sessions: SessionRepository;
  hookRegistry: HookRuleRegistry;
  hookBus: HookEventBus;
  dataBus: DataBus;
  pluginHostHolder: PluginHost;
  setPluginLoader: (loader: WeavePluginLoader) => void;
  pluginManager: PluginManager;
  sessionProbe: SessionProbe;
  narrationWatcher: NarrationWatcher;
  architecture?: ArchitectureService;
  startBackgroundSweepers: () => void;
}

type BootTaskState = 'pending' | 'running' | 'ready' | 'failed';
type BootTask = { state: BootTaskState; ms?: number; error?: string };

export function createBackgroundBoot(deps: BackgroundBootDeps) {
  const { db, tag, projects, libraries, hookEvents, sessions, dataBus } = deps;
  const bootTasks: Record<string, BootTask> = {};
  const bootReadiness = (): { state: 'warming' | 'ready' | 'degraded'; tasks: Record<string, BootTask> } => {
    const tasks = { ...bootTasks };
    const states = Object.values(tasks);
    return {
      state: states.some((t) => t.state === 'failed')
        ? 'degraded'
        : states.length > 0 && states.every((t) => t.state === 'ready')
          ? 'ready'
          : 'warming',
      tasks,
    };
  };
  let shutdownRequested = false;
  let backgroundSettled = false;
  let marketWatchSettled = false;
  let resolveBuiltinMarketWatch: (w: { close(): Promise<void> } | null) => void = () => {};
  const builtinMarketWatch = new Promise<{ close(): Promise<void> } | null>((resolve) => {
    resolveBuiltinMarketWatch = resolve;
  });
  const settleMarketWatch = (w: { close(): Promise<void> } | null): void => {
    if (marketWatchSettled) return;
    marketWatchSettled = true;
    resolveBuiltinMarketWatch(w);
  };

  const runBootTask = async (
    scope: BootScope | undefined,
    name: string,
    label: string,
    fn: (child?: BootScope) => Promise<void> | void,
  ): Promise<void> => {
    bootTasks[name] = { state: 'running' };
    const started = Date.now();
    try {
      if (scope) await scope.node(name, label, (child) => fn(child));
      else await fn();
      bootTasks[name] = { state: 'ready', ms: Date.now() - started };
    } catch (err) {
      bootTasks[name] = {
        state: 'failed',
        ms: Date.now() - started,
        error: err instanceof Error ? err.message : String(err),
      };
      console.error(`[${tag}] boot task ${name} failed:`, err instanceof Error ? err.message : err);
    }
  };
  const yieldToEventLoop = () => new Promise<void>((resolve) => setImmediate(resolve));

  const runBackgroundBoot = async (): Promise<void> => {
    const scope = deps.tree?.scope('background', '后台启动');
    try {
      await yieldToEventLoop();
      if (shutdownRequested) return settleMarketWatch(null);
      await runBootTask(scope, 'startup-lifecycle', '启动生命周期', async (child) => {
        await runStartupLifecycle({
          db,
          libraries,
          projects,
          roles: deps.roles,
          orchestrations: deps.orchestrations,
          hookEvents,
          sessions,
          log: (line) => console.log(`[${tag}] ${line}`),
          tree: child,
        });
        dataBus.emit({ key: 'libraries' });
        dataBus.emit({ key: 'market' });
      });
      if (shutdownRequested) return settleMarketWatch(null);
      const lifecycleReady = bootTasks['startup-lifecycle']?.state === 'ready';
      if (lifecycleReady) {
        await runBootTask(scope, 'plugins', '加载插件', async (child) => {
          const { loader } = await loadAllPlugins(
            {
              rules: new HookRuleRepository(db),
              registry: deps.hookRegistry,
              states: new PluginStateRepository(db),
              bus: deps.hookBus,
              libraries,
            },
            projects.list(),
            child,
          );
          deps.setPluginLoader(loader);
          deps.pluginHostHolder.getHandler = (id, type) => loader.getHandler(id, type);
          deps.pluginHostHolder.getConfig = (id) => loader.getConfig(id);
          registerPluginTransferMediums(loader.listTransferMediums());
          loader.watchRoots();
          dataBus.emit({ key: 'toolkit' });
          dataBus.emit({ key: 'libraries' });
        });
      }
      if (shutdownRequested) return settleMarketWatch(null);
      // 以下任务互不依赖：并发跑，关键路径取最慢一项而非串行累加；每个任务
      // 起手让出一拍，避免前一项的同步收尾挡住其余任务的定时器/IO 回调。
      const deferred: Promise<void>[] = [];
      if (lifecycleReady) {
        deferred.push(
          runBootTask(scope, 'builtin-market-watch', '内置市场监视', async () => {
            if (shutdownRequested) {
              settleMarketWatch(null);
              return;
            }
            const watcher = await startBuiltinMarketWatch({
              libraries,
              onChange: async () => {
                dataBus.emit({ key: 'market' });
                dataBus.emit({ key: 'libraries' });
                await deps.pluginManager.rescan();
                dataBus.emit({ key: 'toolkit' });
              },
              onError: (err) => console.error(`[${tag}] builtin market sync failed:`, err),
            });
            if (shutdownRequested) {
              await watcher.close();
              settleMarketWatch(null);
              return;
            }
            settleMarketWatch(watcher);
          }),
        );
      }
      deferred.push(
        runBootTask(scope, 'session-probe-warm', '会话探针预热', async () => {
          await yieldToEventLoop();
          if (shutdownRequested) return;
          await deps.sessionProbe.warm(sessions.list().map((s) => s.sessionId));
          dataBus.emit({ key: 'sessions' });
        }),
      );
      if (deps.architecture) {
        deferred.push(
          runBootTask(scope, 'architecture-recovery', '架构状态恢复', async () => {
            await yieldToEventLoop();
            if (shutdownRequested) return;
            await deps.architecture!.recoverOnBoot();
          }),
        );
      }
      deferred.push(
        runBootTask(scope, 'narration-watcher', '旁白监视器', () => {
          if (!shutdownRequested) deps.narrationWatcher.start();
        }),
      );
      deferred.push(
        runBootTask(scope, 'sweepers', '后台清扫器', () => {
          if (shutdownRequested) return;
          deps.startBackgroundSweepers();
          dataBus.emit({ key: 'sessions' });
        }),
      );
      await Promise.all(deferred);
      settleMarketWatch(null);
    } finally {
      backgroundSettled = true;
      scope?.end();
    }
  };

  return {
    bootReadiness,
    builtinMarketWatch,
    isSettled: () => backgroundSettled,
    start: () => runBackgroundBoot(),
    requestShutdown: () => {
      shutdownRequested = true;
      settleMarketWatch(null);
    },
  };
}
