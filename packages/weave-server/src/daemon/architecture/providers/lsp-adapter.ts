import { execFileSync, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import type {
  ProviderEdge,
  ProviderFileResult,
  ProviderManifest,
  ProviderSymbol,
  SymbolKind,
} from '@weavecode/core';
import { ContentLengthFramer } from './batch-framing.js';
import { buildProviderEnv, type ProviderHostOptions } from './provider-host.js';
import type { LspLaunch } from './manifest.js';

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
    if (this.child && !this.exited) return;
    this.child = null;
    this.exited = false;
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

  async initialize(
    workspaceRoot: string,
    timeoutMs = this.opts.timeoutMs ?? 10_000,
    initializationOptions?: Record<string, unknown>,
  ): Promise<unknown> {
    await this.start();
    const rootUri = pathToFileUri(workspaceRoot);
    const result = await this.request(
      'initialize',
      {
        processId: process.pid,
        rootUri,
        workspaceFolders: [{ uri: rootUri, name: path.basename(workspaceRoot) }],
        capabilities: {
          textDocument: {
            documentSymbol: { hierarchicalDocumentSymbolSupport: true },
            references: { dynamicRegistration: false },
            definition: { dynamicRegistration: false },
          },
          workspace: { symbol: { dynamicRegistration: false } },
        },
        ...(initializationOptions ? { initializationOptions } : {}),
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
    const header = Buffer.from(`Content-Length: ${body.length}\r\n\r\n`, 'ascii');
    this.child.stdin.write(Buffer.concat([header, body]));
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

interface LspRange {
  start: { line: number; character: number };
  end: { line: number; character: number };
}

interface FlatSymbol {
  name: string;
  kind: SymbolKind;
  range: LspRange;
  selectionRange: LspRange;
  container?: string;
  detail?: string;
}

const LSP_SYMBOL_KINDS: Record<number, SymbolKind> = {
  1: 'module',
  2: 'module',
  3: 'namespace',
  4: 'module',
  5: 'class',
  6: 'method',
  7: 'property',
  8: 'property',
  9: 'method',
  10: 'enum',
  11: 'interface',
  12: 'function',
  13: 'variable',
  14: 'variable',
  22: 'property',
  23: 'class',
  26: 'type',
};

function lspKindOf(code: unknown): SymbolKind {
  return typeof code === 'number' && LSP_SYMBOL_KINDS[code] ? LSP_SYMBOL_KINDS[code]! : 'unknown';
}

function asRange(value: unknown): LspRange | null {
  if (!value || typeof value !== 'object') return null;
  const r = value as { start?: { line?: unknown; character?: unknown }; end?: { line?: unknown; character?: unknown } };
  const line = Number(r.start?.line);
  const character = Number(r.start?.character);
  const endLine = Number(r.end?.line);
  const endCharacter = Number(r.end?.character);
  if (![line, character, endLine, endCharacter].every(Number.isFinite)) return null;
  return {
    start: { line, character },
    end: { line: endLine, character: endCharacter },
  };
}

function flattenLspSymbols(raw: unknown, container?: string, out: FlatSymbol[] = [], depth = 0): FlatSymbol[] {
  if (!Array.isArray(raw) || depth > 8) return out;
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const sym = item as Record<string, unknown>;
    const name = typeof sym.name === 'string' ? sym.name : null;
    if (!name) continue;
    const location = sym.location as Record<string, unknown> | undefined;
    const range = asRange(sym.range ?? location?.range);
    const selectionRange = asRange(sym.selectionRange) ?? range;
    if (!range || !selectionRange) continue;
    out.push({
      name,
      kind: lspKindOf(sym.kind),
      range,
      selectionRange,
      container: container ?? (typeof sym.containerName === 'string' ? sym.containerName : undefined),
      detail: typeof sym.detail === 'string' ? sym.detail : undefined,
    });
    if (Array.isArray(sym.children)) flattenLspSymbols(sym.children, container ? `${container}.${name}` : name, out, depth + 1);
  }
  return out;
}

function uriToProjectPath(uri: string, root: string): string | null {
  if (!uri.startsWith('file://')) return null;
  let value = decodeURIComponent(uri.slice(7));
  if (process.platform === 'win32' && /^\/[A-Za-z]:/.test(value)) value = value.slice(1);
  const abs = path.resolve(value);
  const rel = path.relative(root, abs);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return null;
  return rel.split(path.sep).join('/');
}

export class LspProviderHost {
  private readonly client: LspClient;
  private started = false;
  private startedAt = 0;
  private lastAnalyzeMs: number | null = null;
  private capabilities: Record<string, unknown> = {};
  private lastExitCode: number | null = null;
  initialized: unknown = null;

  constructor(
    private readonly provider: { manifest: ProviderManifest; lspLaunch: LspLaunch; packageVersion: string },
    private readonly opts: ProviderHostOptions,
  ) {
    this.client = new LspClient({
      command: provider.lspLaunch.command,
      args: provider.lspLaunch.args,
      cwd: opts.workspaceRoot,
      env: buildProviderEnv(opts.workspaceId),
      timeoutMs: opts.initializeTimeoutMs ?? 10_000,
    });
  }

  get pid(): number | null {
    return this.client.pid;
  }

  get stderrSummary(): string {
    return this.client.stderrSummary;
  }

  get metrics(): { lastStartMs: number | null; lastAnalyzeMs: number | null; lastExitCode: number | null } {
    return {
      lastStartMs: this.startedAt > 0 ? Date.now() - this.startedAt : null,
      lastAnalyzeMs: this.lastAnalyzeMs,
      lastExitCode: this.lastExitCode,
    };
  }

  async start(): Promise<unknown> {
    if (this.started) return this.initialized;
    this.startedAt = Date.now();
    try {
      const init = (await this.client.initialize(
        this.opts.workspaceRoot,
        this.opts.initializeTimeoutMs ?? 10_000,
        this.provider.lspLaunch.initializationOptions,
      )) as Record<string, unknown> | null;
      this.capabilities =
        init && typeof init.capabilities === 'object' && init.capabilities
          ? (init.capabilities as Record<string, unknown>)
          : {};
      this.initialized = init;
      this.started = true;
      return init;
    } catch (err) {
      await this.client.close().catch(() => undefined);
      throw err;
    }
  }

  async detect(signal?: AbortSignal): Promise<Record<string, unknown>> {
    await this.start();
    if (signal?.aborted) throw new Error('request-cancelled');
    const caps = this.capabilities;
    const features: string[] = [];
    if (caps.documentSymbolProvider) features.push('symbols');
    if (caps.referencesProvider || caps.definitionProvider) features.push('references');
    if (caps.diagnosticProvider) features.push('diagnostics');
    const available = features.includes('symbols');
    return {
      available,
      workspaceId: this.opts.workspaceId ?? 'baseline',
      analysisLevel: available ? this.provider.manifest.analysisLevel : 'syntax',
      capabilities: { features, incremental: false, workspaceIsolation: true },
      reasons: available ? [] : [{ code: 'lsp-capability-missing', message: 'documentSymbolProvider' }],
      environment: {
        provider: this.provider.packageVersion,
        package: this.provider.lspLaunch.packageName,
        packageVersion: this.provider.lspLaunch.packageVersion,
      },
    };
  }

  async analyze(
    params: Record<string, unknown>,
    opts: { timeoutMs?: number; signal?: AbortSignal } = {},
  ): Promise<Record<string, unknown>> {
    await this.start();
    const started = Date.now();
    const signal = opts.signal;
    const timeoutMs = opts.timeoutMs ?? this.opts.analyzeTimeoutMs ?? 60_000;
    const files = Array.isArray(params.files)
      ? (params.files as Array<Record<string, unknown>>)
      : [];
    const out: ProviderFileResult[] = [];
    try {
      if (!this.capabilities.documentSymbolProvider) {
        for (const file of files) {
          out.push({
            file: String(file.path ?? ''),
            contentHash: String(file.contentHash ?? ''),
            language: this.provider.manifest.languages[0],
            status: 'error',
            reason: 'lsp-capability-missing',
            symbols: [],
            edges: [],
          });
        }
        return { files: out, degradedReasons: ['lsp-capability-missing'] };
      }
      const maxSymbols = this.provider.manifest.limits?.maxSymbolsPerFile ?? 1000;
      const maxEdges = this.provider.manifest.limits?.maxEdgesPerFile ?? 5000;
      for (const file of files) {
        if (signal?.aborted) throw new Error('request-cancelled');
        const rel = String(file.path ?? '');
        const contentHash = String(file.contentHash ?? '');
        const language =
          typeof file.language === 'string' && file.language
            ? file.language
            : this.provider.manifest.languages[0];
        const read = this.readWorkspaceFile(rel);
        if (!read.ok) {
          out.push({
            file: rel,
            contentHash,
            language,
            status: read.reason === 'file-too-large' ? 'skipped' : read.reason === 'workspace-escaped' ? 'skipped' : 'error',
            reason: read.reason,
            symbols: [],
            edges: [],
          });
          continue;
        }
        const uri = pathToFileUri(path.join(path.resolve(this.opts.workspaceRoot), rel));
        const open = {
          textDocument: {
            uri,
            languageId: this.provider.lspLaunch.languageId,
            version: 1,
            text: read.content,
          },
        };
        let symbols: ProviderSymbol[] = [];
        const edges: ProviderEdge[] = [];
        let truncated = false;
        try {
          this.client.notify('textDocument/didOpen', open);
          const rawSymbols = await this.client.request(
            'textDocument/documentSymbol',
            { textDocument: { uri } },
            timeoutMs,
            signal,
          );
          const flat = flattenLspSymbols(rawSymbols);
          if (flat.length > maxSymbols) truncated = true;
          symbols = flat.slice(0, maxSymbols).map((s) => {
            const startLine = Math.max(1, s.range.start.line + 1);
            const startColumn = Math.max(0, s.range.start.character);
            const endLine = Math.max(startLine, s.range.end.line + 1);
            const endColumn = Math.max(0, s.range.end.character);
            const key = `lsp_${createHash('sha256')
              .update(`${this.provider.manifest.id}\0${rel}\0${s.name}\0${startLine}:${startColumn}`)
              .digest('hex')
              .slice(0, 32)}`;
            return {
              key,
              kind: s.kind,
              name: s.name,
              qualifiedName: s.container ? `${s.container}.${s.name}` : s.name,
              container: s.container,
              span: { startLine, startColumn, endLine, endColumn },
              signature: s.detail,
              identityQuality: 'lsp-symbol',
            };
          });
          if (this.capabilities.referencesProvider) {
            const seen = new Set<string>();
            for (const sym of symbols.slice(0, 30)) {
              if (signal?.aborted) throw new Error('request-cancelled');
              const refs = await this.client.request(
                'textDocument/references',
                {
                  textDocument: { uri },
                  position: { line: sym.span.startLine - 1, character: sym.span.startColumn },
                  context: { includeDeclaration: false },
                },
                timeoutMs,
                signal,
              );
              if (!Array.isArray(refs)) continue;
              for (const loc of refs) {
                if (!loc || typeof loc !== 'object') continue;
                const l = loc as { uri?: unknown; range?: unknown };
                if (typeof l.uri !== 'string') continue;
                const range = asRange(l.range);
                if (!range) continue;
                const target = uriToProjectPath(l.uri, path.resolve(this.opts.workspaceRoot));
                const dedupe = `${sym.key}|${l.uri}|${range.start.line}:${range.start.character}`;
                if (seen.has(dedupe)) continue;
                seen.add(dedupe);
                if (edges.length >= maxEdges) {
                  truncated = true;
                  break;
                }
                edges.push({
                  relation: 'references',
                  from: { file: rel, symbolKey: sym.key },
                  to: target ? { file: target } : { ref: l.uri },
                  resolution: target ? 'resolved' : 'external',
                  evidence: { file: rel, line: sym.span.startLine, column: sym.span.startColumn },
                });
              }
              if (edges.length >= maxEdges) {
                truncated = true;
                break;
              }
            }
          }
          out.push({
            file: rel,
            contentHash,
            language,
            status: 'ok',
            symbols,
            edges,
            ...(truncated ? { truncated: true } : {}),
          });
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          if (message.startsWith('lsp-rpc-error')) {
            out.push({
              file: rel,
              contentHash,
              language,
              status: 'error',
              reason: message.slice(0, 256),
              symbols: [],
              edges: [],
            });
          } else {
            throw err;
          }
        } finally {
          this.client.notify('textDocument/didClose', { textDocument: { uri } });
        }
      }
      return { files: out, degradedReasons: [] };
    } finally {
      this.lastAnalyzeMs = Date.now() - started;
      this.lastExitCode = null;
    }
  }

  private readWorkspaceFile(
    rel: string,
  ): { ok: true; content: string } | { ok: false; reason: 'workspace-escaped' | 'file-too-large' | 'read-failed' } {
    try {
      const root = realpathSync(path.resolve(this.opts.workspaceRoot));
      const abs = path.resolve(root, rel);
      if (abs !== root && !abs.startsWith(root + path.sep)) return { ok: false, reason: 'workspace-escaped' };
      const real = realpathSync(abs);
      if (real !== root && !real.startsWith(root + path.sep)) return { ok: false, reason: 'workspace-escaped' };
      const st = statSync(real);
      if (!st.isFile()) return { ok: false, reason: 'read-failed' };
      if (st.size > (this.provider.manifest.limits?.maxFileBytes ?? 2_097_152)) {
        return { ok: false, reason: 'file-too-large' };
      }
      return { ok: true, content: readFileSync(real, 'utf8') };
    } catch {
      return { ok: false, reason: 'read-failed' };
    }
  }

  async definition(rel: string, line: number, character: number, signal?: AbortSignal): Promise<unknown> {
    await this.start();
    if (!this.capabilities.definitionProvider) return [];
    const uri = pathToFileUri(path.join(path.resolve(this.opts.workspaceRoot), rel));
    return this.client.request(
      'textDocument/definition',
      { textDocument: { uri }, position: { line, character } },
      this.opts.analyzeTimeoutMs ?? 10_000,
      signal,
    );
  }

  async workspaceSymbols(query: string, signal?: AbortSignal): Promise<unknown> {
    await this.start();
    if (!this.capabilities.workspaceSymbolProvider) return [];
    return this.client.request(
      'workspace/symbol',
      { query },
      this.opts.analyzeTimeoutMs ?? 10_000,
      signal,
    );
  }

  async didChange(rel: string, text: string, version = 2): Promise<void> {
    await this.start();
    const uri = pathToFileUri(path.join(path.resolve(this.opts.workspaceRoot), rel));
    this.client.notify('textDocument/didChange', {
      textDocument: { uri, version },
      contentChanges: [{ text }],
    });
  }

  async shutdown(): Promise<void> {
    await this.client.close().catch(() => undefined);
  }

  async kill(): Promise<void> {
    await this.client.close().catch(() => undefined);
  }
}
