import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createInterface } from 'node:readline';
import ts from 'typescript';
import { analyzeWorkspace, clearProgramCache, type AnalyzeRequest } from './analyze.js';

const PROTOCOL_VERSION = 1;
const pkgRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
let version = '0.1.0';
try {
  const pkg = JSON.parse(readFileSync(path.join(pkgRoot, 'package.json'), 'utf-8')) as { version?: string };
  if (pkg.version) version = pkg.version;
} catch {
  /* keep fallback */
}

interface RpcMessage {
  jsonrpc?: string;
  id?: number;
  method?: string;
  params?: Record<string, unknown>;
}

let workspaceRoot = process.cwd();
let workspaceId = 'baseline';
const cancelled = new Set<number>();
let shuttingDown = false;

function write(message: Record<string, unknown>): void {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

function reply(id: number, result: unknown): void {
  write({ jsonrpc: '2.0', id, result });
}

function replyError(id: number, code: number, message: string): void {
  write({ jsonrpc: '2.0', id, error: { code, message } });
}

const capabilities = {
  features: ['symbols', 'imports', 'exports', 'extends', 'implements', 'diagnostics'],
  incremental: true,
  workspaceIsolation: true,
  workspaceIndex: true,
};

async function handleRequest(msg: RpcMessage): Promise<void> {
  const id = msg.id;
  if (typeof id !== 'number') return;
  const params = msg.params ?? {};
  if (msg.method === 'initialize') {
    if (Number(params.protocolVersion) !== PROTOCOL_VERSION) {
      replyError(id, -32001, `Unsupported protocol version: ${String(params.protocolVersion)}`);
      return;
    }
    const workspace = params.workspace as { root?: string; workspaceId?: string } | undefined;
    if (workspace?.root) workspaceRoot = path.resolve(workspace.root);
    if (workspace?.workspaceId) workspaceId = workspace.workspaceId;
    clearProgramCache();
    reply(id, {
      protocolVersion: PROTOCOL_VERSION,
      provider: { id: 'typescript', version },
      capabilities,
      limits: { maxFileBytes: 2_097_152, maxFilesPerRequest: 200 },
    });
    return;
  }
  if (msg.method === 'detect') {
    const hasTsconfig = ts.findConfigFile(workspaceRoot, ts.sys.fileExists, 'tsconfig.json') !== undefined;
    reply(id, {
      available: true,
      workspaceId,
      analysisLevel: hasTsconfig ? 'static-semantic' : 'syntax',
      capabilities,
      reasons: hasTsconfig ? [] : [{ code: 'no-tsconfig', message: 'No tsconfig.json; semantic analysis falls back to syntax' }],
      environment: { typescript: ts.version, node: process.version },
    });
    return;
  }
  if (msg.method === 'analyze') {
    if (cancelled.has(id)) {
      cancelled.delete(id);
      replyError(id, -32800, 'Request cancelled');
      return;
    }
    try {
      const req = params as unknown as AnalyzeRequest;
      const response = await analyzeWorkspace({ ...req, workspaceId: (req.workspaceId ?? workspaceId) || 'baseline' }, workspaceRoot);
      if (cancelled.has(id)) {
        cancelled.delete(id);
        replyError(id, -32800, 'Request cancelled');
        return;
      }
      reply(id, response);
    } catch (err) {
      replyError(id, -32603, err instanceof Error ? err.message : String(err));
    }
    return;
  }
  if (msg.method === 'shutdown') {
    clearProgramCache();
    shuttingDown = true;
    reply(id, null);
    return;
  }
  replyError(id, -32601, `Method not found: ${String(msg.method)}`);
}

function handleNotification(msg: RpcMessage): void {
  if (msg.method === '$/cancelRequest') {
    const cancelId = (msg.params as { id?: unknown } | undefined)?.id;
    if (typeof cancelId === 'number') cancelled.add(cancelId);
    return;
  }
  if (msg.method === 'exit') {
    clearProgramCache();
    process.exit(0);
  }
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let parsed: RpcMessage;
  try {
    parsed = JSON.parse(trimmed) as RpcMessage;
  } catch {
    write({ jsonrpc: '2.0', error: { code: -32700, message: 'Parse error' } });
    return;
  }
  if (typeof parsed.id === 'number') {
    void handleRequest(parsed);
  } else {
    handleNotification(parsed);
  }
});
rl.on('close', () => {
  if (shuttingDown) process.exit(0);
});

process.on('uncaughtException', (err) => {
  process.stderr.write(`${err instanceof Error ? err.stack ?? err.message : String(err)}\n`);
  process.exit(1);
});
