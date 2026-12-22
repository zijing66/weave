import type { ProviderDiagnostic, ProviderManifest } from '@weavecode/core';
import { BUILTIN_PROTOCOL_VERSION, BUILTIN_PROVIDER_ID, BUILTIN_PROVIDER_VERSION, basicProviderSetHash } from './builtin-basic/index.js';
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
  if (available.length === 0) return basicProviderSetHash();
  return sha256Hex(
    JSON.stringify({
      builtin: `${BUILTIN_PROVIDER_ID}@${BUILTIN_PROVIDER_VERSION}@${BUILTIN_PROTOCOL_VERSION}`,
      providers: available,
    }),
  );
}
