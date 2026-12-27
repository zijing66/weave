#!/usr/bin/env node
/**
 * Cross-platform offline install smoke:
 * build an offline bundle, install it into an isolated data dir with an empty
 * npm cache and unreachable registry, verify providers and the local platform
 * package, repeat idempotently, prove a failing install leaves the old prefix
 * intact, and prove a missing optional platform package degrades cleanly.
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tmp = mkdtempSync(path.join(os.tmpdir(), 'wai-install-smoke-'));
const bundleDir = path.join(tmp, 'bundle');
const dataDir = path.join(tmp, 'data');
const dataDirNoPlatform = path.join(tmp, 'data-no-platform');
const cacheDir = path.join(tmp, 'npm-cache');
const workDir = path.join(tmp, 'work');
for (const dir of [dataDir, dataDirNoPlatform, cacheDir, workDir]) mkdirSync(dir, { recursive: true });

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
    '--provider',
    'packages/weave-provider-tree-sitter-go',
  ]);
  const lockPath = path.join(bundleDir, 'lock.json');
  const lock = JSON.parse(readFileSync(lockPath, 'utf8'));
  if (lock.version !== 2 || !Array.isArray(lock.tarballs)) throw new Error('bundle lock.json is not v2');
  const platformPackage = `@weavecode/weave-provider-tree-sitter-native-${process.platform}-${process.arch}`;
  if (!lock.tarballs.some((entry) => entry.name === platformPackage)) {
    throw new Error(`bundle missing local platform package: ${platformPackage}`);
  }

  const runner = path.join(workDir, 'install-runner.mts');
  const installModule = pathToFileURL(path.join(root, 'packages', 'weave-cli', 'src', 'commands', 'architecture', 'install.ts')).href;
  writeFileSync(
    runner,
    `import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { installProvider, listProvidersJson, providersInstallDir } from ${JSON.stringify(installModule)};
const command = process.argv[2] ?? 'install';
if (command === 'install') {
  const code = await installProvider('', { offline: process.argv[3] });
  console.log(JSON.stringify({ command, code }));
} else if (command === 'list') {
  const listed = await listProvidersJson();
  const prefixPackages = [];
  const scopeDir = path.join(providersInstallDir(), 'node_modules', '@weavecode');
  if (existsSync(scopeDir)) {
    for (const entry of readdirSync(scopeDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const manifest = path.join(scopeDir, entry.name, 'package.json');
      if (!existsSync(manifest)) continue;
      try {
        const pkg = JSON.parse(readFileSync(manifest, 'utf8'));
        if (typeof pkg.name === 'string') prefixPackages.push(pkg.name);
      } catch {
        /* ignore unreadable package */
      }
    }
  }
  console.log(JSON.stringify({
    command,
    providers: listed.providers.filter((p) => p.source === 'prefix').map((p) => ({ id: p.id, status: p.status })),
    prefixPackages: prefixPackages.sort(),
  }));
}
`,
    'utf8',
  );

  const baseEnv = {
    npm_config_cache: cacheDir,
    npm_config_registry: 'http://127.0.0.1:9/',
    npm_config_offline: 'true',
  };
  const tsxBin = path.join(root, 'node_modules', 'tsx', 'dist', 'cli.mjs');
  const runRunner = (args, env = {}) => {
    const output = execFileSync(
      process.execPath,
      [tsxBin, runner, ...args],
      { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 * 1024 * 1024, env: { ...process.env, ...baseEnv, ...env } },
    );
    return JSON.parse(output.trim().split(/\r?\n/).filter((line) => line.startsWith('{')).pop() ?? '{}');
  };
  const assertInstalled = (listing, label) => {
    const ids = new Set((listing.providers ?? []).map((p) => p.id));
    for (const expected of ['typescript', 'tree-sitter-python', 'tree-sitter-go']) {
      if (!ids.has(expected)) throw new Error(`missing provider after ${label}: ${expected}`);
    }
    if (!(listing.prefixPackages ?? []).includes(platformPackage)) {
      throw new Error(`missing platform package after ${label}: ${platformPackage}`);
    }
  };

  const env = { WEAVE_DATA_DIR: dataDir };
  const first = runRunner(['install', lockPath], env);
  if (first.code !== 0) throw new Error(`first offline install failed with code ${first.code}`);
  assertInstalled(runRunner(['list'], env), 'first offline install');

  const second = runRunner(['install', lockPath], env);
  if (second.code !== 0) throw new Error(`repeated offline install failed with code ${second.code}`);
  assertInstalled(runRunner(['list'], env), 'repeated offline install');

  const prefixManifest = path.join(dataDir, 'data', 'architecture', 'providers', 'package.json');
  const beforeFailure = existsSync(prefixManifest) ? readFileSync(prefixManifest, 'utf8') : null;
  const brokenTarball = 'this is not a tarball\n';
  writeFileSync(path.join(bundleDir, 'tarballs', 'broken.tgz'), brokenTarball, 'utf8');
  const badLock = {
    ...lock,
    tarballs: [
      ...lock.tarballs,
      {
        name: '@weavecode/weave-provider-smoke-broken',
        version: '0.0.1',
        path: 'tarballs/broken.tgz',
        sha256: createHash('sha256').update(brokenTarball).digest('hex'),
        license: 'Apache-2.0',
        kind: 'provider',
      },
    ],
  };
  const badLockPath = path.join(bundleDir, 'bad-lock.json');
  writeFileSync(badLockPath, JSON.stringify(badLock, null, 2), 'utf8');
  const failed = runRunner(['install', badLockPath], env);
  if (failed.code === 0) throw new Error('broken offline install unexpectedly succeeded');
  assertInstalled(runRunner(['list'], env), 'failed install rollback');
  const afterFailure = existsSync(prefixManifest) ? readFileSync(prefixManifest, 'utf8') : null;
  if (afterFailure !== beforeFailure) throw new Error('failed install changed the existing provider prefix');

  const noPlatformLock = { ...lock, tarballs: lock.tarballs.filter((entry) => !entry.platform) };
  const noPlatformLockPath = path.join(bundleDir, 'no-platform-lock.json');
  writeFileSync(noPlatformLockPath, JSON.stringify(noPlatformLock, null, 2), 'utf8');
  const degraded = runRunner(['install', noPlatformLockPath], { WEAVE_DATA_DIR: dataDirNoPlatform });
  if (degraded.code !== 0) throw new Error(`missing platform package install failed with code ${degraded.code}`);
  const degradedListing = runRunner(['list'], { WEAVE_DATA_DIR: dataDirNoPlatform });
  const degradedIds = new Set((degradedListing.providers ?? []).map((p) => p.id));
  for (const expected of ['typescript', 'tree-sitter-python', 'tree-sitter-go']) {
    if (!degradedIds.has(expected)) throw new Error(`missing provider after degraded install: ${expected}`);
  }

  console.log(`[install-smoke] PASS: ${[...degradedIds].sort().join(', ')} (${platformPackage})`);
} catch (err) {
  console.error('[install-smoke] FAIL:', err instanceof Error ? err.message : String(err));
  process.exitCode = 1;
} finally {
  rmSync(tmp, { recursive: true, force: true, maxRetries: 5 });
}
