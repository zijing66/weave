import { createHash, randomBytes, randomUUID } from 'node:crypto';
import {
  chmodSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { TERMINAL_LOCATOR_ENV_KEYS } from '@weavecode/core';
import { getSessionContextDir } from '../db/paths.js';
import type { ProjectRow } from '../repositories/projects.js';

/**
 * 每会话跨项目元信息（超级代理宿主会话）：DB 是 revision/CAS/operation/pending 的
 * 唯一权威，`local/session-context/<hostProjectId>/<sha256(sessionId)[:32]>/weave.json`
 * 只是同 revision 的只读物化缓存（本机专属、不随备份迁移，启动按 DB 对账重建）。
 */

export type SessionContextReadState =
  | 'unconfigured'
  | 'empty'
  | 'configured'
  | 'unsupported_version';

export type SessionContextLifecycle =
  | 'precreated'
  | 'bound'
  | 'active'
  | 'deleting'
  | 'delete_pending'
  | 'deleted';

export const PROJECT_CONTEXT_SCHEMA_VERSION = 1;
export const PROJECT_CONTEXT_MAX_PROJECTS = 50;

export interface SessionProjectContextRow {
  sessionId: string;
  hostProjectId: number;
  harness: string;
  state: SessionContextLifecycle;
  schemaVersion: number;
  revision: number;
  primaryProjectId: number | null;
  projectIds: number[];
  updatedAt: string;
  effectiveAt: string | null;
  mirrorError: string | null;
}

export interface SessionProjectOperationRow {
  operationId: string;
  projectId: number;
  harness: string;
  requestHash: string;
  state: string;
  instanceId: string | null;
  sessionId: string | null;
  error: string | null;
  result: Record<string, unknown> | null;
  createdAt: string;
  updatedAt: string;
  expiresAt: string | null;
}

export interface SessionProjectPendingRow {
  instanceId: string;
  operationId: string;
  projectId: number;
  harness: string;
  expectedSessionId: string | null;
  context: { primaryProjectId?: number | null; projectIds?: number[] };
  state: string;
  createdAt: string;
  updatedAt: string;
  expiresAt: string | null;
}

export interface SessionProjectTombstoneRow {
  sessionId: string;
  hostProjectId: number;
  deletePending: boolean;
  attempts: number;
  lastError: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface MirrorSessionContext {
  revision: number;
  asOf: string;
  primary: { id: number; name: string; root: string } | null;
  projects: { id: number; name: string; root: string }[];
}

interface ContextDbRow {
  session_id: string;
  host_project_id: number;
  harness: string;
  state: string;
  schema_version: number;
  revision: number;
  primary_project_id: number | null;
  project_ids_json: string;
  updated_at: string;
  effective_at: string | null;
  mirror_error: string | null;
}

function parseIds(raw: string): number[] {
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((v): v is number => typeof v === 'number' && Number.isInteger(v));
  } catch {
    return [];
  }
}

function contextFromDb(row: ContextDbRow): SessionProjectContextRow {
  return {
    sessionId: row.session_id,
    hostProjectId: row.host_project_id,
    harness: row.harness,
    state: row.state as SessionContextLifecycle,
    schemaVersion: row.schema_version,
    revision: row.revision,
    primaryProjectId: row.primary_project_id,
    projectIds: parseIds(row.project_ids_json),
    updatedAt: row.updated_at,
    effectiveAt: row.effective_at,
    mirrorError: row.mirror_error,
  };
}

export function sessionContextReadState(
  row: Pick<SessionProjectContextRow, 'schemaVersion' | 'primaryProjectId' | 'projectIds' | 'state'> | null,
): SessionContextReadState {
  if (!row || row.state === 'deleted') return 'unconfigured';
  if (row.schemaVersion !== PROJECT_CONTEXT_SCHEMA_VERSION) return 'unsupported_version';
  if (row.primaryProjectId == null && row.projectIds.length === 0) return 'empty';
  return 'configured';
}

export function sessionContextHash(sessionId: string): string {
  return createHash('sha256').update(sessionId).digest('hex').slice(0, 32);
}

/** 外部终端 pending 的稳定键：按定位 env 键排序拼接（hook 在 pane 内上报同一组值）。 */
export function terminalLocatorKeyOf(env: Record<string, string> | null | undefined): string | null {
  if (!env) return null;
  const parts: string[] = [];
  for (const key of [...TERMINAL_LOCATOR_ENV_KEYS].sort()) {
    const value = env[key];
    if (typeof value === 'string' && value) parts.push(`${key}=${value}`);
  }
  return parts.length > 0 ? `pane:${parts.join('|')}` : null;
}

export function sessionContextFilePath(
  hostProjectId: number,
  sessionId: string,
  dataDir?: string,
): string {
  return path.join(
    getSessionContextDir(dataDir),
    String(hostProjectId),
    sessionContextHash(sessionId),
    'weave.json',
  );
}

export function normalizeProjectIds(ids: readonly number[]): number[] {
  const seen = new Set<number>();
  const out: number[] = [];
  for (const id of ids) {
    if (!Number.isInteger(id) || id <= 0) throw new Error('projectIds must contain positive integers');
    if (seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

export function validateProjectIdsForSave(
  ids: readonly number[],
  primaryProjectId: number | null,
): number[] {
  const normalized = normalizeProjectIds(ids);
  if (normalized.length > PROJECT_CONTEXT_MAX_PROJECTS) {
    throw new Error(`projectIds exceeds the limit of ${PROJECT_CONTEXT_MAX_PROJECTS}`);
  }
  if (primaryProjectId != null && normalized.includes(primaryProjectId)) {
    throw new Error('projectIds must not include the primary project');
  }
  return normalized;
}

export interface SaveProjectContextResult {
  ok:
    | true
    | false;
  row?: SessionProjectContextRow;
  currentRevision?: number;
  error?: 'revision_conflict' | 'unsupported_version' | 'invalid' | 'forbidden';
  message?: string;
}

export class SessionProjectContextService {
  private readonly dataDir: string | undefined;
  private readonly writeChains = new Map<string, Promise<void>>();
  private readonly listeners = new Set<(hostProjectId: number) => boolean | void>();

  constructor(
    private readonly db: DatabaseSync,
    opts: {
      dataDir?: string;
      projects?: { getById(id: number): ProjectRow | undefined };
      onContextChanged?: (hostProjectId: number) => boolean | void;
    } = {},
  ) {
    this.dataDir = opts.dataDir;
    this.projects = opts.projects;
    if (opts.onContextChanged) this.onContextChanged(opts.onContextChanged);
  }

  private readonly projects: { getById(id: number): ProjectRow | undefined } | undefined;

  onContextChanged(listener: (hostProjectId: number) => boolean | void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  raw(sessionId: string): SessionProjectContextRow | null {
    const row = this.db
      .prepare('SELECT * FROM session_project_context WHERE session_id = ?')
      .get(sessionId) as ContextDbRow | undefined;
    return row ? contextFromDb(row) : null;
  }

  get(sessionId: string): SessionProjectContextRow | null {
    const row = this.raw(sessionId);
    if (!row || row.state === 'deleted') return null;
    return row;
  }

  listForHost(hostProjectId: number): SessionProjectContextRow[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM session_project_context
         WHERE host_project_id = ? AND state IN ('precreated', 'bound', 'active')
         ORDER BY updated_at, session_id`,
      )
      .all(hostProjectId) as unknown as ContextDbRow[];
    return rows.map(contextFromDb);
  }

  private notifyHost(hostProjectId: number): boolean {
    let ok = true;
    for (const listener of this.listeners) {
      try {
        if (listener(hostProjectId) === false) ok = false;
      } catch {
        ok = false;
      }
    }
    return ok;
  }

  create(params: {
    sessionId: string;
    hostProjectId: number;
    harness: string;
    primaryProjectId?: number | null;
    state?: SessionContextLifecycle;
    effectiveAt?: string | null;
  }): SessionProjectContextRow {
    const now = new Date().toISOString();
    const primary = params.primaryProjectId ?? null;
    const state = params.state ?? 'active';
    this.db
      .prepare(
        `INSERT OR IGNORE INTO session_project_context
         (session_id, host_project_id, harness, state, schema_version, revision,
          primary_project_id, project_ids_json, updated_at, effective_at)
         VALUES (?, ?, ?, ?, ?, 1, ?, '[]', ?, ?)`,
      )
      .run(
        params.sessionId,
        params.hostProjectId,
        params.harness,
        state,
        PROJECT_CONTEXT_SCHEMA_VERSION,
        primary,
        now,
        params.effectiveAt ?? (state === 'precreated' ? null : now),
      );
    const row = this.raw(params.sessionId)!;
    if (row.state !== 'delete_pending' && row.state !== 'deleted') this.refreshDerived(row);
    return this.raw(params.sessionId)!;
  }

  setState(
    sessionId: string,
    state: SessionContextLifecycle,
    opts: { effectiveAt?: string | null } = {},
  ): SessionProjectContextRow | null {
    const row = this.raw(sessionId);
    if (!row) return null;
    const now = new Date().toISOString();
    this.db
      .prepare(
        `UPDATE session_project_context
         SET state = ?, updated_at = ?, effective_at = COALESCE(?, effective_at)
         WHERE session_id = ?`,
      )
      .run(state, now, opts.effectiveAt ?? null, sessionId);
    const updated = this.raw(sessionId)!;
    if (state === 'bound' || state === 'active') {
      this.refreshDerived(updated);
    } else if (state === 'delete_pending' || state === 'deleted') {
      this.notifyHost(updated.hostProjectId);
    }
    return this.raw(sessionId);
  }

  bind(sessionId: string, harness?: string): SessionProjectContextRow | null {
    const row = this.raw(sessionId);
    if (!row) return null;
    const now = new Date().toISOString();
    this.db
      .prepare(
        `UPDATE session_project_context
         SET state = 'active', harness = COALESCE(?, harness), updated_at = ?,
             effective_at = COALESCE(effective_at, ?)
         WHERE session_id = ?`,
      )
      .run(harness ?? null, now, now, sessionId);
    const updated = this.raw(sessionId)!;
    this.refreshDerived(updated);
    return this.raw(sessionId);
  }

  setMirrorError(sessionId: string, error: string | null): void {
    this.db
      .prepare('UPDATE session_project_context SET mirror_error = ? WHERE session_id = ?')
      .run(error, sessionId);
  }

  saveProjectIds(params: {
    sessionId: string;
    expectedRevision: number;
    projectIds: readonly number[];
    /** legacy 无行首次 PUT 需要的上下文来源。 */
    hostProjectId?: number;
    harness?: string;
  }): SaveProjectContextResult {
    if (!Number.isInteger(params.expectedRevision) || params.expectedRevision < 0) {
      return { ok: false, error: 'invalid', message: 'revision must be a non-negative integer' };
    }
    let row = this.raw(params.sessionId);
    if (!row) {
      if (params.expectedRevision !== 0) {
        return { ok: false, error: 'revision_conflict', currentRevision: 0 };
      }
      if (params.hostProjectId == null || params.harness == null) {
        return { ok: false, error: 'invalid', message: 'session has no context row' };
      }
      let ids: number[];
      try {
        ids = validateProjectIdsForSave(params.projectIds, null);
      } catch (err) {
        return { ok: false, error: 'invalid', message: err instanceof Error ? err.message : String(err) };
      }
      const now = new Date().toISOString();
      this.db
        .prepare(
          `INSERT INTO session_project_context
           (session_id, host_project_id, harness, state, schema_version, revision,
            primary_project_id, project_ids_json, updated_at, effective_at)
           VALUES (?, ?, ?, 'active', ?, 1, NULL, ?, ?, ?)`,
        )
        .run(
          params.sessionId,
          params.hostProjectId,
          params.harness,
          PROJECT_CONTEXT_SCHEMA_VERSION,
          JSON.stringify(ids),
          now,
          now,
        );
      row = this.raw(params.sessionId)!;
      this.refreshDerived(row);
      return { ok: true, row: this.raw(params.sessionId)! };
    }
    if (row.state === 'deleted') {
      return { ok: false, error: 'invalid', message: 'context was deleted' };
    }
    if (row.schemaVersion !== PROJECT_CONTEXT_SCHEMA_VERSION) {
      return { ok: false, error: 'unsupported_version', message: 'unsupported context schema version' };
    }
    if (row.revision !== params.expectedRevision) {
      return { ok: false, error: 'revision_conflict', currentRevision: row.revision };
    }
    let ids: number[];
    try {
      ids = validateProjectIdsForSave(params.projectIds, row.primaryProjectId);
    } catch (err) {
      return { ok: false, error: 'invalid', message: err instanceof Error ? err.message : String(err) };
    }
    const now = new Date().toISOString();
    const result = this.db
      .prepare(
        `UPDATE session_project_context
         SET revision = revision + 1, project_ids_json = ?, updated_at = ?,
             state = CASE WHEN state = 'precreated' THEN state ELSE 'active' END
         WHERE session_id = ? AND revision = ? AND schema_version = ?`,
      )
      .run(JSON.stringify(ids), now, params.sessionId, params.expectedRevision, PROJECT_CONTEXT_SCHEMA_VERSION);
    if (Number(result.changes) === 0) {
      const latest = this.raw(params.sessionId);
      return { ok: false, error: 'revision_conflict', currentRevision: latest?.revision ?? 0 };
    }
    const updated = this.raw(params.sessionId)!;
    this.refreshDerived(updated);
    return { ok: true, row: this.raw(params.sessionId)! };
  }

  private refreshDerived(row: SessionProjectContextRow): boolean {
    const materialized = this.materializeSync(row);
    const mirrorOk = this.notifyHost(row.hostProjectId);
    const error = !mirrorOk
      ? 'mirror write failed'
      : !materialized.ok
        ? materialized.error
        : null;
    this.setMirrorError(row.sessionId, error);
    return error === null;
  }

  private filePathOf(row: Pick<SessionProjectContextRow, 'hostProjectId' | 'sessionId'>): string {
    return sessionContextFilePath(row.hostProjectId, row.sessionId, this.dataDir);
  }

  private serializeWrite(file: string, fn: () => void): Promise<void> {
    const prev = this.writeChains.get(file) ?? Promise.resolve();
    const next = prev.catch(() => {}).then(fn);
    this.writeChains.set(file, next);
    const cleanup = (): void => {
      if (this.writeChains.get(file) === next) this.writeChains.delete(file);
    };
    next.then(cleanup, cleanup);
    return next;
  }

  private writeMaterialized(row: SessionProjectContextRow): void {
    const file = this.filePathOf(row);
    const dir = path.dirname(file);
    const payload = JSON.stringify({
      version: PROJECT_CONTEXT_SCHEMA_VERSION,
      sessionId: row.sessionId,
      revision: row.revision,
      primaryProjectId: row.primaryProjectId,
      projectIds: row.projectIds,
      updatedAt: row.updatedAt,
    });
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    try {
      chmodSync(dir, 0o700);
    } catch {
      // Windows chmod 有限：尽力而为
    }
    const tmp = `${file}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
    try {
      writeFileSync(tmp, payload, { encoding: 'utf-8', mode: 0o600 });
      renameSync(tmp, file);
      try {
        chmodSync(file, 0o600);
      } catch {
        // 同上
      }
      const readBack = JSON.parse(readFileSync(file, 'utf-8')) as {
        version?: unknown;
        sessionId?: unknown;
        revision?: unknown;
      };
      if (
        readBack.version !== PROJECT_CONTEXT_SCHEMA_VERSION ||
        readBack.sessionId !== row.sessionId ||
        readBack.revision !== row.revision
      ) {
        throw new Error('materialized file verify failed');
      }
    } catch (err) {
      try {
        rmSync(tmp, { force: true });
      } catch {
        // ignore
      }
      throw err;
    }
  }

  private materializeSync(
    row: Pick<SessionProjectContextRow, 'sessionId' | 'hostProjectId' | 'state' | 'schemaVersion' | 'revision' | 'primaryProjectId' | 'projectIds' | 'updatedAt'>,
  ): { ok: true } | { ok: false; error: string } {
    if (row.schemaVersion !== PROJECT_CONTEXT_SCHEMA_VERSION) {
      return { ok: false, error: 'unsupported context schema version' };
    }
    if (row.state !== 'bound' && row.state !== 'active') return { ok: true };
    try {
      this.writeMaterialized(row as SessionProjectContextRow);
      return { ok: true };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  /** 异步物化入口（写盘被同路径串行化；结果不抛）。 */
  async materialize(row: SessionProjectContextRow): Promise<{ ok: true } | { ok: false; error: string }> {
    if (row.schemaVersion !== PROJECT_CONTEXT_SCHEMA_VERSION) {
      return { ok: false, error: 'unsupported context schema version' };
    }
    if (row.state !== 'bound' && row.state !== 'active') return { ok: true };
    const file = this.filePathOf(row);
    try {
      await this.serializeWrite(file, () => this.writeMaterialized(row));
      return { ok: true };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  /** mirror 快照（只放可用项目；不可用项目不注入）。 */
  mirrorContextsForHost(hostProjectId: number): Record<string, MirrorSessionContext> {
    const out: Record<string, MirrorSessionContext> = {};
    const available = (id: number): ProjectRow | null => {
      const p = this.projects?.getById(id);
      return p && !p.archivedAt ? p : null;
    };
    for (const row of this.listForHost(hostProjectId)) {
      if (row.schemaVersion !== PROJECT_CONTEXT_SCHEMA_VERSION) continue;
      const primaryRow = row.primaryProjectId != null ? available(row.primaryProjectId) : null;
      const projects = row.projectIds
        .map((id) => available(id))
        .filter((p): p is ProjectRow => p != null)
        .map((p) => ({ id: p.id, name: p.name, root: p.path }));
      out[row.sessionId] = {
        revision: row.revision,
        asOf: row.updatedAt,
        primary: primaryRow ? { id: primaryRow.id, name: primaryRow.name, root: primaryRow.path } : null,
        projects,
      };
    }
    return out;
  }

  // ---- operation ----

  getOperation(operationId: string): SessionProjectOperationRow | null {
    const row = this.db
      .prepare('SELECT * FROM session_project_operation WHERE operation_id = ?')
      .get(operationId) as Record<string, unknown> | undefined;
    return row ? operationFromDb(row) : null;
  }

  createOperation(params: {
    operationId?: string;
    projectId: number;
    harness: string;
    requestHash: string;
    expiresAt?: string | null;
  }): { created: boolean; row: SessionProjectOperationRow; conflict?: boolean } {
    const operationId = params.operationId ?? randomUUID();
    const existing = this.getOperation(operationId);
    if (existing) {
      return { created: false, row: existing, conflict: existing.requestHash !== params.requestHash };
    }
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO session_project_operation
         (operation_id, project_id, harness, request_hash, state, created_at, updated_at, expires_at)
         VALUES (?, ?, ?, ?, 'requested', ?, ?, ?)`,
      )
      .run(
        operationId,
        params.projectId,
        params.harness,
        params.requestHash,
        now,
        now,
        params.expiresAt ?? null,
      );
    return { created: true, row: this.getOperation(operationId)! };
  }

  updateOperation(
    operationId: string,
    patch: {
      state?: string;
      instanceId?: string | null;
      sessionId?: string | null;
      error?: string | null;
      expiresAt?: string | null;
      result?: Record<string, unknown> | null;
    },
  ): SessionProjectOperationRow | null {
    const row = this.getOperation(operationId);
    if (!row) return null;
    const now = new Date().toISOString();
    this.db
      .prepare(
        `UPDATE session_project_operation
         SET state = COALESCE(?, state), instance_id = COALESCE(?, instance_id),
             session_id = COALESCE(?, session_id), error = COALESCE(?, error),
             result_json = COALESCE(?, result_json),
             expires_at = COALESCE(?, expires_at), updated_at = ?
         WHERE operation_id = ?`,
      )
      .run(
        patch.state ?? null,
        patch.instanceId ?? null,
        patch.sessionId ?? null,
        patch.error ?? null,
        patch.result !== undefined ? JSON.stringify(patch.result) : null,
        patch.expiresAt ?? null,
        now,
        operationId,
      );
    return this.getOperation(operationId);
  }

  updateOperationBySession(
    sessionId: string,
    patch: { state?: string; result?: Record<string, unknown> | null },
  ): SessionProjectOperationRow | null {
    const row = this.db
      .prepare('SELECT operation_id FROM session_project_operation WHERE session_id = ? ORDER BY updated_at DESC LIMIT 1')
      .get(sessionId) as { operation_id?: string } | undefined;
    if (!row?.operation_id) return null;
    return this.updateOperation(row.operation_id, patch);
  }

  /** 首条 hook 事件认领 pending：按 instance id / 终端 locator 键匹配，建 context 行并绑定。 */
  bindPendingSession(params: {
    sessionId: string;
    harness?: string | null;
    instanceId?: string | null;
    terminalKey?: string | null;
    eventType?: string;
  }): SessionProjectContextRow | null {
    const existing = this.raw(params.sessionId);
    if (existing) {
      if (existing.state === 'precreated') {
        const bound = this.bind(params.sessionId, params.harness ?? undefined);
        this.updateOperationBySession(params.sessionId, { state: 'active' });
        return bound;
      }
      return existing.state === 'deleted' ? null : existing;
    }
    const keys = [params.instanceId, params.terminalKey].filter(
      (k): k is string => typeof k === 'string' && k.length > 0,
    );
    for (const key of keys) {
      const pending = this.getPending(key);
      if (!pending || pending.state !== 'pending') continue;
      if (
        pending.expectedSessionId != null &&
        pending.expectedSessionId !== params.sessionId
      ) {
        continue;
      }
      const claimed = this.claimPending(key, params.sessionId);
      if (!claimed) continue;
      const harness = params.harness ?? pending.harness;
      const row = this.create({
        sessionId: params.sessionId,
        hostProjectId: pending.projectId,
        harness,
        primaryProjectId: pending.context.primaryProjectId ?? null,
        state: 'active',
      });
      this.updateOperation(pending.operationId, {
        state: 'active',
        sessionId: params.sessionId,
        instanceId: pending.instanceId,
      });
      return row;
    }
    return null;
  }

  // ---- pending ----

  getPending(instanceId: string): SessionProjectPendingRow | null {
    const row = this.db
      .prepare('SELECT * FROM session_project_pending WHERE instance_id = ?')
      .get(instanceId) as Record<string, unknown> | undefined;
    return row ? pendingFromDb(row) : null;
  }

  createPending(params: {
    instanceId: string;
    operationId: string;
    projectId: number;
    harness: string;
    expectedSessionId?: string | null;
    context: { primaryProjectId?: number | null; projectIds?: number[] };
    expiresAt?: string | null;
  }): SessionProjectPendingRow {
    const existing = this.getPending(params.instanceId);
    if (existing) return existing;
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO session_project_pending
         (instance_id, operation_id, project_id, harness, expected_session_id,
          context_json, state, created_at, updated_at, expires_at)
         VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?)`,
      )
      .run(
        params.instanceId,
        params.operationId,
        params.projectId,
        params.harness,
        params.expectedSessionId ?? null,
        JSON.stringify(params.context),
        now,
        now,
        params.expiresAt ?? null,
      );
    return this.getPending(params.instanceId)!;
  }

  claimPending(instanceId: string, sessionId: string | null = null): SessionProjectPendingRow | null {
    const row = this.getPending(instanceId);
    if (!row || row.state !== 'pending') return null;
    if (row.expectedSessionId != null && row.expectedSessionId !== sessionId) return null;
    if (row.expiresAt != null && Date.parse(row.expiresAt) < Date.now()) return null;
    const now = new Date().toISOString();
    const result = this.db
      .prepare(
        `UPDATE session_project_pending
         SET state = 'claimed', updated_at = ?
         WHERE instance_id = ? AND state = 'pending'`,
      )
      .run(now, instanceId);
    return Number(result.changes) > 0 ? this.getPending(instanceId) : null;
  }

  // ---- cleanup / tombstones ----

  private contextDirOf(hostProjectId: number, sessionId: string): string {
    return path.dirname(sessionContextFilePath(hostProjectId, sessionId, this.dataDir));
  }

  deleteSessionContext(sessionId: string): { ok: boolean; pending?: boolean; error?: string } {
    const row = this.raw(sessionId);
    const tombstone = this.db
      .prepare('SELECT * FROM session_project_tombstone WHERE session_id = ?')
      .get(sessionId) as Record<string, unknown> | undefined;
    if (!row && !tombstone) return { ok: true };
    const hostProjectId = row?.hostProjectId ?? tombstoneHostProjectId(tombstone);
    if (hostProjectId == null) return { ok: true };
    const dir = this.contextDirOf(hostProjectId, sessionId);
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const now = new Date().toISOString();
      if (row) {
        this.db
          .prepare(`UPDATE session_project_context SET state = 'delete_pending', updated_at = ? WHERE session_id = ?`)
          .run(now, sessionId);
      }
      this.db
        .prepare(
          `INSERT INTO session_project_tombstone
           (session_id, host_project_id, delete_pending, attempts, last_error, created_at, updated_at)
           VALUES (?, ?, 1, 1, ?, ?, ?)
           ON CONFLICT(session_id) DO UPDATE SET
             delete_pending = 1, attempts = attempts + 1, last_error = excluded.last_error,
             updated_at = excluded.updated_at`,
        )
        .run(sessionId, hostProjectId, message, now, now);
      this.notifyHost(hostProjectId);
      return { ok: false, pending: true, error: message };
    }
    const now = new Date().toISOString();
    this.db.prepare('DELETE FROM session_project_tombstone WHERE session_id = ?').run(sessionId);
    this.db.prepare('DELETE FROM session_project_context WHERE session_id = ?').run(sessionId);
    this.notifyHost(hostProjectId);
    void now;
    return { ok: true };
  }

  /** 宿主项目注销/删除：清掉它作为宿主的全部上下文与物化档。 */
  purgeHostProject(hostProjectId: number): number {
    const rows = this.db
      .prepare('SELECT session_id FROM session_project_context WHERE host_project_id = ?')
      .all(hostProjectId) as Array<{ session_id: string }>;
    let removed = 0;
    for (const row of rows) {
      this.deleteSessionContext(String(row.session_id));
      removed++;
    }
    try {
      rmSync(path.join(getSessionContextDir(this.dataDir), String(hostProjectId)), {
        recursive: true,
        force: true,
      });
    } catch {
      // 下次启动 reconcile 清理孤儿目录
    }
    return removed;
  }

  /** 定时重试 tombstone 与过期的 pending/operation（sweeper 调用）。 */
  sweep(now = Date.now()): number {
    let changed = 0;
    const iso = new Date(now).toISOString();
    const expiredPending = this.db
      .prepare(`UPDATE session_project_pending SET state = 'expired', updated_at = ? WHERE state = 'pending' AND expires_at IS NOT NULL AND expires_at < ?`)
      .run(iso, iso);
    changed += Number(expiredPending.changes);
    const expiredOps = this.db
      .prepare(
        `UPDATE session_project_operation SET state = 'expired', updated_at = ?
         WHERE state IN ('requested','prepared','spawning','spawned') AND expires_at IS NOT NULL AND expires_at < ?`,
      )
      .run(iso, iso);
    changed += Number(expiredOps.changes);
    const tombstones = this.db
      .prepare('SELECT * FROM session_project_tombstone WHERE delete_pending = 1')
      .all() as Array<Record<string, unknown>>;
    for (const t of tombstones) {
      const sessionId = String(t.session_id);
      const hostProjectId = Number(t.host_project_id);
      const dir = this.contextDirOf(hostProjectId, sessionId);
      try {
        rmSync(dir, { recursive: true, force: true });
        this.db.prepare('DELETE FROM session_project_tombstone WHERE session_id = ?').run(sessionId);
        this.db
          .prepare(`DELETE FROM session_project_context WHERE session_id = ? AND state IN ('deleting','delete_pending','deleted')`)
          .run(sessionId);
        this.notifyHost(hostProjectId);
        changed++;
      } catch (err) {
        this.db
          .prepare('UPDATE session_project_tombstone SET attempts = attempts + 1, last_error = ?, updated_at = ? WHERE session_id = ?')
          .run(err instanceof Error ? err.message : String(err), iso, sessionId);
      }
    }
    this.db
      .prepare(`DELETE FROM session_project_pending WHERE state IN ('expired','cancelled','claimed') AND updated_at < ?`)
      .run(new Date(now - 7 * 86_400_000).toISOString());
    this.db
      .prepare(`DELETE FROM session_project_operation WHERE state IN ('failed','cancelled','expired','active') AND updated_at < ?`)
      .run(new Date(now - 7 * 86_400_000).toISOString());
    return changed;
  }

  /** 每次启动按 DB 全量对账：bound/active 行重写/补写，孤儿目录清理；DB 优先。 */
  reconcile(): { written: number; removed: number } {
    const root = getSessionContextDir(this.dataDir);
    const valid = new Map<string, SessionProjectContextRow>();
    const keepUnsupported = new Set<string>();
    const rows = this.db
      .prepare('SELECT * FROM session_project_context')
      .all() as unknown as ContextDbRow[];
    for (const rawRow of rows) {
      const row = contextFromDb(rawRow);
      if (row.state === 'deleted') continue;
      const dir = this.contextDirOf(row.hostProjectId, row.sessionId);
      if (row.schemaVersion !== PROJECT_CONTEXT_SCHEMA_VERSION) {
        keepUnsupported.add(dir);
        continue;
      }
      if (row.state === 'bound' || row.state === 'active') valid.set(dir, row);
    }
    let written = 0;
    for (const [dir, row] of valid) {
      const materialized = this.materializeSync(row);
      if (materialized.ok) {
        written++;
        const current = this.raw(row.sessionId);
        if (current?.mirrorError) this.setMirrorError(row.sessionId, null);
      } else {
        this.setMirrorError(row.sessionId, materialized.error);
      }
      void dir;
    }
    let removed = 0;
    let hostDirs: string[] = [];
    try {
      hostDirs = readdirSync(root);
    } catch {
      hostDirs = [];
    }
    for (const hostEntry of hostDirs) {
      const hostDir = path.join(root, hostEntry);
      let sessionEntries: string[] = [];
      try {
        sessionEntries = readdirSync(hostDir);
      } catch {
        continue;
      }
      for (const sessionEntry of sessionEntries) {
        const dir = path.join(hostDir, sessionEntry);
        if (valid.has(dir) || keepUnsupported.has(dir)) continue;
        try {
          rmSync(dir, { recursive: true, force: true });
          removed++;
        } catch {
          // 下次启动再清
        }
      }
      try {
        if (readdirSync(hostDir).length === 0) rmSync(hostDir, { recursive: true, force: true });
      } catch {
        // ignore
      }
    }
    return { written, removed };
  }
}

function tombstoneHostProjectId(t: Record<string, unknown> | undefined): number | null {
  if (!t) return null;
  const n = Number(t.host_project_id);
  return Number.isFinite(n) ? n : null;
}

function operationFromDb(raw: Record<string, unknown>): SessionProjectOperationRow {
  let result: Record<string, unknown> | null = null;
  if (raw.result_json != null) {
    try {
      const parsed = JSON.parse(String(raw.result_json)) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        result = parsed as Record<string, unknown>;
      }
    } catch {
      result = null;
    }
  }
  return {
    operationId: String(raw.operation_id),
    projectId: Number(raw.project_id),
    harness: String(raw.harness),
    requestHash: String(raw.request_hash),
    state: String(raw.state),
    instanceId: raw.instance_id == null ? null : String(raw.instance_id),
    sessionId: raw.session_id == null ? null : String(raw.session_id),
    error: raw.error == null ? null : String(raw.error),
    result,
    createdAt: String(raw.created_at),
    updatedAt: String(raw.updated_at),
    expiresAt: raw.expires_at == null ? null : String(raw.expires_at),
  };
}

function pendingFromDb(raw: Record<string, unknown>): SessionProjectPendingRow {
  let context: { primaryProjectId?: number | null; projectIds?: number[] } = {};
  try {
    const parsed = JSON.parse(String(raw.context_json)) as unknown;
    if (parsed && typeof parsed === 'object') {
      context = parsed as { primaryProjectId?: number | null; projectIds?: number[] };
    }
  } catch {
    context = {};
  }
  return {
    instanceId: String(raw.instance_id),
    operationId: String(raw.operation_id),
    projectId: Number(raw.project_id),
    harness: String(raw.harness),
    expectedSessionId: raw.expected_session_id == null ? null : String(raw.expected_session_id),
    context,
    state: String(raw.state),
    createdAt: String(raw.created_at),
    updatedAt: String(raw.updated_at),
    expiresAt: raw.expires_at == null ? null : String(raw.expires_at),
  };
}
