import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { getArchitectureCacheDir } from '../../../db/paths.js';

export interface ProviderLeaseEntry {
  pid: number;
  providerId: string;
  workspaceId: string;
  startedAt: string;
}

export function providerLeaseLedgerPath(): string {
  return path.join(getArchitectureCacheDir(), 'provider-leases.json');
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

export function readProviderLeases(): ProviderLeaseEntry[] {
  const file = providerLeaseLedgerPath();
  if (!existsSync(file)) return [];
  try {
    const parsed: unknown = JSON.parse(readFileSync(file, 'utf-8'));
    return Array.isArray(parsed)
      ? parsed.filter(
          (x): x is ProviderLeaseEntry =>
            !!x &&
            typeof x === 'object' &&
            typeof (x as ProviderLeaseEntry).pid === 'number' &&
            typeof (x as ProviderLeaseEntry).providerId === 'string',
        )
      : [];
  } catch {
    return [];
  }
}

export function writeProviderLeases(entries: ProviderLeaseEntry[]): void {
  const file = providerLeaseLedgerPath();
  try {
    writeFileSync(file, JSON.stringify(entries, null, 2), 'utf-8');
  } catch {
    /* lease ledger is best-effort cache */
  }
}

export function pruneProviderLeases(): ProviderLeaseEntry[] {
  const live = readProviderLeases().filter((e) => alive(e.pid));
  writeProviderLeases(live);
  return live;
}

export function recordProviderLease(entry: ProviderLeaseEntry): void {
  const entries = pruneProviderLeases().filter(
    (e) => !(e.pid === entry.pid && e.providerId === entry.providerId && e.workspaceId === entry.workspaceId),
  );
  entries.push(entry);
  writeProviderLeases(entries);
}

export function clearProviderLease(pid: number, providerId: string, workspaceId: string): void {
  const entries = readProviderLeases().filter(
    (e) => !(e.pid === pid && e.providerId === providerId && e.workspaceId === workspaceId),
  );
  writeProviderLeases(entries);
}
