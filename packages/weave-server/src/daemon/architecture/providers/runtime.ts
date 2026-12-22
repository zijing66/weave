import path from 'node:path';
import type { ProviderFileResult } from '@weavecode/core';
import { discoverProviders, type DiscoveryResult } from './discovery.js';
import { providerSetHashOf, type ValidatedProvider } from './provider-set.js';
import { ProviderHost, validateProviderFileResult } from './provider-host.js';
import { LspProviderHost } from './lsp-adapter.js';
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

export class ProviderRuntime {
  private readonly hosts = new Map<string, ProviderHost | LspProviderHost>();
  private readonly detectedLevels = new Map<string, string>();
  private readonly failedProviders = new Set<string>();

  constructor(
    private readonly projectRoot: string,
    private readonly workspaceId: string,
    readonly discovery: DiscoveryResult,
  ) {}

  activeProviderForLanguage(language: string, extension: string): ValidatedProvider | null {
    return (
      this.discovery.validated.find(
        (v) =>
          (v.diagnostic.status === 'available' || v.diagnostic.status === 'degraded') &&
          !this.failedProviders.has(v.manifest.id) &&
          v.manifest.languages.some((l) => l.toLowerCase() === language.toLowerCase()) &&
          v.manifest.extensions.some((e) => e.toLowerCase() === extension.toLowerCase()),
      ) ?? null
    );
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
    this.failedProviders.add(id);
    provider.diagnostic.status = 'error';
    provider.diagnostic.lastError = error.slice(0, 512);
    provider.diagnostic.errorCount = (provider.diagnostic.errorCount ?? 0) + 1;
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
    const host = this.hostFor(provider);
    try {
      const detected = await defaultProviderScheduler.run(() => host.detect(signal));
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
      const level =
        detected.available === false || detected.analysisLevel === 'syntax'
          ? 'syntax'
          : 'static-semantic';
      if (reasons.length > 0 || detected.available === false) {
        provider.diagnostic.status = 'degraded';
        for (const reason of reasons) {
          if (!provider.diagnostic.reasons.some((existing) => existing.code === reason.code)) {
            provider.diagnostic.reasons.push(reason);
          }
        }
      }
      this.detectedLevels.set(id, level);
      return level === 'static-semantic' ? 'semantic' : 'syntax';
    } catch (err) {
      this.markProviderFailure(provider, err instanceof Error ? err.message : String(err));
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
  ): Promise<{ results: Map<string, ProviderFileResult> } & ProviderBatchFailures> {
    const results = new Map<string, ProviderFileResult>();
    const errors = new Map<string, string>();
    const degraded: string[] = [];
    if (files.length === 0) return { results, errors, degraded };
    const id = provider.manifest.id;
    if (this.failedProviders.has(id)) {
      for (const f of files) errors.set(f.file, 'provider-failed');
      return { results, errors, degraded };
    }
    const mode = await this.modeFor(provider, signal);
    if (provider.diagnostic.status === 'degraded') {
      for (const reason of provider.diagnostic.reasons) {
        degraded.push(`provider-degraded:${id}:${reason.code}`);
      }
    }
    if (this.failedProviders.has(id)) {
      for (const f of files) errors.set(f.file, 'provider-failed');
      return { results, errors, degraded };
    }
    const host = this.hostFor(provider);
    const batchSize = Math.max(1, Math.min(provider.manifest.limits?.maxFilesPerRequest ?? 200, 200));
    const workspaceSetHash = sha256Hex(
      JSON.stringify(allFiles.map((f) => [f.path, f.blobHash, f.sizeBytes])),
    );
    for (let i = 0; i < files.length; i += batchSize) {
      const batch = files.slice(i, i + batchSize);
      signal?.throwIfAborted();
      try {
        const response = await defaultProviderScheduler.run(() =>
          host.analyze(
            {
              workspaceId: this.workspaceId,
              root: this.projectRoot,
              mode,
              files: batch.map((f) => ({ path: f.file, contentHash: f.contentHash, language: f.language })),
              workspaceFiles: allFiles.map((f) => ({ path: f.path, contentHash: f.blobHash, sizeBytes: f.sizeBytes })),
              workspaceSetHash,
            },
            { signal, timeoutMs: 60_000 },
          ),
        );
        const returned = Array.isArray(response.files) ? response.files : [];
        const byFile = new Map<string, unknown>();
        for (const raw of returned) {
          if (raw && typeof raw === 'object' && typeof (raw as { file?: unknown }).file === 'string') {
            byFile.set((raw as { file: string }).file, raw);
          }
        }
        for (const f of batch) {
          const raw = byFile.get(f.file);
          if (!raw) {
            errors.set(f.file, 'provider-result-missing');
            continue;
          }
          try {
            const validated = validateProviderFileResult(raw, f.file, f.contentHash);
            if (validated.status === 'error' || validated.status === 'skipped') {
              errors.set(f.file, validated.reason ?? `provider-${validated.status}`);
              continue;
            }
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
        if (errors.size > 0) degraded.push(`provider-failed:${id}`);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        const aborted = signal?.aborted;
        if (!aborted) this.markProviderFailure(provider, message);
        degraded.push(`provider-failed:${id}`);
        for (const f of batch) errors.set(f.file, message);
        break;
      }
    }
    return { results, errors, degraded };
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
  opts: { force?: boolean } = {},
): Promise<ProviderRuntime> {
  const discovery = await discoverProviders(settings, opts);
  return new ProviderRuntime(path.resolve(projectRoot), workspaceId, discovery);
}
