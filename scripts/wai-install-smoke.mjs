#!/usr/bin/env node
/**
 * Cross-platform offline install smoke:
 * build an offline bundle, install it into an isolated data dir with an empty
 * npm cache and unreachable registry, then verify both providers are available
 * and a repeated offline install is idempotent.
 */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tmp = mkdtempSync(path.join(os.tmpdir(), 'wai-install-smoke-'));
const bundleDir = path.join(tmp, 'bundle');
const dataDir = path.join(tmp, 'data');
const cacheDir = path.join(tmp, 'npm-cache');
const workDir = path.join(tmp, 'work');
mkdirSync(dataDir, { recursive: true });
mkdirSync(cacheDir, { recursive: true });
mkdirSync(workDir, { recursive: true });

function run(command, args, opts = {}) {
  return execFileSync(command, args, {
    cwd: opts.cwd ?? root,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: 64 * 1024 * 1024,
    env: { ...process.env, ...(opts.env ?? {}) },
  });
}

try {
  console.log('[install-smoke] building offline bundle');
  run(process.execPath, [
    path.join(root, 'scripts', 'wai-offline-bundle.mjs'),
    '--out',
    bundleDir,
    '--provider',
    'packages/weave-provider-typescript',
    '--provider',
    'packages/weave-provider-tree-sitter-python',
  ]);
  const lockPath = path.join(bundleDir, 'lock.json');
  const lock = JSON.parse(readFileSync(lockPath, 'utf8'));
  if (lock.version !== 2 || !Array.isArray(lock.tarballs)) throw new Error('bundle lock.json is not v2');

  const runner = path.join(workDir, 'install-runner.mts');
  const installModule = pathToFileURL(path.join(root, 'packages', 'weave-cli', 'src', 'commands', 'architecture', 'install.ts')).href;
  writeFileSync(
    runner,
    `import { installProvider, listProvidersJson, readOfflineLock } from ${JSON.stringify(installModule)};
const lockPath = process.argv[2];
const parsed = readOfflineLock(lockPath);
if (parsed.error) throw new Error(parsed.error);
const code = await installProvider('', { offline: lockPath });
if (code !== 0) process.exit(code);
const listed = await listProvidersJson();
console.log(JSON.stringify({ providers: listed.providers.filter((p) => p.source === 'prefix').map((p) => ({ id: p.id, status: p.status })) }));
`,
    'utf8',
  );

  const env = {
    WEAVE_DATA_DIR: dataDir,
    npm_config_cache: cacheDir,
    npm_config_registry: 'http://127.0.0.1:9/',
    npm_config_offline: 'true',
  };
  const tsxBin = path.join(root, 'node_modules', 'tsx', 'dist', 'cli.mjs');
  const runRunner = () =>
    execFileSync(
      process.execPath,
      [tsxBin, runner, lockPath],
      { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 * 1024 * 1024, env: { ...process.env, ...env } },
    );
  const first = runRunner();
  const firstJson = JSON.parse(first.trim().split(/\r?\n/).filter((line) => line.startsWith('{')).pop() ?? '{}');
  const firstIds = new Set((firstJson.providers ?? []).map((p) => p.id));
  for (const expected of ['typescript', 'tree-sitter-python']) {
    if (!firstIds.has(expected)) throw new Error(`missing provider after offline install: ${expected}`);
  }
  const second = runRunner();
  const secondJson = JSON.parse(second.trim().split(/\r?\n/).filter((line) => line.startsWith('{')).pop() ?? '{}');
  const secondIds = new Set((secondJson.providers ?? []).map((p) => p.id));
  for (const expected of ['typescript', 'tree-sitter-python']) {
    if (!secondIds.has(expected)) throw new Error(`missing provider after repeated offline install: ${expected}`);
  }
  console.log(`[install-smoke] PASS: ${[...secondIds].sort().join(', ')}`);
} catch (err) {
  console.error('[install-smoke] FAIL:', err instanceof Error ? err.message : String(err));
  process.exitCode = 1;
} finally {
  rmSync(tmp, { recursive: true, force: true, maxRetries: 5 });
}
