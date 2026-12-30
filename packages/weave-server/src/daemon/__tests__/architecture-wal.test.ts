import { describe, it, expect, afterEach } from 'vitest';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  architectureNeedsSchemaMigration,
  openArchitectureDatabase,
  trimArchitectureWal,
} from '../architecture/persistence/database.js';
import { ARCHITECTURE_SCHEMA_VERSION } from '../architecture/persistence/schema.js';
import { ArchitectureQueryPool } from '../architecture/queries/query-worker.js';

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
});

const JOURNAL_LIMIT = 64 * 1024 * 1024;

function bigWalFixture(): { dbPath: string; close: () => void } {
  const dir = mkdtempSync(path.join(tmpdir(), 'wai-wal-'));
  dirs.push(dir);
  const dbPath = path.join(dir, 'architecture.sqlite');
  const opened = openArchitectureDatabase(dbPath);
  opened.db.exec('PRAGMA wal_autocheckpoint = 0');
  opened.db.exec('CREATE TABLE wal_fixture (id INTEGER PRIMARY KEY, payload BLOB)');
  const stmt = opened.db.prepare('INSERT INTO wal_fixture (payload) VALUES (?)');
  const blob = Buffer.alloc(1024 * 1024, 7);
  for (let i = 0; i < 70; i += 1) stmt.run(blob);
  expect(statSync(`${dbPath}-wal`).size).toBeGreaterThan(JOURNAL_LIMIT);
  return { dbPath, close: () => opened.close() };
}

describe('architecture WAL trim', () => {
  it('trimArchitectureWal 把巨型 WAL 截回上限，数据完好', () => {
    const { dbPath, close } = bigWalFixture();
    try {
      trimArchitectureWal(dbPath);
      expect(statSync(`${dbPath}-wal`).size).toBeLessThanOrEqual(JOURNAL_LIMIT);
      const verify = openArchitectureDatabase(dbPath);
      try {
        const row = verify.db.prepare('SELECT COUNT(*) AS n FROM wal_fixture').get() as { n: number };
        expect(Number(row.n)).toBe(70);
      } finally {
        verify.close();
      }
    } finally {
      close();
    }
  });

  it('查询 worker 执行 wal-trim 作业', async () => {
    const { dbPath, close } = bigWalFixture();
    const pool = new ArchitectureQueryPool();
    try {
      const result = await pool.run<{ trimmed: boolean }>({
        kind: 'wal-trim',
        dbPath,
        projectId: 0,
        projectRoot: '',
      });
      expect(result).toEqual({ trimmed: true });
      expect(statSync(`${dbPath}-wal`).size).toBeLessThanOrEqual(JOURNAL_LIMIT);
    } finally {
      pool.close();
      close();
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
  });

  it('查询 worker 执行 schema-migrate 升级旧版本库', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'wai-schema-migrate-'));
    dirs.push(dir);
    const dbPath = path.join(dir, 'architecture.sqlite');
    const opened = openArchitectureDatabase(dbPath);
    opened.db.exec('CREATE TABLE edge_evidence (edge_id TEXT)');
    opened.db.exec('CREATE TABLE analysis_cache (cache_key TEXT)');
    opened.db.exec('PRAGMA user_version = 12');
    opened.close();
    expect(architectureNeedsSchemaMigration(dbPath)).toBe(true);
    const pool = new ArchitectureQueryPool();
    try {
      const result = await pool.run<{ migrated: boolean }>({
        kind: 'schema-migrate',
        dbPath,
        projectId: 0,
        projectRoot: '',
      });
      expect(result).toEqual({ migrated: true });
      expect(architectureNeedsSchemaMigration(dbPath)).toBe(false);
      const verify = openArchitectureDatabase(dbPath);
      try {
        expect((verify.db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version).toBe(
          ARCHITECTURE_SCHEMA_VERSION,
        );
        expect(
          verify.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'edge_evidence'").get(),
        ).toBeUndefined();
        expect(
          verify.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'analysis_cache'").get(),
        ).toBeUndefined();
      } finally {
        verify.close();
      }
    } finally {
      pool.close();
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
  });
});
