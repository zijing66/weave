import { createHash } from 'node:crypto';
import { stat as statAsync } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { Harness } from '@weavecode/core';
import type { HookEventRepository } from '../repositories/hook-events.js';
import type { ProjectRepository, ProjectRow } from '../repositories/projects.js';
import type { SessionRepository } from '../repositories/sessions.js';
import { artifactsSurfaceFor } from '../surfaces.js';
import { readWorktreeRegistry } from './worktree/registry.js';
import { hooksRoot } from '../hooks/mirror.js';
import { DEFAULT_EVENT_RETENTION_DAYS, readDaemonSettingsSync } from './settings.js';
import type { ArtifactCandidate } from '@weavecode/harness';

export interface SessionArtifactRow {
  artifactId: string;
  path: string;
  scope: 'project' | 'external';
  ext: string;
  name: string;
  status: 'active' | 'archived';
  size: number | null;
  mtime: string | null;
  firstSeenAt: string;
  lastSeenAt: string;
  lastSourceKind: string;
  lastSourceSummary: string;
}

export interface SessionArtifactEventRow {
  at: string;
  action: 'created' | 'modified' | 'archived' | 'restored';
  sourceKind: string;
  toolName: string;
  snippet: string;
  size: number | null;
}

export interface SessionArtifactListResult {
  supported: boolean;
  reason?: string;
  extensions: string[];
  items: SessionArtifactRow[];
  historyCount: number;
  refreshing: boolean;
}

export interface SessionArtifactsDeps {
  db: DatabaseSync;
  events: HookEventRepository;
  projects: ProjectRepository;
  sessions: SessionRepository;
  transcriptPathOf: (sessionId: string) => string | null;
  hooksDir?: string;
  onChanged?: (sessionId: string) => void;
}

function sha256Hex(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function expandHome(raw: string): string {
  if (raw === '~') return os.homedir();
  if (raw.startsWith('~/') || raw.startsWith('~\\')) return path.join(os.homedir(), raw.slice(2));
  return raw;
}

function pathKey(abs: string): string {
  const normalized = path.resolve(abs);
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

function artifactIdOf(abs: string): string {
  return sha256Hex(pathKey(abs));
}

function isInside(root: string, abs: string): boolean {
  const rel = path.relative(root, abs);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function extensionsHash(extensions: readonly string[]): string {
  return sha256Hex([...extensions].map((e) => e.toLowerCase()).sort().join(','));
}

function extOf(filePath: string): string {
  const base = path.basename(filePath).toLowerCase();
  const idx = base.lastIndexOf('.');
  return idx >= 0 ? base.slice(idx + 1) : '';
}

type FileStatInfo = { size: number; mtimeMs: number };

async function statFile(filePath: string): Promise<FileStatInfo | null> {
  try {
    const info = await statAsync(filePath);
    return info.isFile() ? { size: info.size, mtimeMs: info.mtimeMs } : null;
  } catch {
    return null;
  }
}

function candidateRank(kind: ArtifactCandidate['kind']): number {
  return kind === 'write' ? 3 : kind === 'command' ? 2 : 1;
}

function mergeCandidates(a: ArtifactCandidate, b: ArtifactCandidate): ArtifactCandidate {
  const aAt = a.at ? Date.parse(a.at) : NaN;
  const bAt = b.at ? Date.parse(b.at) : NaN;
  const latestAt = Number.isFinite(bAt) && (!Number.isFinite(aAt) || bAt > aAt) ? b.at : a.at;
  const strongest = candidateRank(b.kind) > candidateRank(a.kind) ? b : a;
  return { ...strongest, at: latestAt ?? strongest.at };
}

function parseJson<T>(raw: unknown, fallback: T): T {
  if (typeof raw !== 'string' || !raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export function deleteSessionArtifacts(db: DatabaseSync, sessionId: string): void {
  for (const table of ['session_artifacts', 'session_artifact_events', 'session_artifact_state']) {
    db.prepare(`DELETE FROM ${table} WHERE session_id = ?`).run(sessionId);
  }
}

export class SessionArtifactsService {
  private readonly refreshing = new Map<string, Promise<void>>();
  private readonly lastAttempt = new Map<string, number>();
  private lastPruneDay = -1;

  constructor(private readonly deps: SessionArtifactsDeps) {}

  private workspaceRootOf(sessionId: string, project: ProjectRow): string {
    try {
      const registry = readWorktreeRegistry(this.deps.hooksDir ?? hooksRoot());
      const wt = registry[sessionId];
      if (wt?.path) return wt.path;
    } catch {
      /* fallback to project */
    }
    return project.path;
  }

  private sessionStartMs(sessionId: string): number {
    try {
      const row = this.deps.sessions.getBySessionId(sessionId);
      const at = row?.createdAt ? Date.parse(row.createdAt) : NaN;
      return Number.isFinite(at) ? at : 0;
    } catch {
      return 0;
    }
  }

  private basesOf(sessionId: string, project: ProjectRow, workspaceRoot: string): string[] {
    const out: string[] = [];
    const add = (dir: string): void => {
      const resolved = path.resolve(dir);
      if (!out.includes(resolved)) out.push(resolved);
    };
    let cwd: string | null = null;
    try {
      const rows = this.deps.events.listBySession(sessionId, 8);
      for (let i = rows.length - 1; i >= 0; i -= 1) {
        const payload = parseJson<{ cwd?: unknown }>(rows[i]!.payload, {});
        if (typeof payload.cwd === 'string' && payload.cwd.trim()) {
          cwd = payload.cwd.trim();
          break;
        }
      }
    } catch {
      /* ignore */
    }
    for (const root of [cwd, workspaceRoot, project.path, ...this.deps.projects.list().map((p) => p.path)]) {
      if (!root) continue;
      for (let dir = root, i = 0; i < 10; i += 1) {
        add(dir);
        const up = path.dirname(dir);
        if (up === dir) break;
        dir = up;
      }
    }
    return out;
  }

  private async locateCandidate(
    raw: string,
    bases: readonly string[],
    workspaceRoot: string,
    projectRoot: string,
  ): Promise<{ abs: string; stat: FileStatInfo | null }> {
    const expanded = expandHome(raw.trim());
    if (path.isAbsolute(expanded)) {
      const abs = path.normalize(expanded);
      return { abs, stat: await statFile(abs) };
    }
    for (const base of bases) {
      const abs = path.resolve(base, expanded);
      const stat = await statFile(abs);
      if (stat) return { abs, stat };
    }
    return { abs: path.resolve(bases[0] ?? workspaceRoot ?? projectRoot, expanded), stat: null };
  }

  private transcriptPathFor(sessionId: string): string | null {
    const fromProbe = this.deps.transcriptPathOf(sessionId);
    if (fromProbe) return fromProbe;
    try {
      const rows = this.deps.events.listBySession(sessionId, 40);
      for (let i = rows.length - 1; i >= 0; i -= 1) {
        const payload = parseJson<{
          transcriptPath?: unknown;
          transcript_path?: unknown;
          raw?: { transcript_path?: unknown };
        }>(rows[i]!.payload, {});
        const p = payload.transcriptPath ?? payload.transcript_path ?? payload.raw?.transcript_path;
        if (typeof p === 'string' && p.trim()) return p;
      }
    } catch {
      /* ignore */
    }
    return null;
  }

  private mapRow(raw: Record<string, unknown>): SessionArtifactRow {
    return {
      artifactId: String(raw.artifact_id),
      path: String(raw.path),
      scope: raw.scope === 'project' ? 'project' : 'external',
      ext: String(raw.ext ?? ''),
      name: String(raw.name ?? ''),
      status: raw.status === 'archived' ? 'archived' : 'active',
      size: raw.size_bytes == null ? null : Number(raw.size_bytes),
      mtime: typeof raw.mtime === 'string' ? raw.mtime : null,
      firstSeenAt: String(raw.first_seen_at ?? ''),
      lastSeenAt: String(raw.last_seen_at ?? ''),
      lastSourceKind: String(raw.last_source_kind ?? 'mention'),
      lastSourceSummary: String(raw.last_source_summary ?? ''),
    };
  }

  private insertEvent(input: {
    sessionId: string;
    artifactId: string;
    at: string;
    action: SessionArtifactEventRow['action'];
    sourceKind: string;
    toolName: string;
    snippet: string;
    size: number | null;
  }): boolean {
    const signature = sha256Hex(
      JSON.stringify([input.sessionId, input.artifactId, input.at, input.action, input.sourceKind, input.toolName, input.snippet.slice(0, 180)]),
    );
    const result = this.deps.db
      .prepare(
        `INSERT OR IGNORE INTO session_artifact_events
           (session_id, artifact_id, at, action, source_kind, tool_name, snippet, size_bytes, signature)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.sessionId,
        input.artifactId,
        input.at,
        input.action,
        input.sourceKind,
        input.toolName,
        input.snippet.slice(0, 220),
        input.size,
        signature,
      );
    return Number(result.changes) > 0;
  }

  private upsertCandidate(
    sessionId: string,
    abs: string,
    candidate: ArtifactCandidate,
    kind: ArtifactCandidate['kind'],
    stat: { size: number; mtimeMs: number } | null,
    scope: 'project' | 'external',
  ): boolean {
    const artifactId = artifactIdOf(abs);
    const now = new Date().toISOString();
    const at = candidate.at && Number.isFinite(Date.parse(candidate.at)) ? candidate.at : now;
    const status = stat ? 'active' : 'archived';
    const existing = this.deps.db
      .prepare('SELECT status, first_seen_at FROM session_artifacts WHERE session_id = ? AND artifact_id = ?')
      .get(sessionId, artifactId) as { status?: string; first_seen_at?: string } | undefined;
    const action: SessionArtifactEventRow['action'] = !existing
      ? 'created'
      : existing.status === 'archived' && stat
        ? 'restored'
        : existing.status === 'active' && !stat
          ? 'archived'
          : 'modified';
    const sourceKind = kind;
    const summary = (candidate.snippet ?? '').slice(0, 220);
    const res = this.deps.db
      .prepare(
        `INSERT INTO session_artifacts
           (session_id, artifact_id, path, scope, ext, name, status, size_bytes, mtime,
            first_seen_at, last_seen_at, last_source_kind, last_source_summary)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(session_id, artifact_id) DO UPDATE SET
           path = excluded.path,
           scope = excluded.scope,
           ext = excluded.ext,
           name = excluded.name,
           status = excluded.status,
           size_bytes = excluded.size_bytes,
           mtime = excluded.mtime,
           last_seen_at = MAX(session_artifacts.last_seen_at, excluded.last_seen_at),
           last_source_kind = excluded.last_source_kind,
           last_source_summary = excluded.last_source_summary`,
      )
      .run(
        sessionId,
        artifactId,
        path.resolve(abs),
        scope,
        extOf(abs),
        path.basename(abs),
        status,
        stat?.size ?? null,
        stat ? new Date(stat.mtimeMs).toISOString() : null,
        at,
        at,
        sourceKind,
        summary,
      );
    const statusChanged = Boolean(existing) && existing?.status !== status;
    const changed = !existing || statusChanged || Number(res.changes) > 0;
    if (kind === 'mention') {
      if (!existing) {
        return (
          this.insertEvent({
            sessionId,
            artifactId,
            at,
            action: 'created',
            sourceKind,
            toolName: candidate.toolName ?? '',
            snippet: summary,
            size: stat?.size ?? null,
          }) || changed
        );
      }
      return statusChanged;
    }
    return (
      this.insertEvent({
        sessionId,
        artifactId,
        at,
        action,
        sourceKind,
        toolName: candidate.toolName ?? '',
        snippet: summary,
        size: stat?.size ?? null,
      }) || changed
    );
  }

  private async inspectPresence(
    sessionId: string,
  ): Promise<Array<{ artifact_id: string; path: string; status: string; stat: FileStatInfo | null }>> {
    const rows = this.deps.db
      .prepare('SELECT artifact_id, path, status FROM session_artifacts WHERE session_id = ?')
      .all(sessionId) as Array<{ artifact_id: string; path: string; status: string }>;
    const out: Array<{ artifact_id: string; path: string; status: string; stat: FileStatInfo | null }> = new Array(
      rows.length,
    );
    let next = 0;
    await Promise.all(
      Array.from({ length: Math.min(16, rows.length) }, async () => {
        for (;;) {
          const i = next;
          next += 1;
          const row = rows[i];
          if (!row) return;
          out[i] = { ...row, stat: await statFile(row.path) };
        }
      }),
    );
    return out;
  }

  private applyPresence(
    sessionId: string,
    inspected: ReadonlyArray<{ artifact_id: string; status: string; stat: FileStatInfo | null }>,
  ): boolean {
    const now = new Date().toISOString();
    let changed = false;
    for (const row of inspected) {
      if (row.status === 'active' && !row.stat) {
        this.deps.db
          .prepare("UPDATE session_artifacts SET status = 'archived' WHERE session_id = ? AND artifact_id = ?")
          .run(sessionId, row.artifact_id);
        this.insertEvent({
          sessionId,
          artifactId: row.artifact_id,
          at: now,
          action: 'archived',
          sourceKind: 'mention',
          toolName: '',
          snippet: '',
          size: null,
        });
        changed = true;
      } else if (row.status === 'archived' && row.stat) {
        this.deps.db
          .prepare(
            "UPDATE session_artifacts SET status = 'active', size_bytes = ?, mtime = ?, last_seen_at = ? WHERE session_id = ? AND artifact_id = ?",
          )
          .run(row.stat.size, new Date(row.stat.mtimeMs).toISOString(), now, sessionId, row.artifact_id);
        this.insertEvent({
          sessionId,
          artifactId: row.artifact_id,
          at: now,
          action: 'restored',
          sourceKind: 'mention',
          toolName: '',
          snippet: '',
          size: row.stat.size,
        });
        changed = true;
      }
    }
    return changed;
  }

  /**
   * 后台增量刷新（single-flight）。读路径不等待它；完成经 onChanged 推 SSE。
   */
  scheduleRefresh(input: {
    sessionId: string;
    project: ProjectRow;
    harness: Harness | null;
    extensions: readonly string[];
  }): void {
    const { sessionId } = input;
    if (this.refreshing.has(sessionId)) return;
    const now = Date.now();
    if (now - (this.lastAttempt.get(sessionId) ?? 0) < 1500) return;
    this.lastAttempt.set(sessionId, now);
    const task = this.refresh(input).catch(() => undefined);
    this.refreshing.set(sessionId, task);
    void task.finally(() => {
      if (this.refreshing.get(sessionId) === task) this.refreshing.delete(sessionId);
    });
  }

  async refresh(input: {
    sessionId: string;
    project: ProjectRow;
    harness: Harness | null;
    extensions: readonly string[];
  }): Promise<void> {
    const { sessionId, project, harness, extensions } = input;
    const surface = harness ? artifactsSurfaceFor(harness) : null;
    if (!surface || extensions.length === 0) return;
    const transcriptPath = this.transcriptPathFor(sessionId);
    if (!transcriptPath) {
      this.writeState(sessionId, null, 0, null, extensionsHash(extensions));
      return;
    }
    const state = this.deps.db
      .prepare('SELECT transcript_path, scan_offset, scan_tail, extensions_hash FROM session_artifact_state WHERE session_id = ?')
      .get(sessionId) as
      | { transcript_path?: string | null; scan_offset?: number; scan_tail?: string | null; extensions_hash?: string }
      | undefined;
    const hash = extensionsHash(extensions);
    const sameTranscript = state?.transcript_path === transcriptPath;
    const offset = sameTranscript ? state?.scan_offset : undefined;
    const tail = sameTranscript ? state?.scan_tail ?? undefined : undefined;
    const hadSession = Boolean(this.deps.sessions.getBySessionId(sessionId));
    const result = await surface.sessionArtifacts({
      sessionId,
      transcriptPath,
      ...(offset !== undefined ? { offset } : {}),
      ...(tail ? { tail } : {}),
      extensions,
    });
    if (!result) return;
    const workspaceRoot = this.workspaceRootOf(sessionId, project);
    const bases = this.basesOf(sessionId, project, workspaceRoot);
    const sessionStart = this.sessionStartMs(sessionId);
    const allowed = new Set(extensions.map((e) => e.toLowerCase()));
    const rawGroups = new Map<string, ArtifactCandidate>();
    for (const candidate of result.candidates) {
      const raw = candidate.path.trim();
      if (!raw) continue;
      if (!allowed.has(extOf(raw))) continue;
      const key = process.platform === 'win32' ? raw.toLowerCase() : raw;
      const normalized = { ...candidate, path: raw };
      const prev = rawGroups.get(key);
      rawGroups.set(key, prev ? mergeCandidates(prev, normalized) : normalized);
    }
    const entries = [...rawGroups.values()];
    const located: Array<{ candidate: ArtifactCandidate; abs: string; stat: FileStatInfo | null } | null> =
      new Array(entries.length).fill(null);
    let nextIndex = 0;
    await Promise.all(
      Array.from({ length: Math.min(16, entries.length) }, async () => {
        for (;;) {
          const index = nextIndex;
          nextIndex += 1;
          if (index >= entries.length) return;
          const candidate = entries[index]!;
          located[index] = {
            candidate,
            ...(await this.locateCandidate(candidate.path, bases, workspaceRoot, project.path)),
          };
        }
      }),
    );
    const byId = new Map<
      string,
      { candidate: ArtifactCandidate; abs: string; stat: FileStatInfo | null; scope: 'project' | 'external' }
    >();
    for (const item of located) {
      if (!item) continue;
      const { candidate, abs, stat } = item;
      if (candidate.kind !== 'write') {
        if (!stat || sessionStart <= 0) continue;
        if (stat.mtimeMs < sessionStart - 60_000) continue;
      }
      const id = artifactIdOf(abs);
      const prev = byId.get(id);
      if (!prev) {
        byId.set(id, {
          candidate,
          abs,
          stat,
          scope: isInside(workspaceRoot, abs) ? 'project' : 'external',
        });
        continue;
      }
      byId.set(id, {
        candidate: mergeCandidates(prev.candidate, candidate),
        abs: prev.abs,
        stat: prev.stat ?? stat,
        scope: prev.scope,
      });
    }
    const resolved = [...byId.values()];
    const strongIds = new Set(
      resolved.filter((item) => item.candidate.kind !== 'mention').map((item) => artifactIdOf(item.abs)),
    );
    const inspected = await this.inspectPresence(sessionId);
    if (hadSession && !this.deps.sessions.getBySessionId(sessionId)) return;
    const stateUnchanged =
      sameTranscript &&
      state?.scan_offset === result.nextOffset &&
      (state?.scan_tail ?? null) === (result.nextTail ?? null) &&
      state?.extensions_hash === hash;
    if (resolved.length === 0 && stateUnchanged) {
      const presenceChanged = await this.applyPresenceOnly(sessionId, inspected);
      if (presenceChanged) this.deps.onChanged?.(sessionId);
      return;
    }
    const run = this.deps.db;
    let artifactChanged = false;
    run.exec('BEGIN IMMEDIATE');
    try {
      for (const item of resolved) {
        const id = artifactIdOf(item.abs);
        if (item.candidate.kind === 'mention' && strongIds.has(id)) continue;
        if (
          this.upsertCandidate(sessionId, item.abs, item.candidate, item.candidate.kind, item.stat, item.scope)
        ) {
          artifactChanged = true;
        }
      }
      if (this.applyPresence(sessionId, inspected)) artifactChanged = true;
      if (!stateUnchanged) {
        this.writeState(sessionId, transcriptPath, result.nextOffset, result.nextTail ?? null, hash);
      }
      run.exec('COMMIT');
      if (artifactChanged) this.deps.onChanged?.(sessionId);
    } catch (err) {
      try {
        run.exec('ROLLBACK');
      } catch {
        /* ignore */
      }
      throw err;
    }
  }

  private async applyPresenceOnly(
    sessionId: string,
    inspected: ReadonlyArray<{ artifact_id: string; status: string; stat: FileStatInfo | null }>,
  ): Promise<boolean> {
    if (!inspected.some((r) => (r.status === 'active' && !r.stat) || (r.status === 'archived' && r.stat))) {
      return false;
    }
    const run = this.deps.db;
    run.exec('BEGIN IMMEDIATE');
    try {
      const changed = this.applyPresence(sessionId, inspected);
      run.exec('COMMIT');
      return changed;
    } catch (err) {
      try {
        run.exec('ROLLBACK');
      } catch {
        /* ignore */
      }
      throw err;
    }
  }

  private writeState(
    sessionId: string,
    transcriptPath: string | null,
    offset: number,
    tail: string | null,
    hash: string,
  ): void {
    this.deps.db
      .prepare(
        `INSERT INTO session_artifact_state (session_id, transcript_path, scan_offset, scan_tail, extensions_hash, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(session_id) DO UPDATE SET
           transcript_path = excluded.transcript_path,
           scan_offset = excluded.scan_offset,
           scan_tail = excluded.scan_tail,
           extensions_hash = excluded.extensions_hash,
           updated_at = excluded.updated_at`,
      )
      .run(sessionId, transcriptPath, offset, tail, hash, new Date().toISOString());
  }

  list(input: {
    sessionId: string;
    project: ProjectRow;
    harness: Harness | null;
    extensions: readonly string[];
    includeHistory?: boolean;
  }): SessionArtifactListResult {
    const { sessionId, extensions } = input;
    const supported = Boolean(input.harness && artifactsSurfaceFor(input.harness));
    if (!supported) {
      return { supported: false, reason: '该 harness 暂不支持输出产物识别', extensions: [...extensions], items: [], historyCount: 0, refreshing: false };
    }
    this.scheduleRefresh(input);
    const allowed = extensions.map((e) => e.toLowerCase());
    if (allowed.length === 0) {
      return { supported: true, extensions: [], items: [], historyCount: 0, refreshing: this.refreshing.has(sessionId) };
    }
    const placeholders = allowed.map(() => '?').join(',');
    const active = this.deps.db
      .prepare(
        `SELECT * FROM session_artifacts
         WHERE session_id = ? AND status = 'active' AND ext IN (${placeholders})
         ORDER BY last_seen_at DESC, path ASC LIMIT 500`,
      )
      .all(sessionId, ...allowed) as Array<Record<string, unknown>>;
    const historyCount = Number(
      (
        this.deps.db
          .prepare(
            `SELECT COUNT(*) AS n FROM session_artifacts
             WHERE session_id = ? AND status = 'archived' AND ext IN (${placeholders})`,
          )
          .get(sessionId, ...allowed) as { n?: number }
      )?.n ?? 0,
    );
    const history = input.includeHistory
      ? (this.deps.db
          .prepare(
            `SELECT * FROM session_artifacts
             WHERE session_id = ? AND status = 'archived' AND ext IN (${placeholders})
             ORDER BY last_seen_at DESC, path ASC LIMIT 500`,
          )
          .all(sessionId, ...allowed) as Array<Record<string, unknown>>)
      : [];
    return {
      supported: true,
      extensions: [...extensions],
      items: [...active, ...history].map((raw) => this.mapRow(raw)),
      historyCount,
      refreshing: this.refreshing.has(sessionId),
    };
  }

  detail(sessionId: string, artifactId: string): { artifact: SessionArtifactRow; events: SessionArtifactEventRow[] } | null {
    const raw = this.deps.db
      .prepare('SELECT * FROM session_artifacts WHERE session_id = ? AND artifact_id = ?')
      .get(sessionId, artifactId) as Record<string, unknown> | undefined;
    if (!raw) return null;
    const events = this.deps.db
      .prepare(
        `SELECT at, action, source_kind, tool_name, snippet, size_bytes
         FROM session_artifact_events
         WHERE session_id = ? AND artifact_id = ?
         ORDER BY at DESC, id DESC LIMIT 200`,
      )
      .all(sessionId, artifactId) as Array<Record<string, unknown>>;
    return {
      artifact: this.mapRow(raw),
      events: events.map((e) => ({
        at: String(e.at),
        action: e.action as SessionArtifactEventRow['action'],
        sourceKind: String(e.source_kind ?? 'mention'),
        toolName: String(e.tool_name ?? ''),
        snippet: String(e.snippet ?? ''),
        size: e.size_bytes == null ? null : Number(e.size_bytes),
      })),
    };
  }

  getArtifact(sessionId: string, artifactId: string): SessionArtifactRow | null {
    const raw = this.deps.db
      .prepare('SELECT * FROM session_artifacts WHERE session_id = ? AND artifact_id = ?')
      .get(sessionId, artifactId) as Record<string, unknown> | undefined;
    return raw ? this.mapRow(raw) : null;
  }

  resetPrune(): void {
    this.lastPruneDay = -1;
  }

  /** 按全局 events.retentionDays 清理过期历史与事件（每天至多一次；在架产物保留）。 */
  pruneExpired(): number {
    const day = Math.floor(Date.now() / 86_400_000);
    if (day === this.lastPruneDay) return 0;
    this.lastPruneDay = day;
    const retentionDays =
      readDaemonSettingsSync().events?.retentionDays ?? DEFAULT_EVENT_RETENTION_DAYS;
    const cutoff = new Date((day - retentionDays) * 86_400_000).toISOString();
    try {
      const events = this.deps.db
        .prepare('DELETE FROM session_artifact_events WHERE at < ?')
        .run(cutoff).changes;
      const archived = this.deps.db
        .prepare("DELETE FROM session_artifacts WHERE status = 'archived' AND last_seen_at < ?")
        .run(cutoff).changes;
      return Number(events) + Number(archived);
    } catch {
      this.lastPruneDay = -1;
      return 0;
    }
  }

  deleteBySession(sessionId: string): void {
    deleteSessionArtifacts(this.deps.db, sessionId);
  }
}
