import { readFileSync } from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline';

const PROTOCOL_VERSION = 2;
let workspaceRoot = process.cwd();
let workspaceId = 'baseline';
let workspaceOpened = false;
let version = '0.1.0';
try {
  const pkg = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8'));
  if (typeof pkg.version === 'string') version = pkg.version;
} catch {
  /* keep fallback */
}
const cancelled = new Set();

function write(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}
function reply(id, result) {
  write({ jsonrpc: '2.0', id, result });
}
function replyError(id, code, message) {
  write({ jsonrpc: '2.0', id, error: { code, message } });
}

function analyzeFile(file, contentHash, content) {
  const lines = content.split(/\r?\n/);
  const symbols = [];
  const edges = [];
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const lineNo = i + 1;
    const def = line.match(/^(\s*)(?:async\s+)?(class|def)\s+([A-Za-z_][A-Za-z0-9_]*)/);
    if (def && def[1] === '') {
      const kind = def[2] === 'class' ? 'class' : 'function';
      const name = def[3];
      symbols.push({
        key: `py_${contentHash.slice(0, 8)}_${lineNo}_${name}`,
        kind,
        name,
        qualifiedName: name,
        exported: !name.startsWith('_'),
        span: { startLine: lineNo, startColumn: line.length - line.trimStart().length, endLine: lineNo, endColumn: line.length },
        signature: line.trim(),
        identityQuality: 'syntax-location-v1',
      });
    }
    const imp = line.match(/^\s*(?:from\s+([A-Za-z_][\w.]*)\s+import|import\s+([A-Za-z_][\w.]*))/);
    if (imp) {
      const target = imp[1] || imp[2];
      edges.push({
        relation: 'imports',
        from: { file },
        to: { ref: target },
        resolution: 'external',
        evidence: { file, line: lineNo, column: 0 },
      });
    }
  }
  return {
    file,
    contentHash,
    language: 'python',
    status: 'ok',
    symbols,
    edges,
    diagnostics: [],
  };
}

async function handle(msg) {
  const id = msg.id;
  if (typeof id !== 'number') return;
  const params = msg.params || {};
  if (msg.method === 'initialize') {
    if (Number(params.protocolVersion) !== PROTOCOL_VERSION) {
      replyError(id, -32001, `Unsupported protocol version: ${String(params.protocolVersion)}`);
      return;
    }
    if (params.workspace && typeof params.workspace.root === 'string') workspaceRoot = path.resolve(params.workspace.root);
    if (params.workspace && typeof params.workspace.workspaceId === 'string') workspaceId = params.workspace.workspaceId;
    workspaceOpened = false;
    reply(id, {
      protocolVersion: PROTOCOL_VERSION,
      provider: { id: 'python-basic', version },
      capabilities: { features: ['symbols', 'imports', 'diagnostics'], incremental: true, workspaceIsolation: true, workspaceIndex: true, workspaceManifest: true },
      limits: { maxFileBytes: 1048576, maxFilesPerRequest: 200, maxResponseBytes: 16777216 },
    });
    return;
  }
  if (msg.method === 'workspace/open') {
    if (params.root) workspaceRoot = path.resolve(String(params.root));
    if (params.workspaceId) workspaceId = String(params.workspaceId);
    workspaceOpened = true;
    reply(id, { workspaceId, files: Array.isArray(params.files) ? params.files.length : 0 });
    return;
  }
  if (msg.method === 'detect') {
    reply(id, {
      available: true,
      workspaceId,
      analysisLevel: 'syntax',
      capabilities: { features: ['symbols', 'imports', 'diagnostics'], incremental: true, workspaceIsolation: true },
      reasons: [],
      environment: { node: process.version, provider: version },
    });
    return;
  }
  if (msg.method === 'analyze') {
    if (!workspaceOpened) {
      replyError(id, -32001, 'workspace/open must be called before analyze');
      return;
    }
    const files = Array.isArray(params.files) ? params.files : [];
    const out = [];
    for (const f of files) {
      if (cancelled.has(id)) {
        replyError(id, -32800, 'cancelled');
        return;
      }
      const rel = String(f.path || '');
      const abs = path.resolve(workspaceRoot, rel);
      if (!abs.startsWith(path.resolve(workspaceRoot) + path.sep) && abs !== path.resolve(workspaceRoot)) continue;
      try {
        const content = readFileSync(abs, 'utf8').slice(0, 1048576);
        out.push(analyzeFile(rel, String(f.contentHash || ''), content));
      } catch {
        out.push({ file: rel, contentHash: String(f.contentHash || ''), language: 'python', status: 'error', reason: 'read-failed', symbols: [], edges: [] });
      }
    }
    reply(id, { files: out });
    return;
  }
  if (msg.method === 'shutdown') {
    reply(id, { ok: true });
    return;
  }
  if (msg.method === '$/cancelRequest') {
    if (params && typeof params.id === 'number') cancelled.add(params.id);
    return;
  }
  replyError(id, -32601, `unknown method: ${String(msg.method)}`);
}

const rl = createInterface({ input: process.stdin });
rl.on('line', (line) => {
  if (!line.trim()) return;
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    return;
  }
  if (msg.method === 'exit') process.exit(0);
  void handle(msg).catch((err) => {
    if (typeof msg.id === 'number') replyError(msg.id, -32603, String(err && err.message ? err.message : err));
  });
});
