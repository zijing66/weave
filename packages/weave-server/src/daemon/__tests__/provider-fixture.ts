import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { vi } from 'vitest';
import { DEFAULT_ARCHITECTURE_SETTINGS, type ArchitectureSettings } from '../settings/schema.js';

vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

export const tsProviderRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../../../weave-provider-typescript',
);

export function withTsProvider(settings: ArchitectureSettings): ArchitectureSettings {
  return {
    ...settings,
    providers: {
      ...settings.providers,
      extraPaths: [...new Set([...(settings.providers.extraPaths ?? []), tsProviderRoot])],
    },
  };
}

export const TS_PROVIDER_SETTINGS: ArchitectureSettings = withTsProvider(DEFAULT_ARCHITECTURE_SETTINGS);
