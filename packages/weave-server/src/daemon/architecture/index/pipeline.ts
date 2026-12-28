import { readFile } from 'node:fs/promises';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { ProviderFileResult } from '@weavecode/core';
import { languageForExtension, mergeLanguageExtensions, providerInstallCommandForLanguage } from '@weavecode/core';
import { buildPackageGraph } from '../baseline/package-graph.js';
import { createWorkspaceReader } from '../baseline/scan-files.js';
import type { ArchitectureSettings } from '../../settings/schema.js';
import { ArchitectureAnalysisCache, analysisCacheKey } from '../persistence/analysis-cache.js';
import { openArchitectureCacheDatabase } from '../persistence/database.js';
import {
  ArchitectureSnapshotStore,
  type ProviderWriteMeta,
  type SnapshotStats,
} from '../persistence/snapshot-store.js';
import { resolveProviderRuntime, providerSetHashOf, type ProviderRuntime } from '../providers/runtime.js';
import type { ProviderPool } from '../providers/provider-pool.js';
import type { ValidatedProvider } from '../providers/provider-set.js';
import { validateProviderFileResult } from '../providers/normalizer.js';
import {
  DOCUMENT_PROVIDER_ID,
  DOCUMENT_PROVIDER_VERSION,
  isDocumentFile,
  parseMarkdownFile,
} from '../providers/builtin-document/markdown.js';
import { resolveDocumentReferences } from '../persistence/document-resolver.js';
import { resolveSyntaxCallReferences } from '../persistence/syntax-call-resolver.js';
import { resolveModuleReferences } from '../persistence/module-reference-resolver.js';
import { resolveExplicitContracts } from '../persistence/contract-linker.js';
import { discoverWorkspace, sha256Hex, snapshotPreviousFiles, type DiscoveredFile } from './discover.js';
import { WriteQueue, yieldEventLoop } from '../persistence/writer.js';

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
  writer?: WriteQueue;
  providerPool?: ProviderPool;
  cache?: ArchitectureAnalysisCache;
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
  const origin =
    provider.manifest.transport === 'lsp'
      ? 'lsp'
      : level === 'static-semantic'
        ? 'compiler'
        : level === 'build-aware'
          ? 'build'
          : level === 'runtime-evidence'
            ? 'runtime'
            : 'ast';
  return {
    id: provider.manifest.id,
    version: provider.packageVersion,
    analysisLevel: level,
    origin,
  };
}

function builtinWriteMetaFor(file: DiscoveredFile): ProviderWriteMeta | undefined {
  if (!isDocumentFile(file.file, file.language)) return undefined;
  return {
    id: DOCUMENT_PROVIDER_ID,
    version: DOCUMENT_PROVIDER_VERSION,
    analysisLevel: 'syntax',
    origin: 'documentation',
  };
}

export function architectureConfigHash(settings: ArchitectureSettings): string {
  const providers = settings.providers;
  return sha256Hex(
    JSON.stringify({
      maxFileBytes: 1_048_576,
      providers: {
        extraPaths: [...(providers?.extraPaths ?? [])].sort(),
        extraPackages: [...(providers?.extraPackages ?? [])].sort(),
        disabled: [...(providers?.disabled ?? [])].sort(),
        devWatch: providers?.devWatch === true,
        languageOverrides: Object.fromEntries(
          Object.entries(providers?.languageOverrides ?? {})
            .map(([language, ids]) => [language.toLowerCase(), [...ids]] as [string, string[]])
            .sort((a, b) => a[0].localeCompare(b[0])),
        ),
      },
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
  const ownedCache = opts.cache ? null : openArchitectureCacheDatabase(':memory:');
  const cache = opts.cache ?? new ArchitectureAnalysisCache(ownedCache!.db);
  cache.clearPinned();
  const writer = opts.writer ?? new WriteQueue();
  const pinnedCacheKeys = new Set<string>();
  if (workspaceId === 'baseline') {
    store.ensureBaselineWorkspace(opts.projectId, path.resolve(opts.projectRoot).split(path.sep).join('/'));
  }
  const previous = store.activeSnapshot(workspaceId);
  let runtime: ProviderRuntime | null = null;
  let releaseRuntime: (() => void) | null = null;
  let created = false;
  let snapshotId = opts.snapshotId ?? '';
  let bulkWal = false;
  try {
    if (opts.providerPool) {
      const lease = await opts.providerPool.acquire(opts.projectRoot, workspaceId, opts.settings.providers);
      runtime = lease.runtime;
      releaseRuntime = lease.release;
    } else {
      runtime = await resolveProviderRuntime(opts.projectRoot, workspaceId, opts.settings.providers);
    }
    const providerSetHash = providerSetHashOf(runtime.discovery.validated);
    const usableProviders = runtime.discovery.validated.filter(
      (provider) => provider.diagnostic.status === 'available' || provider.diagnostic.status === 'degraded',
    );
    if (usableProviders.length === 0) {
      throw new Error('provider-required: install at least one language provider before indexing');
    }
    const configHash = architectureConfigHash(opts.settings);

    opts.onProgress?.({ stage: 'discover', processed: 0, total: 0 });
    const previousFiles =
      previous && opts.mode !== 'full'
        ? snapshotPreviousFiles(db, previous.snapshot_id)
        : undefined;
    const manifestMappings: Array<Record<string, string[]>> = [];
    for (const provider of runtime.discovery.validated) {
      if (provider.diagnostic.status !== 'available' && provider.diagnostic.status !== 'degraded') continue;
      const byLanguage = provider.manifest.extensionsByLanguage;
      if (byLanguage) {
        manifestMappings.push(byLanguage);
        continue;
      }
      const [onlyLanguage, ...otherLanguages] = provider.manifest.languages;
      if (onlyLanguage && otherLanguages.length === 0) {
        manifestMappings.push({
          [onlyLanguage.toLowerCase()]: [...provider.manifest.extensions],
        });
        continue;
      }
      const inferred: Record<string, string[]> = {};
      const declared = new Set(provider.manifest.languages.map((l) => l.toLowerCase()));
      for (const ext of provider.manifest.extensions) {
        const language = languageForExtension(ext);
        if (!language || !declared.has(language)) continue;
        (inferred[language] ??= []).push(ext.toLowerCase());
      }
      if (Object.keys(inferred).length > 0) manifestMappings.push(inferred);
    }
    const languageByExtension = mergeLanguageExtensions(manifestMappings);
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
    const languagesChanged = previousFiles
      ? discovered.files.some((file) => {
          if (file.status !== 'present') return false;
          const prev = previousFiles.get(file.file);
          return !prev || prev.language !== file.language;
        })
      : false;
    if (prevCanReuse && previous.manifest_hash === discovered.manifestHash && !languagesChanged) {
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
        snapshotId: previous.public_snapshot_id ?? previous.snapshot_id,
        status: previous.status === 'partial' ? 'partial' : 'ready',
        stats,
        degradedReasons: previous.degraded_reasons_json
          ? (JSON.parse(previous.degraded_reasons_json) as string[])
          : [],
      };
    }

    await writer.enqueue(() => db.exec('PRAGMA wal_autocheckpoint = 16384'));
    bulkWal = true;
    const createdBuilding = await writer.enqueue(() => store.createBuilding({
      workspaceId,
      projectId: opts.projectId,
      manifestHash: discovered.manifestHash,
      providerSetHash,
      configHash,
      git: discovered.git,
      indexVersion: 1,
      snapshotId: opts.snapshotId,
    }));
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
    const configDigest = discovered.files
      .filter(
        (f) =>
          f.status === 'present' &&
          /(?:^|\/)(?:package\.json|go\.mod|go\.sum|Cargo\.toml|compile_commands\.json|pom\.xml|build\.gradle(?:\.kts)?|[^/]+\.csproj)$/.test(
            f.file,
          ),
      )
      .map((f) => [f.file, f.blobHash])
      .sort((a, b) => String(a[0]).localeCompare(String(b[0])));
    const projectContextHash = sha256Hex(JSON.stringify({ aliases, configDigest }));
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
    const deletedFiles = previous
      ? (
          db
            .prepare(
              "SELECT file_path FROM snapshot_files WHERE snapshot_id = ? AND file_status = 'present'",
            )
            .all(previous.snapshot_id) as Array<{ file_path: string }>
        )
          .map((r) => r.file_path)
          .filter((file) => !fileSet.has(file))
      : [];

    const changedSincePrevious = new Set<string>();
    if (previous && prevCanReuse && previousFiles) {
      for (const file of presentFiles) {
        const prev = previousFiles.get(file.file);
        if (!prev || prev.blobHash !== file.blobHash || prev.language !== file.language) {
          changedSincePrevious.add(file.file);
        }
      }
      for (const file of deletedFiles) changedSincePrevious.add(file);
    }
    const invalidatedConsumers = new Set<string>();
    if (previous && changedSincePrevious.size > 0) {
      const prevId = previous.snapshot_id;
      const chunks = (items: string[]): string[][] => {
        const out: string[][] = [];
        for (let i = 0; i < items.length; i += 400) out.push(items.slice(i, i + 400));
        return out;
      };
      const changedList = [...changedSincePrevious];
      const targetKeys: string[] = [];
      const changedNames = new Set<string>();
      for (const keyChunk of chunks(changedList)) {
        const rows = db
          .prepare(
            `SELECT stable_symbol_key, name, kind FROM symbols WHERE snapshot_id = ? AND file_path IN (${keyChunk.map(() => '?').join(',')})`,
          )
          .all(prevId, ...keyChunk) as Array<{ stable_symbol_key: string; name: string; kind: string }>;
        for (const row of rows) {
          targetKeys.push(row.stable_symbol_key);
          if (row.kind !== 'module' && row.name) changedNames.add(row.name);
        }
      }
      const specifiers = new Set<string>();
      const addSpecifierVariants = (value: string): void => {
        if (!value) return;
        const normalized = value.replace(/\\/g, '/').replace(/^\.\//, '');
        if (!normalized) return;
        specifiers.add(value);
        specifiers.add(normalized);
        const withoutExt = normalized.replace(/\.[^/.]+$/, '');
        if (withoutExt) specifiers.add(withoutExt);
        const parts = normalized.split('/');
        const base = parts[parts.length - 1] ?? normalized;
        const baseWithoutExt = base.replace(/\.[^/.]+$/, '');
        if (base) {
          specifiers.add(base);
          specifiers.add('./' + base);
        }
        if (baseWithoutExt) {
          specifiers.add(baseWithoutExt);
          specifiers.add('./' + baseWithoutExt);
        }
      };
      for (const file of changedList) addSpecifierVariants(file);
      const namesList = [...changedNames];
      for (const keyChunk of chunks(targetKeys)) {
        const rows = db
          .prepare(
            `SELECT DISTINCT fs.file_path AS from_file
             FROM edges e
             JOIN symbols fs ON fs.snapshot_id = e.snapshot_id AND fs.stable_symbol_key = e.from_symbol_key
             WHERE e.snapshot_id = ? AND e.to_symbol_key IN (${keyChunk.map(() => '?').join(',')})`,
          )
          .all(prevId, ...keyChunk) as Array<{ from_file: string }>;
        for (const row of rows) invalidatedConsumers.add(row.from_file);
      }
      for (const nameChunk of chunks(namesList)) {
        const rows = db
          .prepare(
            `SELECT DISTINCT from_file FROM unresolved_refs
             WHERE snapshot_id = ? AND ref_name IN (${nameChunk.map(() => '?').join(',')})`,
          )
          .all(prevId, ...nameChunk) as Array<{ from_file: string }>;
        for (const row of rows) invalidatedConsumers.add(row.from_file);
      }
      const specList = [...specifiers];
      for (const specChunk of chunks(specList)) {
        const rows = db
          .prepare(
            `SELECT DISTINCT from_file FROM unresolved_refs
             WHERE snapshot_id = ? AND module_specifier IN (${specChunk.map(() => '?').join(',')})`,
          )
          .all(prevId, ...specChunk) as Array<{ from_file: string }>;
        for (const row of rows) invalidatedConsumers.add(row.from_file);
      }
      const importEdges = db
        .prepare(
          `SELECT DISTINCT fs.file_path AS from_file, e.to_ref AS to_ref
           FROM edges e
           JOIN symbols fs ON fs.snapshot_id = e.snapshot_id AND fs.stable_symbol_key = e.from_symbol_key
           WHERE e.snapshot_id = ? AND e.relation IN ('imports', 'loads-dynamically') AND e.to_ref IS NOT NULL`,
        )
        .all(prevId) as Array<{ from_file: string; to_ref: string }>;
      for (const row of importEdges) {
        if (specifiers.has(row.to_ref)) invalidatedConsumers.add(row.from_file);
        else {
          const normalized = row.to_ref.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\.[^/.]+$/, '');
          for (const spec of specList) {
            if (!spec.includes('/')) continue;
            if (normalized.endsWith('/' + spec) || spec.endsWith('/' + normalized)) {
              invalidatedConsumers.add(row.from_file);
              break;
            }
          }
        }
      }
      const pendingDocRows = db
        .prepare(
          `SELECT DISTINCT from_file FROM unresolved_refs
           WHERE snapshot_id = ? AND language = 'markdown' AND status IN ('pending', 'unresolved')`,
        )
        .all(prevId) as Array<{ from_file: string }>;
      for (const row of pendingDocRows) invalidatedConsumers.add(row.from_file);
      for (const file of changedSincePrevious) invalidatedConsumers.delete(file);
      for (const file of [...invalidatedConsumers]) {
        if (!fileSet.has(file)) invalidatedConsumers.delete(file);
      }
    }

    const pending: PendingFile[] = [];
    const pendingByProvider = new Map<string, { provider: ValidatedProvider; files: PendingFile[] }>();
    const missingProviderLanguages = new Set<string>();
    const documentDisabled = (opts.settings.providers?.disabled ?? []).includes(DOCUMENT_PROVIDER_ID);
    const allReusedPaths: string[] = [];
    const allReusedMtimes = new Map<string, number>();
    const CHUNK_SIZE = 25;
    const totalFiles = discovered.files.length;
    let completedFiles = 0;
    let reportedProcessed = 0;
    const emitParseProgress = (processed = completedFiles): void => {
      reportedProcessed = Math.max(reportedProcessed, Math.min(totalFiles, processed));
      opts.onProgress?.({ stage: 'parse', processed: reportedProcessed, total: totalFiles });
    };
    for (let offset = 0; offset < discovered.files.length; offset += CHUNK_SIZE) {
      opts.signal?.throwIfAborted();
      const chunk = discovered.files.slice(offset, offset + CHUNK_SIZE);
      const reusedPaths: string[] = [];
      await writer.enqueue(() => store.transaction(() => {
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
          const supportedByDocument = !documentDisabled && isDocumentFile(file.file, file.language);
          if (!provider && !supportedByDocument) {
            if (file.language && providerInstallCommandForLanguage(file.language)) {
              missingProviderLanguages.add(file.language.toLowerCase());
            }
            store.writeDiscoveredFile(snapshotId, file);
            completedFiles += 1;
            continue;
          }
          if (prevCanReuse && prevFileStmt && !invalidatedConsumers.has(file.file)) {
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
              if (file.mtimeMs !== undefined && file.mtimeMs !== previousFiles?.get(file.file)?.mtimeMs) {
                allReusedMtimes.set(file.file, file.mtimeMs);
              }
              stats.filesReused += 1;
              completedFiles += 1;
              continue;
            }
          }
          const docFile = !provider && supportedByDocument;
          if (!provider && !docFile) continue;
          const providerId = provider?.manifest.id ?? DOCUMENT_PROVIDER_ID;
          const providerVersion = provider?.packageVersion ?? DOCUMENT_PROVIDER_VERSION;
          const protocolVersion = provider?.manifest.protocolVersion ?? 1;
          const cacheKey = analysisCacheKey({
            contentHash: file.blobHash,
            providerId,
            providerVersion,
            providerFingerprint: provider?.entryFingerprint ?? '',
            protocolVersion,
            configHash,
            language: file.language ?? 'unknown',
            projectContextHash,
            workspaceContextHash:
              provider && provider.manifest.analysisLevel !== 'syntax'
                ? sha256Hex(JSON.stringify({ workspaceId }))
                : sha256Hex(JSON.stringify({ cacheKind: 'syntax' })),
          });
          const hit =
            opts.mode === 'full' || invalidatedConsumers.has(file.file) ? null : cache.get(cacheKey);
          if (hit) {
            try {
              const parsed = JSON.parse(hit.payloadJson) as ProviderFileResult;
              if (parsed.file === file.file && parsed.contentHash === file.blobHash) {
                const written = store.writeDiscoveredFile(
                  snapshotId,
                  file,
                  parsed,
                  provider ? providerMetaOf(provider) : builtinWriteMetaFor(file),
                );
                cache.pin(cacheKey);
                pinnedCacheKeys.add(cacheKey);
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
        if (reusedPaths.length > 0) allReusedPaths.push(...reusedPaths);
      }));
      emitParseProgress();
      await yieldEventLoop();
    }

    const degraded = new Set<string>();
    let providerPartial = 0;
    if (missingProviderLanguages.size > 0) {
      degraded.add('semantic-provider-missing');
    }

    const markUnparsed = async (entry: PendingFile, failed: boolean): Promise<void> => {
      if (failed) stats.filesFailed += 1;
      await writer.enqueue(() => store.writeDiscoveredFile(snapshotId, entry.file));
      completedFiles += 1;
    };

    const processDocument = async (entry: PendingFile): Promise<void> => {
      try {
        const content = await readFile(path.join(opts.projectRoot, entry.file.file), 'utf-8');
        const parsed = validateProviderFileResult(
          parseMarkdownFile(entry.file.file, content, entry.file.blobHash, entry.file.language, { fileSet }),
          entry.file.file,
          entry.file.blobHash,
          { analysisLevel: 'syntax', origin: 'documentation' },
        );
        const written = await writer.enqueue(() =>
          store.writeDiscoveredFile(snapshotId, entry.file, parsed, {
            id: DOCUMENT_PROVIDER_ID,
            version: DOCUMENT_PROVIDER_VERSION,
            analysisLevel: 'syntax',
            origin: 'documentation',
          }),
        );
        stats.filesParsed += 1;
        stats.symbols += written.symbols;
        stats.edges += written.edges;
        stats.evidence += written.evidence;
        await writer.enqueue(() => {
          cache.set(
            entry.cacheKey,
            {
              contentHash: entry.file.blobHash,
              providerId: DOCUMENT_PROVIDER_ID,
              providerVersion: DOCUMENT_PROVIDER_VERSION,
              configHash,
              language: entry.file.language ?? 'unknown',
            },
            JSON.stringify(parsed),
          );
          cache.pin(entry.cacheKey);
        });
        pinnedCacheKeys.add(entry.cacheKey);
        completedFiles += 1;
      } catch {
        await markUnparsed(entry, true);
      }
    };

    let parseIndex = 0;
    for (const entry of pending) {
      if (entry.provider) continue;
      opts.signal?.throwIfAborted();
      parseIndex += 1;
      if (parseIndex % 25 === 0) {
        emitParseProgress();
        await yieldEventLoop();
      }
      await processDocument(entry);
      peakRss = Math.max(peakRss, process.memoryUsage().rss);
    }
    if (pending.length > 0) {
      emitParseProgress();
    }

    for (const group of pendingByProvider.values()) {
      opts.signal?.throwIfAborted();
      const inputs = group.files.map((p) => ({
        file: p.file.file,
        contentHash: p.file.blobHash,
        language: p.file.language ?? 'unknown',
        sizeBytes: p.file.sizeBytes,
      }));
      const analyzed = await runtime.analyze(group.provider, inputs, workspaceFilesForProviders, opts.signal, {
        deleted: deletedFiles,
        reset: opts.mode === 'full',
        onProgress: (done) => {
          emitParseProgress(completedFiles + done);
        },
      });
      for (const reason of analyzed.degraded) degraded.add(reason);
      const meta = providerMetaOf(group.provider);
      const readyWrites: Array<{
        entry: PendingFile;
        parsed: ProviderFileResult;
        writeMeta: ProviderWriteMeta | undefined;
        providerMeta: { id: string; version: string; language: string; contentHash: string };
      }> = [];
      for (const entry of group.files) {
        opts.signal?.throwIfAborted();
        const parsed = analyzed.results.get(entry.file.file);
        if (parsed) {
          readyWrites.push({
            entry,
            parsed,
            writeMeta: meta,
            providerMeta: {
              id: group.provider.manifest.id,
              version: group.provider.packageVersion,
              language: entry.file.language ?? 'unknown',
              contentHash: entry.file.blobHash,
            },
          });
        } else {
          degraded.add(`provider-failed:${group.provider.manifest.id}`);
          let fallbackParsed: ProviderFileResult | undefined;
          let fallbackProvider: ValidatedProvider | undefined;
          const language = entry.file.language;
          const extension = path.posix.extname(entry.file.file).toLowerCase();
          const input = inputs[group.files.indexOf(entry)];
          if (runtime && language && input) {
            for (const candidate of runtime.candidatesForLanguage(language, extension)) {
              if (candidate.manifest.id === group.provider.manifest.id) continue;
              const alt = await runtime.analyze(candidate, [input], workspaceFilesForProviders, opts.signal, {
                deleted: deletedFiles,
                reset: opts.mode === 'full',
              });
              for (const reason of alt.degraded) degraded.add(reason);
              const altResult = alt.results.get(entry.file.file);
              if (altResult) {
                fallbackParsed = altResult;
                fallbackProvider = candidate;
                break;
              }
            }
          }
          if (fallbackParsed && fallbackProvider) {
            readyWrites.push({
              entry,
              parsed: fallbackParsed,
              writeMeta: providerMetaOf(fallbackProvider),
              providerMeta: {
                id: fallbackProvider.manifest.id,
                version: fallbackProvider.packageVersion,
                language: entry.file.language ?? 'unknown',
                contentHash: entry.file.blobHash,
              },
            });
          } else {
            await markUnparsed(entry, false);
          }
        }
        emitParseProgress(completedFiles + readyWrites.length);
        peakRss = Math.max(peakRss, process.memoryUsage().rss);
      }
      if (readyWrites.length > 0) {
        await writer.enqueue(() =>
          store.transaction(() => {
            for (const item of readyWrites) {
              const written = store.writeDiscoveredFile(snapshotId, item.entry.file, item.parsed, item.writeMeta);
              stats.filesParsed += 1;
              stats.symbols += written.symbols;
              stats.edges += written.edges;
              stats.evidence += written.evidence;
              completedFiles += 1;
              if (item.parsed.status === 'partial' || item.parsed.truncated) providerPartial += 1;
              cache.set(
                item.entry.cacheKey,
                {
                  contentHash: item.providerMeta.contentHash,
                  providerId: item.providerMeta.id,
                  providerVersion: item.providerMeta.version,
                  configHash,
                  language: item.providerMeta.language,
                },
                JSON.stringify(item.parsed),
              );
              cache.pin(item.entry.cacheKey);
              pinnedCacheKeys.add(item.entry.cacheKey);
            }
          }),
        );
      }
    }


    if (previous) {
      const prevId = previous.snapshot_id;
      const prevRows = db
        .prepare("SELECT file_path, blob_hash FROM snapshot_files WHERE snapshot_id = ? AND file_status = 'present'")
        .all(prevId) as Array<{ file_path: string; blob_hash: string }>;
      const prevHashByFile = new Map(prevRows.map((r) => [r.file_path, r.blob_hash]));
      const currentHashByFile = new Map(presentFiles.map((f) => [f.file, f.blobHash]));
      const removedByHash = new Map<string, string[]>();
      for (const row of prevRows) {
        if (currentHashByFile.has(row.file_path)) continue;
        const list = removedByHash.get(row.blob_hash) ?? [];
        list.push(row.file_path);
        removedByHash.set(row.blob_hash, list);
      }
      const renamedFrom = new Map<string, string>();
      for (const file of presentFiles) {
        if (prevHashByFile.has(file.file)) continue;
        const candidates = removedByHash.get(file.blobHash);
        if (candidates && candidates.length > 0) {
          renamedFrom.set(file.file, candidates.shift()!);
        }
      }
      const symbolMapFor = (sid: string, filePath: string): Map<string, string> => {
        const rows = db
          .prepare(
            'SELECT name, qualified_name, kind, signature FROM symbols WHERE snapshot_id = ? AND file_path = ?',
          )
          .all(sid, filePath) as Array<{
          name: string;
          qualified_name: string | null;
          kind: string;
          signature: string | null;
        }>;
        const map = new Map<string, string>();
        for (const row of rows) {
          map.set(`${row.kind}:${row.qualified_name ?? row.name}`, row.signature ?? '');
        }
        return map;
      };
      const diffNames = (oldMap: Map<string, string>, newMap: Map<string, string>) => {
        const added: string[] = [];
        const removed: string[] = [];
        const modifiedNames: string[] = [];
        for (const [key, value] of newMap) {
          if (!oldMap.has(key)) added.push(key);
          else if (oldMap.get(key) !== value) modifiedNames.push(key);
        }
        for (const key of oldMap.keys()) {
          if (!newMap.has(key)) removed.push(key);
        }
        const nameOf = (key: string): string => key.slice(key.indexOf(':') + 1).split('.').pop() || key;
        return { added, removed, modifiedNames, changedNames: [...added, ...removed, ...modifiedNames].map(nameOf) };
      };
      await writer.enqueue(() => {
        for (const file of presentFiles) {
          const oldHash = prevHashByFile.get(file.file);
          if (oldHash === file.blobHash && !renamedFrom.has(file.file)) continue;
          const renamedOldPath = renamedFrom.get(file.file);
          const oldPath = renamedOldPath ?? file.file;
          const oldMap = prevHashByFile.has(oldPath) ? symbolMapFor(prevId, oldPath) : new Map<string, string>();
          const newMap = symbolMapFor(snapshotId, file.file);
          const diff = diffNames(oldMap, newMap);
          const kind: 'added' | 'modified' | 'deleted' | 'renamed' = renamedOldPath
            ? 'renamed'
            : oldHash === undefined
              ? 'added'
              : 'modified';
          const changed = renamedOldPath
            ? [...new Set([...diff.changedNames, ...newMap.keys()].map((n) => n.split(':').pop()!.split('.').pop() || n))]
            : diff.changedNames;
          store.writeDefinitionDeltas(
            snapshotId,
            file.file,
            renamedOldPath ? prevHashByFile.get(renamedOldPath) ?? null : oldHash ?? null,
            file.blobHash,
            changed,
            kind,
          );
        }
        for (const [oldPath, oldHash] of prevHashByFile) {
          if (currentHashByFile.has(oldPath)) continue;
          if ([...renamedFrom.values()].includes(oldPath)) continue;
          const oldMap = symbolMapFor(prevId, oldPath);
          const names = [...oldMap.keys()].map((key) => key.slice(key.indexOf(':') + 1).split('.').pop() || key);
          store.writeDefinitionDeltas(snapshotId, oldPath, oldHash, null, names, 'deleted');
        }
      });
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
    await writer.enqueue(() =>
      store.transaction(() => {
        let dataSnapshotId = snapshotId;
        if (previous && prevCanReuse && allReusedPaths.length > 0) {
          const merged = store.mergeSnapshotIntoStorage(
            snapshotId,
            previous.snapshot_id,
            allReusedPaths,
            allReusedMtimes,
          );
          dataSnapshotId = previous.snapshot_id;
          store.resolveTargetRanges(dataSnapshotId);
          resolveDocumentReferences(db, dataSnapshotId);
          resolveModuleReferences(db, dataSnapshotId);
          resolveSyntaxCallReferences(db, dataSnapshotId);
          store.pruneStaleResolvedEdges(dataSnapshotId, merged.removedSymbolKeys);
          resolveExplicitContracts(db, opts.projectRoot, dataSnapshotId);
          const totals = store.snapshotDataCounts(dataSnapshotId);
          stats.symbols = totals.symbols;
          stats.edges = totals.edges;
          stats.evidence = totals.evidence;
        } else {
          store.resolveTargetRanges(snapshotId);
          resolveDocumentReferences(db, snapshotId);
          resolveModuleReferences(db, snapshotId);
          resolveSyntaxCallReferences(db, snapshotId);
          store.pruneStaleResolvedEdges(snapshotId);
          resolveExplicitContracts(db, opts.projectRoot, snapshotId);
          const totals = store.snapshotDataCounts(snapshotId);
          stats.symbols = totals.symbols;
          stats.edges = totals.edges;
          stats.evidence = totals.evidence;
        }
        const ok = store.publish(snapshotId, status, stats, degradedReasons, discovered.git, workspaceChanges);
        if (!ok) throw new Error('snapshot publish failed (status changed)');
        store.applyRetention(2);
        for (const key of pinnedCacheKeys) cache.unpin(key);
        cache.prune(opts.settings.cache.analysisMaxBytes);
        return ok;
      }),
    );
    return { snapshotId, status, stats, degradedReasons };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const reason = opts.signal?.aborted ? 'cancelled' : message;
    if (created && snapshotId) {
      try {
        await writer.enqueue(() => store.fail(snapshotId, reason));
      } catch {
        /* best-effort */
      }
    }
    throw err;
  } finally {
    if (pinnedCacheKeys.size > 0) {
      await writer
        .enqueue(() => {
          for (const key of pinnedCacheKeys) cache.unpin(key);
        })
        .catch(() => undefined);
    }
    ownedCache?.close();
    if (releaseRuntime) releaseRuntime();
    else await runtime?.close().catch(() => undefined);
    if (bulkWal) {
      try {
        await writer.enqueue(() => {
          db.exec('PRAGMA wal_autocheckpoint = 1000');
          db.exec('PRAGMA wal_checkpoint(PASSIVE)');
        });
      } catch {
        /* 缓存库 checkpoint 失败不拦结果，下次提交自会再试 */
      }
    }
  }
}

export type { DiscoveredFile };
