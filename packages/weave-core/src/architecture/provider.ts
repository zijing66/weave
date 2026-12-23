import type { AnalysisLevel } from './model.js';

export const WAI_PROVIDER_PROTOCOL_VERSION = 1;

export const PROVIDER_FEATURE_NAMES = [
  'symbols',
  'imports',
  'exports',
  'extends',
  'implements',
  'calls',
  'references',
  'instantiates',
  'diagnostics',
] as const;
export type ProviderFeature = (typeof PROVIDER_FEATURE_NAMES)[number];

export const PROVIDER_RELATION_NAMES = ['imports', 'exports', 'extends', 'implements', 'calls', 'references', 'instantiates'] as const;

export const PROVIDER_STATUSES = [
  'available',
  'degraded',
  'missing',
  'incompatible',
  'disabled',
  'error',
] as const;
export type ProviderStatus = (typeof PROVIDER_STATUSES)[number];

export interface ProviderCapabilities {
  features: ProviderFeature[];
  incremental: boolean;
  workspaceIsolation: boolean;
  workspaceIndex?: boolean;
}

export interface ProviderManifest {
  schemaVersion: 1;
  id: string;
  protocolVersion: number;
  engines: { weave: string; node?: string };
  languages: string[];
  extensions: string[];
  transport: 'wai-jsonrpc' | 'lsp';
  analysisLevel: AnalysisLevel;
  capabilities: ProviderCapabilities;
  entry?: string;
  lsp?: {
    command?: string;
    package?: string;
    bin?: string;
    args?: string[];
    languageId: string;
    initializationOptions?: Record<string, unknown>;
  };
  requires?: { externalBins?: Array<{ bin: string; reason?: string; optional?: boolean }> };
  limits?: {
    maxFileBytes?: number;
    maxFilesPerRequest?: number;
    maxSymbolsPerFile?: number;
    maxEdgesPerFile?: number;
  };
  license?: string;
  description?: string;
}

export interface ProviderReason {
  code: string;
  message: string;
  retryable?: boolean;
}

export interface ProviderDiagnostic {
  id: string;
  packageName: string;
  version: string;
  protocolVersion: number | null;
  manifestPath: string | null;
  packageDisplayPath: string;
  source: 'prefix' | 'settings-path' | 'settings-package' | 'global-sibling' | 'npm-root-g';
  status: ProviderStatus;
  reasons: ProviderReason[];
  languages: string[];
  extensions: string[];
  transport: string | null;
  analysisLevel: string | null;
  capabilities: ProviderCapabilities | null;
  license: string | null;
  checksum?: string | null;
  executable?: string | null;
  installCommand?: string;
  shadowed?: string[];
  lastError?: string | null;
  errorCount?: number;
  lastExitCode?: number | null;
  lastStartMs?: number | null;
  lastAnalyzeMs?: number | null;
  activeLeaseCount?: number;
  resourceUsage?: { rssBytes?: number | null } | null;
  stderrSummary?: string | null;
  detectedAt?: string;
}

export interface ProviderCoverageItem {
  language: string;
  status: ProviderStatus;
  providerId?: string | null;
  reason?: string;
  installCommand?: string;
}

export function isProviderStatus(value: unknown): value is ProviderStatus {
  return typeof value === 'string' && (PROVIDER_STATUSES as readonly string[]).includes(value);
}
