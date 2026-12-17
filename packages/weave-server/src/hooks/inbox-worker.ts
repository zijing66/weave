import { isMainThread, parentPort, Worker, workerData } from 'node:worker_threads';
import { createRuntimeRegistry } from '@weavecode/harness';
import { getLogsDir } from '../db/paths.js';
import { openDatabase } from '../db/db.js';
import { setDaemonSettingsDb } from '../daemon/settings.js';
import { HookEventRepository } from '../repositories/hook-events.js';
import { ProjectRepository } from '../repositories/projects.js';
import { SessionRepository } from '../repositories/sessions.js';
import { INBOX_TICK_MS, drainInboxOnce, type InboxDrainDeps } from './inbox-files.js';
import { LOGS_TICK_MS, pollLogsOnce, type LogPollDeps } from './log-poll.js';
import { replaceSyntheticSessions } from './synthetic-sessions.js';

export {
  INBOX_TICK_MS,
  INBOX_CLAIM_SUFFIX,
  INBOX_FAILED_SUFFIX,
  drainInboxOnce,
  unparkFailedInbox,
  type InboxRecord,
  type InboxDrainDeps,
} from './inbox-files.js';
export { LOGS_TICK_MS, pollLogsOnce, type LogPollDeps } from './log-poll.js';
export { handleIngestedRecords, type IngestedHandlerDeps } from './ingest-handler.js';

// ---- worker 自举（daemon 侧唯一实例） ----

export interface InboxWorkerOptions {
  dbPath: string;
  hooksDir: string;
  tickMs?: number;
}

/**
 * 起 inbox 消费线程。自举 URL 即本文件（tsx 直跑 .ts、tsc 产物跑 .js 都成立；
 * daemon 由 `node --import tsx` 起，worker 继承 execArgv 获得同样的 TS 能力）。
 */
export function startInboxWorker(opts: InboxWorkerOptions): Worker {
  return new Worker(new URL(import.meta.url), {
    workerData: { inboxWorker: true, ...opts },
  });
}

interface InboxWorkerData extends InboxWorkerOptions {
  inboxWorker?: boolean;
}

if (!isMainThread && (workerData as InboxWorkerData | undefined)?.inboxWorker === true) {
  const data = workerData as InboxWorkerData;
  const db = openDatabase(data.dbPath, { migrate: false });
  // 设置读走本线程这条连接：不注入的话每次跨天清理都会另开短连接抢写锁
  setDaemonSettingsDb(db);
  const registry = createRuntimeRegistry();
  const projects = new ProjectRepository(db);
  const deps: InboxDrainDeps = {
    hooksDir: data.hooksDir,
    projects,
    hookEvents: new HookEventRepository(db),
    hookSessions: new SessionRepository(db),
    adapters: registry.byCapability('events').flatMap((d) => d.events ?? []),
  };
  // 合成会话名单（编排 fork 提取）：主线程登记后全量推过来，drain 侧即焚。
  parentPort?.on('message', (msg: { type?: string; ids?: string[] }) => {
    if (msg?.type === 'synthetic-sessions' && Array.isArray(msg.ids)) {
      replaceSyntheticSessions(msg.ids);
    }
  });
  const attempts = new Map<string, number>();
  const tick = (): void => {
    try {
      const records = drainInboxOnce(deps, attempts);
      if (records.length > 0) parentPort?.postMessage(records);
    } catch (e) {
      console.error('[weave] inbox drain failed:', e);
    }
  };
  tick(); // 覆盖「server 恢复但用户没触发任何 hook」的场景
  // 不可 unref：worker 线程里没有别的 ref 句柄，unref 的定时器不阻止事件循环
  // 退出——worker 会在第一 tick 后静默死掉（表现为「积压只被爆冲一遍，之后
  // inbox 只涨不消、dashboard 再无事件」）。生命周期由主线程 terminate 掌控。
  setInterval(tick, data.tickMs ?? INBOX_TICK_MS);

  // 拉取式采集与 inbox 同线程：入库仍是这一条连接、一串同步事务——
  // 两个 tick 不会在 BEGIN/中间插进来（insertMany 是单次同步调用）。
  const logDeps: LogPollDeps = {
    projects,
    hookEvents: deps.hookEvents,
    hookSessions: deps.hookSessions,
    adapters: deps.adapters,
    logsDir: getLogsDir(),
    sources: registry.byCapability('logs').flatMap((d) => d.logs ?? []),
  };
  let polling = false;
  const tickLogs = (): void => {
    if (polling) return;
    polling = true;
    void pollLogsOnce(logDeps)
      .then((records) => {
        if (records.length > 0) parentPort?.postMessage(records);
      })
      .catch((e) => console.error('[weave] log poll failed:', e))
      .finally(() => {
        polling = false;
      });
  };
  if (logDeps.sources.length > 0) {
    tickLogs();
    setInterval(tickLogs, LOGS_TICK_MS);
  }
}
