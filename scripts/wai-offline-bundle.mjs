#!/usr/bin/env node
/**
 * Build a self-contained WAI Provider offline bundle:
 *   node scripts/wai-offline-bundle.mjs --out dist/wai-offline-bundle --provider packages/weave-provider-tree-sitter-python
 *
 * The bundle contains local @weavecode provider/library/platform tarballs,
 * their external npm dependency closure, lock.json (v2), and a NOTICE list.
 * Install it with: weave arch providers install --offline <bundle>/lock.json
 * Runtime installation performs no network access.
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ALLOWED_LICENSE = /^(MIT|BSD-[23]-Clause|Apache-2\.0|ISC|Unlicense|0BSD|MPL-2\.0)$/i;
const NATIVE_PACKAGE_RE = /^@weavecode\/weave-provider-tree-sitter-native-([a-z0-9]+)-([a-z0-9]+)$/;

function fail(message) {
  console.error(`[wai-offline-bundle] ${message}`);
  process.exit(1);
}

function parseArgs(argv) {
  const out = { out: null, providers: [], target: `${process.platform}-${process.arch}`, skipBuild: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--out') out.out = argv[++i];
    else if (arg === '--provider') out.providers.push(argv[++i]);
    else if (arg === '--target') out.target = argv[++i];
    else if (arg === '--skip-build') out.skipBuild = true;
    else if (arg === '--help' || arg === '-h') {
      console.log('usage: node scripts/wai-offline-bundle.mjs --out <dir> --provider <dir|packageName> [--provider ...] [--target os-arch] [--skip-build]');
      process.exit(0);
    } else fail(`unknown argument: ${arg}`);
  }
  if (!out.out) fail('--out is required');
  if (out.providers.length === 0) fail('at least one --provider is required');
  if (!/^[a-z0-9]+-[a-z0-9]+$/.test(out.target)) fail(`invalid --target: ${out.target}`);
  return out;
}

function npmExec(args, opts = {}) {
  const npmCli = path.join(path.dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js');
  const command = existsSync(npmCli) ? process.execPath : process.platform === 'win32' ? 'npm.cmd' : 'npm';
  const argv = existsSync(npmCli) ? [npmCli, ...args] : args;
  return execFileSync(command, argv, {
    cwd: opts.cwd ?? root,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: 64 * 1024 * 1024,
    env: { ...process.env, ...(opts.env ?? {}) },
  });
}

function pnpmExec(args, opts = {}) {
  const pnpmCli = path.join(path.dirname(process.execPath), 'node_modules', 'pnpm', 'bin', 'pnpm.cjs');
  const useCli = existsSync(pnpmCli);
  return execFileSync(useCli ? process.execPath : 'pnpm', useCli ? [pnpmCli, ...args] : args, {
    cwd: opts.cwd ?? root,
    encoding: 'utf8',
    shell: !useCli && process.platform === 'win32',
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: 64 * 1024 * 1024,
    env: { ...process.env, ...(opts.env ?? {}) },
  });
}

function workspacePackages() {
  const map = new Map();
  const base = path.join(root, 'packages');
  for (const entry of readdirSync(base, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const dir = path.join(base, entry.name);
    try {
      const pkg = JSON.parse(readFileSync(path.join(dir, 'package.json'), 'utf8'));
      if (typeof pkg.name === 'string') map.set(pkg.name, { dir, pkg });
    } catch {
      /* ignore non-packages */
    }
  }
  return map;
}

function parseTarget(target) {
  const [osName, arch] = target.split('-');
  return { osName, arch };
}

function platformMatches(list, value) {
  if (!Array.isArray(list) || list.length === 0) return true;
  const neg = list.filter((item) => String(item).startsWith('!')).map((item) => String(item).slice(1));
  const pos = list.filter((item) => !String(item).startsWith('!')).map(String);
  if (neg.includes(value)) return false;
  return pos.length === 0 || pos.includes(value);
}

function compatible(meta, target) {
  const { osName, arch } = parseTarget(target);
  return platformMatches(meta.os, osName) && platformMatches(meta.cpu, arch);
}

function licenseOf(value) {
  if (typeof value === 'string') return value;
  if (value && typeof value === 'object' && typeof value.type === 'string') return value.type;
  return 'UNKNOWN';
}

function rewriteWorkspaceRange(name, range, local) {
  const text = String(range);
  if (!text.startsWith('workspace:')) return text;
  const pkg = local.get(name)?.pkg;
  if (!pkg?.version) fail(`workspace dependency ${name} is not present in local packages`);
  return pkg.version;
}

function rewriteManifest(pkg, local) {
  const out = { ...pkg };
  for (const key of ['dependencies', 'optionalDependencies', 'peerDependencies', 'devDependencies']) {
    if (!pkg[key] || typeof pkg[key] !== 'object') continue;
    out[key] = Object.fromEntries(Object.entries(pkg[key]).map(([name, range]) => [name, rewriteWorkspaceRange(name, range, local)]));
  }
  return out;
}

function exactVersion(range) {
  return /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.test(range) ? range : null;
}

function lastVersion(value) {
  if (typeof value === 'string') return value;
  if (Array.isArray(value) && value.length > 0) return String(value[value.length - 1]);
  return null;
}

function resolveExternalVersion(name, range) {
  const exact = exactVersion(String(range).trim());
  if (exact) return exact;
  let raw;
  try {
    raw = npmExec(['view', `${name}@${range}`, 'version', '--json']).trim();
  } catch {
    fail(`unable to resolve ${name}@${range} from npm`);
  }
  const version = lastVersion(JSON.parse(raw));
  if (!version) fail(`no npm version satisfies ${name}@${range}`);
  return version;
}

function externalMetadata(name, version) {
  let raw;
  try {
    raw = npmExec([
      'view',
      `${name}@${version}`,
      'dependencies',
      'optionalDependencies',
      'license',
      'os',
      'cpu',
      '--json',
    ]).trim();
  } catch {
    fail(`unable to read metadata for ${name}@${version}`);
  }
  if (!raw) return {};
  const parsed = JSON.parse(raw);
  if (typeof parsed === 'string') return { license: parsed };
  return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
}

function packFileFromOutput(output, spec) {
  const text = String(output).trim();
  if (!text) fail(`npm pack produced no output for ${spec}`);
  try {
    const parsed = JSON.parse(text);
    const rows = Array.isArray(parsed) ? parsed : [parsed];
    const filename = rows.find((row) => row && typeof row.filename === 'string')?.filename;
    if (filename) return filename;
  } catch {
    /* not JSON */
  }
  const line = text.split(/\r?\n/).map((item) => item.trim()).filter((item) => item.endsWith('.tgz')).pop();
  if (!line) fail(`npm pack did not report a tarball for ${spec}`);
  return path.basename(line);
}

function stageLocalPackage(dir, pkg, local, tmp) {
  const stage = path.join(tmp, `stage-${pkg.name.replace(/[^A-Za-z0-9._-]/g, '_')}`);
  mkdirSync(stage, { recursive: true });
  const entries = Array.isArray(pkg.files) && pkg.files.length
    ? pkg.files
    : ['dist', 'bin', 'grammar', 'README.md', 'LICENSE', 'THIRD_PARTY_NOTICES.md'];
  for (const entry of entries) {
    if (!entry || entry.includes('..')) continue;
    const from = path.join(dir, entry);
    if (!existsSync(from)) continue;
    const to = path.join(stage, entry);
    mkdirSync(path.dirname(to), { recursive: true });
    cpSync(from, to, { recursive: true });
  }
  for (const name of ['LICENSE', 'THIRD_PARTY_NOTICES.md', 'README.md']) {
    if (existsSync(path.join(dir, name)) && !existsSync(path.join(stage, name))) {
      cpSync(path.join(dir, name), path.join(stage, name));
    }
  }
  const staged = rewriteManifest(pkg, local);
  if (staged.scripts && typeof staged.scripts === 'object') {
    staged.scripts = { ...staged.scripts };
    delete staged.scripts.prepack;
  }
  writeFileSync(path.join(stage, 'package.json'), JSON.stringify(staged, null, 2));
  return stage;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const local = workspacePackages();
  const outDir = path.resolve(root, args.out);
  const tarballDir = path.join(outDir, 'tarballs');
  rmSync(outDir, { recursive: true, force: true });
  mkdirSync(tarballDir, { recursive: true });

  const localNodes = new Map();
  const externalNodes = new Map();
  const queue = [];
  const visiting = new Set();

  const providerDirs = args.providers.map((spec) => {
    if (existsSync(path.resolve(root, spec))) return path.resolve(root, spec);
    const localPkg = local.get(spec);
    if (!localPkg) fail(`provider not found: ${spec}`);
    return localPkg.dir;
  });
  const providerNames = [];
  for (const dir of providerDirs) {
    const pkg = JSON.parse(readFileSync(path.join(dir, 'package.json'), 'utf8'));
    if (!pkg.name) fail(`provider missing package name: ${dir}`);
    providerNames.push(pkg.name);
    if (local.get(pkg.name)) local.get(pkg.name).dir = dir;
    else local.set(pkg.name, { dir, pkg });
    queue.push({ kind: 'local', name: pkg.name, optional: false });
  }

  const enqueueDependencies = (name, manifest, optional = false) => {
    const deps = Object.entries(manifest.dependencies ?? {});
    const optionalDeps = Object.entries(manifest.optionalDependencies ?? {});
    for (const [dep, range] of deps) queue.push({ kind: local.has(dep) ? 'local' : 'external', name: dep, range: String(range), optional });
    for (const [dep, range] of optionalDeps) queue.push({ kind: local.has(dep) ? 'local' : 'external', name: dep, range: String(range), optional: true });
  };

  while (queue.length > 0) {
    const item = queue.shift();
    if (item.kind === 'local') {
      if (localNodes.has(item.name)) continue;
      const node = local.get(item.name);
      if (!node) fail(`local dependency missing: ${item.name}`);
      const match = NATIVE_PACKAGE_RE.exec(item.name);
      if (match) {
        const platform = `${match[1]}-${match[2]}`;
        if (platform !== args.target && item.optional) continue;
        if (platform !== args.target) fail(`platform package ${item.name} does not match target ${args.target}`);
      }
      localNodes.set(item.name, { ...node, platform: match ? `${match[1]}-${match[2]}` : undefined });
      enqueueDependencies(item.name, node.pkg, item.optional);
      continue;
    }
    const version = resolveExternalVersion(item.name, item.range);
    const key = `${item.name}@${version}`;
    if (externalNodes.has(key) || visiting.has(key)) continue;
    visiting.add(key);
    const meta = externalMetadata(item.name, version);
    if (!compatible(meta, args.target)) {
      if (item.optional) {
        visiting.delete(key);
        continue;
      }
      fail(`dependency ${key} does not support target ${args.target}`);
    }
    externalNodes.set(key, { name: item.name, version, meta });
    enqueueDependencies(item.name, meta, item.optional);
  }

  const tmp = mkdtempSync(path.join(os.tmpdir(), 'wai-offline-bundle-'));
  try {
    const entries = [];
    const localOrder = [...localNodes.keys()].sort();
    for (const name of localOrder) {
      const node = { ...localNodes.get(name) };
      if (!args.skipBuild && typeof node.pkg.scripts?.build === 'string') {
        console.log(`[wai-offline-bundle] building ${name}`);
        pnpmExec(['build'], { cwd: node.dir });
      }
      const stage = stageLocalPackage(node.dir, node.pkg, local, tmp);
      const tgzName = `${node.pkg.name.replace(/^@/, '').replace(/\//g, '-')}-${node.pkg.version}.tgz`;
      pnpmExec(['pack', '--pack-destination', tarballDir], {
        cwd: stage,
        env: { npm_config_ignore_scripts: 'true' },
      });
      const file = path.join(tarballDir, tgzName);
      if (!existsSync(file)) fail(`pnpm pack did not produce ${tgzName}`);
      const sha256 = createHash('sha256').update(readFileSync(file)).digest('hex');
      const kind = node.pkg.weave?.provider ? 'provider' : node.platform ? 'platform' : 'library';
      entries.push({
        name: node.pkg.name,
        version: node.pkg.version,
        path: `tarballs/${tgzName}`,
        sha256,
        license: licenseOf(node.pkg.license),
        kind,
        ...(node.platform ? { platform: node.platform } : {}),
      });
    }
    for (const key of [...externalNodes.keys()].sort()) {
      const node = externalNodes.get(key);
      const output = npmExec([
        'pack',
        `${node.name}@${node.version}`,
        '--pack-destination',
        tarballDir,
        '--ignore-scripts',
        '--json',
      ]);
      const tgzName = packFileFromOutput(output, `${node.name}@${node.version}`);
      const file = path.join(tarballDir, tgzName);
      if (!existsSync(file)) fail(`npm pack did not produce ${tgzName}`);
      const sha256 = createHash('sha256').update(readFileSync(file)).digest('hex');
      entries.push({
        name: node.name,
        version: node.version,
        path: `tarballs/${tgzName}`,
        sha256,
        license: licenseOf(node.meta.license),
        kind: 'dependency',
      });
    }

    const lock = {
      version: 2,
      createdAt: new Date().toISOString(),
      target: args.target,
      providers: providerNames,
      tarballs: entries,
    };
    writeFileSync(path.join(outDir, 'lock.json'), JSON.stringify(lock, null, 2));
    const notice = entries
      .map((entry) => `- ${entry.name}@${entry.version} — ${entry.license}`)
      .join('\n');
    writeFileSync(path.join(outDir, 'THIRD_PARTY_NOTICES.md'), `# WAI offline bundle third-party notices\n\n${notice}\n`);
    const totalBytes = entries.reduce((sum, entry) => sum + statSync(path.join(outDir, entry.path)).size, 0);
    console.log(
      `[wai-offline-bundle] wrote ${path.relative(root, outDir)} (${entries.length} tarballs, ${(totalBytes / 1024 / 1024).toFixed(1)} MiB, target ${args.target})`,
    );
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main();
}
