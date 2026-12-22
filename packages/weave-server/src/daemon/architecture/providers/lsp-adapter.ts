import { execFileSync, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { ContentLengthFramer } from './batch-framing.js';
import { buildProviderEnv } from './provider-host.js';

export interface LspClientOptions {
  command: string;
  args?: string[];
  cwd: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  maxMessageBytes?: number;
}

interface PendingRpc {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
  method: string;
}

export class LspClient {
  private child: ChildProcessWithoutNullStreams | null = null;
  private nextId = 1;
  private pending = new Map<number, PendingRpc>();
  private stderrTail = '';
  private exited = false;

  constructor(private readonly opts: LspClientOptions) {}

  get pid(): number | null {
    return this.child?.pid ?? null;
  }

  get stderrSummary(): string {
    return this.stderrTail;
  }

  async start(): Promise<void> {
    if (this.child) return;
    const child = spawn(this.opts.command, this.opts.args ?? [], {
      cwd: this.opts.cwd,
      env: this.opts.env ?? buildProviderEnv(),
      shell: false,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.child = child;
    this.exited = false;
    const framer = new ContentLengthFramer(
      (msg) => this.onMessage(msg),
      (err) => this.protocolError(err.message),
      this.opts.maxMessageBytes,
    );
    child.stdout.on('data', (chunk: Buffer) => framer.push(chunk));
    child.stderr.on('data', (chunk: Buffer) => {
      this.stderrTail = (this.stderrTail + chunk.toString('utf8')).slice(-4096);
    });
    child.on('error', (err) => this.onExit(`lsp-spawn-failed:${err.message}`));
    child.on('exit', (code) => this.onExit(`lsp-exited:${code ?? 'signal'}`));
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const onSpawn = (): void => {
        if (settled) return;
        settled = true;
        resolve();
      };
      const onError = (err: Error): void => {
        if (settled) return;
        settled = true;
        reject(new Error(`lsp-spawn-failed:${err.message}`));
      };
      child.once('spawn', onSpawn);
      child.once('error', onError);
      if (child.pid) {
        // process may already have spawned before listeners attached on some platforms
        queueMicrotask(onSpawn);
      }
    });
  }

  async initialize(workspaceRoot: string, timeoutMs = this.opts.timeoutMs ?? 10_000): Promise<unknown> {
    await this.start();
    const result = await this.request(
      'initialize',
      {
        processId: process.pid,
        rootUri: pathToFileUri(workspaceRoot),
        capabilities: { textDocument: { documentSymbol: { hierarchicalDocumentSymbolSupport: true } } },
      },
      timeoutMs,
    );
    this.notify('initialized', {});
    return result;
  }

  request(method: string, params: unknown, timeoutMs = this.opts.timeoutMs ?? 10_000, signal?: AbortSignal): Promise<unknown> {
    if (!this.child || this.exited) return Promise.reject(new Error('lsp-not-running'));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        this.notify('$/cancelRequest', { id });
        reject(new Error(`lsp-timeout:${method}`));
      }, timeoutMs);
      const onAbort = (): void => {
        const p = this.pending.get(id);
        if (!p) return;
        clearTimeout(p.timer);
        this.pending.delete(id);
        this.notify('$/cancelRequest', { id });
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
          resolve(value);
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

  notify(method: string, params: unknown): void {
    try {
      this.send({ jsonrpc: '2.0', method, params });
    } catch {
      /* best-effort notification */
    }
  }

  private send(message: Record<string, unknown>): void {
    if (!this.child || this.exited) throw new Error('lsp-not-running');
    const body = Buffer.from(JSON.stringify(message), 'utf8');
    this.child.stdin.write(`Content-Length: ${body.length}\r\n\r\n`);
    this.child.stdin.write(body);
  }

  private onMessage(raw: unknown): void {
    if (!raw || typeof raw !== 'object') return;
    const msg = raw as { id?: unknown; method?: unknown; result?: unknown; error?: { code?: number; message?: string } };
    if (typeof msg.id === 'number' && (msg.result !== undefined || msg.error !== undefined)) {
      const pending = this.pending.get(msg.id);
      if (!pending) return;
      clearTimeout(pending.timer);
      this.pending.delete(msg.id);
      if (msg.error) {
        const err = new Error(`lsp-rpc-error:${msg.error.code ?? 'unknown'}:${msg.error.message ?? ''}`);
        pending.reject(err);
      } else {
        pending.resolve(msg.result);
      }
      return;
    }
    if (typeof msg.id === 'number' && typeof msg.method === 'string') {
      if (msg.method === 'workspace/configuration') {
        this.send({ jsonrpc: '2.0', id: msg.id, result: [] });
      } else {
        this.send({ jsonrpc: '2.0', id: msg.id, result: null });
      }
    }
  }

  private protocolError(message: string): void {
    this.stderrTail = `${this.stderrTail}\n${message}`.slice(-4096);
  }

  private onExit(reason: string): void {
    if (this.exited) return;
    this.exited = true;
    for (const [id, pending] of this.pending) {
      clearTimeout(pending.timer);
      this.pending.delete(id);
      pending.reject(new Error(reason));
    }
  }

  async close(): Promise<void> {
    if (!this.child) return;
    try {
      await this.request('shutdown', null, 1500);
    } catch {
      /* best-effort */
    }
    this.notify('exit', null);
    const child = this.child;
    this.child = null;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        try {
          if (process.platform === 'win32' && child.pid) {
            execFileSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore', timeout: 2000 });
          } else {
            child.kill('SIGKILL');
          }
        } catch {
          /* ignore */
        }
        resolve();
      }, 1000);
      child.once('exit', () => {
        clearTimeout(timer);
        resolve();
      });
    });
  }
}

export function pathToFileUri(p: string): string {
  const normalized = p.replace(/\\/g, '/');
  return `file://${normalized.startsWith('/') ? '' : '/'}${encodeURI(normalized)}`;
}
