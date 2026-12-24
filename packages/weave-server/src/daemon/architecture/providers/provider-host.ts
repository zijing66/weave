import { spawn, execFileSync, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { dirname } from 'node:path';
import { WAI_PROVIDER_PROTOCOL_VERSION, type ProviderManifest } from '@weavecode/core';
import { LineFramer, MAX_PROVIDER_MESSAGE_BYTES, encodeJsonRpc } from './batch-framing.js';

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
  private openedWorkspaceSetHash: string | null = null;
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
    if (this.child && !this.exited) return this.initialized;
    if (this.exited) {
      this.child = null;
      this.initialized = null;
      this.openedWorkspaceSetHash = null;
    }
    if (!this.provider.entryPath) throw new Error('provider-entry-missing');
    this.startedAt = Date.now();
    const manifestHeap = this.provider.manifest.runtime?.nodeArgs
      ?.map((arg) => /^--max-old-space-size=(\d+)$/.exec(arg)?.[1])
      .find((value): value is string => value !== undefined);
    const maxOldSpaceMb = this.opts.maxOldSpaceMb ?? (manifestHeap ? Number(manifestHeap) : 1024);
    const args = [`--max-old-space-size=${maxOldSpaceMb}`];
    for (const arg of this.provider.manifest.runtime?.nodeArgs ?? []) {
      if (arg === '--liftoff-only') {
        if (!args.includes(arg)) args.push(arg);
      }
    }
    const inspect = process.env.WEAVE_PROVIDER_INSPECT;
    if (inspect === '1') args.push('--inspect=127.0.0.1:9229');
    else if (inspect && /^127\.0\.0\.1:\d{1,5}$/.test(inspect)) args.push(`--inspect=${inspect}`);
    args.push(this.provider.entryPath);
    const child = spawn(process.execPath, args, {
      cwd: dirname(this.provider.entryPath),
      env: buildProviderEnv(this.opts.workspaceId),
      shell: false,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.child = child;
    this.exited = false;
    const configuredMax = this.provider.manifest.limits?.maxResponseBytes ?? MAX_PROVIDER_MESSAGE_BYTES;
    const maxMessageBytes = Math.max(1024 * 1024, Math.min(configuredMax, 64 * 1024 * 1024));
    const framer = new LineFramer(
      (line) => this.onStdoutLine(line),
      (err) => this.protocolError(err.message),
      maxMessageBytes,
    );
    child.stdout.on('data', (chunk: Buffer) => framer.push(chunk));
    child.stdout.on('end', () => framer.end());
    child.stderr.on('data', (chunk: Buffer) => {
      const text = chunk.toString('utf8').replace(/\x1b\[[0-9;]*m/g, '');
      this.stderrTail = (this.stderrTail + text).slice(-8192);
    });
    child.on('error', (err) => {
      if (this.child === child) this.onExit(null, `spawn-error:${err.message}`);
    });
    child.on('exit', (code) => {
      if (this.child === child) this.onExit(code, 'provider-exited');
    });
    const result = await this.request<Record<string, unknown>>(
      'initialize',
      {
        protocolVersion: WAI_PROVIDER_PROTOCOL_VERSION,
        client: { name: 'weave', version: '1' },
        workspace: { root: this.opts.workspaceRoot, workspaceId: this.opts.workspaceId ?? 'baseline' },
        limits: {
          maxFileBytes: this.provider.manifest.limits?.maxFileBytes ?? 2_097_152,
          maxFilesPerRequest: this.provider.manifest.limits?.maxFilesPerRequest ?? 200,
          maxBytesPerRequest: this.provider.manifest.limits?.maxBytesPerRequest,
          maxResponseBytes: this.provider.manifest.limits?.maxResponseBytes,
        },
      },
      this.opts.initializeTimeoutMs ?? 10_000,
    );
    if (Number(result?.protocolVersion) !== WAI_PROVIDER_PROTOCOL_VERSION) {
      await this.kill();
      throw new Error('unsupported-protocol-version');
    }
    this.initialized = result;
    return result;
  }

  async openWorkspace(
    params: { workspaceSetHash: string; files: Array<{ path: string; contentHash?: string; sizeBytes?: number }>; reset?: boolean; options?: Record<string, unknown> },
    opts: { timeoutMs?: number; signal?: AbortSignal } = {},
  ): Promise<Record<string, unknown>> {
    await this.start();
    if (!params.reset && this.openedWorkspaceSetHash === params.workspaceSetHash) return { workspaceSetHash: params.workspaceSetHash };
    const result = await this.request<Record<string, unknown>>(
      'workspace/open',
      {
        workspaceId: this.opts.workspaceId ?? 'baseline',
        root: this.opts.workspaceRoot,
        files: params.files,
        workspaceSetHash: params.workspaceSetHash,
        ...(params.reset ? { reset: true } : {}),
        ...(params.options ? { options: params.options } : {}),
      },
      opts.timeoutMs ?? this.opts.detectTimeoutMs ?? 30_000,
      opts.signal,
    );
    this.openedWorkspaceSetHash = params.workspaceSetHash;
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
        try {
          this.send({ jsonrpc: '2.0', method: '$/cancelRequest', params: { id } });
        } catch {
          /* child may already be gone */
        }
        reject(new Error(`provider-timeout:${method}`));
        const grace = setTimeout(() => {
          if (this.pending.size === 0) this.killSync();
        }, 2_000);
        grace.unref?.();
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
    this.killSync();
  }

  private onExit(code: number | null, reason: string): void {
    if (this.exited) return;
    this.exited = true;
    this.openedWorkspaceSetHash = null;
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

  killSync(): void {
    const child = this.child;
    if (!child) return;
    this.child = null;
    this.exited = true;
    try {
      if (process.platform === 'win32' && child.pid) {
        execFileSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore', timeout: 2_000, windowsHide: true });
      } else {
        child.kill('SIGKILL');
      }
    } catch {
      try {
        child.kill();
      } catch {
        /* ignore */
      }
    }
  }
}

export { validateProviderFileResult, normalizeProviderFileResult } from './normalizer.js';
