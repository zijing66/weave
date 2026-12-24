import type { ProviderDiagnostic, ProviderManifest } from '@weavecode/core';
import { sha256Hex } from '../index/discover.js';
import type { LspLaunch } from './manifest.js';

export interface ValidatedProvider {
  dir: string;
  packageName: string;
  packageVersion: string;
  manifest: ProviderManifest;
  entryPath: string | null;
  lspLaunch?: LspLaunch;
  entryFingerprint: string;
  diagnostic: ProviderDiagnostic;
}

export function providerSetHashOf(validated: readonly ValidatedProvider[]): string {
  const available = validated
    .filter((v) => v.diagnostic.status === 'available' || v.diagnostic.status === 'degraded' || v.diagnostic.status === 'error')
    .map((v) => `${v.manifest.id}@${v.packageVersion}@${v.manifest.protocolVersion}@${v.entryFingerprint}`)
    .sort();
  return sha256Hex(JSON.stringify({ providers: available }));
}
