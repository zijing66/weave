import { existsSync, mkdirSync, readdirSync, renameSync, statSync, unlinkSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { isCorruptionError } from '../../../db/recovery.js';
import { ARCHITECTURE_SCHEMA_VERSION, applyArchitectureSchema } from './schema.js';
import { ARCHITECTURE_CACHE_DB_FILENAME } from '../paths.js';

export interface ArchitectureDatabase {
  db: DatabaseSync;
  dbPath: string;
  close(): void;
}

const JOURNAL_SIZE_LIMIT = 67108864;
export const ARCHITECTURE_WAL_TRIM_BYTES = 128 * 1024 * 1024;
export const ARCHITECTURE_AUTO_VACUUM_READY_KEY = 'storage.auto_vacuum';
const AUTO_VACUUM_READY_VALUE = 'incremental';
export const ARCHITECTURE_FREELIST_RATIO = 0.05;
export const ARCHITECTURE_MIN_FREE_PAGES = 1024;
const INCREMENTAL_VACUUM_BATCH = 512;
const INCREMENTAL_VACUUM_MAX_BATCHES = 64;

export const ARCHITECTURE_CACHE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS analysis_cache (
  cache_key        TEXT PRIMARY KEY CHECK (length(cache_key) = 64),
  content_hash     TEXT NOT NULL CHECK (length(content_hash) = 64),
  provider_id      TEXT NOT NULL,
  provider_version TEXT NOT NULL,
  config_hash      TEXT NOT NULL,
  language         TEXT NOT NULL,
  payload_json     TEXT NOT NULL,
  payload_bytes    INTEGER NOT NULL CHECK (payload_bytes >= 0),
  created_at       TEXT NOT NULL,
  last_used_at     TEXT NOT NULL,
  cache_kind       TEXT NOT NULL DEFAULT 'syntax',
  payload_version  INTEGER NOT NULL DEFAULT 1,
  pinned           INTEGER NOT NULL DEFAULT 0 CHECK (pinned IN (0, 1))
);
CREATE INDEX IF NOT EXISTS idx_analysis_cache_lru ON analysis_cache(last_used_at);
CREATE INDEX IF NOT EXISTS idx_analysis_cache_pin ON analysis_cache(pinned, last_used_at);
CREATE TABLE IF NOT EXISTS architecture_meta (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
INSERT OR IGNORE INTO architecture_meta (key, value) VALUES ('analysis_cache_bytes', '0');
CREATE TRIGGER IF NOT EXISTS trg_analysis_cache_bytes_insert AFTER INSERT ON analysis_cache BEGIN
  UPDATE architecture_meta
     SET value = CAST(value AS INTEGER) + NEW.payload_bytes
   WHERE key = 'analysis_cache_bytes';
END;
CREATE TRIGGER IF NOT EXISTS trg_analysis_cache_bytes_delete AFTER DELETE ON analysis_cache BEGIN
  UPDATE architecture_meta
     SET value = CAST(value AS INTEGER) - OLD.payload_bytes
   WHERE key = 'analysis_cache_bytes';
END;
CREATE TRIGGER IF NOT EXISTS trg_analysis_cache_bytes_update AFTER UPDATE OF payload_bytes ON analysis_cache BEGIN
  UPDATE architecture_meta
     SET value = CAST(value AS INTEGER) + NEW.payload_bytes - OLD.payload_bytes
   WHERE key = 'analysis_cache_bytes';
END;
`;

export interface ArchitectureMaintenanceResult {
  vacuumed: boolean;
  reclaimedPages: number;
  beforePages: number;
  beforeFreelist: number;
  afterPages: number;
  afterFreelist: number;
}

function isAutoVacuumReady(db: DatabaseSync): boolean {
  try {
    const row = db
      .prepare('SELECT value FROM architecture_meta WHERE key = ?')
      .get(ARCHITECTURE_AUTO_VACUUM_READY_KEY) as { value?: string } | undefined;
    return row?.value === AUTO_VACUUM_READY_VALUE;
  } catch {
    return false;
  }
}

function markAutoVacuumReady(db: DatabaseSync): void {
  db.prepare(
    `INSERT INTO architecture_meta (key, value) VALUES (?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
  ).run(ARCHITECTURE_AUTO_VACUUM_READY_KEY, AUTO_VACUUM_READY_VALUE);
}

function pageStats(db: DatabaseSync): { pages: number; freelist: number } {
  const pages = Number((db.prepare('PRAGMA page_count').get() as { page_count?: number })?.page_count ?? 0);
  const freelist = Number((db.prepare('PRAGMA freelist_count').get() as { freelist_count?: number })?.freelist_count ?? 0);
  return { pages, freelist };
}

export function needsArchitectureVacuumMigration(db: DatabaseSync): boolean {
  return !isAutoVacuumReady(db);
}

export function architectureNeedsReclaim(db: DatabaseSync): boolean {
  try {
    const { pages, freelist } = pageStats(db);
    return pages > 0 && freelist >= ARCHITECTURE_MIN_FREE_PAGES && freelist / pages >= ARCHITECTURE_FREELIST_RATIO;
  } catch {
    return false;
  }
}

export function architectureNeedsVacuumMode(db: DatabaseSync): boolean {
  try {
    db.prepare('PRAGMA page_count').get();
    const mode = Number((db.prepare('PRAGMA auto_vacuum').get() as { auto_vacuum?: number })?.auto_vacuum ?? 0);
    return mode !== 2;
  } catch {
    return false;
  }
}

function cleanupFailedSnapshotRows(db: DatabaseSync): void {
  const rows = db
    .prepare(
      `SELECT snapshot_id FROM index_snapshots
       WHERE status = 'failed'
         AND COALESCE(storage_snapshot_id, snapshot_id) NOT IN (
           SELECT COALESCE(storage_snapshot_id, snapshot_id) FROM index_snapshots
           WHERE status IN ('ready', 'partial')
         )`,
    )
    .all() as Array<{ snapshot_id: string }>;
  if (rows.length === 0) return;
  const tables = [
    'snapshot_files',
    'symbols',
    'symbol_sources',
    'edges',
    'evidence',
    'unresolved_refs',
    'definition_deltas',
    'workspace_changes',
    'graph_projections',
  ];
  db.exec('BEGIN IMMEDIATE');
  try {
    for (const { snapshot_id: snapshotId } of rows) {
      for (const table of tables) {
        db.prepare(`DELETE FROM ${table} WHERE snapshot_id = ?`).run(snapshotId);
      }
    }
    db.exec('COMMIT');
  } catch (err) {
    try {
      db.exec('ROLLBACK');
    } catch {
      /* ignore */
    }
    throw err;
  }
}

function checkpointTruncate(db: DatabaseSync): void {
  try {
    const result = db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get() as { busy?: number } | undefined;
    if (Number(result?.busy ?? 0) === 0) return;
  } catch {
    /* fall through to passive */
  }
  try {
    db.exec('PRAGMA wal_checkpoint(PASSIVE)');
  } catch {
    /* best-effort */
  }
}

function maintainCacheDatabase(dbPath: string): boolean {
  const cachePath = path.join(path.dirname(dbPath), ARCHITECTURE_CACHE_DB_FILENAME);
  if (!existsSync(cachePath)) return true;
  const cache = new DatabaseSync(cachePath);
  try {
    cache.exec('PRAGMA busy_timeout = 10000');
    cache.exec(`PRAGMA journal_size_limit = ${JOURNAL_SIZE_LIMIT}`);
    cache.prepare('PRAGMA page_count').get();
    const mode = Number((cache.prepare('PRAGMA auto_vacuum').get() as { auto_vacuum?: number })?.auto_vacuum ?? 0);
    let changed = false;
    if (mode !== 2) {
      cache.exec('PRAGMA auto_vacuum = INCREMENTAL');
      cache.exec('VACUUM');
      changed = true;
    } else {
      let current = pageStats(cache);
      if (freelistRatioExceeded(current)) {
        for (let i = 0; i < INCREMENTAL_VACUUM_MAX_BATCHES; i += 1) {
          if (!freelistOverRatio(current)) break;
          cache.exec(`PRAGMA incremental_vacuum(${INCREMENTAL_VACUUM_BATCH})`);
          const next = pageStats(cache);
          if (next.freelist >= current.freelist) break;
          current = next;
          changed = true;
        }
      }
    }
    if (changed) checkpointTruncate(cache);
    return true;
  } catch {
    return false;
  } finally {
    try {
      cache.close();
    } catch {
      /* already closed */
    }
  }
}

export function maintainArchitectureStorage(dbPath: string): ArchitectureMaintenanceResult {
  const db = new DatabaseSync(dbPath);
  try {
    db.exec('PRAGMA busy_timeout = 10000');
    db.exec('PRAGMA foreign_keys = ON');
    db.exec(`PRAGMA journal_size_limit = ${JOURNAL_SIZE_LIMIT}`);
    const before = pageStats(db);
    let vacuumed = false;
    if (!isAutoVacuumReady(db) || architectureNeedsVacuumMode(db)) {
      db.exec('PRAGMA auto_vacuum = INCREMENTAL');
      db.exec('VACUUM');
      markAutoVacuumReady(db);
      vacuumed = true;
    }
    try {
      cleanupFailedSnapshotRows(db);
    } catch {
      /* best-effort */
    }
    let reclaimedPages = 0;
    let current = pageStats(db);
    if (freelistRatioExceeded(current)) {
      db.exec('PRAGMA auto_vacuum = INCREMENTAL');
      for (let i = 0; i < INCREMENTAL_VACUUM_MAX_BATCHES; i += 1) {
        if (!freelistOverRatio(current)) break;
        db.exec(`PRAGMA incremental_vacuum(${INCREMENTAL_VACUUM_BATCH})`);
        const next = pageStats(db);
        if (next.freelist >= current.freelist) break;
        reclaimedPages += current.freelist - next.freelist;
        current = next;
      }
    }
    if (vacuumed || reclaimedPages > 0) checkpointTruncate(db);
    const after = pageStats(db);
    db.close();
    if (!maintainCacheDatabase(dbPath)) {
      throw new Error('architecture cache maintenance failed');
    }
    return {
      vacuumed,
      reclaimedPages,
      beforePages: before.pages,
      beforeFreelist: before.freelist,
      afterPages: after.pages,
      afterFreelist: after.freelist,
    };
  } catch (err) {
    try {
      db.close();
    } catch {
      /* already closed */
    }
    throw err;
  }
}

function freelistOverRatio(stats: { pages: number; freelist: number }): boolean {
  return stats.pages > 0 && stats.freelist / stats.pages >= ARCHITECTURE_FREELIST_RATIO;
}

function freelistRatioExceeded(stats: { pages: number; freelist: number }): boolean {
  return stats.freelist >= ARCHITECTURE_MIN_FREE_PAGES && freelistOverRatio(stats);
}

export function architectureWalBytes(dbPath: string): number {
  try {
    return statSync(`${dbPath}-wal`).size;
  } catch {
    return 0;
  }
}

export function architectureNeedsSchemaMigration(dbPath: string): boolean {
  if (!existsSync(dbPath)) return false;
  let db: DatabaseSync | null = null;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    db.exec('PRAGMA busy_timeout = 5000');
    const row = db.prepare('PRAGMA user_version').get() as { user_version?: number } | undefined;
    const version = Number(row?.user_version ?? 0);
    return version < ARCHITECTURE_SCHEMA_VERSION;
  } catch {
    return false;
  } finally {
    try {
      db?.close();
    } catch {
      /* already closed */
    }
  }
}

export function trimArchitectureWal(dbPath: string): void {
  const db = new DatabaseSync(dbPath);
  try {
    db.exec('PRAGMA busy_timeout = 15000');
    db.exec(`PRAGMA journal_size_limit = ${JOURNAL_SIZE_LIMIT}`);
    const result = db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get() as { busy?: number } | undefined;
    if (Number(result?.busy ?? 0) !== 0) {
      try {
        db.exec('PRAGMA wal_checkpoint(PASSIVE)');
      } catch {
        /* best-effort */
      }
    }
  } finally {
    db.close();
  }
}

function cleanupCorruptFiles(dir: string, keep: string): void {
  try {
    const files = readdirSync(dir)
      .filter((name) => name.startsWith('architecture.sqlite.corrupt-'))
      .sort();
    for (const name of files) {
      const full = path.join(dir, name);
      if (full === keep || full === `${keep}-wal` || full === `${keep}-shm`) continue;
      try {
        unlinkSync(full);
      } catch {
        /* best-effort */
      }
    }
  } catch {
    /* best-effort */
  }
}

function openRaw(dbPath: string): DatabaseSync {
  const db = new DatabaseSync(dbPath);
  try {
    db.exec('PRAGMA busy_timeout = 15000');
    const fresh =
      Number((db.prepare('PRAGMA user_version').get() as { user_version?: number })?.user_version ?? 0) === 0;
    db.exec('PRAGMA auto_vacuum = INCREMENTAL');
    db.exec('PRAGMA journal_mode = WAL');
    db.exec('PRAGMA foreign_keys = ON');
    db.exec('PRAGMA synchronous = NORMAL');
    db.exec(`PRAGMA journal_size_limit = ${JOURNAL_SIZE_LIMIT}`);
    db.exec('PRAGMA cache_size = -64000');
    db.exec('PRAGMA temp_store = MEMORY');
    try {
      db.exec('PRAGMA mmap_size = 268435456');
    } catch {
      /* optional on restricted filesystems */
    }
    applyArchitectureSchema(db);
    if (fresh) markAutoVacuumReady(db);
    return db;
  } catch (err) {
    try {
      db.close();
    } catch {
      /* already closed */
    }
    throw err;
  }
}

function quarantine(dbPath: string, keepLatest = 1): void {
  const dir = path.dirname(dbPath);
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const quarantine = `${dbPath}.corrupt-${stamp}`;
  for (const suffix of ['', '-wal', '-shm']) {
    try {
      if (existsSync(dbPath + suffix)) renameSync(dbPath + suffix, quarantine + suffix);
    } catch {
      /* leave for next attempt */
    }
  }
  void keepLatest;
  cleanupCorruptFiles(dir, quarantine);
}

export function openArchitectureDatabase(dbPath: string): ArchitectureDatabase {
  if (dbPath !== ':memory:') mkdirSync(path.dirname(dbPath), { recursive: true });
  let db: DatabaseSync;
  try {
    db = openRaw(dbPath);
  } catch (err) {
    if (!isCorruptionError(err)) throw err;
    quarantine(dbPath);
    db = openRaw(dbPath);
  }
  let closed = false;
  return {
    db,
    dbPath,
    close(): void {
      if (closed) return;
      closed = true;
      try {
        db.close();
      } catch {
        /* already closed */
      }
    },
  };
}

export function openArchitectureCacheDatabase(cachePath: string): ArchitectureDatabase {
  if (cachePath !== ':memory:') mkdirSync(path.dirname(cachePath), { recursive: true });
  const open = (): DatabaseSync => {
    const db = new DatabaseSync(cachePath);
    try {
      db.exec('PRAGMA busy_timeout = 15000');
      db.exec('PRAGMA auto_vacuum = INCREMENTAL');
      db.exec('PRAGMA journal_mode = WAL');
      db.exec('PRAGMA synchronous = NORMAL');
      db.exec(`PRAGMA journal_size_limit = ${JOURNAL_SIZE_LIMIT}`);
      db.exec('PRAGMA cache_size = -16000');
      db.exec(ARCHITECTURE_CACHE_SCHEMA_SQL);
      return db;
    } catch (err) {
      try {
        db.close();
      } catch {
        /* already closed */
      }
      throw err;
    }
  };
  let db: DatabaseSync;
  try {
    db = open();
  } catch (err) {
    if (!isCorruptionError(err) || cachePath === ':memory:') throw err;
    for (const suffix of ['', '-wal', '-shm']) {
      try {
        unlinkSync(cachePath + suffix);
      } catch {
        /* best-effort */
      }
    }
    db = open();
  }
  let closed = false;
  return {
    db,
    dbPath: cachePath,
    close(): void {
      if (closed) return;
      closed = true;
      try {
        db.close();
      } catch {
        /* already closed */
      }
    },
  };
}

export function openArchitectureReadDatabase(dbPath: string): ArchitectureDatabase {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    db.exec('PRAGMA busy_timeout = 15000');
    db.exec('PRAGMA query_only = ON');
    db.exec('PRAGMA cache_size = -16000');
    db.exec('PRAGMA temp_store = MEMORY');
    try {
      db.exec('PRAGMA mmap_size = 268435456');
    } catch {
      /* optional on restricted filesystems */
    }
  } catch (err) {
    try {
      db.close();
    } catch {
      /* already closed */
    }
    throw err;
  }
  let closed = false;
  return {
    db,
    dbPath,
    close(): void {
      if (closed) return;
      closed = true;
      try {
        db.close();
      } catch {
        /* already closed */
      }
    },
  };
}
