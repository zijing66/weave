#!/usr/bin/env node
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { loadProviderPackage, ProviderRpcClient } from './wai-provider-rpc.mjs';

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

function diffObjects(a, b, at = '') {
  if (a === b) return [];
  if (typeof a !== typeof b) return [`${at}: ${JSON.stringify(a)} != ${JSON.stringify(b)}`];
  if (a === null || b === null || typeof a !== 'object') return a === b ? [] : [`${at}: ${JSON.stringify(a)} != ${JSON.stringify(b)}`];
  const out = [];
  for (const key of new Set([...Object.keys(a), ...Object.keys(b)])) {
    out.push(...diffObjects(a[key], b[key], `${at}.${key}`));
  }
  return out;
}

const args = parseArgs(process.argv.slice(2));
if (!args.provider || !args.fixtures) {
  console.error('usage: node scripts/wai-native-parity.mjs --provider <dir> --fixtures <dir> [--json]');
  process.exit(2);
}

const loaded = loadProviderPackage(args.provider);
const fixtureRoot = path.resolve(args.fixtures);
const root = mkdtempSync(path.join(tmpdir(), 'wai-native-parity-'));
const exts = new Set(loaded.manifest.extensions.map((ext) => ext.toLowerCase()));
const targets = existsSync(fixtureRoot)
  ? walk(fixtureRoot).filter((rel) => exts.has(path.extname(rel).toLowerCase()))
  : [];
for (const rel of targets) {
  writeFileSync(path.join(root, path.basename(rel)), readFileSync(path.join(fixtureRoot, rel)));
}

async function analyzeOnce(disableNative) {
  if (disableNative) process.env.WEAVE_WAI_NATIVE_DISABLED = '1';
  else delete process.env.WEAVE_WAI_NATIVE_DISABLED;
  const client = new ProviderRpcClient(loaded);
  try {
    await client.start(root);
    const files = targets.map((rel) => path.basename(rel));
    const workspaceFiles = files.map((name) => ({
      path: name,
      contentHash: createHash('sha256').update(readFileSync(path.join(root, name))).digest('hex'),
      sizeBytes: statSync(path.join(root, name)).size,
    }));
    await client.openWorkspace({
      workspaceId: 'baseline',
      root,
      files: workspaceFiles,
      workspaceSetHash: createHash('sha256').update(JSON.stringify(workspaceFiles)).digest('hex'),
      reset: true,
    });
    const result = await client.analyze({
      workspaceId: 'baseline',
      mode: 'syntax',
      files: workspaceFiles.map((file) => ({ path: file.path, contentHash: file.contentHash })),
    });
    return result.files;
  } finally {
    await client.stop();
    delete process.env.WEAVE_WAI_NATIVE_DISABLED;
  }
}

let report;
try {
  const nativeFiles = await analyzeOnce(false);
  const wasmFiles = await analyzeOnce(true);
  const diffs = diffObjects(nativeFiles, wasmFiles);
  report = { providerId: loaded.manifest.id, fixtures: targets.length, match: diffs.length === 0, diffs: diffs.slice(0, 20) };
} finally {
  rmSync(root, { recursive: true, force: true, maxRetries: 5 });
}
if (args.json) console.log(JSON.stringify(report, null, 2));
else console.log(`${report.providerId}: ${report.match ? 'MATCH' : `DIFF ${report.diffs.length}`} (${report.fixtures} fixtures)`);
if (!report.match) process.exit(1);
