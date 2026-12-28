import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { getDbPath } from './paths.js';
import { migrateDatabase } from './migrations.js';
import { isCorruptionError, quarantineAndRebuild } from './recovery.js';

export { SCHEMA, SCHEMA_VERSION } from './schema.js';

/**
 * Open (creating + migrating if needed) the weave database. 损坏类错误在隔离
 * 重建后继续启动（见 quarantineAndRebuild），其余错误原样上抛。
 */
export interface OpenDatabaseOptions {
  /** false = 跳过建表/迁移（inbox worker 用：daemon 已迁移，避免启动期抢写锁）。 */
  migrate?: boolean;
  /** 只读连接（读 worker 用：跳过 WAL pragma 与迁移，不抢写锁）。 */
  readOnly?: boolean;
}

export function openDatabase(
  dbPath: string = getDbPath(),
  opts: OpenDatabaseOptions = {},
): DatabaseSync {
  if (dbPath !== ':memory:') {
    mkdirSync(path.dirname(dbPath), { recursive: true });
  }
  if (opts.readOnly) return openAndMigrate(dbPath, false, true);
  const open = (p: string): DatabaseSync => openAndMigrate(p, opts.migrate !== false, false);
  try {
    return open(dbPath);
  } catch (err) {
    if (!isCorruptionError(err)) throw err;
    return quarantineAndRebuild(dbPath, err, open);
  }
}

function openAndMigrate(dbPath: string, migrate: boolean, readOnly: boolean): DatabaseSync {
  const db = readOnly ? new DatabaseSync(dbPath, { readOnly: true }) : new DatabaseSync(dbPath);
  try {
    // WAL 允许跨连接并发读写，但写写仍互斥：inbox 消费线程持有第二个连接，
    // 默认 busy_timeout=0 会让瞬时争用直接抛 SQLITE_BUSY。必须先于下面那条
    // WAL pragma——后者是改写头部的独占写，daemon 正在启动（跑 SCHEMA/迁移）
    // 时另起的 CLI 撞上它就是无重试的 SQLITE_IOERR（Windows 上报 disk I/O error）。
    db.exec('PRAGMA busy_timeout = 5000');
    if (!readOnly) {
      db.exec('PRAGMA journal_mode = WAL');
      // 有界 WAL：checkpoint 后截回 64MB，批量事务的 -wal 高水位不长期占盘
      db.exec('PRAGMA journal_size_limit = 67108864');
    }
    db.exec('PRAGMA foreign_keys = ON');
    if (readOnly) db.exec('PRAGMA query_only = ON');
    // 注意：这里不做全库 quick_check——见 backupIfMigrating 里的说明（1GB 级
    // 的库每次启动逐页扫要几十秒）。schema 坏掉由 SQLite 解析时自己抛。
    if (migrate && !readOnly) migrateDatabase(db, dbPath);
    return db;
  } catch (err) {
    // 抛错时连接还开着：Windows 上文件被占会让隔离改名失败，必须先关
    try {
      db.close();
    } catch {
      /* 已关或底层坏透：上层按原错误处理 */
    }
    throw err;
  }
}
