import { createHash } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { PendingEdit } from '../auto-index.js';
import { isInsideRoot } from '../baseline/scan-files.js';

export type FreshnessState = 'fresh' | 'stale' | 'indexing' | 'degraded' | 'unknown';

export interface FreshnessReport {
  state: FreshnessState;
  stale: boolean;
  reason: string | null;
  pendingFiles: PendingEdit[];
  pendingCount: number;
  changedFiles: string[];
  changedCount: number;
  uncheckedFiles: string[];
  uncheckedCount: number;
  oldestEditAgeMs: number | null;
  checkedAt: string;
}

const MAX_FRESHNESS_FILES = 100;
const MAX_VERIFY_FILES = 50;
const MAX_VERIFY_BYTES = 4 * 1024 * 1024;
const VERIFY_BUDGET_MS = 200;
const REFERENCE_KEYS = new Set([
  'filePath',
  'file_path',
  'fromFile',
  'toFile',
  'file',
  'sourceFile',
  'targetFile',
  'path',
]);

export function buildFreshnessReport(input: {
  activeSnapshotId: string | null;
  pendingFiles: PendingEdit[];
  changedFiles?: string[];
  uncheckedFiles?: string[];
  inflight?: boolean;
  watcherDegraded?: string | null;
  reconcileStale?: boolean;
  checkedAt?: number;
}): FreshnessReport {
  const pendingCount = input.pendingFiles.length;
  const changedCount = input.changedFiles?.length ?? 0;
  const uncheckedCount = input.uncheckedFiles?.length ?? 0;
  const pendingFiles = input.pendingFiles.slice(0, MAX_FRESHNESS_FILES);
  const changedFiles = (input.changedFiles ?? []).slice(0, MAX_FRESHNESS_FILES);
  const uncheckedFiles = (input.uncheckedFiles ?? []).slice(0, MAX_FRESHNESS_FILES);
  let state: FreshnessState = 'fresh';
  let reason: string | null = null;
  if (!input.activeSnapshotId) {
    state = 'unknown';
    reason = 'no-snapshot';
  } else if (input.watcherDegraded) {
    state = 'degraded';
    reason = input.watcherDegraded;
  } else if (input.reconcileStale) {
    state = 'stale';
    reason = 'index-stale';
  } else if (pendingCount > 0 || changedCount > 0 || uncheckedCount > 0 || input.inflight) {
    const indexing = Boolean(input.inflight) || pendingFiles.some((item) => item.indexing);
    state = indexing ? 'indexing' : 'stale';
    reason = pendingCount > 0 ? 'files-pending' : changedCount > 0 ? 'files-changed' : uncheckedCount > 0 ? 'files-unchecked' : 'indexing';
  }
  const oldestEditAt = pendingFiles.reduce<number | null>(
    (min, item) => (min === null || item.firstSeenMs < min ? item.firstSeenMs : min),
    null,
  );
  const now = input.checkedAt ?? Date.now();
  return {
    state,
    stale: state === 'stale' || state === 'indexing' || state === 'degraded',
    reason,
    pendingFiles,
    pendingCount,
    changedFiles,
    changedCount,
    uncheckedFiles,
    uncheckedCount,
    oldestEditAgeMs: oldestEditAt === null ? null : Math.max(0, now - oldestEditAt),
    checkedAt: new Date(now).toISOString(),
  };
}

function normalizeReferencedPath(raw: string): string | null {
  let value = raw.trim().replaceAll('\\', '/');
  if (!value || value.startsWith('/') || /^[a-zA-Z]:/.test(value) || value.includes('://')) return null;
  value = value.replace(/^\.\//, '').replace(/:\d+(?::\d+)?$/, '');
  if (!value || value.includes('\0')) return null;
  const parts = value.split('/');
  if (parts.some((part) => part === '..' || part === '.' || part === '')) return null;
  return value;
}

export function collectReferencedFiles(value: unknown, out = new Set<string>(), depth = 0): string[] {
  if (depth > 10 || out.size >= MAX_VERIFY_FILES * 2) return [...out];
  if (typeof value === 'string') return [...out];
  if (Array.isArray(value)) {
    for (const item of value) collectReferencedFiles(item, out, depth + 1);
    return [...out];
  }
  if (!value || typeof value !== 'object') return [...out];
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    if (key === 'freshness') continue;
    if (key === 'files' && Array.isArray(item)) {
      for (const entry of item) {
        if (typeof entry === 'string') {
          const rel = normalizeReferencedPath(entry);
          if (rel) out.add(rel);
        }
      }
      continue;
    }
    if (REFERENCE_KEYS.has(key) && typeof item === 'string') {
      const rel = normalizeReferencedPath(item);
      if (rel) out.add(rel);
      continue;
    }
    if (item && typeof item === 'object') collectReferencedFiles(item, out, depth + 1);
  }
  return [...out];
}

interface SnapshotFileRow {
  file_path: string;
  blob_hash: string;
  size_bytes: number;
  metrics_json: string | null;
}

function indexedMtimeOf(metricsJson: string | null): number | null {
  if (!metricsJson) return null;
  try {
    const parsed = JSON.parse(metricsJson) as { mtimeMs?: unknown };
    return typeof parsed.mtimeMs === 'number' && Number.isFinite(parsed.mtimeMs) ? parsed.mtimeMs : null;
  } catch {
    return null;
  }
}

export async function verifyReferencedPaths(
  db: DatabaseSync,
  snapshotId: string,
  projectRoot: string,
  inputCandidates: readonly string[],
  budget: { maxFiles?: number; maxBytes?: number; maxMs?: number } = {},
): Promise<{ changedFiles: string[]; uncheckedFiles: string[] }> {
  const candidates = inputCandidates.slice(0, budget.maxFiles ?? MAX_VERIFY_FILES);
  if (candidates.length === 0) return { changedFiles: [], uncheckedFiles: [] };
  const placeholders = candidates.map(() => '?').join(',');
  const rows = db
    .prepare(
      `SELECT file_path, blob_hash, size_bytes, metrics_json
         FROM snapshot_files
        WHERE snapshot_id = ? AND file_status = 'present' AND file_path IN (${placeholders})`,
    )
    .all(snapshotId, ...candidates) as unknown as SnapshotFileRow[];
  const byPath = new Map(rows.map((row) => [row.file_path, row]));
  const changedFiles: string[] = [];
  const uncheckedFiles: string[] = [];
  const maxBytes = budget.maxBytes ?? MAX_VERIFY_BYTES;
  const deadline = Date.now() + (budget.maxMs ?? VERIFY_BUDGET_MS);
  let bytes = 0;
  for (const rel of candidates) {
    if (Date.now() > deadline) {
      uncheckedFiles.push(rel);
      continue;
    }
    const row = byPath.get(rel);
    if (!row) continue;
    const abs = path.resolve(projectRoot, rel);
    if (!isInsideRoot(abs, path.resolve(projectRoot))) {
      changedFiles.push(rel);
      continue;
    }
    try {
      const st = await stat(abs);
      if (!st.isFile()) {
        changedFiles.push(rel);
        continue;
      }
      const indexedMtime = indexedMtimeOf(row.metrics_json);
      if (indexedMtime !== null && st.size === row.size_bytes && Math.floor(st.mtimeMs) === Math.floor(indexedMtime)) {
        continue;
      }
      if (bytes + st.size > maxBytes) {
        uncheckedFiles.push(rel);
        continue;
      }
      const content = await readFile(abs);
      bytes += content.length;
      const digest = createHash('sha256').update(content).digest('hex');
      if (digest !== row.blob_hash) changedFiles.push(rel);
    } catch {
      changedFiles.push(rel);
    }
  }
  return { changedFiles, uncheckedFiles };
}

export async function verifyReferencedFiles(
  db: DatabaseSync,
  snapshotId: string,
  projectRoot: string,
  result: unknown,
  budget: { maxFiles?: number; maxBytes?: number; maxMs?: number } = {},
): Promise<{ changedFiles: string[]; uncheckedFiles: string[] }> {
  return verifyReferencedPaths(
    db,
    snapshotId,
    projectRoot,
    collectReferencedFiles(result),
    budget,
  );
}

function isFreshnessReport(value: unknown): value is FreshnessReport {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value) && typeof (value as { state?: unknown }).state === 'string';
}

function selectedFreshness(result: Record<string, unknown>): FreshnessReport | null {
  if (isFreshnessReport(result.freshness)) return result.freshness;
  const index = result.index;
  if (index && typeof index === 'object' && !Array.isArray(index) && isFreshnessReport((index as Record<string, unknown>).freshness)) {
    return (index as Record<string, unknown>).freshness as FreshnessReport;
  }
  const baseline = result.baseline;
  if (baseline && typeof baseline === 'object' && !Array.isArray(baseline) && isFreshnessReport((baseline as Record<string, unknown>).freshness)) {
    return (baseline as Record<string, unknown>).freshness as FreshnessReport;
  }
  return null;
}

export function formatArchitectureToolText(result: unknown): string {
  const json = JSON.stringify(result);
  if (!result || typeof result !== 'object' || Array.isArray(result)) return json;
  const freshness = selectedFreshness(result as Record<string, unknown>);
  if (!freshness) return json;
  const referenced = new Set(collectReferencedFiles(result));
  const referencedPending = freshness.pendingFiles.filter((item) => referenced.has(item.path));
  const referencedChanged = freshness.changedFiles.filter((file) => referenced.has(file));
  const unreferencedPending = freshness.pendingFiles.filter((item) => !referenced.has(item.path));
  const banners: string[] = [];
  if (freshness.state === 'degraded') {
    banners.push(
      `⚠️ Architecture auto-sync is degraded — live file watching stopped (${freshness.reason ?? 'unknown reason'}), so edited files are stale here. Read files directly to confirm current content.`,
    );
  }
  const affected = [
    ...referencedPending.map((item) => `  - ${item.path} (edited ${Math.max(0, Date.now() - item.lastSeenMs)}ms ago, ${item.indexing ? 'indexing in progress' : 'pending sync'})`),
    ...referencedChanged.map((file) => `  - ${file} (changed on disk after the last index sync)`),
  ];
  if (affected.length > 0) {
    banners.push(
      `⚠️ Some files referenced below were edited since the last index sync — their architecture entries may be stale:\n${affected.join('\n')}\nFor accurate content of those specific files, Read them directly. The rest of this response is fresh.`,
    );
  }
  const footers: string[] = [];
  if (unreferencedPending.length > 0) {
    const shown = unreferencedPending.slice(0, 5);
    const more = unreferencedPending.length > shown.length ? `\n  - …and ${unreferencedPending.length - shown.length} more` : '';
    footers.push(
      `(Note: ${unreferencedPending.length} file(s) elsewhere in this project are pending index sync but were not referenced above:\n${shown.map((item) => `  - ${item.path} (edited ${Math.max(0, Date.now() - item.lastSeenMs)}ms ago)`).join('\n')}${more})`,
    );
  }
  if (banners.length === 0 && footers.length === 0) return json;
  return `${[...banners, json, ...footers].join('\n\n')}`;
}
