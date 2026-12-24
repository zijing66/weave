import { createHash } from 'node:crypto';
import { readFileSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

export const WAI_PROVIDER_PROTOCOL_VERSION = 2;
export const WAI_PROVIDER_ERRORS = {
  parse: -32700,
  methodNotFound: -32601,
  internal: -32603,
  cancelled: -32800,
  protocol: -32001,
} as const;

export type ProviderSymbolKind =
  | 'module'
  | 'namespace'
  | 'class'
  | 'interface'
  | 'type'
  | 'enum'
  | 'function'
  | 'method'
  | 'variable'
  | 'property'
  | 'unknown';

export type AnalysisLevel = 'syntax' | 'static-semantic' | 'build-aware' | 'runtime-evidence';
export type IdentityQuality = 'syntax-location-v1' | 'compiler-symbol' | 'lsp-symbol' | 'scip-symbol';

export interface ProviderSymbol {
  key: string;
  providerSymbolId?: string;
  kind: ProviderSymbolKind;
  name: string;
  qualifiedName: string;
  container?: string;
  parentSymbolKey?: string;
  exported?: boolean;
  span: { startLine: number; startColumn: number; endLine: number; endColumn: number };
  signature?: string;
  identityQuality: IdentityQuality;
  origin?: string;
  analysisLevel?: AnalysisLevel;
  metadata?: Record<string, unknown>;
}

export interface ProviderEdge {
  relation: string;
  from: { file: string; symbolKey?: string };
  to: { file?: string; symbolKey?: string; ref?: string };
  resolution: 'resolved' | 'external' | 'unresolved' | 'inferred';
  resolutionStatus?: 'resolved' | 'partially-resolved' | 'unresolved' | 'ambiguous';
  confidence?: number;
  origin?: string;
  analysisLevel?: AnalysisLevel;
  candidates?: Array<{ file?: string; symbolKey?: string; ref?: string }>;
  metadata?: Record<string, unknown>;
  typeOnly?: boolean;
  reExport?: boolean;
  evidence: { file: string; line: number; column?: number };
}

export interface ProviderFileResult {
  file: string;
  contentHash: string;
  language?: string;
  status: 'ok' | 'partial' | 'skipped' | 'error';
  reason?: string;
  analysisLevel?: AnalysisLevel;
  origin?: string;
  symbols: ProviderSymbol[];
  edges: ProviderEdge[];
  diagnostics?: Array<{ severity: 'error' | 'warning' | 'info'; message: string; line?: number; column?: number }>;
  truncated?: boolean;
  degradedReasons?: string[];
  grammar?: { id: string; version?: string; abi?: number };
}

export interface AnalyzeFileRequest {
  path: string;
  contentHash: string;
  language?: string;
  mode?: 'syntax' | 'semantic';
}

export interface WorkspaceFileRequest {
  path: string;
  contentHash?: string;
  sizeBytes?: number;
}

export interface WorkspaceOpenRequest {
  workspaceId?: string;
  root?: string;
  files: WorkspaceFileRequest[];
  workspaceSetHash: string;
  reset?: boolean;
  options?: { tsconfigPath?: string; includeDiagnostics?: boolean };
}

export interface AnalyzeRequest {
  workspaceId?: string;
  mode?: 'syntax' | 'semantic';
  files: AnalyzeFileRequest[];
  deleted?: string[];
  reset?: boolean;
}

export interface AnalyzeResponse {
  workspaceId: string;
  files: ProviderFileResult[];
  deleted?: string[];
  stats: { files: number; symbols: number; edges: number; elapsedMs: number };
  truncated: boolean;
  degradedReasons?: string[];
}

export interface ProviderCapabilities {
  features: string[];
  incremental: boolean;
  workspaceIsolation: boolean;
  workspaceIndex?: boolean;
  workspaceManifest?: boolean;
  statefulness?: 'stateless' | 'workspace-stateful';
  maxConcurrentRequests?: number;
}

export interface ProviderLimits {
  maxFileBytes?: number;
  maxFilesPerRequest?: number;
  maxBytesPerRequest?: number;
  maxResponseBytes?: number;
}

export interface ProviderReason {
  code: string;
  message: string;
  retryable?: boolean;
}

export interface ProviderDetectResult {
  available: boolean;
  analysisLevel?: AnalysisLevel;
  capabilities?: ProviderCapabilities;
  reasons?: ProviderReason[];
  environment?: Record<string, unknown>;
}

export interface ProviderServerOptions {
  id: string;
  version: string;
  capabilities: ProviderCapabilities;
  limits?: ProviderLimits;
  analysisLevel?: AnalysisLevel;
  onInitialize?: (ctx: { workspaceRoot: string; workspaceId: string }) => void | Promise<void>;
  onWorkspaceOpen?: (ctx: {
    request: WorkspaceOpenRequest;
    workspaceRoot: string;
    workspaceId: string;
  }) => void | Promise<void>;
  detect?: (ctx: { workspaceRoot: string; workspaceId: string }) => ProviderDetectResult | Promise<ProviderDetectResult>;
  analyze: (ctx: {
    request: AnalyzeRequest;
    workspaceRoot: string;
    workspaceId: string;
    isCancelled: () => boolean;
  }) => Promise<AnalyzeResponse | { files: ProviderFileResult[]; workspaceId?: string; deleted?: string[]; truncated?: boolean; degradedReasons?: string[] }>;
  onShutdown?: () => void | Promise<void>;
}

interface RpcMessage {
  jsonrpc?: string;
  id?: number;
  method?: string;
  params?: Record<string, unknown>;
}

export function readPackageVersion(metaUrl: string, fallback = '0.1.0'): string {
  try {
    let dir = path.dirname(fileURLToPath(metaUrl));
    for (let i = 0; i < 4; i += 1) {
      try {
        const pkg = JSON.parse(readFileSync(path.join(dir, 'package.json'), 'utf-8')) as { version?: string };
        if (typeof pkg.version === 'string' && pkg.version) return pkg.version;
      } catch {
        /* walk up */
      }
      const next = path.dirname(dir);
      if (next === dir) break;
      dir = next;
    }
  } catch {
    /* keep fallback */
  }
  return fallback;
}

export function stableSymbolKey(providerId: string, ...parts: Array<string | number>): string {
  const prefix = providerId.replace(/[^a-zA-Z0-9]/g, '').slice(0, 6).toLowerCase();
  return `${prefix}_${createHash('sha256').update(JSON.stringify([providerId, ...parts])).digest('hex').slice(0, 32)}`;
}

export function isInsideWorkspace(root: string, abs: string): boolean {
  const rel = path.relative(path.resolve(root), path.resolve(abs));
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

export function readWorkspaceFile(root: string, rel: string, maxBytes = 1_048_576): string | null {
  const rootAbs = path.resolve(root);
  const abs = path.resolve(rootAbs, rel);
  if (!isInsideWorkspace(rootAbs, abs)) return null;
  try {
    const realRoot = realpathSync(rootAbs);
    const real = realpathSync(abs);
    if (!isInsideWorkspace(realRoot, real)) return null;
    if (statSync(real).size > maxBytes) return null;
    return readFileSync(real, 'utf-8');
  } catch {
    return null;
  }
}

export function runProviderServer(options: ProviderServerOptions): void {
  let workspaceRoot = process.cwd();
  let workspaceId = 'baseline';
  let workspaceOpened = false;
  const cancelled = new Set<number>();
  let shuttingDown = false;

  const write = (message: Record<string, unknown>): void => {
    process.stdout.write(`${JSON.stringify(message)}\n`);
  };
  const reply = (id: number, result: unknown): void => {
    write({ jsonrpc: '2.0', id, result });
  };
  const replyError = (id: number, code: number, message: string): void => {
    write({ jsonrpc: '2.0', id, error: { code, message } });
  };

  const handleRequest = async (msg: RpcMessage): Promise<void> => {
    const id = msg.id;
    if (typeof id !== 'number') return;
    const params = msg.params ?? {};
    if (msg.method === 'initialize') {
      if (Number(params.protocolVersion) !== WAI_PROVIDER_PROTOCOL_VERSION) {
        replyError(id, WAI_PROVIDER_ERRORS.protocol, `Unsupported protocol version: ${String(params.protocolVersion)}`);
        return;
      }
      const workspace = params.workspace as { root?: string; workspaceId?: string } | undefined;
      if (workspace?.root) workspaceRoot = path.resolve(workspace.root);
      if (workspace?.workspaceId) workspaceId = workspace.workspaceId;
      try {
        await options.onInitialize?.({ workspaceRoot, workspaceId });
      } catch (err) {
        replyError(id, WAI_PROVIDER_ERRORS.internal, err instanceof Error ? err.message : String(err));
        return;
      }
      workspaceOpened =
        !options.onWorkspaceOpen && options.capabilities.statefulness !== 'workspace-stateful';
      reply(id, {
        protocolVersion: WAI_PROVIDER_PROTOCOL_VERSION,
        provider: { id: options.id, version: options.version },
        capabilities: options.capabilities,
        limits: options.limits ?? { maxFileBytes: 1_048_576, maxFilesPerRequest: 200 },
      });
      return;
    }
    if (msg.method === 'workspace/open') {
      try {
        const request = params as unknown as WorkspaceOpenRequest;
        if (request.root) workspaceRoot = path.resolve(request.root);
        if (request.workspaceId) workspaceId = request.workspaceId;
        if (!Array.isArray(request.files)) {
          replyError(id, WAI_PROVIDER_ERRORS.protocol, 'workspace files must be an array');
          return;
        }
        await options.onWorkspaceOpen?.({ request, workspaceRoot, workspaceId });
        workspaceOpened = true;
        reply(id, { workspaceId, files: request.files.length, workspaceSetHash: request.workspaceSetHash });
      } catch (err) {
        replyError(id, WAI_PROVIDER_ERRORS.internal, err instanceof Error ? err.message : String(err));
      }
      return;
    }
    if (msg.method === 'detect') {
      try {
        const detected = options.detect
          ? await options.detect({ workspaceRoot, workspaceId })
          : { available: true, analysisLevel: options.analysisLevel ?? 'syntax', reasons: [] };
        reply(id, {
          workspaceId,
          capabilities: detected.capabilities ?? options.capabilities,
          analysisLevel: detected.analysisLevel ?? options.analysisLevel ?? 'syntax',
          reasons: detected.reasons ?? [],
          environment: { node: process.version, ...(detected.environment ?? {}) },
          ...detected,
        });
      } catch (err) {
        replyError(id, WAI_PROVIDER_ERRORS.internal, err instanceof Error ? err.message : String(err));
      }
      return;
    }
    if (msg.method === 'analyze') {
      if (!workspaceOpened) {
        replyError(id, WAI_PROVIDER_ERRORS.protocol, 'workspace/open must be called before analyze');
        return;
      }
      if (cancelled.has(id)) {
        cancelled.delete(id);
        replyError(id, WAI_PROVIDER_ERRORS.cancelled, 'Request cancelled');
        return;
      }
      try {
        const request = params as unknown as AnalyzeRequest;
        const raw = await options.analyze({
          request,
          workspaceRoot,
          workspaceId: (request.workspaceId ?? workspaceId) || 'baseline',
          isCancelled: () => cancelled.has(id),
        });
        if (cancelled.has(id)) {
          cancelled.delete(id);
          replyError(id, WAI_PROVIDER_ERRORS.cancelled, 'Request cancelled');
          return;
        }
        const files = Array.isArray(raw.files) ? raw.files : [];
        const stats = 'stats' in raw && raw.stats
          ? raw.stats
          : {
              files: files.length,
              symbols: files.reduce((sum, file) => sum + file.symbols.length, 0),
              edges: files.reduce((sum, file) => sum + file.edges.length, 0),
              elapsedMs: 0,
            };
        reply(id, {
          workspaceId: raw.workspaceId ?? (request.workspaceId ?? workspaceId) ?? 'baseline',
          files,
          ...(raw.deleted ? { deleted: raw.deleted } : {}),
          stats,
          truncated: Boolean(raw.truncated),
          ...(raw.degradedReasons && raw.degradedReasons.length > 0 ? { degradedReasons: raw.degradedReasons } : {}),
        });
      } catch (err) {
        replyError(id, WAI_PROVIDER_ERRORS.internal, err instanceof Error ? err.message : String(err));
      } finally {
        cancelled.delete(id);
      }
      return;
    }
    if (msg.method === 'shutdown') {
      try {
        await options.onShutdown?.();
      } catch {
        /* best-effort */
      }
      shuttingDown = true;
      reply(id, null);
      return;
    }
    replyError(id, WAI_PROVIDER_ERRORS.methodNotFound, `Method not found: ${String(msg.method)}`);
  };

  const handleNotification = (msg: RpcMessage): void => {
    if (msg.method === '$/cancelRequest') {
      const cancelId = (msg.params as { id?: unknown } | undefined)?.id;
      if (typeof cancelId === 'number') cancelled.add(cancelId);
      return;
    }
    if (msg.method === 'exit') {
      try {
        void options.onShutdown?.();
      } catch {
        /* best-effort */
      }
      process.exit(0);
    }
  };

  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on('line', (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let parsed: RpcMessage;
    try {
      parsed = JSON.parse(trimmed) as RpcMessage;
    } catch {
      write({ jsonrpc: '2.0', error: { code: WAI_PROVIDER_ERRORS.parse, message: 'Parse error' } });
      return;
    }
    if (typeof parsed.id === 'number') void handleRequest(parsed);
    else handleNotification(parsed);
  });
  rl.on('close', () => {
    if (shuttingDown) process.exit(0);
  });
  process.on('uncaughtException', (err) => {
    process.stderr.write(`${err instanceof Error ? err.stack ?? err.message : String(err)}\n`);
    process.exit(1);
  });
}
