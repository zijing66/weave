#!/usr/bin/env node
/**
 * Independent release for architecture Provider packages (own semver, not part
 * of release.mjs / bump-version.mjs lockstep).
 *
 *   node scripts/release-provider.mjs packages/weave-provider-typescript [--dry-run] [--proxy host:port]
 *
 * Validates the package is publishable and self-contained, runs build + tests,
 * packs the tarball, and publishes it to npm (or lists contents on --dry-run).
 */
import { execFileSync, execSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const REGISTRY = 'https://registry.npmjs.org/';
const ALLOWED_PUBLIC_DEPS = new Set([
  '@weavecode/weave-provider-sdk',
  '@weavecode/weave-provider-tree-sitter-core',
]);
const ALLOWED_LICENSES = /^(MIT|BSD-[23]-Clause|Apache-2\.0|ISC|Unlicense|0BSD|MPL-2\.0)$/i;

function workspacePackageMap() {
  const map = new Map();
  const base = path.join(root, 'packages');
  for (const entry of readdirSync(base, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    try {
      const pkg = JSON.parse(readFileSync(path.join(base, entry.name, 'package.json'), 'utf8'));
      if (typeof pkg.name === 'string') {
        map.set(pkg.name, {
          dir: path.join(base, entry.name),
          version: pkg.version,
          packageType: pkg.weave?.packageType,
        });
      }
    } catch {
      /* not a package */
    }
  }
  return map;
}

function resolveWorkspaceRange(name, range, workspaceMap) {
  const text = String(range);
  if (!text.startsWith('workspace:')) return text;
  const local = workspaceMap.get(name);
  if (!local) fail(`workspace dependency ${name} is missing from local packages`);
  return local.version;
}

function rewriteWorkspaceManifest(pkg, workspaceMap) {
  const rewritten = { ...pkg };
  for (const key of ['dependencies', 'optionalDependencies', 'peerDependencies', 'devDependencies']) {
    if (!pkg[key] || typeof pkg[key] !== 'object') continue;
    const next = {};
    for (const [name, range] of Object.entries(pkg[key])) {
      next[name] = resolveWorkspaceRange(name, range, workspaceMap);
    }
    rewritten[key] = next;
  }
  return rewritten;
}

function hasWorkspaceRange(pkg) {
  for (const key of ['dependencies', 'optionalDependencies', 'peerDependencies', 'devDependencies']) {
    if (pkg[key] && Object.values(pkg[key]).some((value) => String(value).startsWith('workspace:'))) return true;
  }
  return false;
}

function fail(message) {
  console.error(`[release-provider] ${message}`);
  process.exit(1);
}

function parseVersion(version) {
  const m = String(version || '').trim().match(/^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/);
  if (!m) return null;
  return { major: Number(m[1]), minor: Number(m[2]), patch: Number(m[3]), pre: m[4] || null };
}

function compare(a, b) {
  const pa = parseVersion(a);
  const pb = parseVersion(b);
  if (!pa || !pb) return NaN;
  for (const k of ['major', 'minor', 'patch']) {
    if (pa[k] !== pb[k]) return pa[k] < pb[k] ? -1 : 1;
  }
  if (pa.pre === pb.pre) return 0;
  if (!pa.pre) return 1;
  if (!pb.pre) return -1;
  return pa.pre < pb.pre ? -1 : 1;
}

function satisfiesOne(version, comparator) {
  const v = parseVersion(version);
  if (!v) return false;
  const m = comparator.trim().match(/^(\^|~|>=|<=|>|<|=)?\s*(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)$/);
  if (!m) return comparator.trim() === '*' || comparator.trim() === '';
  const op = m[1] || '=';
  const target = m[2];
  const t = parseVersion(target);
  if (op === '^') {
    const upper = `${t.major + 1}.0.0`;
    return compare(version, target) >= 0 && compare(version, upper) < 0;
  }
  if (op === '~') {
    const upper = `${t.major}.${t.minor + 1}.0`;
    return compare(version, target) >= 0 && compare(version, upper) < 0;
  }
  const cmp = compare(version, target);
  if (op === '>=') return cmp >= 0;
  if (op === '<=') return cmp <= 0;
  if (op === '>') return cmp > 0;
  if (op === '<') return cmp < 0;
  return cmp === 0;
}

export function satisfiesRange(version, range) {
  return String(range)
    .split('||')
    .some((part) => {
      const tokens = part.trim().split(/\s+/).filter(Boolean);
      if (tokens.length === 0) return true;
      const merged = [];
      for (let i = 0; i < tokens.length; i += 1) {
        if ((tokens[i] === '>=' || tokens[i] === '<=' || tokens[i] === '>' || tokens[i] === '<') && tokens[i + 1]) {
          merged.push(tokens[i] + tokens[i + 1]);
          i += 1;
        } else {
          merged.push(tokens[i]);
        }
      }
      return merged.every((c) => satisfiesOne(version, c));
    });
}

export function validateProviderDir(dir, weaveVersion, workspaceMap = workspacePackageMap()) {
  const pkgPath = path.join(dir, 'package.json');
  if (!existsSync(pkgPath)) fail(`missing ${pkgPath}`);
  const pkg = rewriteWorkspaceManifest(JSON.parse(readFileSync(pkgPath, 'utf8')), workspaceMap);
  if (pkg.private !== false) fail('package.json must set private:false');
  if (!/^@weavecode\/weave-provider-[a-z0-9._-]+$/.test(pkg.name ?? '')) fail('package name must be @weavecode/weave-provider-*');
  if (!parseVersion(pkg.version)) fail(`invalid provider semver: ${pkg.version}`);
  if (!pkg.license || !ALLOWED_LICENSES.test(String(pkg.license))) fail(`package license not allowed: ${pkg.license ?? 'missing'}`);
  for (const key of ['preinstall', 'install', 'postinstall']) {
    if (pkg.scripts?.[key]) fail(`install lifecycle script not allowed: ${key}`);
  }
  if (pkg.publishConfig?.access !== 'public' || pkg.publishConfig?.registry !== REGISTRY) {
    fail('publishConfig must be {access:"public", registry:"https://registry.npmjs.org/"}');
  }
  const packageType = pkg.weave?.packageType ?? (pkg.weave?.provider ? 'provider' : 'provider');
  const platformOptional = packageType === 'platform-optional';
  if (platformOptional) {
    if (!Array.isArray(pkg.os) || pkg.os.length === 0) fail('platform package must declare os');
    if (!Array.isArray(pkg.cpu) || pkg.cpu.length === 0) fail('platform package must declare cpu');
    if (pkg.weave?.provider) fail('platform package must not declare weave.provider');
    return pkg;
  }
  if (typeof pkg.scripts?.build !== 'string' || typeof pkg.scripts?.test !== 'string') {
    fail('package.json must define scripts.build and scripts.test');
  }
  if (!pkg.exports || typeof pkg.exports !== 'object' || !pkg.exports['.']) fail('package.json exports must define "."');
  const deps = { ...(pkg.dependencies ?? {}), ...(pkg.optionalDependencies ?? {}) };
  for (const [name, range] of Object.entries(deps)) {
    if (
      name.startsWith('@weavecode/') &&
      !ALLOWED_PUBLIC_DEPS.has(name) &&
      workspaceMap.get(name)?.packageType !== 'platform-optional'
    ) {
      fail(`runtime dependency on non-public/unsupported package ${name}`);
    }
    if (String(range).startsWith('workspace:')) fail(`runtime dependency ${name} uses workspace: range`);
    const rangeText = String(range).trim();
    if (rangeText === 'latest' || rangeText === '*' || (rangeText.startsWith('>') && !rangeText.includes('<'))) {
      fail(`runtime dependency ${name} must use a pinned/controlled range`);
    }
  }
  if (packageType === 'library') {
    if (pkg.weave?.provider) fail('library package must not declare weave.provider');
    return pkg;
  }
  if (pkg.name === '@weavecode/weave-provider-sdk') {
    if (pkg.dependencies && Object.keys(pkg.dependencies).length > 0) fail('provider SDK must stay dependency-free');
    return pkg;
  }
  const manifest = pkg.weave?.provider;
  if (!manifest || typeof manifest !== 'object') fail('weave.provider manifest missing');
  if (manifest.schemaVersion !== 1 || manifest.protocolVersion !== 2) fail('manifest schemaVersion/protocolVersion must be 1/2');
  if (!/^[a-z0-9][a-z0-9._-]{0,63}$/.test(manifest.id ?? '')) fail('manifest id invalid');
  if (!Array.isArray(manifest.languages) || manifest.languages.length === 0) fail('manifest languages missing');
  if (!Array.isArray(manifest.extensions) || manifest.extensions.length === 0) fail('manifest extensions missing');
  if (manifest.transport !== 'wai-jsonrpc' && manifest.transport !== 'lsp') fail('manifest transport invalid');
  if (!manifest.capabilities?.features?.includes?.('symbols')) fail('manifest capabilities.features must include symbols');
  if (manifest.capabilities?.workspaceIsolation !== true) fail('manifest capabilities.workspaceIsolation must be true');
  if (manifest.lifecycle !== undefined && !['experimental', 'stable', 'deprecated'].includes(manifest.lifecycle)) {
    fail(`manifest lifecycle invalid: ${manifest.lifecycle}`);
  }
  if (manifest.grammar?.sha256) {
    if (!/^[0-9a-f]{64}$/.test(manifest.grammar.sha256)) fail('manifest grammar.sha256 must be sha256 hex');
    const grammarDir = path.join(dir, 'grammar');
    const candidates = existsSync(grammarDir)
      ? readdirSync(grammarDir).filter((n) => n.endsWith('.wasm')).map((n) => path.join(grammarDir, n))
      : [];
    const matched = candidates.some((file) => createHash('sha256').update(readFileSync(file)).digest('hex') === manifest.grammar.sha256);
    if (!matched) fail('manifest grammar.sha256 does not match a packaged grammar file');
  }
  if (typeof manifest.grammar?.license === 'string' && !ALLOWED_LICENSES.test(manifest.grammar.license)) {
    fail(`manifest grammar license not allowed: ${manifest.grammar.license}`);
  }
  if (typeof manifest.engines?.weave !== 'string' || !satisfiesRange(weaveVersion, manifest.engines.weave)) {
    fail(`manifest engines.weave (${manifest.engines?.weave}) does not cover current weave ${weaveVersion}`);
  }
  if (manifest.transport === 'wai-jsonrpc') {
    if (typeof manifest.entry !== 'string' || !manifest.entry.startsWith('./') || manifest.entry.includes('..')) {
      fail('manifest entry must be a ./ relative path without ..');
    }
  } else {
    if (typeof manifest.lsp?.languageId !== 'string') {
      fail('lsp provider manifest requires lsp.languageId');
    }
    if (typeof manifest.lsp?.command === 'string' && manifest.lsp.command.trim()) {
      /* external language server binary (gopls/rust-analyzer/...): declared via requires.externalBins */
    } else {
      if (typeof manifest.lsp?.package !== 'string' || typeof manifest.lsp?.bin !== 'string') {
        fail('lsp provider manifest requires lsp.command or lsp.package + lsp.bin');
      }
      if (!deps[manifest.lsp.package]) fail(`lsp package ${manifest.lsp.package} must be declared in dependencies`);
    }
  }
  return pkg;
}

async function stagePackageForPack(dir, pkg, tmp) {
  const stage = path.join(tmp, 'stage');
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
  const stagedPkg = { ...pkg };
  if (stagedPkg.scripts && typeof stagedPkg.scripts === 'object') {
    const scripts = { ...stagedPkg.scripts };
    delete scripts.prepack;
    stagedPkg.scripts = scripts;
  }
  writeFileSync(path.join(stage, 'package.json'), JSON.stringify(stagedPkg, null, 2));
  return stage;
}

async function listDist(rootDir) {
  const out = [];
  const walk = async (dir, prefix) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) await walk(path.join(dir, entry.name), rel);
      else out.push(rel);
    }
  };
  await walk(rootDir, '');
  return out.sort();
}

function releasePackageDirs() {
  const base = path.join(root, 'packages');
  const dirs = [];
  for (const entry of readdirSync(base, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    if (!entry.isDirectory()) continue;
    const pkgPath = path.join(base, entry.name, 'package.json');
    if (!existsSync(pkgPath)) continue;
    try {
      const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
      if (
        pkg.private === false &&
        typeof pkg.name === 'string' &&
        pkg.name.startsWith('@weavecode/weave-provider') &&
        pkg.weave?.packageType !== 'platform-optional'
      ) {
        dirs.push(`packages/${entry.name}`);
      }
    } catch {
      /* not a package */
    }
  }
  return dirs;
}

async function main() {
  const args = process.argv.slice(2);
  if (args.includes('--list')) {
    const include = releasePackageDirs().map((pkg) => ({ dist: 'ubuntu-latest', pkg }));
    console.log(JSON.stringify({ include }));
    return;
  }
  const dryRun = args.includes('--dry-run');
  const proxyIdx = args.indexOf('--proxy');
  const proxy = proxyIdx !== -1 ? args[proxyIdx + 1] : process.env.HTTPS_PROXY || process.env.https_proxy || '';
  const targetArg = args.find((a, i) => !a.startsWith('--') && (proxyIdx === -1 || i !== proxyIdx + 1));
  if (!targetArg) {
    console.error('usage: node scripts/release-provider.mjs <provider-package-dir> [--dry-run] [--proxy host:port]');
    process.exit(1);
  }
  const dir = path.resolve(root, targetArg);
  const weavePkg = JSON.parse(await readFile(path.join(root, 'packages', 'weave', 'package.json'), 'utf8'));
  const workspaceMap = workspacePackageMap();
  const rawPkg = JSON.parse(readFileSync(path.join(dir, 'package.json'), 'utf8'));
  const pkg = validateProviderDir(dir, weavePkg.version, workspaceMap);
  const packageType = pkg.weave?.packageType ?? (pkg.weave?.provider ? 'provider' : 'provider');
  const platformOptional = packageType === 'platform-optional';
  console.log(`[release-provider] ${pkg.name}@${pkg.version}`);

  const run = (cmd, opts = {}) => {
    console.log(`\n$ ${cmd}`);
    execSync(cmd, { cwd: opts.cwd ?? dir, stdio: 'inherit', env: opts.env ?? process.env });
  };
  if (!platformOptional) {
    if (typeof pkg.scripts?.build === 'string') run('pnpm build', { cwd: dir });
    if (typeof pkg.scripts?.test === 'string') run('pnpm test', { cwd: dir });
  }

  const tmp = await mkdtemp(path.join(os.tmpdir(), 'weave-provider-release-'));
  try {
    const tgzName = `${pkg.name.replace(/^@/, '').replace(/\//g, '-')}-${pkg.version}.tgz`;
    const stageDir = hasWorkspaceRange(rawPkg) || platformOptional ? await stagePackageForPack(dir, pkg, tmp) : dir;
    run(`pnpm pack --pack-destination ${JSON.stringify(tmp)}`, {
      cwd: stageDir,
      env: { ...process.env, npm_config_ignore_scripts: 'true' },
    });
    const tgz = path.join(tmp, tgzName);
    if (!existsSync(tgz)) fail(`pack did not produce ${tgzName}`);
    const distDir = path.join(dir, 'dist');
    const files = existsSync(distDir) ? await listDist(distDir) : Array.isArray(pkg.files) ? pkg.files : [];
    console.log(`[release-provider] dist contents (${files.length}): ${files.join(', ')}`);
    let tarEntries = [];
    try {
      tarEntries = execFileSync('tar', ['-tzf', tgzName], { cwd: tmp, encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 })
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean)
        .map((line) => line.replace(/^package\//, ''));
    } catch {
      fail('unable to inspect packed tarball with tar');
    }
    const tarSize = statSync(tgz).size;
    if (tarEntries.length > 400) fail(`tarball has too many files: ${tarEntries.length}`);
    if (tarSize > 20 * 1024 * 1024) fail(`tarball exceeds 20MiB budget: ${tarSize} bytes`);
    const forbidden = tarEntries.filter((entry) => /(^|\/)(?:test|tests|fixtures|__tests__)(\/|$)|\.test\.|\.spec\./.test(entry));
    if (forbidden.length > 0) fail(`tarball includes tests/fixtures: ${forbidden.slice(0, 5).join(', ')}`);
    if (platformOptional) {
      if (!tarEntries.some((entry) => entry === 'THIRD_PARTY_NOTICES.md' || entry === 'LICENSE')) {
        fail('platform package tarball must include THIRD_PARTY_NOTICES.md or LICENSE');
      }
      if (!tarEntries.some((entry) => entry.startsWith('bin/'))) fail('platform package tarball must include bin/');
    } else if (pkg.weave?.packageType === 'library' || pkg.name === '@weavecode/weave-provider-sdk') {
      if (!tarEntries.some((entry) => entry.startsWith('dist/'))) fail('library tarball must include dist/');
    } else {
      if (!tarEntries.some((entry) => entry === 'THIRD_PARTY_NOTICES.md' || entry === 'LICENSE')) {
        fail('provider tarball must include THIRD_PARTY_NOTICES.md or LICENSE');
      }
      const manifest = pkg.weave.provider;
      if (manifest.grammar?.sha256 && !tarEntries.some((entry) => entry.startsWith('grammar/') && entry.endsWith('.wasm'))) {
        fail('provider tarball must include grammar/*.wasm when grammar.sha256 is declared');
      }
      if (manifest.lifecycle === undefined) fail('provider manifest must declare lifecycle');
    }
    const tarballSha256 = createHash('sha256').update(readFileSync(tgz)).digest('hex');
    console.log(`[release-provider] tarball: ${tarSize} bytes, ${tarEntries.length} files, sha256=${tarballSha256}`);
    const tag = `provider-${pkg.name.replace(/^@weavecode\/weave-provider-/, '')}-v${pkg.version}`;
    const env = proxy ? { ...process.env, HTTPS_PROXY: proxy, HTTP_PROXY: proxy, NO_PROXY: 'localhost,127.0.0.1' } : process.env;
    if (dryRun) {
      console.log(
        `[release-provider] dry-run: pnpm publish ${tgz} --access public --registry=${REGISTRY} --no-git-checks`,
      );
      console.log(`[release-provider] tag: ${tag}`);
      return;
    }
    run(`pnpm publish ${JSON.stringify(tgz)} --access public --registry=${REGISTRY} --no-git-checks`, { env });
    console.log(`\nPublished ${pkg.name}@${pkg.version}. Tag with: git tag ${tag}`);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main();
}
