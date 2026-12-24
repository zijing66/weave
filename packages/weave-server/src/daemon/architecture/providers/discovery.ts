import { execFile } from 'node:child_process';
import { readdir, readFile, realpath, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import {
  providerInstallCommandForLanguage,
  type ProviderCoverageItem,
  type ProviderDiagnostic,
} from '@weavecode/core';
import { dataRoots } from '../../../db/paths.js';
import type { ArchitectureSettings } from '../../settings/schema.js';
import { validateProviderPackage, type ValidatedProvider } from './manifest.js';
import { DOCUMENT_PROVIDER_ID, DOCUMENT_PROVIDER_VERSION } from './builtin-document/markdown.js';

export interface DiscoveryResult {
  providers: ProviderDiagnostic[];
  validated: ValidatedProvider[];
  coverage: ProviderCoverageItem[];
  scannedAt: string;
  durationMs: number;
  sources: string[];
}

interface Candidate {
  dir: string;
  source: ProviderDiagnostic['source'];
  priority: number;
}

let cache: { key: string; at: number; result: DiscoveryResult } | null = null;
let npmRootCache: { at: number; root: string | null } | null = null;

export function resetDiscoveryCache(): void {
  cache = null;
  npmRootCache = null;
}

async function existsDir(dir: string): Promise<boolean> {
  try {
    return (await stat(dir)).isDirectory();
  } catch {
    return false;
  }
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

async function scanNodeModules(
  nodeModulesDir: string,
  source: ProviderDiagnostic['source'],
  priority: number,
  onlyWeaveProviderNames = false,
): Promise<Candidate[]> {
  if (!(await existsDir(nodeModulesDir))) return [];
  const rootReal = await realpath(nodeModulesDir).catch(() => null);
  if (!rootReal) return [];
  const out: Candidate[] = [];
  let entries;
  try {
    entries = await readdir(nodeModulesDir, { withFileTypes: true });
  } catch {
    return [];
  }
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    if (out.length >= 200) break;
    if (entry.name.startsWith('.')) continue;
    if (onlyWeaveProviderNames && !entry.name.startsWith('@') && !entry.name.startsWith('weave-provider-')) continue;
    const full = path.join(nodeModulesDir, entry.name);
    if (entry.name.startsWith('@')) {
      if (onlyWeaveProviderNames && entry.name !== '@weavecode') continue;
      const scopeDir = full;
      let scopeReal = await realpath(scopeDir).catch(() => null);
      if (!scopeReal || !scopeReal.startsWith(rootReal + path.sep)) {
        scopeReal = null;
      }
      if (!scopeReal) continue;
      let kids;
      try {
        kids = await readdir(scopeDir, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const kid of kids.sort((a, b) => a.name.localeCompare(b.name))) {
        if (out.length >= 200) break;
        if (onlyWeaveProviderNames && !kid.name.startsWith('weave-provider-')) continue;
        const pkgDir = path.join(scopeDir, kid.name);
        const real = await realpath(pkgDir).catch(() => null);
        if (!real || !real.startsWith(rootReal + path.sep)) continue;
        if (await hasProviderManifest(pkgDir)) out.push({ dir: pkgDir, source, priority });
      }
      continue;
    }
    const real = await realpath(full).catch(() => null);
    if (!real || !real.startsWith(rootReal + path.sep)) continue;
    if (await hasProviderManifest(full)) out.push({ dir: full, source, priority });
  }
  return out;
}

function execNpmRootGlobal(): Promise<string | null> {
  const now = Date.now();
  if (npmRootCache && now - npmRootCache.at < 5 * 60 * 1000) return Promise.resolve(npmRootCache.root);
  return new Promise((resolve) => {
    const command = process.platform === 'win32' ? (process.env.ComSpec ?? 'cmd.exe') : 'npm';
    const args = process.platform === 'win32' ? ['/d', '/s', '/c', 'npm root -g'] : ['root', '-g'];
    execFile(command, args, { timeout: 3_000, windowsHide: true, maxBuffer: 64 * 1024 }, (err, stdout) => {
      const root = err ? null : String(stdout).trim().split(/\r?\n/)[0] ?? null;
      npmRootCache = { at: Date.now(), root: root || null };
      resolve(npmRootCache.root);
    });
  });
}

function siblingNodeModulesCandidates(): string[] {
  const out: string[] = [];
  const execDir = path.dirname(process.execPath);
  out.push(path.join(execDir, '..', 'lib', 'node_modules'));
  out.push(path.join(execDir, 'node_modules'));
  const argvDir = process.argv[1] ? path.dirname(path.resolve(process.argv[1])) : null;
  if (argvDir) {
    out.push(path.join(argvDir, '..', 'node_modules'));
    out.push(path.join(argvDir, '..', '..', 'node_modules'));
  }
  return out.map((p) => path.resolve(p));
}

async function resolvePackageInRoots(pkg: string, roots: readonly string[]): Promise<string | null> {
  for (const root of roots) {
    const dir = path.join(root, pkg);
    if (await hasProviderManifest(dir)) return dir;
  }
  return null;
}

export async function discoverProviders(
  providersSettings: ArchitectureSettings['providers'],
  opts: { force?: boolean } = {},
): Promise<DiscoveryResult> {
  const started = Date.now();
  const key = JSON.stringify({
    extraPaths: providersSettings.extraPaths,
    extraPackages: providersSettings.extraPackages,
    disabled: providersSettings.disabled,
    data: dataRoots().data,
    node: process.version,
  });
  if (!opts.force && cache && cache.key === key && Date.now() - cache.at < 30_000) {
    return cache.result;
  }
  const sources: string[] = ['builtin'];
  const candidates: Candidate[] = [];
  const prefixRoot = path.join(dataRoots().data, 'architecture', 'providers');
  const prefixNodeModules = path.join(prefixRoot, 'node_modules');
  sources.push('prefix');
  candidates.push(...(await scanNodeModules(prefixNodeModules, 'prefix', 0)));

  for (const raw of providersSettings.extraPaths) {
    if (!path.isAbsolute(raw)) continue;
    sources.push(`settings-path:${path.basename(raw)}`);
    if (await hasProviderManifest(raw)) {
      candidates.push({ dir: raw, source: 'settings-path', priority: 1 });
      continue;
    }
    const directNodeModules = path.basename(raw) === 'node_modules' ? raw : path.join(raw, 'node_modules');
    candidates.push(
      ...(await scanNodeModules(directNodeModules, 'settings-path', 1)),
      ...(await scanNodeModules(raw, 'settings-path', 1)),
    );
  }

  const globalRoots = [...siblingNodeModulesCandidates()];
  const npmRoot = await execNpmRootGlobal();
  if (npmRoot) globalRoots.push(npmRoot);
  for (const root of siblingNodeModulesCandidates()) {
    candidates.push(...(await scanNodeModules(root, 'global-sibling', 2, true)));
  }
  if (npmRoot) {
    sources.push('npm-root-g');
    candidates.push(...(await scanNodeModules(npmRoot, 'npm-root-g', 3, true)));
  }

  for (const pkg of providersSettings.extraPackages) {
    sources.push(`settings-package:${pkg}`);
    const roots = [prefixNodeModules, ...globalRoots];
    const dir = await resolvePackageInRoots(pkg, roots);
    if (dir) candidates.push({ dir, source: 'settings-package', priority: 1 });
  }

  const seenDirs = new Set<string>();
  const unique = candidates.filter((c) => {
    const key = path.resolve(c.dir);
    if (seenDirs.has(key)) return false;
    seenDirs.add(key);
    return true;
  });
  unique.sort((a, b) => a.priority - b.priority || a.dir.localeCompare(b.dir));

  const byId = new Map<string, { provider: ValidatedProvider; diagnostic: ProviderDiagnostic; shadows: string[] }>();
  const diagnostics: ProviderDiagnostic[] = [];
  const validated: ValidatedProvider[] = [];
  for (const candidate of unique) {
    const { provider, diagnostic } = await validateProviderPackage(candidate.dir, {
      source: candidate.source,
      disabledIds: providersSettings.disabled,
    });
    if (!provider) {
      if (!diagnostic.reasons.some((r) => r.code === 'manifest-missing')) diagnostics.push(diagnostic);
      continue;
    }
    const existing = byId.get(diagnostic.id);
    if (!existing) {
      byId.set(diagnostic.id, { provider, diagnostic, shadows: [] });
    } else {
      existing.shadows.push(`${candidate.source}:${diagnostic.packageDisplayPath}`);
      existing.diagnostic.shadowed = existing.shadows;
    }
  }
  for (const item of byId.values()) {
    diagnostics.push(item.diagnostic);
    validated.push(item.provider);
  }
  const builtinDisabled = providersSettings.disabled.includes(DOCUMENT_PROVIDER_ID);
  const builtinDiagnostic: ProviderDiagnostic = {
    id: DOCUMENT_PROVIDER_ID,
    packageName: 'builtin-document',
    version: DOCUMENT_PROVIDER_VERSION,
    protocolVersion: null,
    manifestPath: null,
    packageDisplayPath: 'builtin',
    source: 'builtin',
    status: builtinDisabled ? 'disabled' : 'available',
    reasons: builtinDisabled ? [{ code: 'disabled', message: 'Disabled by settings' }] : [],
    languages: ['markdown'],
    extensions: ['.md', '.mdx'],
    transport: null,
    analysisLevel: 'syntax',
    capabilities: { features: ['symbols', 'references'], incremental: false, workspaceIsolation: true },
    license: 'builtin',
    lifecycle: 'stable',
    detectedAt: new Date().toISOString(),
  };
  diagnostics.push(builtinDiagnostic);
  diagnostics.sort((a, b) => a.id.localeCompare(b.id) || a.packageName.localeCompare(b.packageName));
  validated.sort((a, b) => a.manifest.id.localeCompare(b.manifest.id));

  const coverageLanguages = new Set<string>();
  for (const provider of validated) {
    for (const language of provider.manifest.languages) coverageLanguages.add(language.toLowerCase());
  }
  const coverage: ProviderCoverageItem[] = [...coverageLanguages]
    .sort((a, b) => a.localeCompare(b))
    .map((language) => {
      const candidates = validated.filter(
        (v) =>
          (v.diagnostic.status === 'available' || v.diagnostic.status === 'degraded') &&
          v.manifest.languages.map((l) => l.toLowerCase()).includes(language),
      );
      const available = candidates.sort((a, b) => {
        const rank = (v: typeof a): number =>
          v.manifest.role === 'runtime'
            ? 4
            : v.manifest.role === 'build'
              ? 3
              : v.manifest.role === 'semantic' || v.manifest.analysisLevel !== 'syntax'
                ? 2
                : 1;
        return (
          rank(b) - rank(a) ||
          (b.manifest.priority ?? 0) - (a.manifest.priority ?? 0) ||
          a.manifest.id.localeCompare(b.manifest.id)
        );
      })[0];
      if (available) {
        const role =
          available.manifest.role ??
          (available.manifest.analysisLevel === 'syntax'
            ? 'syntax'
            : available.manifest.analysisLevel === 'static-semantic'
              ? 'semantic'
              : available.manifest.analysisLevel === 'build-aware'
                ? 'build'
                : 'runtime');
        const degradedReasons = available.diagnostic.reasons
          .filter((r) => r.code !== 'provider-missing')
          .map((r) => r.code);
        return {
          language,
          status: available.diagnostic.status,
          providerId: available.manifest.id,
          layer: role,
          effectiveAnalysisLevel: available.manifest.analysisLevel,
          ...(degradedReasons.length > 0 ? { degradedReasons } : {}),
          ...(available.diagnostic.reasons.length > 0
            ? { reason: available.diagnostic.reasons[0]!.code }
            : {}),
        };
      }
      return {
        language,
        status: 'missing',
        providerId: null,
        reason: 'provider-missing',
        installCommand: providerInstallCommandForLanguage(language),
        layer: 'syntax',
        effectiveAnalysisLevel: null,
      };
    });
  if (!coverageLanguages.has('markdown')) {
    coverage.push({
      language: 'markdown',
      status: builtinDiagnostic.status,
      providerId: DOCUMENT_PROVIDER_ID,
      layer: 'syntax',
      effectiveAnalysisLevel: 'syntax',
      ...(builtinDisabled ? { reason: 'disabled' } : {}),
    });
    coverage.sort((a, b) => a.language.localeCompare(b.language));
  }
  const result: DiscoveryResult = {
    providers: diagnostics,
    validated,
    coverage,
    scannedAt: new Date().toISOString(),
    durationMs: Date.now() - started,
    sources,
  };
  cache = { key, at: Date.now(), result };
  return result;
}

export function providerInstallPrefixDisplay(): string {
  return 'data/architecture/providers';
}

/** 项目语言视角的 Provider 覆盖：只列项目实际出现且可由 Provider 处理的语种（文档/JSON 等内置语言跳过）。 */
export function projectProviderCoverage(
  coverage: readonly ProviderCoverageItem[],
  languages: readonly string[],
): ProviderCoverageItem[] {
  const byLanguage = new Map(coverage.map((item) => [item.language.toLowerCase(), item]));
  const requested = [...new Set(languages.map((lang) => lang.trim().toLowerCase()).filter((lang) => lang && lang !== 'other'))];
  if (requested.length === 0) return [...coverage];
  const out: ProviderCoverageItem[] = [];
  for (const language of requested) {
    const existing = byLanguage.get(language);
    if (existing) {
      out.push(existing);
      continue;
    }
    const installCommand = providerInstallCommandForLanguage(language);
    if (!installCommand) continue;
    out.push({
      language,
      status: 'missing',
      providerId: null,
      reason: 'provider-missing',
      installCommand,
      layer: 'syntax',
      effectiveAnalysisLevel: null,
    });
  }
  return out;
}

export function homeDisplayPath(dir: string): string {
  const home = path.resolve(homedir());
  const abs = path.resolve(dir);
  if (abs === home || abs.startsWith(home + path.sep)) {
    return `~/${path.relative(home, abs).split(path.sep).join('/')}`;
  }
  return path.basename(abs);
}
