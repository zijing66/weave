import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export interface TranscriptStoreOptions {
  dbPath: string;
  /** WAL 同步档：`normal`（默认，进程崩溃安全）或 `off`（可重建缓存用，省 fsync）。 */
  synchronous?: 'normal' | 'off';
  /** false = 跳过建表与迁移（主线程已初始化；worker 只连既有库）。 */
  initialize?: boolean;
}

export interface SourceState {
  scopeId: string;
  sourceKey: string;
  harness: string;
  generation: number;
  fileIdentity: string | null;
  ingestedOffset: number;
  ingestedSeq: number;
  projectorState: unknown;
  checkpointHash: string | null;
  sourceMtimeMs: number | null;
  updatedAt: string;
}

export interface EventDraft {
  seq: number;
  offset: number;
  kind: string;
  at?: string | null;
  payload?: unknown;
}

export interface FactDraft {
  kind: string;
  key: string;
  bornSeq: number;
  seq?: number;
  at?: string | null;
  payload?: unknown;
}

export interface RetireOp {
  kind?: string;
  key?: string;
  bornFrom?: number;
  bornTo?: number;
  atFrom?: string;
  atTo?: string;
  retiredSeq: number;
}

export interface SourceExpectation {
  present: boolean;
  sourceKey?: string;
  harness?: string;
  generation?: number;
  ingestedOffset?: number;
}

export interface IngestBatch {
  scopeId: string;
  sourceKey: string;
  harness: string;
  generation?: number;
  fileIdentity?: string | null;
  fromOffset: number;
  toOffset: number;
  nextSeq: number;
  events?: EventDraft[];
  facts?: FactDraft[];
  retire?: RetireOp[];
  projectorState?: unknown;
  checkpointHash?: string | null;
  sourceMtimeMs?: number | null;
  reset?: boolean;
  expected?: SourceExpectation;
}

export class IngestConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'IngestConflictError';
  }
}

export class SnapshotMismatchError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SnapshotMismatchError';
  }
}

export interface IngestResult {
  events: number;
  facts: number;
  retired: number;
}

export interface FactQuery {
  scopeId: string;
  kinds?: string[];
  snapshot?: number;
  generation?: number;
  includeRetired?: boolean;
  key?: string;
  atFrom?: string;
  atTo?: string;
  orderBy?: 'seq' | 'at';
  orderDir?: 'asc' | 'desc';
  beforeSeq?: number;
  limit?: number;
}

export interface FactRow {
  scopeId: string;
  kind: string;
  key: string;
  seq: number;
  bornSeq: number;
  retiredSeq: number | null;
  at: string | null;
  payload: unknown;
}

export interface SnapshotToken {
  scopeId: string;
  generation: number;
  seq: number;
}

const SCHEMA_VERSION = 4;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS transcript_sources (
  scope_id TEXT NOT NULL,
  source_key TEXT NOT NULL,
  harness TEXT NOT NULL,
  generation INTEGER NOT NULL DEFAULT 1,
  file_identity TEXT,
  ingested_offset INTEGER NOT NULL DEFAULT 0,
  ingested_seq INTEGER NOT NULL DEFAULT 0,
  projector_state_json TEXT,
  checkpoint_hash TEXT,
  source_mtime_ms REAL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (scope_id, source_key)
);

CREATE TABLE IF NOT EXISTS transcript_events (
  scope_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  offset INTEGER NOT NULL,
  kind TEXT NOT NULL,
  at TEXT,
  payload_json TEXT,
  PRIMARY KEY (scope_id, seq)
);

CREATE TABLE IF NOT EXISTS projection_facts (
  scope_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  key TEXT NOT NULL,
  seq INTEGER NOT NULL,
  born_seq INTEGER NOT NULL,
  retired_seq INTEGER,
  at TEXT,
  payload_json TEXT,
  PRIMARY KEY (scope_id, kind, key, seq)
);

CREATE INDEX IF NOT EXISTS idx_facts_snapshot
  ON projection_facts (scope_id, kind, retired_seq, born_seq);
CREATE INDEX IF NOT EXISTS idx_facts_born
  ON projection_facts (scope_id, kind, born_seq);
CREATE INDEX IF NOT EXISTS idx_facts_key
  ON projection_facts (scope_id, kind, key);
CREATE INDEX IF NOT EXISTS idx_facts_at
  ON projection_facts (scope_id, kind, at);
CREATE INDEX IF NOT EXISTS idx_facts_at_global
  ON projection_facts (at);
CREATE INDEX IF NOT EXISTS idx_facts_seq
  ON projection_facts (scope_id, seq);
`;

function jsonOf(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  return JSON.stringify(value);
}

function parseJson(raw: unknown): unknown {
  if (typeof raw !== 'string') return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

export class TranscriptStore {
  private readonly db: DatabaseSync;

  constructor(options: TranscriptStoreOptions) {
    if (options.dbPath !== ':memory:') {
      mkdirSync(path.dirname(options.dbPath), { recursive: true });
    }
    this.db = new DatabaseSync(options.dbPath);
    try {
      this.db.exec('PRAGMA busy_timeout = 5000');
      if (options.dbPath !== ':memory:') {
        if (options.initialize !== false) this.db.exec('PRAGMA journal_mode = WAL');
        this.db.exec(`PRAGMA synchronous = ${options.synchronous === 'off' ? 'OFF' : 'NORMAL'}`);
        this.db.exec('PRAGMA journal_size_limit = 67108864');
      }
      this.db.exec('PRAGMA foreign_keys = ON');
      if (options.initialize !== false) {
        this.db.exec(SCHEMA);
        const row = this.db.prepare('PRAGMA user_version').get() as
          | { user_version?: number }
          | undefined;
        const current = row?.user_version ?? 0;
        if (current === 1) {
          this.db.exec('ALTER TABLE transcript_sources ADD COLUMN projector_state_json TEXT');
          this.db.exec('ALTER TABLE transcript_sources ADD COLUMN checkpoint_hash TEXT');
          this.db.exec('ALTER TABLE transcript_sources ADD COLUMN source_mtime_ms REAL');
          this.db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
        } else if (current === 2) {
          this.db.exec('ALTER TABLE transcript_sources ADD COLUMN checkpoint_hash TEXT');
          this.db.exec('ALTER TABLE transcript_sources ADD COLUMN source_mtime_ms REAL');
          this.db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
        } else if (current === 3) {
          this.db.exec('ALTER TABLE transcript_sources ADD COLUMN source_mtime_ms REAL');
          this.db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
        } else if (current === 0) {
          this.db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
        } else if (current !== SCHEMA_VERSION) {
          throw new Error(`unsupported transcript store schema version ${current}`);
        }
      } else {
        const row = this.db.prepare('PRAGMA user_version').get() as
          | { user_version?: number }
          | undefined;
        const current = row?.user_version ?? 0;
        if (current !== SCHEMA_VERSION) {
          throw new Error(`transcript store schema not initialized (version ${current})`);
        }
      }
    } catch (err) {
      try {
        this.db.close();
      } catch {
        /* already closed */
      }
      throw err;
    }
  }

  getSource(scopeId: string, sourceKey: string): SourceState | null {
    const row = this.db
      .prepare(
        `SELECT scope_id, source_key, harness, generation, file_identity,
                ingested_offset, ingested_seq, projector_state_json, checkpoint_hash,
                source_mtime_ms, updated_at
         FROM transcript_sources WHERE scope_id = ? AND source_key = ?`,
      )
      .get(scopeId, sourceKey) as
      | {
          scope_id: string;
          source_key: string;
          harness: string;
          generation: number;
          file_identity: string | null;
          ingested_offset: number;
          ingested_seq: number;
          projector_state_json: string | null;
          checkpoint_hash: string | null;
          source_mtime_ms: number | null;
          updated_at: string;
        }
      | undefined;
    if (!row) return null;
    return {
      scopeId: row.scope_id,
      sourceKey: row.source_key,
      harness: row.harness,
      generation: row.generation,
      fileIdentity: row.file_identity,
      ingestedOffset: row.ingested_offset,
      ingestedSeq: row.ingested_seq,
      projectorState: parseJson(row.projector_state_json),
      checkpointHash: row.checkpoint_hash,
      sourceMtimeMs: row.source_mtime_ms,
      updatedAt: row.updated_at,
    };
  }

  updateSourceMtime(scopeId: string, sourceKey: string, sourceMtimeMs: number): void {
    this.db
      .prepare(
        `UPDATE transcript_sources SET source_mtime_ms = ?, updated_at = ?
         WHERE scope_id = ? AND source_key = ?`,
      )
      .run(sourceMtimeMs, new Date().toISOString(), scopeId, sourceKey);
  }

  getSnapshot(scopeId: string): SnapshotToken {
    const row = this.db
      .prepare(
        `SELECT COALESCE(MAX(ingested_seq), 0) AS seq,
                COALESCE(MAX(generation), 1) AS generation
         FROM transcript_sources WHERE scope_id = ?`,
      )
      .get(scopeId) as { seq: number; generation: number };
    return { scopeId, seq: row.seq, generation: row.generation };
  }

  private checkExpectedSource(
    scopeId: string,
    sourceKey: string,
    expected: SourceExpectation,
  ): { generation: number | null; ingestedOffset: number | null } {
    const rows = this.db
      .prepare(
        `SELECT source_key, harness, generation, ingested_offset
         FROM transcript_sources WHERE scope_id = ?`,
      )
      .all(scopeId) as Array<{
      source_key: string;
      harness: string;
      generation: number;
      ingested_offset: number;
    }>;
    if (!expected.present) {
      if (rows.length > 0) {
        throw new IngestConflictError(`ingest conflict: source appeared for scope ${scopeId}`);
      }
      return { generation: null, ingestedOffset: null };
    }
    if (rows.length !== 1) {
      throw new IngestConflictError(`ingest conflict: expected one source for scope ${scopeId}`);
    }
    const row = rows[0]!;
    if (
      row.source_key !== sourceKey ||
      (expected.sourceKey !== undefined && row.source_key !== expected.sourceKey) ||
      (expected.harness !== undefined && row.harness !== expected.harness) ||
      (expected.generation !== undefined && row.generation !== expected.generation) ||
      (expected.ingestedOffset !== undefined && row.ingested_offset !== expected.ingestedOffset)
    ) {
      throw new IngestConflictError(`ingest conflict: source state changed for scope ${scopeId}`);
    }
    return { generation: row.generation, ingestedOffset: row.ingested_offset };
  }

  commitIngest(batch: IngestBatch): IngestResult {
    if (batch.toOffset < batch.fromOffset) throw new Error('toOffset < fromOffset');
    if (!Number.isInteger(batch.nextSeq) || batch.nextSeq < 1) {
      throw new Error('nextSeq must be a positive integer');
    }
    const now = new Date().toISOString();
    let events = 0;
    let facts = 0;
    let retired = 0;

    this.db.exec('BEGIN IMMEDIATE');
    try {
      let currentGeneration: number | null = null;
      let currentOffset: number | null = null;
      if (batch.expected) {
        const checked = this.checkExpectedSource(batch.scopeId, batch.sourceKey, batch.expected);
        currentGeneration = checked.generation;
        currentOffset = checked.ingestedOffset;
        if (
          batch.reset !== true &&
          batch.expected.present &&
          currentOffset !== null &&
          batch.fromOffset !== currentOffset
        ) {
          throw new IngestConflictError(`ingest conflict: fromOffset does not match source state`);
        }
      } else {
        const existing = this.getSource(batch.scopeId, batch.sourceKey);
        currentGeneration = existing?.generation ?? null;
        currentOffset = existing?.ingestedOffset ?? null;
      }
      const generation =
        batch.generation ??
        (batch.reset === true
          ? (currentGeneration ?? 0) + 1
          : (currentGeneration ?? 1));
      if (batch.reset === true) {
        this.db.prepare('DELETE FROM projection_facts WHERE scope_id = ?').run(batch.scopeId);
        this.db.prepare('DELETE FROM transcript_events WHERE scope_id = ?').run(batch.scopeId);
        this.db.prepare('DELETE FROM transcript_sources WHERE scope_id = ?').run(batch.scopeId);
      }
      const insertEvent = this.db.prepare(
        `INSERT INTO transcript_events (scope_id, seq, offset, kind, at, payload_json)
         VALUES (?, ?, ?, ?, ?, ?)`,
      );
      for (const event of batch.events ?? []) {
        insertEvent.run(
          batch.scopeId,
          event.seq,
          event.offset,
          event.kind,
          event.at ?? null,
          jsonOf(event.payload),
        );
        events += 1;
      }

      const insertFact = this.db.prepare(
        `INSERT INTO projection_facts
           (scope_id, kind, key, seq, born_seq, retired_seq, at, payload_json)
         VALUES (?, ?, ?, ?, ?, NULL, ?, ?)`,
      );
      for (const fact of batch.facts ?? []) {
        insertFact.run(
          batch.scopeId,
          fact.kind,
          fact.key,
          fact.seq ?? fact.bornSeq,
          fact.bornSeq,
          fact.at ?? null,
          jsonOf(fact.payload),
        );
        facts += 1;
      }

      for (const op of batch.retire ?? []) {
        const sets: string[] = ['retired_seq = ?'];
        const params: Array<string | number> = [op.retiredSeq, batch.scopeId, op.retiredSeq];
        let where = `scope_id = ? AND retired_seq IS NULL AND born_seq < ?`;
        if (op.kind !== undefined) {
          where += ' AND kind = ?';
          params.push(op.kind);
        }
        if (op.key !== undefined) {
          where += ' AND key = ?';
          params.push(op.key);
        }
        if (op.bornFrom !== undefined) {
          where += ' AND born_seq >= ?';
          params.push(op.bornFrom);
        }
        if (op.bornTo !== undefined) {
          where += ' AND born_seq < ?';
          params.push(op.bornTo);
        }
        if (op.atFrom !== undefined) {
          where += ' AND at >= ?';
          params.push(op.atFrom);
        }
        if (op.atTo !== undefined) {
          where += ' AND at < ?';
          params.push(op.atTo);
        }
        const result = this.db
          .prepare(`UPDATE projection_facts SET ${sets.join(', ')} WHERE ${where}`)
          .run(...params);
        retired += Number(result.changes);
      }

      this.db
        .prepare(
          `INSERT INTO transcript_sources
             (scope_id, source_key, harness, generation, file_identity,
              ingested_offset, ingested_seq, projector_state_json, checkpoint_hash,
              source_mtime_ms, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(scope_id, source_key) DO UPDATE SET
             harness = excluded.harness,
             generation = excluded.generation,
             file_identity = excluded.file_identity,
             ingested_offset = excluded.ingested_offset,
             ingested_seq = excluded.ingested_seq,
             projector_state_json = excluded.projector_state_json,
             checkpoint_hash = excluded.checkpoint_hash,
             source_mtime_ms = excluded.source_mtime_ms,
             updated_at = excluded.updated_at`,
        )
        .run(
          batch.scopeId,
          batch.sourceKey,
          batch.harness,
          generation,
          batch.fileIdentity ?? null,
          batch.toOffset,
          batch.nextSeq - 1,
          jsonOf(batch.projectorState),
          batch.checkpointHash ?? null,
          batch.sourceMtimeMs ?? null,
          now,
        );

      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
    return { events, facts, retired };
  }

  readFacts(query: FactQuery): FactRow[] {
    const includeRetired = query.includeRetired === true;
    const where: string[] = ['scope_id = ?'];
    const params: Array<string | number> = [query.scopeId];

    if (query.kinds !== undefined && query.kinds.length === 0) return [];
    this.db.exec('BEGIN');
    try {
      const current = this.getSnapshot(query.scopeId);
      if (query.generation !== undefined && current.generation !== query.generation) {
        throw new SnapshotMismatchError(
          `snapshot generation mismatch: expected ${query.generation}, current ${current.generation}`,
        );
      }
      const snapshot = query.snapshot ?? current.seq;
      where.push('born_seq <= ?');
      params.push(snapshot);
      if (!includeRetired) {
        where.push('(retired_seq IS NULL OR retired_seq > ?)');
        params.push(snapshot);
      }
      if (query.kinds !== undefined) {
        where.push(`kind IN (${query.kinds.map(() => '?').join(', ')})`);
        params.push(...query.kinds);
      }
      if (query.key !== undefined) {
        where.push('key = ?');
        params.push(query.key);
      }
      if (query.atFrom !== undefined) {
        where.push('at >= ?');
        params.push(query.atFrom);
      }
      if (query.atTo !== undefined) {
        where.push('at < ?');
        params.push(query.atTo);
      }
      if (query.beforeSeq !== undefined) {
        where.push('seq < ?');
        params.push(query.beforeSeq);
      }

      const dir = query.orderDir === 'desc' ? 'DESC' : 'ASC';
      const order =
        query.orderBy === 'at'
          ? `ORDER BY at ${dir}, seq ${dir}, kind ASC, key ${dir}`
          : `ORDER BY seq ${dir}, kind ASC, key ${dir}`;
      const limit = query.limit !== undefined ? ` LIMIT ${Math.max(0, Math.floor(query.limit))}` : '';
      const sql = `SELECT scope_id, kind, key, seq, born_seq, retired_seq, at, payload_json
                   FROM projection_facts
                   WHERE ${where.join(' AND ')}
                   ${order}${limit}`;
      const rows = this.db.prepare(sql).all(...params) as Array<{
        scope_id: string;
        kind: string;
        key: string;
        seq: number;
        born_seq: number;
        retired_seq: number | null;
        at: string | null;
        payload_json: string | null;
      }>;
      const result = rows.map((row) => ({
        scopeId: row.scope_id,
        kind: row.kind,
        key: row.key,
        seq: row.seq,
        bornSeq: row.born_seq,
        retiredSeq: row.retired_seq,
        at: row.at,
        payload: parseJson(row.payload_json),
      }));
      this.db.exec('COMMIT');
      return result;
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        /* transaction already closed */
      }
      throw err;
    }
  }

  listSources(scopeId?: string): SourceState[] {
    const rows = this.db
      .prepare(
        `SELECT scope_id, source_key, harness, generation, file_identity,
                ingested_offset, ingested_seq, projector_state_json, checkpoint_hash,
                source_mtime_ms, updated_at
         FROM transcript_sources ${scopeId !== undefined ? 'WHERE scope_id = ?' : ''}
         ORDER BY scope_id ASC, source_key ASC`,
      )
      .all(...(scopeId !== undefined ? [scopeId] : [])) as Array<{
      scope_id: string;
      source_key: string;
      harness: string;
      generation: number;
      file_identity: string | null;
      ingested_offset: number;
      ingested_seq: number;
      projector_state_json: string | null;
      checkpoint_hash: string | null;
      source_mtime_ms: number | null;
      updated_at: string;
    }>;
    return rows.map((row) => ({
      scopeId: row.scope_id,
      sourceKey: row.source_key,
      harness: row.harness,
      generation: row.generation,
      fileIdentity: row.file_identity,
      ingestedOffset: row.ingested_offset,
      ingestedSeq: row.ingested_seq,
      projectorState: parseJson(row.projector_state_json),
      checkpointHash: row.checkpoint_hash,
      sourceMtimeMs: row.source_mtime_ms,
      updatedAt: row.updated_at,
    }));
  }

  stats(scopeId?: string): { sources: number; events: number; facts: number; retired: number } {
    const params = scopeId !== undefined ? [scopeId] : [];
    const count = (table: string, extra = ''): number => {
      const conditions = [
        ...(scopeId !== undefined ? ['scope_id = ?'] : []),
        ...(extra ? [extra] : []),
      ];
      const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
      return Number(
        (
          this.db
            .prepare(`SELECT COUNT(*) AS n FROM ${table} ${where}`)
            .get(...params) as { n: number }
        ).n,
      );
    };
    return {
      sources: count('transcript_sources'),
      events: count('transcript_events'),
      facts: count('projection_facts'),
      retired: count('projection_facts', 'retired_seq IS NOT NULL'),
    };
  }

  deleteScope(scopeId: string): void {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.prepare('DELETE FROM projection_facts WHERE scope_id = ?').run(scopeId);
      this.db.prepare('DELETE FROM transcript_events WHERE scope_id = ?').run(scopeId);
      this.db.prepare('DELETE FROM transcript_sources WHERE scope_id = ?').run(scopeId);
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  /** 删除时间早于 cutoff 的派生事实；游标保留（下次访问不会重扫旧转录）。 */
  pruneBefore(cutoffIso: string, scopeId?: string): { facts: number; events: number } {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const scopeClause = scopeId !== undefined ? ' AND scope_id = ?' : '';
      const factParams = scopeId !== undefined ? [cutoffIso, scopeId] : [cutoffIso];
      const facts = Number(
        this.db
          .prepare(`DELETE FROM projection_facts WHERE at IS NOT NULL AND at < ?${scopeClause}`)
          .run(...factParams).changes,
      );
      const scopes =
        scopeId !== undefined
          ? [scopeId]
          : (
              this.db.prepare('SELECT DISTINCT scope_id FROM transcript_events').all() as Array<{
                scope_id: string;
              }>
            ).map((row) => row.scope_id);
      const minRetained = this.db.prepare(
        `SELECT MIN(born_seq) AS seq FROM projection_facts
          WHERE scope_id = ? AND (at IS NULL OR at >= ?)`,
      );
      const maxIngested = this.db.prepare(
        'SELECT COALESCE(MAX(ingested_seq), 0) AS seq FROM transcript_sources WHERE scope_id = ?',
      );
      const maxEvent = this.db.prepare(
        'SELECT COALESCE(MAX(seq), 0) AS seq FROM transcript_events WHERE scope_id = ?',
      );
      const delEvents = this.db.prepare(
        'DELETE FROM transcript_events WHERE scope_id = ? AND seq < ?',
      );
      let events = 0;
      for (const scope of scopes) {
        const min = (minRetained.get(scope, cutoffIso) as { seq: number | null }).seq;
        const limit =
          min ??
          Math.max(
            Number((maxIngested.get(scope) as { seq: number }).seq),
            Number((maxEvent.get(scope) as { seq: number }).seq),
          ) + 1;
        events += Number(delEvents.run(scope, limit).changes);
      }
      this.db.exec('COMMIT');
      return { facts, events };
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  close(): void {
    this.db.close();
  }
}

export function openTranscriptStore(
  dbPath: string,
  options?: Omit<TranscriptStoreOptions, 'dbPath'>,
): TranscriptStore {
  return new TranscriptStore({ dbPath, ...options });
}
