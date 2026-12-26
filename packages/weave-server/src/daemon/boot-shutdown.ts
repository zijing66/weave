import type { DatabaseSync } from 'node:sqlite';
import type { Server } from 'node:https';
import type { RuntimeSupervisor } from '../runtime/supervisor.js';
import type { HeadlessRunner } from '../hooks/headless-runner.js';
import type { NarrationWatcher } from './narration-watcher.js';
import type { MetricsSampler } from './metrics-sampler.js';
import { drainServerConnections } from './server.js';
import { shutdownPetWindow } from './pet-window.js';
import { stopShutdownSentinel } from './shutdown-sentinel.js';

/** 优雅停机链（boot.ts 拆出）：先停各子系统，再排空连接、并 WAL 后退出。 */
export interface DaemonShutdownDeps {
  db: DatabaseSync;
  server: Server;
  beginDrain: () => void;
  runtimeSup: RuntimeSupervisor;
  stopPluginWatcher: () => void;
  stoppers: Array<() => void | Promise<void>>;
  headlessRunner: HeadlessRunner;
  periodics: { stop(): void };
  narrationWatcher: NarrationWatcher;
  dashboardPusher: { stop(): void };
  metricsSampler: MetricsSampler;
  stopMdns: () => void;
  stopFederationHeartbeat: () => void;
  hookPipeline: { stop(): Promise<void> };
  builtinMarketWatch: Promise<{ close(): void } | null>;
  transcriptStore?: { close(): void | Promise<void> };
}

export function createDaemonShutdown(deps: DaemonShutdownDeps): (killHost: boolean) => void {
  const {
    db,
    server,
    beginDrain,
    runtimeSup,
    stopPluginWatcher,
    stoppers,
    headlessRunner,
    periodics,
    narrationWatcher,
    dashboardPusher,
    metricsSampler,
    stopMdns,
    stopFederationHeartbeat,
    hookPipeline,
    builtinMarketWatch,
    transcriptStore,
  } = deps;
  return (killHost: boolean): void => {
    stopPluginWatcher(); // 取当前一代 watcher（「重新扫描」会换代，不能存启动时那个 stop）
    // Host 是 daemon 的守护进程：显式停机把它一并收掉（实例全杀）；开发热重载
    // 的 SIGTERM 不杀（杀 Host 终端会全断）。
    if (killHost) void runtimeSup.shutdownHost();
    runtimeSup.stop();
    const stopperTasks = stoppers.map((stop) => {
      try {
        return Promise.resolve(stop()).catch(() => undefined);
      } catch {
        return Promise.resolve();
      }
    });
    shutdownPetWindow();
    stopShutdownSentinel();
    // 在飞子进程（中继 / headless 回合）随 daemon 一起收：不留孤儿占资源
    headlessRunner.killAll();
    periodics.stop();
    narrationWatcher.stop();
    dashboardPusher.stop();
    metricsSampler.stop();
    stopMdns();
    stopFederationHeartbeat();
    // MCP 客户端韧性：先立排空闸（新请求 503+Retry-After）再收连接——keep-alive
    // 空闲连接发 FIN 走干净关闭、在飞给 1s 宽限，客户端连接池不留死连接。
    beginDrain();
    server.close();
    drainServerConnections(server);
    // 等 inbox worker 真停（terminate 是异步的，worker 的 DB 连接/WAL 锁要
    // 干净释放）再退——立刻 exit 会把锁释放甩给 OS 慢慢收，紧跟的 start
    // 撞上垂死锁（boot log 实测过 database is locked）。兜底 3s：worker
    // 卡死也不能拖着 daemon 不退。
    // 最后一条连接关闭时 SQLite 自动 checkpoint 并收掉 -wal；不显式
    // wal_checkpoint(TRUNCATE)——它会等写锁直到 busy_timeout，worker 尚未
    // 完全放手时反而把停机卡住、把 database is locked 甩给紧随的 start。
    const closeDb = (): void => {
      try {
        transcriptStore?.close();
      } catch {
        /* 已关/已坏：退出即可，句柄由 OS 收 */
      }
      try {
        db.close();
      } catch {
        /* 已关/已坏：退出即可，句柄由 OS 收 */
      }
    };
    const forceExit = setTimeout(() => {
      closeDb();
      process.exit(0);
    }, 3_000);
    const transcriptClose = Promise.resolve()
      .then(() => transcriptStore?.close())
      .catch(() => undefined);
    Promise.all([
      hookPipeline.stop().catch(() => {}),
      builtinMarketWatch.then((watcher) => watcher?.close()).catch(() => {}),
      ...stopperTasks,
      transcriptClose,
    ]).finally(() => {
        clearTimeout(forceExit);
        closeDb();
        process.exit(0);
      });
  };
}
