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
import { execSync } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const REGISTRY = 'https://registry.npmjs.org/';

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

export function validateProviderDir(dir, weaveVersion) {
  const pkgPath = path.join(dir, 'package.json');
  if (!existsSync(pkgPath)) fail(`missing ${pkgPath}`);
  const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
  if (pkg.private !== false) fail('package.json must set private:false');
  if (!/^@weavecode\/weave-provider-[a-z0-9._-]+$/.test(pkg.name ?? '')) fail('package name must be @weavecode/weave-provider-*');
  if (!parseVersion(pkg.version)) fail(`invalid provider semver: ${pkg.version}`);
  if (typeof pkg.scripts?.build !== 'string' || typeof pkg.scripts?.test !== 'string') {
    fail('package.json must define scripts.build and scripts.test');
  }
  if (pkg.publishConfig?.access !== 'public' || pkg.publishConfig?.registry !== REGISTRY) {
    fail('publishConfig must be {access:"public", registry:"https://registry.npmjs.org/"}');
  }
  if (!pkg.exports || typeof pkg.exports !== 'object' || !pkg.exports['.']) fail('package.json exports must define "."');
  const deps = { ...(pkg.dependencies ?? {}), ...(pkg.optionalDependencies ?? {}) };
  for (const [name, range] of Object.entries(deps)) {
    const sdk = name === '@weavecode/weave-provider-sdk';
    if (name.startsWith('@weavecode/') && !sdk) fail(`runtime dependency on private package ${name}`);
    if (!sdk && String(range).startsWith('workspace:')) fail(`runtime dependency ${name} uses workspace: range`);
  }
  if (pkg.name === '@weavecode/weave-provider-sdk') {
    if (pkg.dependencies && Object.keys(pkg.dependencies).length > 0) fail('provider SDK must stay dependency-free');
    return pkg;
  }
  const manifest = pkg.weave?.provider;
  if (!manifest || typeof manifest !== 'object') fail('weave.provider manifest missing');
  if (manifest.schemaVersion !== 1 || manifest.protocolVersion !== 1) fail('manifest schemaVersion/protocolVersion must be 1');
  if (!/^[a-z0-9][a-z0-9._-]{0,63}$/.test(manifest.id ?? '')) fail('manifest id invalid');
  if (!Array.isArray(manifest.languages) || manifest.languages.length === 0) fail('manifest languages missing');
  if (!Array.isArray(manifest.extensions) || manifest.extensions.length === 0) fail('manifest extensions missing');
  if (manifest.transport !== 'wai-jsonrpc' && manifest.transport !== 'lsp') fail('manifest transport invalid');
  if (!manifest.capabilities?.features?.includes?.('symbols')) fail('manifest capabilities.features must include symbols');
  if (manifest.capabilities?.workspaceIsolation !== true) fail('manifest capabilities.workspaceIsolation must be true');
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

async function main() {
  const args = process.argv.slice(2);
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
  const pkg = validateProviderDir(dir, weavePkg.version);
  console.log(`[release-provider] ${pkg.name}@${pkg.version}`);

  const run = (cmd, opts = {}) => {
    console.log(`\n$ ${cmd}`);
    execSync(cmd, { cwd: opts.cwd ?? dir, stdio: 'inherit', env: opts.env ?? process.env });
  };
  run('pnpm build', { cwd: dir });
  run('pnpm test', { cwd: dir });

  const tmp = await mkdtemp(path.join(os.tmpdir(), 'weave-provider-release-'));
  try {
    const tgzName = `${pkg.name.replace(/^@/, '').replace(/\//g, '-')}-${pkg.version}.tgz`;
    run(`pnpm pack --pack-destination ${JSON.stringify(tmp)}`, { cwd: dir });
    const tgz = path.join(tmp, tgzName);
    if (!existsSync(tgz)) fail(`pack did not produce ${tgzName}`);
    const distDir = path.join(dir, 'dist');
    const files = existsSync(distDir) ? await listDist(distDir) : Array.isArray(pkg.files) ? pkg.files : [];
    console.log(`[release-provider] dist contents (${files.length}): ${files.join(', ')}`);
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
