import { spawn, execFileSync, type ChildProcessWithoutNullStreams } from 'node:child_process';
import type {
  ProviderEdge,
  ProviderFileResult,
  ProviderManifest,
  ProviderSymbol,
} from '@weavecode/core';
import { LineFramer, encodeJsonRpc } from './batch-framing.js';

export interface ProviderHostOptions {
  workspaceRoot: string;
  workspaceId?: string;
  initializeTimeoutMs?: number;
  detectTimeoutMs?: number;
  analyzeTimeoutMs?: number;
  maxOldSpaceMb?: number;
}

export type ProviderRpcResult<T> = T;

interface PendingRequest {
  method: string;
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

const ALLOWED_WIN_ENV = [
  'PATH',
  'PATHEXT',
  'SystemRoot',
  'SYSTEMROOT',
  'windir',
  'COMSPEC',
  'USERPROFILE',
  'APPDATA',
  'LOCALAPPDATA',
  'TEMP',
  'TMP',
];
const ALLOWED_POSIX_ENV = ['PATH', 'HOME', 'TMPDIR', 'TMP', 'TEMP', 'LANG', 'LC_ALL', 'LC_CTYPE'];

export function buildProviderEnv(workspaceId?: string): NodeJS.ProcessEnv {
  const allowed = process.platform === 'win32' ? ALLOWED_WIN_ENV : ALLOWED_POSIX_ENV;
  const env: NodeJS.ProcessEnv = {};
  for (const key of allowed) {
    const value = process.env[key];
    if (value !== undefined) env[key] = value;
  }
  env.WEAVE_PROVIDER = '1';
  if (workspaceId) env.WEAVE_WORKSPACE_ID = workspaceId;
  return env;
}

export class ProviderHost {
  private child: ChildProcessWithoutNullStreams | null = null;
  private nextId = 1;
  private readonly pending = new Map<number, PendingRequest>();
  private stderrTail = '';
  private startedAt = 0;
  private lastAnalyzeMs: number | null = null;
  private exited = false;
  private lastExitCode: number | null = null;
  initialized: unknown = null;

  constructor(
    private readonly provider: { manifest: ProviderManifest; entryPath: string | null; packageVersion: string },
    private readonly opts: ProviderHostOptions,
  ) {}

  get stderrSummary(): string {
    return this.stderrTail;
  }

  get pid(): number | null {
    return this.child?.pid ?? null;
  }

  get metrics(): { lastStartMs: number | null; lastAnalyzeMs: number | null; lastExitCode: number | null } {
    return {
      lastStartMs: this.startedAt > 0 ? Date.now() - this.startedAt : null,
      lastAnalyzeMs: this.lastAnalyzeMs,
      lastExitCode: this.lastExitCode,
    };
  }

  async start(): Promise<unknown> {
    if (this.child) return this.initialized;
    if (!this.provider.entryPath) throw new Error('provider-entry-missing');
    this.startedAt = Date.now();
    const maxOldSpaceMb = this.opts.maxOldSpaceMb ?? 1024;
    const args = [`--max-old-space-size=${maxOldSpaceMb}`];
    const inspect = process.env.WEAVE_PROVIDER_INSPECT;
    if (inspect) args.push(`--inspect=${inspect === '1' ? '127.0.0.1:9229' : inspect}`);
    args.push(this.provider.entryPath);
    const child = spawn(process.execPath, args, {
      cwd: this.opts.workspaceRoot,
      env: buildProviderEnv(this.opts.workspaceId),
      shell: false,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.child = child;
    this.exited = false;
    const framer = new LineFramer(
      (line) => this.onStdoutLine(line),
      (err) => this.protocolError(err.message),
    );
    child.stdout.on('data', (chunk: Buffer) => framer.push(chunk));
    child.stdout.on('end', () => framer.end());
    child.stderr.on('data', (chunk: Buffer) => {
      const text = chunk.toString('utf8').replace(/\x1b\[[0-9;]*m/g, '');
      this.stderrTail = (this.stderrTail + text).slice(-8192);
    });
    child.on('error', (err) => this.onExit(null, `spawn-error:${err.message}`));
    child.on('exit', (code) => this.onExit(code, 'provider-exited'));
    const result = await this.request<Record<string, unknown>>(
      'initialize',
      {
        protocolVersion: 1,
        client: { name: 'weave', version: '1' },
        workspace: { root: this.opts.workspaceRoot, workspaceId: this.opts.workspaceId ?? 'baseline' },
        limits: {
          maxFileBytes: this.provider.manifest.limits?.maxFileBytes ?? 2_097_152,
          maxFilesPerRequest: this.provider.manifest.limits?.maxFilesPerRequest ?? 200,
        },
      },
      this.opts.initializeTimeoutMs ?? 10_000,
    );
    if (Number(result?.protocolVersion) !== 1) {
      await this.kill();
      throw new Error('unsupported-protocol-version');
    }
    this.initialized = result;
    return result;
  }

  async detect(signal?: AbortSignal): Promise<Record<string, unknown>> {
    await this.start();
    return this.request<Record<string, unknown>>(
      'detect',
      { workspace: { root: this.opts.workspaceRoot, workspaceId: this.opts.workspaceId ?? 'baseline' } },
      this.opts.detectTimeoutMs ?? 10_000,
      signal,
    );
  }

  async analyze(
    params: Record<string, unknown>,
    opts: { timeoutMs?: number; signal?: AbortSignal } = {},
  ): Promise<Record<string, unknown>> {
    await this.start();
    const started = Date.now();
    try {
      return await this.request<Record<string, unknown>>(
        'analyze',
        params,
        opts.timeoutMs ?? this.opts.analyzeTimeoutMs ?? 60_000,
        opts.signal,
      );
    } finally {
      this.lastAnalyzeMs = Date.now() - started;
    }
  }

  private request<T>(
    method: string,
    params: Record<string, unknown>,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<T> {
    if (!this.child || this.exited) return Promise.reject(new Error('provider-not-running'));
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        this.send({ jsonrpc: '2.0', method: '$/cancelRequest', params: { id } });
        reject(new Error(`provider-timeout:${method}`));
      }, timeoutMs);
      const onAbort = (): void => {
        const pending = this.pending.get(id);
        if (!pending) return;
        clearTimeout(pending.timer);
        this.pending.delete(id);
        this.send({ jsonrpc: '2.0', method: '$/cancelRequest', params: { id } });
        reject(new Error('request-cancelled'));
      };
      if (signal) {
        if (signal.aborted) {
          clearTimeout(timer);
          reject(new Error('request-cancelled'));
          return;
        }
        signal.addEventListener('abort', onAbort, { once: true });
      }
      this.pending.set(id, {
        method,
        resolve: (value) => {
          signal?.removeEventListener('abort', onAbort);
          resolve(value as T);
        },
        reject: (err) => {
          signal?.removeEventListener('abort', onAbort);
          reject(err);
        },
        timer,
      });
      try {
        this.send({ jsonrpc: '2.0', id, method, params });
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  private send(message: Record<string, unknown>): void {
    if (!this.child || this.exited) throw new Error('provider-not-running');
    const line = encodeJsonRpc(message);
    const ok = this.child.stdin.write(line);
    if (!ok) {
      // stdout backpressure is handled by the provider; stdin drains eventually.
    }
  }

  private onStdoutLine(line: string): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      this.protocolError('invalid-json');
      return;
    }
    if (!parsed || typeof parsed !== 'object') {
      this.protocolError('invalid-message');
      return;
    }
    const msg = parsed as { id?: unknown; result?: unknown; error?: { code?: number; message?: string } };
    if (msg.id === undefined || typeof msg.id !== 'number') return;
    const pending = this.pending.get(msg.id);
    if (!pending) return;
    clearTimeout(pending.timer);
    this.pending.delete(msg.id);
    if (msg.error) {
      const error = new Error(`provider-rpc-error:${msg.error.code ?? 'unknown'}:${msg.error.message ?? ''}`);
      (error as Error & { code?: number }).code = msg.error.code;
      pending.reject(error);
    } else {
      pending.resolve(msg.result);
    }
  }

  private protocolError(code: string): void {
    this.stderrTail = `${this.stderrTail}\n${code}`.slice(-8192);
    for (const [id, pending] of this.pending) {
      clearTimeout(pending.timer);
      this.pending.delete(id);
      pending.reject(new Error(`provider-protocol-error:${code}`));
    }
  }

  private onExit(code: number | null, reason: string): void {
    if (this.exited) return;
    this.exited = true;
    this.lastExitCode = code;
    for (const [id, pending] of this.pending) {
      clearTimeout(pending.timer);
      this.pending.delete(id);
      pending.reject(new Error(code === 0 && reason === 'provider-exited' ? 'provider-exited' : `provider-crashed:${code ?? 'signal'}`));
    }
  }

  async shutdown(): Promise<void> {
    if (!this.child || this.exited) return;
    try {
      await this.request('shutdown', {}, 1_500);
    } catch {
      /* best-effort */
    }
    try {
      this.send({ jsonrpc: '2.0', method: 'exit', params: {} });
    } catch {
      /* already dead */
    }
    const child = this.child;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        if (!this.exited) {
          try {
            if (process.platform === 'win32' && child.pid) {
              execFileSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
                stdio: 'ignore',
                timeout: 2_000,
              });
            } else {
              child.kill('SIGKILL');
            }
          } catch {
            /* ignore */
          }
        }
        resolve();
      }, 1_000);
      child.once('exit', () => {
        clearTimeout(timer);
        resolve();
      });
    });
    this.child = null;
  }

  async kill(): Promise<void> {
    const child = this.child;
    if (!child) return;
    this.child = null;
    this.exited = true;
    try {
      child.kill();
    } catch {
      /* ignore */
    }
  }
}

const ALLOWED_SYMBOL_KINDS = new Set([
  'module',
  'namespace',
  'class',
  'interface',
  'type',
  'enum',
  'function',
  'method',
  'variable',
  'property',
  'unknown',
]);
const ALLOWED_EDGE_RELATIONS = new Set([
  'imports',
  'exports',
  'extends',
  'implements',
  'loads-dynamically',
  'calls',
  'references',
  'instantiates',
]);
const ALLOWED_RESOLUTIONS = new Set(['resolved', 'external', 'unresolved', 'inferred']);

export function validateProviderFileResult(result: unknown, file: string, contentHash: string): ProviderFileResult {
  if (!result || typeof result !== 'object') throw new Error('provider-result-invalid');
  const r = result as Partial<ProviderFileResult>;
  if (r.file !== file) throw new Error('provider-result-file-mismatch');
  if (r.contentHash !== contentHash) throw new Error('content-hash-mismatch');
  if (!Array.isArray(r.symbols) || !Array.isArray(r.edges)) throw new Error('provider-result-invalid');
  const symbols: ProviderSymbol[] = r.symbols
    .filter((s) => s && typeof s.key === 'string' && s.key.length > 0 && typeof s.name === 'string' && s.span)
    .map((s) => ({
      key: s.key.slice(0, 256),
      kind: ALLOWED_SYMBOL_KINDS.has(String(s.kind)) ? s.kind : 'unknown',
      name: s.name.slice(0, 512),
      qualifiedName: (s.qualifiedName ?? s.name).slice(0, 1024),
      container: s.container?.slice(0, 512),
      exported: s.exported,
      span: {
        startLine: Math.max(1, Math.trunc(Number(s.span?.startLine) || 1)),
        startColumn: Math.max(0, Math.trunc(Number(s.span?.startColumn) || 0)),
        endLine: Math.max(1, Math.trunc(Number(s.span?.endLine) || 1)),
        endColumn: Math.max(0, Math.trunc(Number(s.span?.endColumn) || 0)),
      },
      signature: s.signature?.slice(0, 512),
      identityQuality: s.identityQuality ?? 'syntax-location-v1',
    }));
  const edges: ProviderEdge[] = r.edges
    .filter(
      (e) =>
        e &&
        e.from?.file === file &&
        e.evidence?.file === file &&
        ALLOWED_EDGE_RELATIONS.has(String(e.relation)) &&
        ALLOWED_RESOLUTIONS.has(String(e.resolution)) &&
        Number.isFinite(Number(e.evidence.line)),
    )
    .map((e) => ({
      relation: e.relation,
      from: e.from,
      to: e.to ?? {},
      resolution: e.resolution,
      typeOnly: e.typeOnly,
      reExport: e.reExport,
      evidence: {
        file: file,
        line: Math.max(1, Math.trunc(Number(e.evidence.line))),
        column: Number.isFinite(Number(e.evidence.column)) ? Math.max(0, Math.trunc(Number(e.evidence.column))) : undefined,
      },
    }));
  return {
    file,
    contentHash,
    language: r.language,
    status: r.status === 'partial' || r.status === 'skipped' || r.status === 'error' ? r.status : 'ok',
    reason: r.reason,
    symbols,
    edges,
    diagnostics: Array.isArray(r.diagnostics) ? r.diagnostics.slice(0, 50) : undefined,
    truncated: r.truncated,
  };
}
