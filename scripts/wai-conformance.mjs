#!/usr/bin/env node
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { loadProviderPackage, ProviderRpcClient } from './wai-provider-rpc.mjs';

const RELATIONS = new Set([
  'imports',
  'exports',
  'calls',
  'references',
  'instantiates',
  'extends',
  'implements',
  'injects',
  'registers',
  'reflects',
  'loads-dynamically',
  'subscribes',
  'publishes',
  'generates',
  'tests',
]);
const SEMANTIC_RELATIONS = new Set(['calls', 'references', 'extends', 'implements', 'instantiates']);

function parseArgs(argv) {
  const out = { json: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--provider') out.provider = argv[++i];
    else if (arg === '--fixtures') out.fixtures = argv[++i];
    else if (arg === '--json') out.json = true;
  }
  return out;
}

function walk(dir, base = dir, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, base, out);
    else if (entry.isFile()) out.push(path.relative(base, full).split(path.sep).join('/'));
  }
  return out.sort();
}

function sha256(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

const args = parseArgs(process.argv.slice(2));
if (!args.provider || !args.fixtures) {
  console.error('usage: node scripts/wai-conformance.mjs --provider <dir> --fixtures <dir> [--json]');
  process.exit(2);
}

const loaded = loadProviderPackage(args.provider);
const fixtureRoot = path.resolve(args.fixtures);
const root = mkdtempSync(path.join(tmpdir(), 'wai-conformance-'));
const files = existsSync(fixtureRoot) ? walk(fixtureRoot) : [];
const exts = new Set(loaded.manifest.extensions.map((e) => e.toLowerCase()));
const targets = files.filter((rel) => exts.has(path.extname(rel).toLowerCase()));
const flatNames = new Map();
for (const rel of targets) {
  const flat = path.basename(rel);
  flatNames.set(rel, flat);
  writeFileSync(path.join(root, flat), readFileSync(path.join(fixtureRoot, rel)));
}

const report = {
  providerId: loaded.manifest.id,
  analysisLevel: loaded.manifest.analysisLevel,
  fixtures: targets.length,
  files: [],
  invariants: [],
  ok: false,
};

const fail = (code, detail) => report.invariants.push({ code, detail });
try {
  const client = new ProviderRpcClient(loaded);
  try {
    await client.start(root);
    const requests = targets.map((rel) => flatNames.get(rel));
    const contentHashes = Object.fromEntries(
      requests.map((name) => [name, sha256(readFileSync(path.join(root, name)))]),
    );
    const workspaceFiles = requests.map((name) => ({
      path: name,
      contentHash: contentHashes[name],
      sizeBytes: statSync(path.join(root, name)).size,
    }));
    const workspaceSetHash = sha256(JSON.stringify(workspaceFiles));
    await client.openWorkspace({
      workspaceId: 'baseline',
      root,
      files: workspaceFiles,
      workspaceSetHash,
      reset: true,
    });
    const result = await client.analyze({
      workspaceId: 'baseline',
      mode: 'syntax',
      files: requests.map((name) => ({ path: name, contentHash: contentHashes[name] })),
    });
    const byFile = new Map((result.files ?? []).map((f) => [f.file, f]));
    for (const name of requests) {
      const file = byFile.get(name);
      if (!file) {
        fail('result-file-missing', name);
        continue;
      }
      if (file.contentHash !== contentHashes[name]) fail('content-hash-mismatch', name);
      if (!['ok', 'partial', 'skipped', 'error'].includes(file.status)) fail('invalid-file-status', `${name}:${file.status}`);
      for (const sym of file.symbols ?? []) {
        if (!sym.key || !sym.name || !sym.kind || !sym.span) fail('invalid-symbol', `${name}:${sym.name}`);
        if (sym.identityQuality && !['syntax-location-v1', 'compiler-symbol', 'lsp-symbol', 'scip-symbol'].includes(sym.identityQuality)) {
          fail('invalid-identity-quality', `${name}:${sym.identityQuality}`);
        }
        if (sym.span?.startLine < 1 || sym.span?.startColumn < 0) fail('invalid-symbol-span', `${name}:${sym.name}`);
      }
      for (const edge of file.edges ?? []) {
        if (!RELATIONS.has(edge.relation)) fail('invalid-relation', `${name}:${edge.relation}`);
        if (edge.from?.file !== name || edge.evidence?.file !== name) fail('edge-evidence-file-mismatch', name);
        if (!Number.isFinite(Number(edge.evidence?.line)) || edge.evidence.line < 1) fail('invalid-edge-evidence', `${name}:${edge.relation}`);
        if (loaded.manifest.analysisLevel === 'syntax' && edge.resolution === 'resolved') {
          const crossFile = Boolean(edge.to?.file && edge.to.file !== name);
          if (crossFile && SEMANTIC_RELATIONS.has(edge.relation)) fail('syntax-cross-file-resolved', `${name}:${edge.relation}`);
        }
      }
      report.files.push({
        file: name,
        status: file.status,
        symbols: (file.symbols ?? []).length,
        edges: (file.edges ?? []).length,
      });
    }
    // deterministic repeat
    const second = await client.analyze({
      workspaceId: 'baseline',
      mode: 'syntax',
      files: requests.map((name) => ({ path: name, contentHash: contentHashes[name] })),
    });
    const shape = (res) =>
      JSON.stringify(
        (res.files ?? []).map((f) => [
          f.file,
          f.status,
          (f.symbols ?? []).map((s) => [s.key, s.name, s.kind]),
          (f.edges ?? []).map((e) => [e.relation, e.to?.ref ?? '', e.resolution]),
        ]),
      );
    if (shape(result) !== shape(second)) fail('non-deterministic-output', loaded.manifest.id);
  } finally {
    await client.stop();
  }
  report.ok = report.invariants.length === 0;
} finally {
  rmSync(root, { recursive: true, force: true, maxRetries: 5 });
}

if (args.json) console.log(JSON.stringify(report, null, 2));
else {
  console.log(`${report.providerId}: ${report.ok ? 'PASS' : 'FAIL'} (${report.fixtures} fixture(s))`);
  for (const inv of report.invariants) console.log(`  - ${inv.code}: ${inv.detail}`);
}
process.exit(report.ok ? 0 : 1);
