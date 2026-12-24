import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  discoverProviders,
  DEFAULT_ARCHITECTURE_SETTINGS,
  getArchitectureProvidersDir,
  readDaemonSettings,
  readProviderLeases,
  resetDiscoveryCache,
  validateProviderPackage,
  writeProviderLeases,
  type ProviderDiagnostic,
} from '@weavecode/server';
import { t } from '../../i18n/index.js';

const PACKAGE_NAME_RE = /^(?:@[A-Za-z0-9][A-Za-z0-9._-]*\/)?[A-Za-z0-9][A-Za-z0-9._-]*$/;
const PACKAGE_SPEC_RE = /^(?:@[A-Za-z0-9][A-Za-z0-9._-]*\/)?[A-Za-z0-9][A-Za-z0-9._-]*(?:@[^\s/@]+)?$/;

export function validateProviderSpec(raw: string): string | null {
  if (!raw || raw.startsWith('-') || raw.includes('--') || /[\s\0\r\n]/.test(raw)) return 'invalid-package-spec';
  if (raw.endsWith('.tgz')) {
    const abs = path.resolve(raw);
    return existsSync(abs) ? null : 'tarball-not-found';
  }
  return PACKAGE_SPEC_RE.test(raw) ? null : 'invalid-package-spec';
}

export function validateProviderName(raw: string): string | null {
  if (!raw || raw.startsWith('-') || raw.includes('--') || /[\s\0\r\n]/.test(raw)) return 'invalid-package-name';
  return PACKAGE_NAME_RE.test(raw) ? null : 'invalid-package-name';
}

export function validateRegistry(raw: string): string | null {
  if (!/^https?:\/\//.test(raw) || /[\s\0\r\n]/.test(raw)) return 'invalid-registry';
  try {
    const url = new URL(raw);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return 'invalid-registry';
    return null;
  } catch {
    return 'invalid-registry';
  }
}

function basePackageName(spec: string): string {
  if (spec.endsWith('.tgz')) return '';
  if (spec.startsWith('@')) {
    const at = spec.indexOf('@', 1);
    return at > 0 ? spec.slice(0, at) : spec;
  }
  const at = spec.indexOf('@');
  return at > 0 ? spec.slice(0, at) : spec;
}

export function providersInstallDir(): string {
  return getArchitectureProvidersDir();
}

export function ensureProvidersPrefix(prefix = providersInstallDir()): void {
  mkdirSync(path.join(prefix, 'node_modules'), { recursive: true });
  const manifest = path.join(prefix, 'package.json');
  if (!existsSync(manifest)) {
    writeFileSync(manifest, JSON.stringify({ name: 'weave-architecture-providers', private: true, dependencies: {} }, null, 2), 'utf-8');
  }
}

export function resolveNpmInvocation(npmArgs: string[]): { command: string; args: string[] } {
  const override = process.env.WEAVE_NPM_BIN;
  if (override) {
    if (/\.(?:js|mjs|cjs)$/i.test(override)) return { command: process.execPath, args: [override, ...npmArgs] };
    return { command: override, args: npmArgs };
  }
  if (process.platform === 'win32') {
    const npmCli = path.join(path.dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js');
    if (existsSync(npmCli)) return { command: process.execPath, args: [npmCli, ...npmArgs] };
    return { command: process.env.ComSpec ?? 'cmd.exe', args: ['/d', '/s', '/c', 'npm', ...npmArgs] };
  }
  return { command: 'npm', args: npmArgs };
}

export function formatNpmCommand(invocation: { command: string; args: string[] }): string {
  const quote = (value: string): string => (/\s/.test(value) ? JSON.stringify(value) : value);
  return [invocation.command, ...invocation.args].map(quote).join(' ');
}

export async function runNpm(npmArgs: string[], opts: { dryRun?: boolean } = {}): Promise<number> {
  const invocation = resolveNpmInvocation(npmArgs);
  if (opts.dryRun) {
    console.log(formatNpmCommand(invocation));
    return 0;
  }
  return new Promise((resolve) => {
    const child = spawn(invocation.command, invocation.args, {
      shell: false,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    child.stdout.on('data', (chunk: Buffer) => process.stdout.write(chunk));
    child.stderr.on('data', (chunk: Buffer) => process.stderr.write(chunk));
    child.on('error', (err) => {
      console.error(err.message);
      resolve(1);
    });
    child.on('exit', (code) => resolve(code ?? 1));
  });
}

async function discoverAfterChange(force = true) {
  resetDiscoveryCache();
  const settings = await readDaemonSettings();
  const providersSettings = settings.architecture?.providers ?? DEFAULT_ARCHITECTURE_SETTINGS.providers;
  return discoverProviders(providersSettings, { force });
}

function printDiagnostic(diag: ProviderDiagnostic): void {
  const reasons = diag.reasons.map((r) => `${r.code}: ${r.message}`).join('; ');
  console.log(
    `${diag.id}@${diag.version} [${diag.status}] ${diag.source} ${diag.packageDisplayPath}${reasons ? ` — ${reasons}` : ''}`,
  );
}

interface OfflineLockEntry {
  path: string;
  sha256?: string;
  license?: string;
}

export function readOfflineLock(lockPath: string): { tarballs: string[]; error?: string } {
  const abs = path.resolve(lockPath);
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(abs, 'utf-8'));
  } catch {
    return { tarballs: [], error: 'offline-lock-invalid' };
  }
  const entries: unknown =
    Array.isArray(parsed) ? parsed : (parsed as { tarballs?: unknown; packages?: unknown })?.tarballs ?? (parsed as { packages?: unknown })?.packages;
  if (!Array.isArray(entries) || entries.length === 0) return { tarballs: [], error: 'offline-lock-empty' };
  const dir = path.dirname(abs);
  const tarballs: string[] = [];
  for (const raw of entries as Array<Partial<OfflineLockEntry> | string>) {
    if (typeof raw === 'string') {
      const file = path.resolve(dir, raw);
      if (!existsSync(file) || !file.endsWith('.tgz')) return { tarballs: [], error: 'offline-tarball-missing' };
      tarballs.push(file);
      continue;
    }
    if (!raw || typeof raw !== 'object' || typeof raw.path !== 'string') return { tarballs: [], error: 'offline-lock-invalid' };
    const file = path.resolve(dir, raw.path);
    if (!existsSync(file) || !file.endsWith('.tgz')) return { tarballs: [], error: 'offline-tarball-missing' };
    if (raw.sha256 !== undefined) {
      if (!/^[0-9a-f]{64}$/i.test(String(raw.sha256))) return { tarballs: [], error: 'offline-lock-invalid' };
      const actual = createHash('sha256').update(readFileSync(file)).digest('hex');
      if (actual !== String(raw.sha256).toLowerCase()) return { tarballs: [], error: 'offline-checksum-mismatch' };
    }
    if (raw.license !== undefined) {
      if (!/^(MIT|BSD-[23]-Clause|Apache-2\.0|ISC|Unlicense|0BSD|MPL-2\.0)$/i.test(String(raw.license))) {
        return { tarballs: [], error: 'offline-license-not-allowed' };
      }
    }
    tarballs.push(file);
  }
  return { tarballs };
}

export async function installProvider(
  rawSpec: string,
  opts: { registry?: string; saveExact?: boolean; dryRun?: boolean; offline?: string } = {},
): Promise<number> {
  if (opts.offline) {
    const lock = readOfflineLock(opts.offline);
    if (lock.error) {
      console.error(`${t('out.arch.providers.invalid')}: ${lock.error}`);
      return 1;
    }
    const prefix = providersInstallDir();
    if (!opts.dryRun) ensureProvidersPrefix(prefix);
    const args = ['install', '--prefix', prefix, '--no-audit', '--no-fund', '--ignore-scripts', '--offline', ...lock.tarballs];
    const code = await runNpm(args, { dryRun: opts.dryRun });
    if (code !== 0) return code;
    if (opts.dryRun) return 0;
    const discovery = await discoverAfterChange(true);
    const installed = discovery.providers.filter((p) => p.source === 'prefix');
    for (const item of installed) printDiagnostic(item);
    if (installed.some((p) => p.status === 'incompatible')) return 1;
    console.log(t('out.arch.providers.installed', { id: installed.map((p) => p.id).join(','), version: 'offline' }));
    return 0;
  }
  const specError = validateProviderSpec(rawSpec);
  if (specError) {
    console.error(`${t('out.arch.providers.invalid')}: ${specError}`);
    return 1;
  }
  if (opts.registry !== undefined) {
    const regError = validateRegistry(opts.registry);
    if (regError) {
      console.error(`${t('out.arch.providers.invalid')}: ${regError}`);
      return 1;
    }
  }
  const prefix = providersInstallDir();
  if (!opts.dryRun) ensureProvidersPrefix(prefix);
  const args = ['install', '--prefix', prefix, '--no-audit', '--no-fund', '--ignore-scripts'];
  if (opts.saveExact) args.push('--save-exact');
  if (opts.registry) args.push('--registry', opts.registry);
  args.push(rawSpec);
  const code = await runNpm(args, { dryRun: opts.dryRun });
  if (code !== 0) return code;
  if (opts.dryRun) return 0;

  const discovery = await discoverAfterChange(true);
  const baseName = basePackageName(rawSpec);
  const matches = baseName
    ? discovery.providers.filter((p) => p.packageName === baseName)
    : discovery.providers.filter((p) => p.source === 'prefix');
  const installed = matches[0];
  if (!installed) {
    console.error(t('out.arch.providers.installedUnknown'));
    return 1;
  }
  printDiagnostic(installed);
  if (installed.status === 'available' || installed.status === 'degraded') {
    console.log(t('out.arch.providers.installed', { id: installed.id, version: installed.version }));
    return 0;
  }
  console.error(t('out.arch.providers.incompatible', { id: installed.id }));
  return 1;
}

function providerIdOfInstalled(packageName: string, prefix: string): string | null {
  try {
    const pkgPath = path.join(prefix, 'node_modules', ...packageName.split('/'), 'package.json');
    const pkg = JSON.parse(readFileSync(pkgPath, 'utf-8')) as { weave?: { provider?: { id?: string } } };
    return pkg?.weave?.provider?.id ?? null;
  } catch {
    return null;
  }
}

export async function removeProvider(rawName: string, opts: { dryRun?: boolean } = {}): Promise<number> {
  const nameError = validateProviderName(rawName);
  if (nameError) {
    console.error(`${t('out.arch.providers.invalid')}: ${nameError}`);
    return 1;
  }
  const prefix = providersInstallDir();
  const providerId = providerIdOfInstalled(rawName, prefix);
  if (!opts.dryRun) ensureProvidersPrefix(prefix);
  const args = ['uninstall', '--prefix', prefix, '--no-audit', '--no-fund', rawName];
  const code = await runNpm(args, { dryRun: opts.dryRun });
  if (code !== 0) return code;
  if (opts.dryRun) return 0;
  if (providerId) {
    const remaining = readProviderLeases().filter((lease) => lease.providerId !== providerId);
    writeProviderLeases(remaining);
  }
  await discoverAfterChange(true);
  console.log(t('out.arch.providers.removed', { name: rawName }));
  return 0;
}

async function hasProviderManifest(dir: string): Promise<boolean> {
  try {
    const raw = await readFile(path.join(dir, 'package.json'), 'utf-8');
    const pkg = JSON.parse(raw) as { weave?: { provider?: unknown } };
    return Boolean(pkg?.weave?.provider && typeof pkg.weave.provider === 'object');
  } catch {
    return false;
  }
}

async function installedProviderNames(prefix: string): Promise<string[]> {
  const root = path.join(prefix, 'node_modules');
  const out: string[] = [];
  try {
    for (const entry of await readdir(root, { withFileTypes: true })) {
      if (entry.name.startsWith('.')) continue;
      if (entry.name.startsWith('@')) {
        try {
          for (const kid of await readdir(path.join(root, entry.name), { withFileTypes: true })) {
            const dir = path.join(root, entry.name, kid.name);
            if (await hasProviderManifest(dir)) out.push(`${entry.name}/${kid.name}`);
          }
        } catch {
          /* ignore unreadable scope */
        }
      } else {
        const dir = path.join(root, entry.name);
        if (await hasProviderManifest(dir)) out.push(entry.name);
      }
    }
  } catch {
    /* prefix not created yet */
  }
  return out.sort();
}

function installedProviderVersion(packageName: string, prefix: string): string | null {
  try {
    const pkgPath = path.join(prefix, 'node_modules', ...packageName.split('/'), 'package.json');
    const pkg = JSON.parse(readFileSync(pkgPath, 'utf-8')) as { version?: unknown };
    return typeof pkg.version === 'string' && pkg.version ? pkg.version : null;
  } catch {
    return null;
  }
}

function splitProviderSpec(spec: string): { name: string; version: string | null } | null {
  const at = spec.startsWith('@') ? spec.indexOf('@', 1) : spec.indexOf('@');
  if (at < 0) return { name: spec, version: null };
  const name = spec.slice(0, at);
  const version = spec.slice(at + 1);
  if (!version || validateProviderName(name) || /[\s\0\r\n]/.test(version)) return null;
  return { name, version };
}

export async function updateProvider(
  rawSpec?: string,
  opts: { registry?: string; dryRun?: boolean; latest?: boolean } = {},
): Promise<number> {
  let explicitName: string | null = null;
  let explicitVersion: string | null = null;
  if (rawSpec !== undefined) {
    const split = splitProviderSpec(rawSpec);
    if (!split) {
      const nameError = validateProviderName(rawSpec);
      console.error(`${t('out.arch.providers.invalid')}: ${nameError ?? 'invalid-package-spec'}`);
      return 1;
    }
    explicitName = split.name;
    explicitVersion = split.version;
    const nameError = validateProviderName(explicitName);
    if (nameError) {
      console.error(`${t('out.arch.providers.invalid')}: ${nameError}`);
      return 1;
    }
  }
  if (opts.registry !== undefined) {
    const regError = validateRegistry(opts.registry);
    if (regError) {
      console.error(`${t('out.arch.providers.invalid')}: ${regError}`);
      return 1;
    }
  }
  const prefix = providersInstallDir();
  if (!opts.dryRun) ensureProvidersPrefix(prefix);
  const names = explicitName ? [explicitName] : await installedProviderNames(prefix);
  if (names.length === 0) {
    console.log(t('out.arch.providers.none'));
    return 0;
  }
  let exitCode = 0;
  for (const name of names) {
    const pinned =
      explicitVersion ?? (opts.latest ? 'latest' : installedProviderVersion(name, prefix));
    if (!pinned) {
      console.error(`${t('out.arch.providers.invalid')}: ${name} is not installed; specify ${name}@<version> or --latest`);
      return 1;
    }
    const args = ['install', '--prefix', prefix, '--no-audit', '--no-fund', '--ignore-scripts'];
    if (opts.registry) args.push('--registry', opts.registry);
    args.push(`${name}@${pinned}`);
    const code = await runNpm(args, { dryRun: opts.dryRun });
    if (code !== 0) return code;
    if (opts.dryRun) continue;
    const discovery = await discoverAfterChange(true);
    const updated = discovery.providers.find((p) => p.packageName === name);
    if (!updated) {
      console.error(t('out.arch.providers.installedUnknown'));
      exitCode = 1;
      continue;
    }
    printDiagnostic(updated);
    if (updated.status !== 'available' && updated.status !== 'degraded') {
      console.error(t('out.arch.providers.incompatible', { id: updated.id }));
      exitCode = 1;
    }
  }
  if (exitCode === 0 && !opts.dryRun) {
    console.log(t('out.arch.providers.updated', { count: names.length }));
  }
  return exitCode;
}

export async function listProvidersJson(): Promise<{
  installDir: string;
  installPrefix: string;
  discovery: { scannedAt: string; durationMs: number; sources: string[] };
  providers: ProviderDiagnostic[];
  coverage: unknown[];
}> {
  const settings = await readDaemonSettings();
  const providersSettings = settings.architecture?.providers ?? DEFAULT_ARCHITECTURE_SETTINGS.providers;
  const discovery = await discoverProviders(providersSettings, { force: true });
  const prefix = providersInstallDir();
  return {
    installDir: prefix,
    installPrefix: prefix,
    discovery: {
      scannedAt: discovery.scannedAt,
      durationMs: discovery.durationMs,
      sources: discovery.sources,
    },
    providers: discovery.providers,
    coverage: discovery.coverage,
  };
}

export async function printProvidersList(json: boolean): Promise<void> {
  const payload = await listProvidersJson();
  if (json) {
    console.log(JSON.stringify(payload, null, 2));
    return;
  }
  console.log(`${t('out.arch.providers.installDir')}: ${payload.installDir}`);
  if (payload.providers.length === 0) console.log(t('out.arch.providers.none'));
  for (const provider of payload.providers) printDiagnostic(provider);
  for (const item of payload.coverage as Array<{ language: string; status: string; providerId?: string | null; reason?: string; installCommand?: string }>) {
    console.log(
      `${item.language}: ${item.status}${item.providerId ? ` (${item.providerId})` : ''}${item.reason ? ` — ${item.reason}` : ''}${item.installCommand ? ` — ${item.installCommand}` : ''}`,
    );
  }
}

export async function readInstalledProviderPackage(packageName: string): Promise<Record<string, unknown> | null> {
  try {
    const pkgPath = path.join(providersInstallDir(), 'node_modules', ...packageName.split('/'), 'package.json');
    return JSON.parse(await readFile(pkgPath, 'utf-8')) as Record<string, unknown>;
  } catch {
    return null;
  }
}

export async function verifyProvider(
  rawTarget: string,
  opts: { json?: boolean } = {},
): Promise<number> {
  let cleanup: (() => void) | null = null;
  let dir: string;
  try {
    if (rawTarget.endsWith('.tgz')) {
      const tgz = path.resolve(rawTarget);
      if (!existsSync(tgz)) {
        console.error('tarball-not-found');
        return 1;
      }
      const tmp = mkdtempSync(path.join(tmpdir(), 'weave-provider-verify-'));
      cleanup = () => rmSync(tmp, { recursive: true, force: true, maxRetries: 5 });
      const tar = spawnSync('tar', ['-xzf', tgz, '-C', tmp], { stdio: 'ignore', windowsHide: true });
      if (tar.status !== 0) {
        console.error('tarball-extract-failed');
        return 1;
      }
      dir = existsSync(path.join(tmp, 'package', 'package.json')) ? path.join(tmp, 'package') : tmp;
    } else if (existsSync(rawTarget)) {
      dir = path.resolve(rawTarget);
    } else {
      const nameError = validateProviderName(rawTarget);
      if (nameError) {
        console.error(`${t('out.arch.providers.invalid')}: ${nameError}`);
        return 1;
      }
      dir = path.join(providersInstallDir(), 'node_modules', ...rawTarget.split('/'));
      if (!existsSync(dir)) {
        console.error(`provider-not-installed: ${rawTarget}`);
        return 1;
      }
    }
    const { provider, diagnostic } = await validateProviderPackage(dir, { source: 'settings-path' });
    const payload = {
      ok: Boolean(provider) && (diagnostic.status === 'available' || diagnostic.status === 'degraded'),
      diagnostic,
      provider: provider
        ? {
            id: provider.manifest.id,
            version: provider.packageVersion,
            languages: provider.manifest.languages,
            extensions: provider.manifest.extensions,
            analysisLevel: provider.manifest.analysisLevel,
            checksum: provider.entryFingerprint,
          }
        : null,
    };
    if (opts.json) console.log(JSON.stringify(payload, null, 2));
    else {
      printDiagnostic(diagnostic);
      console.log(payload.ok ? 'verify: PASS' : 'verify: FAIL');
    }
    return payload.ok ? 0 : 1;
  } finally {
    cleanup?.();
  }
}
