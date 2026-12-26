import type { DatabaseSync } from 'node:sqlite';
import type { ArchitectureContract, ArchitectureModule, ArchitectureRule } from '@weavecode/core';
import type { CheckResponse } from '../../rules/engine.js';
import { moduleForFile } from '../../graph-grouping.js';
import {
  DEFAULT_HEALTH_THRESHOLDS,
  type HealthContext,
  type HealthEdgeFact,
  type HealthMetricThresholds,
  type HealthSnapshotStats,
} from './model.js';

export function loadSnapshotEdges(db: DatabaseSync, snapshotId: string): HealthEdgeFact[] {
  const symbols = db
    .prepare('SELECT stable_symbol_key, file_path FROM symbols WHERE snapshot_id = ?')
    .all(snapshotId) as Array<{ stable_symbol_key: string; file_path: string }>;
  const fileByKey = new Map(symbols.map((row) => [row.stable_symbol_key, row.file_path]));
  const rows = db
    .prepare(
      `SELECT from_symbol_key, to_symbol_key, to_ref, relation,
              resolution_status, origin, evidence_id
       FROM edges NOT INDEXED
       WHERE snapshot_id = ?`,
    )
    .all(snapshotId) as Array<{
    from_symbol_key: string;
    to_symbol_key: string | null;
    to_ref: string | null;
    relation: string;
    resolution_status: string;
    origin: string | null;
    evidence_id: string | null;
  }>;
  return rows.map((row) => ({
    from_file: fileByKey.get(row.from_symbol_key) ?? null,
    to_file: row.to_symbol_key ? fileByKey.get(row.to_symbol_key) ?? null : null,
    to_ref: row.to_ref,
    relation: row.relation,
    resolution_status: row.resolution_status,
    origin: row.origin,
    evidence_id: row.evidence_id,
  }));
}

export function presentFilesOf(db: DatabaseSync, snapshotId: string | null): string[] {
  if (!snapshotId) return [];
  return (
    db
      .prepare(
        "SELECT file_path FROM snapshot_files WHERE snapshot_id = ? AND file_status = 'present' ORDER BY file_path",
      )
      .all(snapshotId) as Array<{ file_path: string }>
  ).map((row) => row.file_path);
}

function parseStats(raw: unknown): HealthSnapshotStats {
  if (typeof raw !== 'string' || !raw) return {};
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const pick = (key: string): number | undefined =>
      typeof parsed[key] === 'number' && Number.isFinite(parsed[key]) ? (parsed[key] as number) : undefined;
    return {
      filesDiscovered: pick('filesDiscovered'),
      filesIndexed: pick('filesIndexed'),
      filesParsed: pick('filesParsed'),
      filesFailed: pick('filesFailed'),
      filesSkipped: pick('filesSkipped'),
      filesReused: pick('filesReused'),
    };
  } catch {
    return {};
  }
}

export function createHealthContext(
  db: DatabaseSync,
  snapshotId: string | null,
  knowledge: {
    modules: ArchitectureModule[];
    rules: ArchitectureRule[];
    contracts: ArchitectureContract[];
  },
  projectRoot?: string,
  opts: {
    ruleCheck?: CheckResponse | null;
    thresholds?: Record<string, HealthMetricThresholds>;
    workspaceId?: string;
  } = {},
): HealthContext {
  let workspaceId = opts.workspaceId ?? null;
  let stats: HealthSnapshotStats = {};
  let previousSnapshotId: string | null = null;
  if (snapshotId) {
    const current = db
      .prepare(
        `SELECT snapshot_id, workspace_id, stats_json
         FROM index_snapshots
         WHERE COALESCE(storage_snapshot_id, snapshot_id) = ?
         ORDER BY created_at DESC LIMIT 1`,
      )
      .get(snapshotId) as
      | { snapshot_id?: string; workspace_id?: string; stats_json?: string | null }
      | undefined;
    workspaceId = workspaceId ?? current?.workspace_id ?? null;
    stats = parseStats(current?.stats_json);
    if (workspaceId) {
      const previous = db
        .prepare(
          `SELECT COALESCE(storage_snapshot_id, snapshot_id) AS data_id
           FROM index_snapshots
           WHERE workspace_id = ?
             AND status IN ('ready', 'partial')
             AND COALESCE(storage_snapshot_id, snapshot_id) <> ?
           ORDER BY COALESCE(completed_at, created_at) DESC LIMIT 1`,
        )
        .get(workspaceId, snapshotId) as { data_id?: string } | undefined;
      previousSnapshotId = previous?.data_id ?? null;
    }
  }
  const presentFileCount = snapshotId
    ? Number(
        (
          db
            .prepare(
              "SELECT COUNT(*) AS n FROM snapshot_files WHERE snapshot_id = ? AND file_status = 'present'",
            )
            .get(snapshotId) as { n?: number } | undefined
        )?.n ?? 0,
      )
    : 0;
  return {
    db,
    snapshotId,
    workspaceId,
    projectRoot,
    knowledge,
    ruleCheck: opts.ruleCheck ?? null,
    thresholds: { ...DEFAULT_HEALTH_THRESHOLDS, ...(opts.thresholds ?? {}) },
    edges: snapshotId ? loadSnapshotEdges(db, snapshotId) : [],
    presentFileCount,
    snapshotStats: stats,
    previousSnapshotId,
  };
}

export function moduleOf(ctx: HealthContext, file: string | null): ArchitectureModule | null {
  if (!file) return null;
  return moduleForFile(file, ctx.knowledge.modules);
}

export interface CrossModuleEdge {
  fromFile: string;
  toFile: string;
  toRef: string | null;
  fromModule: ArchitectureModule;
  toModule: ArchitectureModule;
  evidenceId: string | null;
}

export function crossModuleEdges(ctx: HealthContext, edges: HealthEdgeFact[] = ctx.edges): CrossModuleEdge[] {
  const out: CrossModuleEdge[] = [];
  for (const edge of edges) {
    if (edge.resolution_status !== 'resolved') continue;
    if (!edge.from_file || !edge.to_file) continue;
    if (edge.origin === 'documentation') continue;
    if (edge.relation === 'registers') continue;
    const fromModule = moduleOf(ctx, edge.from_file);
    const toModule = moduleOf(ctx, edge.to_file);
    if (!fromModule || !toModule || fromModule.id === toModule.id) continue;
    out.push({
      fromFile: edge.from_file,
      toFile: edge.to_file,
      toRef: edge.to_ref,
      fromModule,
      toModule,
      evidenceId: edge.evidence_id,
    });
  }
  return out;
}
