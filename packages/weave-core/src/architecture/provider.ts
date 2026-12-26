import { EDGE_RELATIONS, type AnalysisLevel } from './model.js';

export const WAI_PROVIDER_PROTOCOL_VERSION = 2;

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

export const PROVIDER_RELATION_NAMES = EDGE_RELATIONS;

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
  workspaceManifest?: boolean;
  statefulness?: 'stateless' | 'workspace-stateful';
  maxConcurrentRequests?: number;
}

export type ProviderLifecycle = 'experimental' | 'stable' | 'deprecated';

export const MANAGED_TOOL_ARCHIVES = ['zip', 'tar.gz', 'tgz', 'gz', 'none'] as const;
export type ManagedToolArchive = (typeof MANAGED_TOOL_ARCHIVES)[number];

export interface ManagedToolPlatform {
  url?: string;
  sha256: string;
  archive?: ManagedToolArchive;
  bin?: string;
  verifyArgs?: string[];
  sizeBytes?: number;
}

export interface ManagedExternalTool {
  version: string;
  license?: string;
  notice?: string;
  archive?: ManagedToolArchive;
  bin?: string;
  verifyArgs?: string[];
  platforms: Record<string, ManagedToolPlatform>;
}

export interface ProviderManagedToolPlatformInfo {
  url?: string;
  sha256: string;
  archive?: ManagedToolArchive;
  bin?: string;
  verifyArgs?: string[];
  sizeBytes?: number;
}

export interface ProviderManagedToolInfo {
  bin: string;
  version: string;
  license?: string;
  notice?: string;
  archive?: ManagedToolArchive;
  installed: boolean;
  installedVersion?: string;
  platform: string;
  platformSupported: boolean;
  platformInfo?: ProviderManagedToolPlatformInfo;
}

export const PROVIDER_BUILD_METADATA_KINDS = ['compile_commands', 'go.mod', 'Cargo.toml', 'tsconfig', 'package.json'] as const;
export type ProviderBuildMetadataKind = (typeof PROVIDER_BUILD_METADATA_KINDS)[number];

export interface ProviderBuildMetadataRequirement {
  kind: ProviderBuildMetadataKind;
  optional?: boolean;
}

export interface ExternalBinRequirement {
  bin: string;
  reason?: string;
  optional?: boolean;
  version?: string;
  source?: string;
  sha256?: string;
  license?: string;
  managed?: ManagedExternalTool;
}

export interface ProviderManifest {
  schemaVersion: 1;
  id: string;
  protocolVersion: number;
  engines: { weave: string; node?: string };
  languages: string[];
  extensions: string[];
  extensionsByLanguage?: Record<string, string[]>;
  transport: 'wai-jsonrpc' | 'lsp';
  analysisLevel: AnalysisLevel;
  capabilities: ProviderCapabilities;
  role?: 'syntax' | 'semantic' | 'build' | 'runtime';
  priority?: number;
  lifecycle?: ProviderLifecycle;
  entry?: string;
  grammar?: { id: string; version?: string; abi?: number; sha256?: string; license?: string; source?: string; preParseVersion?: string };
  runtime?: { nodeArgs?: string[] };
  lsp?: {
    command?: string;
    package?: string;
    bin?: string;
    args?: string[];
    languageId: string;
    initializationOptions?: Record<string, unknown>;
  };
  requires?: {
    externalBins?: ExternalBinRequirement[];
    buildMetadata?: ProviderBuildMetadataRequirement[];
  };
  limits?: {
    maxFileBytes?: number;
    maxFilesPerRequest?: number;
    maxBytesPerRequest?: number;
    maxResponseBytes?: number;
    maxSymbolsPerFile?: number;
    maxEdgesPerFile?: number;
  };
  checksum?: string;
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
  source: 'builtin' | 'prefix' | 'settings-path' | 'settings-package' | 'global-sibling' | 'npm-root-g';
  status: ProviderStatus;
  reasons: ProviderReason[];
  languages: string[];
  extensions: string[];
  transport: string | null;
  analysisLevel: string | null;
  capabilities: ProviderCapabilities | null;
  license: string | null;
  checksum?: string | null;
  expectedChecksum?: string | null;
  observedChecksum?: string | null;
  installScripts?: string[];
  lifecycle?: ProviderLifecycle | null;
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
  managedTools?: ProviderManagedToolInfo[];
  detectedAt?: string;
}

export interface ProviderCoverageItem {
  language: string;
  status: ProviderStatus;
  providerId?: string | null;
  reason?: string;
  installCommand?: string;
  layer?: 'syntax' | 'semantic' | 'build' | 'runtime';
  effectiveAnalysisLevel?: AnalysisLevel | null;
  degradedReasons?: string[];
}

export function isProviderStatus(value: unknown): value is ProviderStatus {
  return typeof value === 'string' && (PROVIDER_STATUSES as readonly string[]).includes(value);
}
