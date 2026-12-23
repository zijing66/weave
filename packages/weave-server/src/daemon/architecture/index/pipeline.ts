import { readFile } from 'node:fs/promises';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { ProviderFileResult } from '@weavecode/core';
import { buildPackageGraph } from '../baseline/package-graph.js';
import { createWorkspaceReader } from '../baseline/scan-files.js';
import type { ArchitectureSettings } from '../../settings/schema.js';
import { ArchitectureAnalysisCache, analysisCacheKey } from '../persistence/analysis-cache.js';
import {
  ArchitectureSnapshotStore,
  type ProviderWriteMeta,
  type SnapshotStats,
} from '../persistence/snapshot-store.js';
import {
  BUILTIN_PROTOCOL_VERSION,
  BUILTIN_PROVIDER_ID,
  BUILTIN_PROVIDER_LANGUAGES,
  BUILTIN_PROVIDER_VERSION,
  isBasicLanguage,
  isBasicSourceFile,
  parseBasicFile,
} from '../providers/builtin-basic/index.js';
import { resolveProviderRuntime, providerSetHashOf, type ProviderRuntime } from '../providers/runtime.js';
import type { ValidatedProvider } from '../providers/provider-set.js';
import { discoverWorkspace, sha256Hex, type DiscoveredFile, type PreviousDiscoveredFile } from './discover.js';
import { yieldEventLoop } from '../persistence/writer.js';

export interface PipelineOptions {
  projectId: number;
  projectRoot: string;
  workspaceId?: string;
  settings: ArchitectureSettings;
  snapshotId?: string;
  mode?: 'incremental' | 'full';
  changedFiles?: readonly string[];
  refreshDiscovery?: boolean;
  signal?: AbortSignal;
  onProgress?: (progress: { stage: string; processed: number; total: number }) => void;
}

export interface PipelineResult {
  snapshotId: string;
  status: 'ready' | 'partial';
  stats: SnapshotStats;
  degradedReasons: string[];
}

function providerMetaOf(provider: ValidatedProvider | null): ProviderWriteMeta | undefined {
  if (!provider) return undefined;
  const level = provider.manifest.analysisLevel;
  return {
    id: provider.manifest.id,
    version: provider.packageVersion,
    analysisLevel: level,
    origin: level === 'static-semantic' ? 'compiler' : 'ast',
  };
}

export function architectureConfigHash(settings: ArchitectureSettings): string {
  return sha256Hex(
    JSON.stringify({
      provider: BUILTIN_PROVIDER_ID,
      version: BUILTIN_PROVIDER_VERSION,
      maxFileBytes: 1_048_576,
      location: settings.cache.location,
    }),
  );
}

interface PendingFile {
  file: DiscoveredFile;
  cacheKey: string;
  provider: ValidatedProvider | null;
}

export async function buildArchitectureSnapshot(
  db: DatabaseSync,
  opts: PipelineOptions,
): Promise<PipelineResult> {
  const startedAt = Date.now();
  const workspaceId = opts.workspaceId ?? 'baseline';
  const store = new ArchitectureSnapshotStore(db);
  const cache = new ArchitectureAnalysisCache(db);
  if (workspaceId === 'baseline') {
    store.ensureBaselineWorkspace(opts.projectId, path.resolve(opts.projectRoot).split(path.sep).join('/'));
  }
  const previous = store.activeSnapshot(workspaceId);
  let runtime: ProviderRuntime | null = null;
  let created = false;
  let snapshotId = opts.snapshotId ?? '';
  let bulkWal = false;
  try {
    runtime = await resolveProviderRuntime(opts.projectRoot, workspaceId, opts.settings.providers);
    const providerSetHash = providerSetHashOf(runtime.discovery.validated);
    const configHash = architectureConfigHash(opts.settings);

    opts.onProgress?.({ stage: 'discover', processed: 0, total: 0 });
    const previousFiles =
      previous && opts.mode !== 'full'
        ? new Map(
            (
              db
                .prepare(
                  `SELECT file_path, blob_hash, size_bytes, line_count, language, file_status, metrics_json
                   FROM snapshot_files WHERE snapshot_id = ?`,
                )
                .all(previous.snapshot_id) as Array<{
                file_path: string;
                blob_hash: string;
                size_bytes: number;
                line_count: number | null;
                language: string | null;
                file_status: DiscoveredFile['status'];
                metrics_json: string | null;
              }>
            ).map((row) => {
              let mtimeMs: number | undefined;
              if (row.metrics_json) {
                try {
                  const parsed = JSON.parse(row.metrics_json) as { mtimeMs?: unknown };
                  if (typeof parsed.mtimeMs === 'number' && Number.isFinite(parsed.mtimeMs)) mtimeMs = parsed.mtimeMs;
                } catch {
                  /* ignore corrupt metrics */
                }
              }
              return [
                row.file_path,
                {
                  blobHash: row.blob_hash,
                  sizeBytes: Number(row.size_bytes),
                  lineCount: row.line_count,
                  language: row.language,
                  status: row.file_status,
                  ...(mtimeMs !== undefined ? { mtimeMs } : {}),
                } satisfies PreviousDiscoveredFile,
              ] as const;
            }),
          )
        : undefined;
    const languageByExtension = new Map<string, string>();
    for (const provider of runtime.discovery.validated) {
      if (provider.diagnostic.status !== 'available' && provider.diagnostic.status !== 'degraded') continue;
      if (provider.manifest.languages.length !== 1) continue;
      const language = provider.manifest.languages[0]!.toLowerCase();
      for (const ext of provider.manifest.extensions) languageByExtension.set(ext.toLowerCase(), language);
    }
    const discovered = await discoverWorkspace(opts.projectRoot, {
      changedFiles: opts.changedFiles,
      refresh: opts.refreshDiscovery,
      previousFiles,
      languageByExtension,
    });
    opts.signal?.throwIfAborted();
    const prevCanReuse =
      opts.mode !== 'full' &&
      previous !== null &&
      previous.provider_set_hash === providerSetHash &&
      previous.config_hash === configHash;
    if (prevCanReuse && previous.manifest_hash === discovered.manifestHash) {
      store.touchWorkspace(workspaceId, discovered.git);
      const raw = previous.stats_json ? (JSON.parse(previous.stats_json) as Partial<SnapshotStats>) : {};
      const stats: SnapshotStats = {
        filesDiscovered: 0,
        filesIndexed: 0,
        filesParsed: 0,
        filesFailed: 0,
        filesSkipped: 0,
        filesReused: 0,
        cacheHits: 0,
        symbols: 0,
        edges: 0,
        evidence: 0,
        truncated: false,
        peakRssBytes: process.memoryUsage().rss,
        ...raw,
        durationMs: Date.now() - startedAt,
      };
      return {
        snapshotId: previous.snapshot_id,
        status: previous.status === 'partial' ? 'partial' : 'ready',
        stats,
        degradedReasons: previous.degraded_reasons_json
          ? (JSON.parse(previous.degraded_reasons_json) as string[])
          : [],
      };
    }

    db.exec('PRAGMA wal_autocheckpoint = 0');
    bulkWal = true;
    const createdBuilding = store.createBuilding({
      workspaceId,
      projectId: opts.projectId,
      manifestHash: discovered.manifestHash,
      providerSetHash,
      configHash,
      git: discovered.git,
      indexVersion: 1,
      snapshotId: opts.snapshotId,
    });
    snapshotId = createdBuilding.snapshotId;
    created = true;

    const stats: SnapshotStats = {
      filesDiscovered: discovered.files.length,
      filesIndexed: 0,
      filesParsed: 0,
      filesFailed: 0,
      filesSkipped: 0,
      filesReused: 0,
      cacheHits: 0,
      symbols: 0,
      edges: 0,
      evidence: 0,
      durationMs: 0,
      truncated: discovered.truncated,
      peakRssBytes: process.memoryUsage().rss,
    };
    let peakRss = stats.peakRssBytes;

    const fileSet = new Set(discovered.files.map((f) => f.file));
    const reader = await createWorkspaceReader(opts.projectRoot);
    const graph = await buildPackageGraph(
      discovered.files.filter((f) => f.status === 'present').map((f) => f.file),
      reader,
    );
    const aliases = graph.tsconfigAliases;
    const projectContextHash = sha256Hex(JSON.stringify(aliases));
    const prevFileStmt = prevCanReuse
      ? db.prepare(
          'SELECT blob_hash, language, file_status FROM snapshot_files WHERE snapshot_id = ? AND file_path = ?',
        )
      : null;
    const presentFiles = discovered.files.filter((f) => f.status === 'present');
    const workspaceFilesForProviders = presentFiles.map((f) => ({
      path: f.file,
      blobHash: f.blobHash,
      sizeBytes: f.sizeBytes,
    }));

    const pending: PendingFile[] = [];
    const pendingByProvider = new Map<string, { provider: ValidatedProvider; files: PendingFile[] }>();
    const CHUNK_SIZE = 25;
    const totalFiles = discovered.files.length;
    let completedFiles = 0;
    for (let offset = 0; offset < discovered.files.length; offset += CHUNK_SIZE) {
      opts.signal?.throwIfAborted();
      const chunk = discovered.files.slice(offset, offset + CHUNK_SIZE);
      const reusedPaths: string[] = [];
      const reusedMtimes = new Map<string, number>();
      store.transaction(() => {
        for (const file of chunk) {
          if (file.status !== 'present') {
            store.writeDiscoveredFile(snapshotId, file);
            stats.filesSkipped += 1;
            completedFiles += 1;
            continue;
          }
          stats.filesIndexed += 1;
          const extension = path.posix.extname(file.file).toLowerCase();
          const provider =
            file.language && runtime
              ? runtime.activeProviderForLanguage(file.language, extension)
              : null;
          const supportedByBuiltin = isBasicSourceFile(file.file) && isBasicLanguage(file.language);
          if (!provider && !supportedByBuiltin) {
            store.writeDiscoveredFile(snapshotId, file);
            completedFiles += 1;
            continue;
          }
          if (prevCanReuse && prevFileStmt) {
            const prevRow = prevFileStmt.get(previous!.snapshot_id, file.file) as
              | { blob_hash?: string; language?: string | null; file_status?: string }
              | undefined;
            if (
              prevRow &&
              prevRow.blob_hash === file.blobHash &&
              prevRow.language === file.language &&
              prevRow.file_status === 'present'
            ) {
              reusedPaths.push(file.file);
              if (file.mtimeMs !== undefined) reusedMtimes.set(file.file, file.mtimeMs);
              stats.filesReused += 1;
              completedFiles += 1;
              continue;
            }
          }
          const providerId = provider?.manifest.id ?? BUILTIN_PROVIDER_ID;
          const providerVersion = provider?.packageVersion ?? BUILTIN_PROVIDER_VERSION;
          const protocolVersion = provider?.manifest.protocolVersion ?? BUILTIN_PROTOCOL_VERSION;
          const cacheKey = analysisCacheKey({
            contentHash: file.blobHash,
            providerId,
            providerVersion,
            providerFingerprint: provider?.entryFingerprint ?? '',
            protocolVersion,
            configHash,
            language: file.language ?? 'unknown',
            projectContextHash,
            workspaceContextHash: 'baseline',
          });
          const hit = opts.mode === 'full' ? null : cache.get(cacheKey);
          if (hit) {
            try {
              const parsed = JSON.parse(hit.payloadJson) as ProviderFileResult;
              if (parsed.file === file.file && parsed.contentHash === file.blobHash) {
                const written = store.writeDiscoveredFile(snapshotId, file, parsed, providerMetaOf(provider));
                stats.cacheHits += 1;
                stats.filesReused += 1;
                stats.symbols += written.symbols;
                stats.edges += written.edges;
                stats.evidence += written.evidence;
                completedFiles += 1;
                continue;
              }
            } catch {
              /* bad cache payload falls through to parse */
            }
          }
          const entry: PendingFile = { file, cacheKey, provider };
          pending.push(entry);
          if (provider) {
            const key = provider.manifest.id;
            let group = pendingByProvider.get(key);
            if (!group) {
              group = { provider, files: [] };
              pendingByProvider.set(key, group);
            }
            group.files.push(entry);
          }
        }
        if (reusedPaths.length > 0) {
          const copied = store.copyFilesFromSnapshot(snapshotId, previous!.snapshot_id, reusedPaths, reusedMtimes);
          stats.symbols += copied.symbols;
          stats.edges += copied.edges;
          stats.evidence += copied.evidence;
        }
      });
      opts.onProgress?.({ stage: 'parse', processed: completedFiles, total: totalFiles });
      await yieldEventLoop();
    }

    const degraded = new Set<string>();
    let providerPartial = 0;
    const providerLanguages = new Set<string>();
    for (const provider of runtime.discovery.validated) {
      if (provider.diagnostic.status !== 'available') continue;
      for (const lang of provider.manifest.languages) providerLanguages.add(lang.toLowerCase());
    }
    const basicLanguages = new Set<string>(BUILTIN_PROVIDER_LANGUAGES.map((lang) => lang.toLowerCase()));
    const hasBasicFiles = presentFiles.some((f) => isBasicSourceFile(f.file) && isBasicLanguage(f.language));
    if (hasBasicFiles && ![...basicLanguages].some((lang) => providerLanguages.has(lang))) {
      degraded.add('semantic-provider-missing');
    }

    const processBuiltin = async (entry: PendingFile): Promise<void> => {
      try {
        const content = await readFile(path.join(opts.projectRoot, entry.file.file), 'utf-8');
        const parsed = parseBasicFile(entry.file.file, content, entry.file.blobHash, entry.file.language, {
          fileSet,
          aliases,
        });
        const written = store.writeDiscoveredFile(snapshotId, entry.file, parsed);
        stats.filesParsed += 1;
        stats.symbols += written.symbols;
        stats.edges += written.edges;
        stats.evidence += written.evidence;
        cache.set(
          entry.cacheKey,
          {
            contentHash: entry.file.blobHash,
            providerId: BUILTIN_PROVIDER_ID,
            providerVersion: BUILTIN_PROVIDER_VERSION,
            configHash,
            language: entry.file.language ?? 'unknown',
          },
          JSON.stringify(parsed),
        );
      } catch {
        stats.filesFailed += 1;
        store.writeDiscoveredFile(snapshotId, entry.file);
      }
      completedFiles += 1;
    };

    let parseIndex = 0;
    for (const entry of pending) {
      if (entry.provider) continue;
      opts.signal?.throwIfAborted();
      parseIndex += 1;
      if (parseIndex % 25 === 0) {
        opts.onProgress?.({ stage: 'parse', processed: completedFiles, total: totalFiles });
        await yieldEventLoop();
      }
      await processBuiltin(entry);
      peakRss = Math.max(peakRss, process.memoryUsage().rss);
    }
    if (pending.length > 0) {
      opts.onProgress?.({ stage: 'parse', processed: completedFiles, total: totalFiles });
    }

    for (const group of pendingByProvider.values()) {
      opts.signal?.throwIfAborted();
      const inputs = group.files.map((p) => ({
        file: p.file.file,
        contentHash: p.file.blobHash,
        language: p.file.language ?? 'unknown',
        sizeBytes: p.file.sizeBytes,
      }));
      const analyzed = await runtime.analyze(group.provider, inputs, workspaceFilesForProviders, opts.signal);
      for (const reason of analyzed.degraded) degraded.add(reason);
      const meta = providerMetaOf(group.provider);
      for (const entry of group.files) {
        opts.signal?.throwIfAborted();
        const parsed = analyzed.results.get(entry.file.file);
        if (parsed) {
          const written = store.writeDiscoveredFile(snapshotId, entry.file, parsed, meta);
          stats.filesParsed += 1;
          stats.symbols += written.symbols;
          stats.edges += written.edges;
          stats.evidence += written.evidence;
          completedFiles += 1;
          if (parsed.status === 'partial' || parsed.truncated) providerPartial += 1;
          cache.set(
            entry.cacheKey,
            {
              contentHash: entry.file.blobHash,
              providerId: group.provider.manifest.id,
              providerVersion: group.provider.packageVersion,
              configHash,
              language: entry.file.language ?? 'unknown',
            },
            JSON.stringify(parsed),
          );
        } else {
          degraded.add(`provider-failed:${group.provider.manifest.id}`);
          await processBuiltin(entry);
        }
        opts.onProgress?.({ stage: 'parse', processed: completedFiles, total: totalFiles });
        peakRss = Math.max(peakRss, process.memoryUsage().rss);
      }
    }

    if (discovered.truncated) degraded.add('file-limit');
    if (discovered.files.some((f) => f.status === 'skipped-binary')) degraded.add('binary-skipped');
    if (stats.filesFailed > 0) degraded.add('parse-failed-file');
    if (providerPartial > 0) degraded.add('parse-partial-file');
    stats.durationMs = Date.now() - startedAt;
    stats.peakRssBytes = Math.max(peakRss, process.memoryUsage().rss);
    const degradedReasons = [...degraded].sort();
    const status: 'ready' | 'partial' = degradedReasons.length > 0 ? 'partial' : 'ready';
    opts.onProgress?.({ stage: 'publish', processed: totalFiles, total: totalFiles });
    let workspaceChanges:
      | {
          workspaceId: string;
          baselineSnapshotId: string | null;
          rows: Array<{
            filePath: string;
            changeKind: 'added' | 'modified' | 'deleted' | 'renamed';
            oldPath?: string | null;
            oldBlobHash?: string | null;
            newBlobHash?: string | null;
          }>;
        }
      | undefined;
    if (workspaceId !== 'baseline') {
      const baseline = store.activeSnapshot('baseline');
      const baseRows = baseline
        ? (db.prepare("SELECT file_path, blob_hash FROM snapshot_files WHERE snapshot_id = ? AND file_status = 'present'").all(baseline.snapshot_id) as Array<{ file_path: string; blob_hash: string }>)
        : [];
      const baseMap = new Map(baseRows.map((r) => [r.file_path, r.blob_hash]));
      const newMap = new Map(
        discovered.files.filter((f) => f.status === 'present').map((f) => [f.file, f.blobHash]),
      );
      const rows: NonNullable<typeof workspaceChanges>['rows'] = [];
      const added: Array<{ file: string; hash: string }> = [];
      for (const [file, hash] of newMap) {
        const old = baseMap.get(file);
        if (old === undefined) added.push({ file, hash });
        else if (old !== hash) rows.push({ filePath: file, changeKind: 'modified', oldBlobHash: old, newBlobHash: hash });
      }
      const removed: Array<{ file: string; hash: string }> = [];
      for (const [file, hash] of baseMap) {
        if (!newMap.has(file)) removed.push({ file, hash });
      }
      const renamedFrom = new Set<string>();
      for (const a of added) {
        const match = removed.find((r) => r.hash === a.hash && !renamedFrom.has(r.file));
        if (match) {
          renamedFrom.add(match.file);
          rows.push({ filePath: a.file, changeKind: 'renamed', oldPath: match.file, oldBlobHash: match.hash, newBlobHash: a.hash });
        } else {
          rows.push({ filePath: a.file, changeKind: 'added', newBlobHash: a.hash });
        }
      }
      for (const r of removed) {
        if (!renamedFrom.has(r.file)) rows.push({ filePath: r.file, changeKind: 'deleted', oldBlobHash: r.hash });
      }
      rows.sort((a, b) => a.filePath.localeCompare(b.filePath));
      workspaceChanges = { workspaceId, baselineSnapshotId: baseline?.snapshot_id ?? null, rows };
    }
    const published = store.publish(snapshotId, status, stats, degradedReasons, discovered.git, workspaceChanges);
    if (!published) throw new Error('snapshot publish failed (status changed)');
    store.applyRetention(2);
    cache.prune(opts.settings.cache.analysisMaxBytes);
    return { snapshotId, status, stats, degradedReasons };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const reason = opts.signal?.aborted ? 'cancelled' : message;
    if (created && snapshotId) {
      try {
        store.fail(snapshotId, reason);
      } catch {
        /* best-effort */
      }
    }
    throw err;
  } finally {
    await runtime?.close().catch(() => undefined);
    if (bulkWal) {
      try {
        db.exec('PRAGMA wal_autocheckpoint = 1000');
        db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
      } catch {
        /* 缓存库 checkpoint 失败不拦结果，下次提交自会再试 */
      }
    }
  }
}

export function isBasicSource(file: string): boolean {
  return isBasicSourceFile(file);
}

export type { DiscoveredFile };
