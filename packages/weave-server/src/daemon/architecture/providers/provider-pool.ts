import path from 'node:path';
import type { ArchitectureSettings } from '../../settings/schema.js';
import { discoverProviders } from './discovery.js';
import { providerSetHashOf } from './provider-set.js';
import { resolveProviderRuntime, type ProviderRuntime } from './runtime.js';

export interface ProviderPoolLease {
  runtime: ProviderRuntime;
  release: () => void;
}

interface PoolEntry {
  key: string;
  runtime: ProviderRuntime;
  leases: number;
  lastUsedAt: number;
  idleTimer: NodeJS.Timeout | null;
}

export interface ProviderPoolOptions {
  idleTtlMs?: number;
}

export class ProviderPool {
  private readonly entries = new Map<string, PoolEntry>();
  private readonly idleTtlMs: number;

  constructor(opts: ProviderPoolOptions = {}) {
    this.idleTtlMs = Math.max(1_000, opts.idleTtlMs ?? 60_000);
  }

  private settingsKey(settings: ArchitectureSettings['providers']): string {
    return JSON.stringify({
      extraPaths: [...(settings.extraPaths ?? [])].sort(),
      extraPackages: [...(settings.extraPackages ?? [])].sort(),
      disabled: [...(settings.disabled ?? [])].sort(),
      languageOverrides: settings.languageOverrides ?? {},
    });
  }

  async acquire(
    projectRoot: string,
    workspaceId: string,
    settings: ArchitectureSettings['providers'],
  ): Promise<ProviderPoolLease> {
    const root = path.resolve(projectRoot);
    const discovery = await discoverProviders(settings);
    const providerHash = providerSetHashOf(discovery.validated);
    const key = `${root}|${workspaceId}|${providerHash}|${this.settingsKey(settings)}`;
    let entry = this.entries.get(key);
    if (!entry) {
      const runtime = await resolveProviderRuntime(root, workspaceId, settings);
      entry = { key, runtime, leases: 0, lastUsedAt: Date.now(), idleTimer: null };
      this.entries.set(key, entry);
    }
    if (entry.idleTimer) {
      clearTimeout(entry.idleTimer);
      entry.idleTimer = null;
    }
    entry.leases += 1;
    entry.lastUsedAt = Date.now();
    let released = false;
    return {
      runtime: entry.runtime,
      release: () => {
        if (released) return;
        released = true;
        entry!.leases = Math.max(0, entry!.leases - 1);
        entry!.lastUsedAt = Date.now();
        if (entry!.leases === 0) {
          const timer = setTimeout(() => {
            const current = this.entries.get(key);
            if (!current || current.leases > 0) return;
            this.entries.delete(key);
            void current.runtime.close().catch(() => undefined);
          }, this.idleTtlMs);
          timer.unref?.();
          entry!.idleTimer = timer;
        }
      },
    };
  }

  get size(): number {
    return this.entries.size;
  }

  closeAllSync(): void {
    const entries = [...this.entries.values()];
    this.entries.clear();
    for (const entry of entries) {
      if (entry.idleTimer) clearTimeout(entry.idleTimer);
      entry.runtime.killNow();
    }
  }

  async closeAll(): Promise<void> {
    const entries = [...this.entries.values()];
    this.entries.clear();
    for (const entry of entries) {
      if (entry.idleTimer) clearTimeout(entry.idleTimer);
      await entry.runtime.close().catch(() => undefined);
    }
  }
}
