import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { ArchitectureAnalysisCache } from '../architecture/persistence/analysis-cache.js';
import {
  ARCHITECTURE_AUTO_VACUUM_READY_KEY,
  ARCHITECTURE_FREELIST_RATIO,
  architectureNeedsReclaim,
  maintainArchitectureStorage,
  needsArchitectureVacuumMigration,
  openArchitectureCacheDatabase,
  openArchitectureDatabase,
} from '../architecture/persistence/database.js';
import { ArchitectureSnapshotStore } from '../architecture/persistence/snapshot-store.js';
import { ArchitectureQueryPool } from '../architecture/queries/query-worker.js';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
});

function tempDb(): { dir: string; dbPath: string } {
  const dir = mkdtempSync(path.join(tmpdir(), 'wai-storage-'));
  dirs.push(dir);
  return { dir, dbPath: path.join(dir, 'architecture.sqlite') };
}

function insertBlobRows(db: DatabaseSync, rows: number, payloadBytes = 4096): void {
  db.exec('CREATE TABLE IF NOT EXISTS bloat_fixture (id INTEGER PRIMARY KEY, payload BLOB)');
  const stmt = db.prepare('INSERT INTO bloat_fixture (payload) VALUES (?)');
  const blob = Buffer.alloc(payloadBytes, 9);
  db.exec('BEGIN');
  for (let i = 0; i < rows; i += 1) stmt.run(blob);
  db.exec('COMMIT');
}

function stats(dbPath: string): { pages: number; freelist: number; autoVacuum: number } {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    return {
      pages: Number((db.prepare('PRAGMA page_count').get() as { page_count?: number })?.page_count ?? 0),
      freelist: Number((db.prepare('PRAGMA freelist_count').get() as { freelist_count?: number })?.freelist_count ?? 0),
      autoVacuum: Number((db.prepare('PRAGMA auto_vacuum').get() as { auto_vacuum?: number })?.auto_vacuum ?? 0),
    };
  } finally {
    db.close();
  }
}

describe('architecture storage reclaim', () => {
  it('新库启用 incremental auto_vacuum，并标记迁移完成', () => {
    const { dbPath } = tempDb();
    const opened = openArchitectureDatabase(dbPath);
    try {
      expect(stats(dbPath).autoVacuum).toBe(2);
      expect(needsArchitectureVacuumMigration(opened.db)).toBe(false);
      const table = opened.db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'analysis_cache'")
        .get();
      expect(table).toBeUndefined();
    } finally {
      opened.close();
    }
  });

  it('存量 auto_vacuum=0 且有空洞的库迁移后回收空闲页且数据完好', () => {
    const { dbPath } = tempDb();
    const first = openArchitectureDatabase(dbPath);
    first.close();
    const raw = new DatabaseSync(dbPath);
    raw.exec('PRAGMA auto_vacuum = 0');
    raw.exec('VACUUM');
    insertBlobRows(raw, 1600);
    raw.exec('DELETE FROM bloat_fixture');
    raw.prepare('DELETE FROM architecture_meta WHERE key = ?').run(ARCHITECTURE_AUTO_VACUUM_READY_KEY);
    raw.close();
    const before = stats(dbPath);
    expect(before.autoVacuum).toBe(0);
    expect(before.freelist).toBeGreaterThan(0);

    const result = maintainArchitectureStorage(dbPath);
    expect(result.vacuumed).toBe(true);
    expect(result.afterFreelist).toBe(0);
    expect(result.afterPages).toBeLessThan(before.pages);
    const after = stats(dbPath);
    expect(after.autoVacuum).toBe(2);
    const verify = openArchitectureDatabase(dbPath);
    try {
      expect(needsArchitectureVacuumMigration(verify.db)).toBe(false);
      const table = verify.db.prepare("SELECT name FROM sqlite_master WHERE name = 'bloat_fixture'").get();
      expect(table).toBeTruthy();
      expect((verify.db.prepare('SELECT COUNT(*) AS n FROM bloat_fixture').get() as { n: number }).n).toBe(0);
    } finally {
      verify.close();
    }
  });

  it('meta 标记存在但 auto_vacuum 模式漂移时维护仍会迁移', () => {
    const { dbPath } = tempDb();
    const first = openArchitectureDatabase(dbPath);
    first.close();
    const raw = new DatabaseSync(dbPath);
    raw.exec('PRAGMA auto_vacuum = 0');
    raw.exec('VACUUM');
    raw.close();
    expect(stats(dbPath).autoVacuum).toBe(0);
    const result = maintainArchitectureStorage(dbPath);
    expect(result.vacuumed).toBe(true);
    expect(stats(dbPath).autoVacuum).toBe(2);
  });

  it('incremental auto_vacuum 下按阈值批量回收空闲页', () => {
    const { dbPath } = tempDb();
    const opened = openArchitectureDatabase(dbPath);
    try {
      insertBlobRows(opened.db, 2400);
      opened.db.exec('DELETE FROM bloat_fixture');
      expect(architectureNeedsReclaim(opened.db)).toBe(true);
      const result = maintainArchitectureStorage(dbPath);
      expect(result.vacuumed).toBe(false);
      expect(result.reclaimedPages).toBeGreaterThan(0);
      expect(result.afterPages).toBeLessThan(result.beforePages);
      expect(result.afterFreelist / Math.max(1, result.afterPages)).toBeLessThan(ARCHITECTURE_FREELIST_RATIO);
    } finally {
      opened.close();
    }
  });

  it('失败快照立即清理 staging 数据行，恢复启动时也清理', () => {
    const { dbPath } = tempDb();
    const opened = openArchitectureDatabase(dbPath);
    try {
      const store = new ArchitectureSnapshotStore(opened.db);
      store.ensureBaselineWorkspace(1, '/repo');
      const insert = opened.db.prepare(
        `INSERT INTO symbols
           (snapshot_id, stable_symbol_key, provider_symbol_id, file_path, name, qualified_name, kind, signature,
            start_line, start_column, end_line, end_column, analysis_level, resolution_status, identity_quality)
         VALUES (?, ?, NULL, 'a.ts', 'a', 'a', 'function', NULL, 1, 0, 1, 1, 'syntax', 'resolved', 'syntax-location-v1')`,
      );
      const first = store.createBuilding({ workspaceId: 'baseline', projectId: 1, manifestHash: 'a'.repeat(64), providerSetHash: 'p', configHash: 'c', git: { headCommit: null, treeOid: null, dirtyTree: false, stamp: null }, indexVersion: 1 });
      insert.run(first.snapshotId, 'k1');
      store.fail(first.snapshotId, 'boom');
      expect(store.getSnapshot(first.snapshotId)?.status).toBe('failed');
      expect((opened.db.prepare('SELECT COUNT(*) AS n FROM symbols WHERE snapshot_id = ?').get(first.snapshotId) as { n: number }).n).toBe(0);
      expect((opened.db.prepare('SELECT COUNT(*) AS n FROM symbols_fts').get() as { n: number }).n).toBe(0);

      const second = store.createBuilding({ workspaceId: 'baseline', projectId: 1, manifestHash: 'a'.repeat(64), providerSetHash: 'p', configHash: 'c', git: { headCommit: null, treeOid: null, dirtyTree: false, stamp: null }, indexVersion: 1 });
      insert.run(second.snapshotId, 'k2');
      store.recoverOnBoot();
      expect(store.getSnapshot(second.snapshotId)?.status).toBe('failed');
      expect((opened.db.prepare('SELECT COUNT(*) AS n FROM symbols WHERE snapshot_id = ?').get(second.snapshotId) as { n: number }).n).toBe(0);
      expect((opened.db.prepare('SELECT COUNT(*) AS n FROM symbols_fts').get() as { n: number }).n).toBe(0);
    } finally {
      opened.close();
    }
  });

  it('查询 worker 执行 storage-maintenance 作业', async () => {
    const { dbPath } = tempDb();
    const first = openArchitectureDatabase(dbPath);
    first.close();
    const raw = new DatabaseSync(dbPath);
    raw.exec('PRAGMA auto_vacuum = 0');
    raw.exec('VACUUM');
    insertBlobRows(raw, 1200);
    raw.exec('DELETE FROM bloat_fixture');
    raw.close();
    const pool = new ArchitectureQueryPool();
    try {
      const result = await pool.run<{ vacuumed: boolean; afterFreelist: number }>({
        kind: 'storage-maintenance',
        dbPath,
        projectId: 0,
        projectRoot: '',
      });
      expect(result.vacuumed).toBe(true);
      expect(result.afterFreelist).toBe(0);
      expect(stats(dbPath).autoVacuum).toBe(2);
    } finally {
      pool.close();
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
  });

  it('缓存库独立并按 capacity 修剪，clearPinned 解除崩溃残留', () => {
    const { dir } = tempDb();
    const opened = openArchitectureCacheDatabase(path.join(dir, 'analysis-cache.sqlite'));
    try {
      const cache = new ArchitectureAnalysisCache(opened.db);
      const key = 'a'.repeat(64);
      cache.set(key, { contentHash: 'b'.repeat(64), providerId: 'p', providerVersion: '1', configHash: 'c', language: 'typescript' }, JSON.stringify({ payload: 'x'.repeat(200) }));
      cache.pin(key);
      expect(cache.prune(10)).toBe(0);
      cache.clearPinned();
      expect(cache.prune(10)).toBe(1);
      expect(cache.totalBytes()).toBe(0);
      expect(statSync(path.join(dir, 'analysis-cache.sqlite')).size).toBeGreaterThan(0);
    } finally {
      opened.close();
    }
  });
});
