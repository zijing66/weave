import { readFileSync } from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline';

const PROTOCOL_VERSION = 1;
const MAX_FILE_BYTES = 1024 * 1024;
const MAX_FILES = 200;
const PROVIDER_ID = 'example-basic';
const LANGUAGE = 'example';

let workspaceRoot = process.cwd();
let workspaceId = 'baseline';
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
function fail(id, code, message) {
  write({ jsonrpc: '2.0', id, error: { code, message } });
}

// Replace this function with the language parser. Return one ProviderFileResult.
export function analyzeFile(file, contentHash, content) {
  const lines = content.split(/\r?\n/);
  const symbols = [];
  const edges = [];
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const lineNo = i + 1;
    const decl = line.match(/^symbol\s+([A-Za-z_][A-Za-z0-9_]*)/);
    if (decl) {
      const name = decl[1];
      symbols.push({
        key: `example_${contentHash.slice(0, 8)}_${lineNo}_${name}`,
        kind: 'function',
        name,
        qualifiedName: name,
        exported: true,
        span: { startLine: lineNo, startColumn: 0, endLine: lineNo, endColumn: line.length },
        signature: line.trim(),
        identityQuality: 'syntax-location-v1',
      });
    }
    const imp = line.match(/^use\s+([A-Za-z_][A-Za-z0-9_.]*)/);
    if (imp) {
      edges.push({
        relation: 'imports',
        from: { file },
        to: { ref: imp[1] },
        resolution: 'external',
        evidence: { file, line: lineNo, column: 0 },
      });
    }
  }
  return { file, contentHash, language: LANGUAGE, status: 'ok', symbols, edges, diagnostics: [] };
}

function safeRead(rel) {
  const root = path.resolve(workspaceRoot);
  const abs = path.resolve(root, rel);
  if (abs !== root && !abs.startsWith(`${root}${path.sep}`)) return null;
  const content = readFileSync(abs, 'utf8');
  return content.length > MAX_FILE_BYTES ? content.slice(0, MAX_FILE_BYTES) : content;
}

function handle(msg) {
  if (msg.method === '$/cancelRequest') {
    if (typeof msg.params?.id === 'number') cancelled.add(msg.params.id);
    return;
  }
  const id = msg.id;
  if (typeof id !== 'number') return;
  const params = msg.params ?? {};
  if (msg.method === 'initialize') {
    if (Number(params.protocolVersion) !== PROTOCOL_VERSION) {
      fail(id, -32001, `Unsupported protocol version: ${String(params.protocolVersion)}`);
      return;
    }
    if (typeof params.workspace?.root === 'string') workspaceRoot = path.resolve(params.workspace.root);
    if (typeof params.workspace?.workspaceId === 'string') workspaceId = params.workspace.workspaceId;
    reply(id, {
      protocolVersion: PROTOCOL_VERSION,
      provider: { id: PROVIDER_ID, version },
      capabilities: {
        features: ['symbols', 'imports', 'diagnostics'],
        incremental: true,
        workspaceIsolation: true,
        workspaceIndex: true,
      },
      limits: { maxFileBytes: MAX_FILE_BYTES, maxFilesPerRequest: MAX_FILES },
    });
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
    const files = (Array.isArray(params.files) ? params.files : []).slice(0, MAX_FILES);
    const out = [];
    for (const file of files) {
      if (cancelled.has(id)) {
        fail(id, -32800, 'cancelled');
        return;
      }
      const rel = String(file.path ?? '');
      const contentHash = String(file.contentHash ?? '');
      try {
        const content = safeRead(rel);
        if (content === null) {
          out.push({ file: rel, contentHash, language: LANGUAGE, status: 'skipped', reason: 'workspace-escaped', symbols: [], edges: [] });
        } else {
          out.push(analyzeFile(rel, contentHash, content));
        }
      } catch {
        out.push({ file: rel, contentHash, language: LANGUAGE, status: 'error', reason: 'read-failed', symbols: [], edges: [] });
      }
    }
    reply(id, { files: out, degradedReasons: [] });
    return;
  }
  if (msg.method === 'shutdown') {
    reply(id, null);
    return;
  }
  if (msg.method === 'exit') {
    process.exit(0);
  }
  fail(id, -32601, `Unknown method: ${String(msg.method)}`);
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
  handle(msg);
});
