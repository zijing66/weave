import { existsSync, mkdirSync, readdirSync, renameSync, statSync, unlinkSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { isCorruptionError } from '../../../db/recovery.js';
import { applyArchitectureSchema } from './schema.js';

export interface ArchitectureDatabase {
  db: DatabaseSync;
  dbPath: string;
  close(): void;
}

const JOURNAL_SIZE_LIMIT = 67108864;
export const ARCHITECTURE_WAL_TRIM_BYTES = 128 * 1024 * 1024;

export function architectureWalBytes(dbPath: string): number {
  try {
    return statSync(`${dbPath}-wal`).size;
  } catch {
    return 0;
  }
}

export function trimArchitectureWal(dbPath: string): void {
  const db = new DatabaseSync(dbPath);
  try {
    db.exec('PRAGMA busy_timeout = 5000');
    db.exec(`PRAGMA journal_size_limit = ${JOURNAL_SIZE_LIMIT}`);
    db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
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
    db.exec('PRAGMA busy_timeout = 5000');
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

export function openArchitectureReadDatabase(dbPath: string): ArchitectureDatabase {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    db.exec('PRAGMA busy_timeout = 5000');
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
