import { appendFileSync, mkdirSync } from 'node:fs';
import { Worker } from 'node:worker_threads';
import { RuntimeHostServer } from './host-server.js';
import { getLogsDir } from '../db/paths.js';

/**
 * Runtime Host 独立入口（agent-runtime-host-design.md §1.3）：由 daemon 经
 * `spawnOutsideJob`（WMI 断 Job 链）拉起，dataDir 经 `WEAVE_DATA_DIR` 传入。
 * dist 形直接跑本文件的 js；源码态由 daemon 以 `node --import tsx <本文件>` 起。
 */

// argv[2] 优先（WMI spawn 不继承调用方 env，只能走命令行）；env 兜底回落分支
const dataDir = process.argv[2] ?? process.env.WEAVE_DATA_DIR;

/** 进程是 `stdio: 'ignore'` 起的——console.error 无人看见，fatal 必须落盘。 */
function logFatal(msg: string): void {
  console.error(`[weave-runtime] ${msg}`);
  if (!dataDir) return;
  try {
    const dir = getLogsDir(dataDir);
    mkdirSync(dir, { recursive: true });
    appendFileSync(`${dir}/runtime-host.log`, `${new Date().toISOString()} ${msg}\n`);
  } catch {
    /* 落不了盘就算了 */
  }
}

/** 主线程心跳看门狗：原生调用（ConPTY/方案外阻塞）卡死主线程时进程自己退，
 *  由 daemon 的 supervisor 重拉（主线程卡死时 JS 定时器全不跑，只能靠 worker 线程）。
 *  整机冻结（WSL 全核编译/换页）或系统休眠时 worker 自己的 1s 节拍也会一起迟到，
 *  以 tick 间隔为准把这段算作外部停顿、重置心跳，避免把整机卡顿误杀成主线程死锁。 */
function startWatchdog(logsDir: string, logPath: string): void {
  try {
    mkdirSync(logsDir, { recursive: true });
  } catch {
    /* 落不了盘也能跑 */
  }
  const worker = new Worker(
    `const { parentPort, workerData } = require('node:worker_threads');
     const fs = require('node:fs');
     const { performance } = require('node:perf_hooks');
     let lastPing = performance.now();
     let lastTick = lastPing;
     parentPort.on('message', () => { lastPing = performance.now(); });
     setInterval(() => {
       const now = performance.now();
       const tickGap = now - lastTick;
       lastTick = now;
       if (tickGap > workerData.tickGapMs) { lastPing = now; return; }
       if (now - lastPing <= workerData.stallMs) return;
       try {
         fs.appendFileSync(workerData.logPath, new Date().toISOString() +
           ' watchdog: main thread unresponsive > ' + workerData.stallMs +
           'ms (tick gap ' + Math.round(tickGap) + 'ms), terminating host\\n');
       } catch {}
       process.kill(process.pid, 'SIGKILL');
     }, 1000);`,
    {
      eval: true,
      execArgv: [],
      workerData: { logPath, stallMs: 30_000, tickGapMs: 5_000 },
    },
  );
  worker.unref();
  setInterval(() => worker.postMessage('ping'), 1000).unref();
}

async function main(): Promise<void> {
  if (!dataDir) {
    logFatal('dataDir is required (argv[2] or WEAVE_DATA_DIR)');
    process.exit(2);
  }
  const server = new RuntimeHostServer(dataDir);
  await server.start();
  const logsDir = getLogsDir(dataDir);
  startWatchdog(logsDir, `${logsDir}/runtime-host.log`);
  const stop = (signal: string) => {
    console.log(`[weave-runtime] ${signal} — shutting down`);
    void server.shutdown(process.exit);
  };
  process.on('SIGTERM', () => stop('SIGTERM'));
  process.on('SIGINT', () => stop('SIGINT'));
}

process.on('uncaughtException', (err) => {
  logFatal(`uncaughtException: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`);
  process.exit(1);
});

void main().catch((err) => {
  logFatal(`fatal: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`);
  process.exit(1);
});
