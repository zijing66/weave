import { appendFileSync, mkdirSync } from 'node:fs';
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

async function main(): Promise<void> {
  if (!dataDir) {
    logFatal('dataDir is required (argv[2] or WEAVE_DATA_DIR)');
    process.exit(2);
  }
  const server = new RuntimeHostServer(dataDir);
  await server.start();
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
