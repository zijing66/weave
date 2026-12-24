import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';

export interface AnalysisCacheKeyInput {
  contentHash: string;
  providerId: string;
  providerVersion: string;
  providerFingerprint: string;
  protocolVersion: number;
  configHash: string;
  language: string;
  projectContextHash: string;
  workspaceContextHash: string;
  cacheKind?: 'syntax' | 'resolution';
  payloadVersion?: number;
}

export function analysisCacheKey(input: AnalysisCacheKeyInput): string {
  const raw = JSON.stringify({
    v: 3,
    cache_kind: input.cacheKind ?? 'syntax',
    payload_version: input.payloadVersion ?? 1,
    content_hash: input.contentHash,
    provider_id: input.providerId,
    provider_version: input.providerVersion,
    provider_fingerprint: input.providerFingerprint,
    protocol_version: input.protocolVersion,
    config_hash: input.configHash,
    language: input.language,
    project_context_hash: input.projectContextHash,
    workspace_context_hash: input.workspaceContextHash,
  });
  return createHash('sha256').update(raw).digest('hex');
}

export interface AnalysisCacheHit {
  payloadJson: string;
  payloadBytes: number;
}

export class ArchitectureAnalysisCache {
  constructor(private readonly db: DatabaseSync) {}

  get(cacheKey: string): AnalysisCacheHit | null {
    const row = this.db
      .prepare('SELECT payload_json, payload_bytes FROM analysis_cache WHERE cache_key = ?')
      .get(cacheKey) as { payload_json?: string; payload_bytes?: number } | undefined;
    if (!row?.payload_json) return null;
    this.touch(cacheKey);
    return { payloadJson: row.payload_json, payloadBytes: Number(row.payload_bytes ?? 0) };
  }

  touch(cacheKey: string): void {
    this.db
      .prepare('UPDATE analysis_cache SET last_used_at = ? WHERE cache_key = ?')
      .run(new Date().toISOString(), cacheKey);
  }

  pin(cacheKey: string): void {
    this.db.prepare('UPDATE analysis_cache SET pinned = 1 WHERE cache_key = ?').run(cacheKey);
  }

  unpin(cacheKey: string): void {
    this.db.prepare('UPDATE analysis_cache SET pinned = 0 WHERE cache_key = ?').run(cacheKey);
  }

  setPinned(cacheKey: string, pinned: boolean): void {
    this.db.prepare('UPDATE analysis_cache SET pinned = ? WHERE cache_key = ?').run(pinned ? 1 : 0, cacheKey);
  }

  set(cacheKey: string, meta: {
    contentHash: string;
    providerId: string;
    providerVersion: string;
    configHash: string;
    language: string;
    cacheKind?: 'syntax' | 'resolution';
    payloadVersion?: number;
  }, payloadJson: string): void {
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO analysis_cache
           (cache_key, content_hash, provider_id, provider_version, config_hash, language, payload_json, payload_bytes, created_at, last_used_at, cache_kind, payload_version)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(cache_key) DO UPDATE SET
           payload_json = excluded.payload_json, payload_bytes = excluded.payload_bytes, last_used_at = excluded.last_used_at,
           cache_kind = excluded.cache_kind, payload_version = excluded.payload_version`,
      )
      .run(
        cacheKey,
        meta.contentHash,
        meta.providerId,
        meta.providerVersion,
        meta.configHash,
        meta.language,
        payloadJson,
        Buffer.byteLength(payloadJson, 'utf8'),
        now,
        now,
        meta.cacheKind ?? 'syntax',
        meta.payloadVersion ?? 1,
      );
  }

  totalBytes(): number {
    const row = this.db.prepare('SELECT COALESCE(SUM(payload_bytes), 0) AS total FROM analysis_cache').get() as {
      total?: number;
    };
    return Number(row?.total ?? 0);
  }

  prune(maxBytes: number): number {
    let total = this.totalBytes();
    if (total <= maxBytes) return 0;
    let removed = 0;
    const rows = this.db
      .prepare('SELECT cache_key, payload_bytes FROM analysis_cache WHERE pinned = 0 ORDER BY last_used_at ASC, cache_key ASC')
      .all() as { cache_key: string; payload_bytes: number }[];
    const del = this.db.prepare('DELETE FROM analysis_cache WHERE cache_key = ?');
    for (const row of rows) {
      if (total <= maxBytes) break;
      del.run(row.cache_key);
      total -= Number(row.payload_bytes);
      removed += 1;
    }
    return removed;
  }
}
