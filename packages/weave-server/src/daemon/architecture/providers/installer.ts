import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { RECOMMENDED_PROVIDER_PACKAGE } from '@weavecode/core';
import { getArchitectureProvidersDir } from '../../../db/paths.js';
import { ArchitectureError } from '../service-errors.js';
import { resetDiscoveryCache } from './discovery.js';

export type ProviderInstallMode = 'workspace' | 'registry';

interface PackageJson {
  name?: string;
  version?: string;
  files?: string[];
  scripts?: Record<string, string>;
  dependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
}

interface LocalPackage {
  name: string;
  version: string;
  dir: string;
  pkg: PackageJson;
}

function resolveNpmInvocation(): { command: string; args: string[] } {
  const override = process.env.WEAVE_NPM_BIN;
  if (override) {
    if (/\.(?:js|mjs|cjs)$/i.test(override)) return { command: process.execPath, args: [override] };
    return { command: override, args: [] };
  }
  if (process.platform === 'win32') {
    const npmCli = path.join(path.dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js');
    if (existsSync(npmCli)) return { command: process.execPath, args: [npmCli] };
    return { command: process.env.ComSpec ?? 'cmd.exe', args: ['/d', '/s', '/c', 'npm'] };
  }
  return { command: 'npm', args: [] };
}

function runNpm(args: string[], cwd?: string): Promise<{ code: number; stdout: string; stderr: string }> {
  const invocation = resolveNpmInvocation();
  return new Promise((resolve) => {
    const child = spawn(invocation.command, [...invocation.args, ...args], {
      cwd,
      shell: false,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8');
    });
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });
    child.on('error', (err) => resolve({ code: 1, stdout, stderr: `${stderr}${err.message}` }));
    child.on('exit', (code) => resolve({ code: code ?? 1, stdout, stderr }));
  });
}

export function detectProviderWorkspaceRoot(): string | null {
  const override = process.env.WEAVE_ARCH_WORKSPACE_ROOT;
  const candidates = [
    ...(override ? [path.resolve(override)] : []),
    path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../../..'),
  ];
  for (const root of candidates) {
    if (
      existsSync(path.join(root, 'packages', 'weave-provider-sdk', 'package.json')) &&
      existsSync(path.join(root, 'packages', 'weave-provider-typescript', 'package.json'))
    ) {
      return root;
    }
  }
  return null;
}

export function providerInstallMode(workspaceRoot = detectProviderWorkspaceRoot()): ProviderInstallMode {
  return workspaceRoot ? 'workspace' : 'registry';
}

function workspacePackageDir(workspaceRoot: string, packageName: string): string {
  const base = packageName.startsWith('@') ? packageName.slice(packageName.indexOf('/') + 1) : packageName;
  return path.join(workspaceRoot, 'packages', base);
}

async function readJson<T>(file: string): Promise<T | null> {
  try {
    return JSON.parse(await readFile(file, 'utf-8')) as T;
  } catch {
    return null;
  }
}

function isPlatformPackage(packageName: string): boolean {
  return /^@weavecode\/weave-provider-tree-sitter-native-/.test(packageName);
}

function matchesCurrentPlatform(packageName: string): boolean {
  if (!isPlatformPackage(packageName)) return true;
  return packageName.endsWith(`-${process.platform}-${process.arch}`);
}

async function collectLocalClosure(
  workspaceRoot: string,
  packageNames: readonly string[],
): Promise<Map<string, LocalPackage>> {
  const out = new Map<string, LocalPackage>();
  const visit = async (packageName: string): Promise<void> => {
    if (out.has(packageName)) return;
    const dir = workspacePackageDir(workspaceRoot, packageName);
    const pkg = await readJson<PackageJson>(path.join(dir, 'package.json'));
    if (!pkg?.name || !pkg.version) {
      throw new ArchitectureError('provider-package-missing', 400, `Local provider package not found: ${packageName}`);
    }
    out.set(packageName, { name: pkg.name, version: pkg.version, dir, pkg });
    const deps = [
      ...Object.keys(pkg.dependencies ?? {}),
      ...Object.keys(pkg.optionalDependencies ?? {}),
    ].filter((dep) => dep.startsWith('@weavecode/weave-provider-'));
    for (const dep of deps) {
      if (!matchesCurrentPlatform(dep)) continue;
      if (existsSync(path.join(workspacePackageDir(workspaceRoot, dep), 'package.json'))) {
        await visit(dep);
      }
    }
  };
  for (const name of packageNames) await visit(name);
  return out;
}

function rewrittenPackageJson(pkg: PackageJson, closure: Map<string, LocalPackage>): PackageJson {
  const rewrite = (deps: Record<string, string> | undefined): Record<string, string> => {
    const next: Record<string, string> = {};
    for (const [name, version] of Object.entries(deps ?? {})) {
      if (version.startsWith('workspace:')) {
        const local = closure.get(name);
        if (!local) {
          throw new ArchitectureError('provider-package-missing', 400, `Local workspace dependency not found: ${name}`);
        }
        next[name] = local.version;
        continue;
      }
      if (name.startsWith('@weavecode/weave-provider-') && isPlatformPackage(name) && !closure.has(name)) {
        continue;
      }
      next[name] = version;
    }
    return next;
  };
  return {
    ...pkg,
    scripts: undefined,
    dependencies: rewrite(pkg.dependencies),
    optionalDependencies: pkg.optionalDependencies ? rewrite(pkg.optionalDependencies) : undefined,
    peerDependencies: pkg.peerDependencies ? rewrite(pkg.peerDependencies) : undefined,
  };
}

async function stageLocalPackages(
  workspaceRoot: string,
  packageNames: readonly string[],
): Promise<{ closure: Map<string, LocalPackage>; tarballs: Map<string, string>; tmpDir: string }> {
  const closure = await collectLocalClosure(workspaceRoot, packageNames);
  const tmpDir = await mkdtemp(path.join(tmpdir(), 'weave-provider-install-'));
  const packDir = path.join(tmpDir, 'tarballs');
  const stageRoot = path.join(tmpDir, 'stage');
  await mkdir(packDir, { recursive: true });
  await mkdir(stageRoot, { recursive: true });
  const tarballs = new Map<string, string>();
  try {
    for (const local of closure.values()) {
      const stageDir = path.join(stageRoot, local.name.replace(/^@[^/]+\//, ''));
      await mkdir(stageDir, { recursive: true });
      const files = local.pkg.files?.length ? local.pkg.files : ['dist', 'grammar', 'README.md', 'THIRD_PARTY_NOTICES.md'];
      if (files.includes('dist') && !existsSync(path.join(local.dir, 'dist'))) {
        throw new ArchitectureError('provider-not-built', 409, `Local provider package is not built: ${local.name}`);
      }
      for (const entry of files) {
        const from = path.join(local.dir, entry);
        if (!existsSync(from)) continue;
        const to = path.join(stageDir, entry);
        await mkdir(path.dirname(to), { recursive: true });
        await cp(from, to, { recursive: true });
      }
      const rewritten = rewrittenPackageJson(local.pkg, closure);
      await writeFile(path.join(stageDir, 'package.json'), JSON.stringify(rewritten, null, 2), 'utf-8');
      const packed = await runNpm(['pack', '--pack-destination', packDir], stageDir);
      if (packed.code !== 0) {
        throw new ArchitectureError(
          'provider-install-failed',
          500,
          `npm pack failed for ${local.name}: ${(packed.stderr || packed.stdout).trim().slice(-500)}`,
        );
      }
      const produced = packed.stdout
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line.endsWith('.tgz'))
        .pop();
      const tgz = produced ? (path.isAbsolute(produced) ? produced : path.join(packDir, produced)) : '';
      if (!tgz || !existsSync(tgz)) {
        throw new ArchitectureError('provider-install-failed', 500, `npm pack did not produce a tarball for ${local.name}`);
      }
      tarballs.set(local.name, tgz);
    }
    return { closure, tarballs, tmpDir };
  } catch (err) {
    await rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
    throw err;
  }
}

async function ensurePrefix(prefix: string): Promise<void> {
  await mkdir(path.join(prefix, 'node_modules'), { recursive: true });
  const manifest = path.join(prefix, 'package.json');
  if (!existsSync(manifest)) {
    await writeFile(
      manifest,
      JSON.stringify({ name: 'weave-architecture-providers', private: true, dependencies: {} }, null, 2),
      'utf-8',
    );
  }
}

async function installWorkspaceTarballs(
  prefix: string,
  tarballs: Map<string, string>,
  closure: Map<string, LocalPackage>,
): Promise<void> {
  await ensurePrefix(prefix);
  const manifestPath = path.join(prefix, 'package.json');
  const previous = await readFile(manifestPath, 'utf-8').catch(() => null);
  const manifest = (await readJson<{ dependencies?: Record<string, string> }>(manifestPath)) ?? { dependencies: {} };
  const deps = { ...(manifest.dependencies ?? {}) };
  for (const [name, tgz] of tarballs) {
    deps[name] = `file:${tgz.replace(/\\/g, '/')}`;
  }
  await writeFile(manifestPath, JSON.stringify({ ...manifest, dependencies: deps }, null, 2), 'utf-8');
  const installed = await runNpm(
    ['install', '--prefix', prefix, '--no-audit', '--no-fund', '--ignore-scripts', '--force'],
    prefix,
  );
  if (installed.code !== 0) {
    if (previous !== null) await writeFile(manifestPath, previous, 'utf-8');
    else await rm(manifestPath, { force: true });
    throw new ArchitectureError(
      'provider-install-failed',
      500,
      `npm install failed: ${(installed.stderr || installed.stdout).trim().slice(-500)}`,
    );
  }
  const finalDeps = { ...(manifest.dependencies ?? {}) };
  for (const [name, tgz] of tarballs) {
    const local = closure.get(name);
    finalDeps[name] = local?.version ?? `file:${tgz.replace(/\\/g, '/')}`;
  }
  await writeFile(manifestPath, JSON.stringify({ ...manifest, dependencies: finalDeps }, null, 2), 'utf-8');
}

async function installRegistryPackages(prefix: string, packages: readonly string[]): Promise<void> {
  await ensurePrefix(prefix);
  const installed = await runNpm(
    ['install', '--prefix', prefix, '--no-audit', '--no-fund', '--ignore-scripts', ...packages],
    prefix,
  );
  if (installed.code !== 0) {
    throw new ArchitectureError(
      'provider-install-failed',
      500,
      `npm install failed: ${(installed.stderr || installed.stdout).trim().slice(-500)}`,
    );
  }
}

let activeInstall: Promise<unknown> | null = null;

export interface ProviderInstallResult {
  mode: ProviderInstallMode;
  languages: string[];
  packages: string[];
  installed: string[];
}

export async function installProvidersForLanguages(
  languages: readonly string[],
  opts: { prefix?: string; workspaceRoot?: string | null } = {},
): Promise<ProviderInstallResult> {
  if (activeInstall) {
    throw new ArchitectureError('provider-install-busy', 409, 'Provider installation is already in progress');
  }
  const normalized = [...new Set(languages.map((lang) => lang.trim().toLowerCase()).filter(Boolean))];
  if (normalized.length === 0) {
    throw new ArchitectureError('invalid-input', 400, 'languages is required');
  }
  const packages = new Set<string>();
  for (const language of normalized) {
    const pkg = RECOMMENDED_PROVIDER_PACKAGE[language];
    if (!pkg) throw new ArchitectureError('invalid-input', 400, `Unsupported language: ${language}`);
    packages.add(pkg);
  }
  const packageList = [...packages].sort();
  const workspaceRoot = opts.workspaceRoot === undefined ? detectProviderWorkspaceRoot() : opts.workspaceRoot;
  const prefix = opts.prefix ?? getArchitectureProvidersDir();
  const job = (async (): Promise<ProviderInstallResult> => {
    let tmpDir: string | null = null;
    try {
      if (workspaceRoot) {
        const staged = await stageLocalPackages(workspaceRoot, packageList);
        tmpDir = staged.tmpDir;
        await installWorkspaceTarballs(prefix, staged.tarballs, staged.closure);
        resetDiscoveryCache();
        return {
          mode: 'workspace',
          languages: normalized,
          packages: packageList,
          installed: [...staged.closure.keys()].sort(),
        };
      }
      await installRegistryPackages(prefix, packageList);
      resetDiscoveryCache();
      return { mode: 'registry', languages: normalized, packages: packageList, installed: packageList };
    } finally {
      if (tmpDir) await rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
    }
  })();
  activeInstall = job;
  try {
    return await job;
  } finally {
    if (activeInstall === job) activeInstall = null;
  }
}
