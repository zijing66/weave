import path from 'node:path';
import type { AnalysisLevel, ProviderFileResult, ProviderManifest } from '@weavecode/core';
import { discoverProviders, type DiscoveryResult } from './discovery.js';
import { providerSetHashOf, type ValidatedProvider } from './provider-set.js';
import { ProviderHost, validateProviderFileResult } from './provider-host.js';
import { LspProviderHost } from './lsp-adapter.js';
import { missingBuildMetadata } from './manifest.js';
import { clearProviderLease, recordProviderLease } from './lease-ledger.js';
import { defaultProviderScheduler } from './provider-scheduler.js';
import { sha256Hex } from '../index/discover.js';

export { providerSetHashOf };

export interface ProviderFileInput {
  file: string;
  contentHash: string;
  language: string;
  sizeBytes: number;
}

export interface ProviderBatchFailures {
  errors: Map<string, string>;
  degraded: string[];
}

function originOfProvider(manifest: ProviderManifest, level: AnalysisLevel): string {
  if (manifest.transport === 'lsp') return 'lsp';
  if (level === 'static-semantic') return 'compiler';
  if (level === 'build-aware') return 'build';
  if (level === 'runtime-evidence') return 'runtime';
  return 'ast';
}

export class ProviderRuntime {
  private readonly hosts = new Map<string, ProviderHost | LspProviderHost>();
  private readonly detectedLevels = new Map<string, string>();
  private readonly failures = new Map<string, { attempts: number; retryAt: number }>();

  constructor(
    private readonly projectRoot: string,
    private readonly workspaceId: string,
    readonly discovery: DiscoveryResult,
    private readonly languageOverrides?: Readonly<Record<string, readonly string[]>>,
  ) {}

  private failureOpen(id: string): boolean {
    const failure = this.failures.get(id);
    if (!failure) return false;
    if (Date.now() >= failure.retryAt) {
      return false;
    }
    return true;
  }

  private recordSuccess(id: string, provider?: ValidatedProvider): void {
    this.failures.delete(id);
    if (provider && provider.diagnostic.status === 'error') {
      provider.diagnostic.status = 'degraded';
      provider.diagnostic.reasons = provider.diagnostic.reasons.filter((r) => r.code !== 'provider-crashed');
    }
  }

  private recordFailure(provider: ValidatedProvider, error: string): void {
    const id = provider.manifest.id;
    const previous = this.failures.get(id);
    const attempts = (previous?.attempts ?? 0) + 1;
    const delayMs = Math.min(30_000, 500 * 2 ** Math.min(attempts - 1, 6));
    this.failures.set(id, { attempts, retryAt: Date.now() + delayMs });
    this.markProviderFailure(provider, error);
  }

  candidatesForLanguage(language: string, extension: string): ValidatedProvider[] {
    const levelRank = (v: ValidatedProvider): number => {
      if (v.manifest.role === 'runtime') return 5;
      if (v.manifest.role === 'build') return 4;
      if (v.manifest.role === 'semantic') return 3;
      const level = v.manifest.analysisLevel;
      if (level === 'runtime-evidence') return 5;
      if (level === 'build-aware') return 4;
      if (level === 'static-semantic') return 3;
      return v.manifest.role === 'syntax' ? 1 : 2;
    };
    const langLower = language.toLowerCase();
    const override = this.languageOverrides?.[langLower];
    if (override && override.length === 0) return [];
    const candidates = this.discovery.validated.filter(
      (v) =>
        (v.diagnostic.status === 'available' || v.diagnostic.status === 'degraded') &&
        (v.manifest.transport !== 'lsp' || Boolean(v.lspLaunch)) &&
        !missingBuildMetadata(v.manifest, this.projectRoot).some((item) => !item.optional) &&
        !this.failureOpen(v.manifest.id) &&
        v.manifest.languages.some((l) => l.toLowerCase() === langLower) &&
        (v.manifest.extensionsByLanguage?.[langLower] ?? v.manifest.extensions).some(
          (e) => e.toLowerCase() === extension.toLowerCase(),
        ),
    );
    if (candidates.length === 0) return [];
    const ranked = [...candidates].sort((a, b) => {
      const rankDiff = levelRank(b) - levelRank(a);
      if (rankDiff !== 0) return rankDiff;
      const priorityDiff = (b.manifest.priority ?? 0) - (a.manifest.priority ?? 0);
      if (priorityDiff !== 0) return priorityDiff;
      return a.manifest.id.localeCompare(b.manifest.id);
    });
    if (override && override.length > 0) {
      const preferred: ValidatedProvider[] = [];
      for (const id of override) {
        const match = ranked.find((v) => v.manifest.id === id);
        if (match && !preferred.includes(match)) preferred.push(match);
      }
      return [...preferred, ...ranked.filter((v) => !preferred.includes(v))];
    }
    return ranked;
  }

  activeProviderForLanguage(language: string, extension: string): ValidatedProvider | null {
    return this.candidatesForLanguage(language, extension)[0] ?? null;
  }

  private hostFor(provider: ValidatedProvider): ProviderHost | LspProviderHost {
    const id = provider.manifest.id;
    let host = this.hosts.get(id);
    if (!host) {
      const opts = {
        workspaceRoot: this.projectRoot,
        workspaceId: this.workspaceId,
      };
      if (provider.manifest.transport === 'lsp') {
        if (!provider.lspLaunch) throw new Error('provider-lsp-launch-missing');
        host = new LspProviderHost(
          {
            manifest: provider.manifest,
            lspLaunch: provider.lspLaunch,
            packageVersion: provider.packageVersion,
          },
          opts,
        );
      } else {
        host = new ProviderHost(
          {
            manifest: provider.manifest,
            entryPath: provider.entryPath,
            packageVersion: provider.packageVersion,
          },
          opts,
        );
      }
      this.hosts.set(id, host);
    }
    return host;
  }

  private markProviderFailure(provider: ValidatedProvider, error: string): void {
    const id = provider.manifest.id;
    provider.diagnostic.status = 'error';
    provider.diagnostic.lastError = error.slice(0, 512);
    provider.diagnostic.errorCount = (provider.diagnostic.errorCount ?? 0) + 1;
    if (/lsp-spawn-failed/.test(error)) {
      const reason = {
        code: 'runtime-environment-missing',
        message: 'LSP process failed to start in the current runtime environment',
      };
      if (!provider.diagnostic.reasons.some((existing) => existing.code === reason.code)) {
        provider.diagnostic.reasons.push(reason);
      }
    }
    provider.diagnostic.stderrSummary = this.hosts.get(id)?.stderrSummary ?? null;
    const host = this.hosts.get(id);
    if (host) {
      const metrics = host.metrics;
      provider.diagnostic.lastExitCode = metrics.lastExitCode;
      provider.diagnostic.lastStartMs = metrics.lastStartMs;
      provider.diagnostic.lastAnalyzeMs = metrics.lastAnalyzeMs;
    }
  }

  private async modeFor(provider: ValidatedProvider, signal?: AbortSignal): Promise<'syntax' | 'semantic'> {
    const id = provider.manifest.id;
    const cached = this.detectedLevels.get(id);
    if (cached) return cached === 'static-semantic' || cached === 'build-aware' ? 'semantic' : 'syntax';
    const missingMetadata = missingBuildMetadata(provider.manifest, this.projectRoot);
    if (missingMetadata.length > 0) {
      provider.diagnostic.status = 'degraded';
      for (const item of missingMetadata) {
        if (!provider.diagnostic.reasons.some((existing) => existing.code === item.reason.code)) {
          provider.diagnostic.reasons.push(item.reason);
        }
      }
    }
    const host = this.hostFor(provider);
    try {
      const detected = await defaultProviderScheduler.run(() => host.detect(signal), {
        providerId: id,
        maxConcurrent: Math.max(
          1,
          provider.manifest.capabilities.maxConcurrentRequests ?? (provider.manifest.transport === 'lsp' ? 1 : 2),
        ),
        signal,
      });
      const pid = host.pid;
      if (pid) {
        recordProviderLease({
          pid,
          providerId: id,
          workspaceId: this.workspaceId,
          startedAt: new Date().toISOString(),
        });
      }
      const reasons = Array.isArray(detected.reasons)
        ? detected.reasons
            .filter((r): r is { code?: unknown; message?: unknown } => Boolean(r && typeof r === 'object'))
            .map((r) => ({ code: String(r.code ?? 'degraded'), message: String(r.message ?? '') }))
        : [];
      const detectedLevel =
        typeof detected.analysisLevel === 'string'
          ? detected.analysisLevel
          : provider.manifest.analysisLevel;
      const level =
        detected.available === false || detectedLevel === 'syntax' ? 'syntax' : detectedLevel;
      if (reasons.length > 0 || detected.available === false) {
        provider.diagnostic.status = 'degraded';
        for (const reason of reasons) {
          if (!provider.diagnostic.reasons.some((existing) => existing.code === reason.code)) {
            provider.diagnostic.reasons.push(reason);
          }
        }
      }
      this.detectedLevels.set(id, level);
      this.recordSuccess(id, provider);
      return level === 'syntax' ? 'syntax' : 'semantic';
    } catch (err) {
      this.recordFailure(provider, err instanceof Error ? err.message : String(err));
      const level = 'syntax';
      this.detectedLevels.set(id, level);
      return 'syntax';
    }
  }

  async analyze(
    provider: ValidatedProvider,
    files: ProviderFileInput[],
    allFiles: Array<{ path: string; blobHash: string; sizeBytes: number }>,
    signal?: AbortSignal,
    incremental?: {
      deleted?: readonly string[];
      reset?: boolean;
      onProgress?: (done: number, total: number) => void;
    },
  ): Promise<{ results: Map<string, ProviderFileResult> } & ProviderBatchFailures> {
    const results = new Map<string, ProviderFileResult>();
    const errors = new Map<string, string>();
    const degraded: string[] = [];
    if (files.length === 0) return { results, errors, degraded };
    const id = provider.manifest.id;
    if (this.failureOpen(id)) {
      for (const f of files) errors.set(f.file, 'provider-failed');
      return { results, errors, degraded };
    }
    const mode = await this.modeFor(provider, signal);
    if (provider.diagnostic.status === 'degraded') {
      for (const reason of provider.diagnostic.reasons) {
        degraded.push(`provider-degraded:${id}:${reason.code}`);
      }
    }
    if (this.failureOpen(id)) {
      for (const f of files) errors.set(f.file, 'provider-failed');
      return { results, errors, degraded };
    }
    const host = this.hostFor(provider);
    const workspaceSetHash = sha256Hex(
      JSON.stringify(allFiles.map((f) => [f.path, f.blobHash, f.sizeBytes])),
    );
    const isLsp = provider.manifest.transport === 'lsp';
    let resetSent = false;
    const openProviderWorkspace = async (): Promise<void> => {
      if (isLsp || !(host instanceof ProviderHost)) return;
      const reset = !resetSent && incremental?.reset === true;
      if (reset) resetSent = true;
      await host.openWorkspace(
        {
          workspaceSetHash,
          files: allFiles.map((f) => ({ path: f.path, contentHash: f.blobHash, sizeBytes: f.sizeBytes })),
          reset,
        },
        { signal, timeoutMs: 60_000 },
      );
    };
    const maxFiles = Math.max(1, provider.manifest.limits?.maxFilesPerRequest ?? 200);
    const maxBytes = Math.max(64 * 1024, provider.manifest.limits?.maxBytesPerRequest ?? 2 * 1024 * 1024);
    let batch: ProviderFileInput[] = [];
    let batchBytes = 0;
    let deletedSent = false;
    const executeBatch = async (current: ProviderFileInput[]): Promise<void> => {
      signal?.throwIfAborted();
      try {
        await openProviderWorkspace();
        const sendDeleted = !deletedSent && incremental?.deleted && incremental.deleted.length > 0;
        if (sendDeleted) deletedSent = true;
        const response = await defaultProviderScheduler.run(
          () =>
            host.analyze(
              {
                workspaceId: this.workspaceId,
                mode,
                files: current.map((f) => ({ path: f.file, contentHash: f.contentHash, language: f.language })),
                ...(sendDeleted ? { deleted: [...incremental!.deleted!] } : {}),
              },
              { signal, timeoutMs: 60_000 },
            ),
          {
            providerId: id,
            maxConcurrent: Math.max(
              1,
              provider.manifest.capabilities.maxConcurrentRequests ?? (isLsp ? 1 : 2),
            ),
            signal,
          },
        );
        this.recordSuccess(id, provider);
        const returned = Array.isArray(response.files) ? response.files : [];
        const byFile = new Map<string, unknown>();
        for (const raw of returned) {
          if (raw && typeof raw === 'object' && typeof (raw as { file?: unknown }).file === 'string') {
            byFile.set((raw as { file: string }).file, raw);
          }
        }
        let missingFiles = 0;
        for (const f of current) {
          const raw = byFile.get(f.file);
          if (!raw) {
            errors.set(f.file, 'provider-result-missing');
            missingFiles += 1;
            continue;
          }
          try {
            const detectedLevel = this.detectedLevels.get(id) ?? provider.manifest.analysisLevel;
            const actualLevel: AnalysisLevel =
              mode === 'semantic' && detectedLevel !== 'syntax' ? (detectedLevel as AnalysisLevel) : 'syntax';
            const origin = originOfProvider(provider.manifest, actualLevel);
            const validated = validateProviderFileResult(raw, f.file, f.contentHash, {
              analysisLevel: actualLevel,
              origin,
            });
            if (validated.status === 'error' || validated.status === 'skipped') {
              errors.set(f.file, validated.reason ?? `provider-${validated.status}`);
              continue;
            }
            validated.analysisLevel = validated.analysisLevel ?? actualLevel;
            validated.origin = validated.origin ?? origin;
            results.set(f.file, validated);
          } catch (err) {
            errors.set(f.file, err instanceof Error ? err.message : String(err));
          }
        }
        if (response.truncated === true) degraded.push(`provider-truncated:${id}`);
        if (Array.isArray(response.degradedReasons)) {
          for (const reason of response.degradedReasons) {
            if (typeof reason === 'string') degraded.push(`provider:${id}:${reason}`);
          }
        }
        if (missingFiles > 0) degraded.push(`provider-failed:${id}`);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        if (signal?.aborted) throw err;
        if (current.length > 1) {
          const mid = Math.ceil(current.length / 2);
          await executeBatch(current.slice(0, mid));
          await executeBatch(current.slice(mid));
          return;
        }
        if (/provider-crashed|provider-timeout|lsp-exited|lsp-spawn-failed/.test(message)) {
          this.recordFailure(provider, message);
        }
        degraded.push(`provider-failed:${id}`);
        for (const f of current) errors.set(f.file, message);
      }
    };
    let processed = 0;
    const reportProgress = (count: number): void => {
      processed += count;
      incremental?.onProgress?.(processed, files.length);
    };
    for (const file of files) {
      signal?.throwIfAborted();
      const size = Math.max(0, file.sizeBytes ?? 0);
      if (batch.length > 0 && (batch.length >= maxFiles || batchBytes + size > maxBytes)) {
        const current = batch;
        batch = [];
        batchBytes = 0;
        await executeBatch(current);
        reportProgress(current.length);
      }
      batch.push(file);
      batchBytes += size;
    }
    if (batch.length > 0) {
      const current = batch;
      await executeBatch(current);
      reportProgress(current.length);
    }
    return { results, errors, degraded };
  }

  killNow(): void {
    for (const [id, host] of this.hosts) {
      const pid = host.pid;
      if (host instanceof ProviderHost) host.killSync();
      else void host.kill().catch(() => undefined);
      if (pid) clearProviderLease(pid, id, this.workspaceId);
    }
    this.hosts.clear();
  }

  async close(): Promise<void> {
    for (const [id, host] of this.hosts) {
      const pid = host.pid;
      await host.shutdown();
      if (pid) clearProviderLease(pid, id, this.workspaceId);
    }
    this.hosts.clear();
  }
}

export async function resolveProviderRuntime(
  projectRoot: string,
  workspaceId: string,
  settings: import('../../settings/schema.js').ArchitectureSettings['providers'],
  opts: { force?: boolean; languageOverrides?: Readonly<Record<string, readonly string[]>> } = {},
): Promise<ProviderRuntime> {
  const discovery = await discoverProviders(settings, opts);
  return new ProviderRuntime(path.resolve(projectRoot), workspaceId, discovery, opts.languageOverrides ?? settings.languageOverrides);
}
