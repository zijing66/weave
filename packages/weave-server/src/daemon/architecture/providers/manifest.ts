import { readFile, readdir, realpath, stat } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import path from 'node:path';
import {
  ANALYSIS_LEVELS,
  PROVIDER_FEATURE_NAMES,
  WAI_PROVIDER_PROTOCOL_VERSION,
  type ProviderDiagnostic,
  type ProviderManifest,
  type ProviderReason,
} from '@weavecode/core';
import { dataRoots } from '../../../db/paths.js';
import { WEAVE_VERSION } from '../../../version.js';
import { isValidSemver, satisfiesRange } from './semver-range.js';

export interface LspLaunch {
  command: string;
  args: string[];
  binPath: string;
  packageName: string;
  packageVersion: string;
  languageId: string;
  initializationOptions?: Record<string, unknown>;
}

export interface ValidatedProvider {
  dir: string;
  packageName: string;
  packageVersion: string;
  manifest: ProviderManifest;
  entryPath: string | null;
  lspLaunch?: LspLaunch;
  entryFingerprint: string;
  diagnostic: ProviderDiagnostic;
}

async function fingerprintEntryDir(entryPath: string): Promise<string> {
  const root = path.dirname(entryPath);
  const hash = createHash('sha256');
  let count = 0;
  const walk = async (dir: string, rel: string, depth: number): Promise<void> => {
    if (depth > 3 || count >= 200) return;
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue;
      const full = path.join(dir, entry.name);
      const relPath = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        await walk(full, relPath, depth + 1);
        continue;
      }
      if (!entry.isFile() || !/\.(?:js|mjs|cjs|json)$/.test(entry.name)) continue;
      const st = await stat(full).catch(() => null);
      if (!st || st.size > 2 * 1024 * 1024) continue;
      count += 1;
      if (count > 200) break;
      const content = await readFile(full).catch(() => null);
      if (!content) continue;
      hash.update(relPath);
      hash.update('\0');
      hash.update(content);
      hash.update('\0');
    }
  };
  await walk(root, '', 0);
  return hash.digest('hex');
}

function displayPathOf(dir: string): string {
  const abs = path.resolve(dir);
  const roots = dataRoots();
  const dataAbs = path.resolve(roots.data);
  const cacheAbs = path.resolve(roots.cache);
  if (abs === dataAbs || abs.startsWith(dataAbs + path.sep)) {
    return `data/${path.relative(dataAbs, abs).split(path.sep).join('/')}`;
  }
  if (abs === cacheAbs || abs.startsWith(cacheAbs + path.sep)) {
    return `cache/${path.relative(cacheAbs, abs).split(path.sep).join('/')}`;
  }
  const home = path.resolve(homedir());
  if (abs === home || abs.startsWith(home + path.sep)) {
    return `~/${path.relative(home, abs).split(path.sep).join('/')}`;
  }
  return path.basename(abs);
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((x) => typeof x === 'string');
}

export function externalBinExists(bin: string): boolean {
  if (path.isAbsolute(bin) || bin.includes('/') || bin.includes('\\')) return existsSync(bin);
  const dirs = (process.env.PATH ?? '').split(path.delimiter).filter(Boolean);
  const exts =
    process.platform === 'win32'
      ? ['', ...(process.env.PATHEXT ?? '.EXE;.CMD;.BAT;.COM').split(';').filter(Boolean)]
      : [''];
  for (const dir of dirs) {
    for (const ext of exts) {
      if (existsSync(path.join(dir, bin + ext))) return true;
    }
  }
  return false;
}

function validateEntry(entry: unknown, dir: string): Promise<{ entryPath?: string; reason?: ProviderReason }> {
  return (async () => {
    if (typeof entry !== 'string' || !entry) {
      return { reason: { code: 'entry-missing', message: 'wai-jsonrpc provider requires entry' } };
    }
    if (!entry.startsWith('./') || entry.includes('\\') || entry.includes('\0')) {
      return { reason: { code: 'entry-invalid', message: 'entry must be a ./ relative path' } };
    }
    const parts = entry.split('/');
    if (parts.some((p) => p === '..' || p === '')) {
      return { reason: { code: 'entry-invalid', message: 'entry must not contain .. or empty segments' } };
    }
    if (!/\.(?:js|mjs|cjs)$/.test(entry)) {
      return { reason: { code: 'entry-invalid', message: 'entry must be a JS module' } };
    }
    const abs = path.resolve(dir, entry);
    const dirReal = await realpath(dir).catch(() => null);
    const fileReal = await realpath(abs).catch(() => null);
    if (!dirReal || !fileReal || (fileReal !== dirReal && !fileReal.startsWith(dirReal + path.sep))) {
      return { reason: { code: 'entry-missing', message: 'entry file is missing or escapes package' } };
    }
    const st = await stat(fileReal).catch(() => null);
    if (!st?.isFile()) {
      return { reason: { code: 'entry-missing', message: 'entry file is missing' } };
    }
    if (st.size > 1_048_576) {
      return { reason: { code: 'entry-too-large', message: 'entry file exceeds 1MiB' } };
    }
    return { entryPath: fileReal };
  })();
}

async function resolveLspLaunch(
  manifest: Record<string, unknown>,
  dir: string,
): Promise<{ launch?: LspLaunch; reason?: ProviderReason }> {
  const raw = manifest.lsp;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { reason: { code: 'lsp-config-invalid', message: 'lsp transport requires lsp configuration' } };
  }
  const cfg = raw as Record<string, unknown>;
  if (typeof cfg.languageId !== 'string' || !cfg.languageId.trim()) {
    return { reason: { code: 'lsp-config-invalid', message: 'lsp.languageId must be a non-empty string' } };
  }
  if (cfg.args !== undefined && !isStringArray(cfg.args)) {
    return { reason: { code: 'lsp-config-invalid', message: 'lsp.args must be a string array' } };
  }
  if (
    cfg.initializationOptions !== undefined &&
    (!cfg.initializationOptions || typeof cfg.initializationOptions !== 'object' || Array.isArray(cfg.initializationOptions))
  ) {
    return { reason: { code: 'lsp-config-invalid', message: 'lsp.initializationOptions must be an object' } };
  }
  const command = typeof cfg.command === 'string' ? cfg.command.trim() : '';
  if (command) {
    if (command.includes('\0') || /\.(?:cmd|bat)$/i.test(command)) {
      return { reason: { code: 'lsp-bin-invalid', message: 'lsp.command must be an executable or a bare binary name' } };
    }
    if (!externalBinExists(command)) {
      return { reason: { code: 'lsp-bin-missing', message: `LSP command not found: ${command}` } };
    }
    return {
      launch: {
        command,
        args: Array.isArray(cfg.args) ? cfg.args : [],
        binPath: command,
        packageName: `external:${command}`,
        packageVersion: 'external',
        languageId: cfg.languageId,
        ...(cfg.initializationOptions && typeof cfg.initializationOptions === 'object'
          ? { initializationOptions: cfg.initializationOptions as Record<string, unknown> }
          : {}),
      },
    };
  }
  const pkgName = cfg.package;
  if (typeof pkgName !== 'string' || !/^(?:@[A-Za-z0-9][A-Za-z0-9._-]*\/)?[A-Za-z0-9][A-Za-z0-9._-]*$/.test(pkgName)) {
    return { reason: { code: 'lsp-config-invalid', message: 'lsp.package must be an npm package name' } };
  }
  if (typeof cfg.bin !== 'string' || !cfg.bin.trim()) {
    return { reason: { code: 'lsp-config-invalid', message: 'lsp.bin must be a non-empty string' } };
  }
  const req = createRequire(path.join(dir, 'package.json'));
  let pkgJsonPath: string | null = null;
  try {
    pkgJsonPath = req.resolve(`${pkgName}/package.json`);
  } catch {
    const direct = path.join(dir, 'node_modules', ...pkgName.split('/'), 'package.json');
    if (existsSync(direct)) pkgJsonPath = direct;
  }
  if (!pkgJsonPath) {
    return { reason: { code: 'lsp-dependency-missing', message: `LSP dependency not installed: ${pkgName}` } };
  }
  const pkgReal = await realpath(pkgJsonPath).catch(() => null);
  if (!pkgReal) {
    return { reason: { code: 'lsp-dependency-missing', message: `LSP dependency not installed: ${pkgName}` } };
  }
  let depPkg: Record<string, unknown>;
  try {
    depPkg = JSON.parse(await readFile(pkgReal, 'utf-8')) as Record<string, unknown>;
  } catch {
    return { reason: { code: 'lsp-dependency-missing', message: `LSP dependency is unreadable: ${pkgName}` } };
  }
  const binField = depPkg.bin;
  const binRel =
    typeof binField === 'string'
      ? binField
      : binField && typeof binField === 'object' && !Array.isArray(binField)
        ? (binField as Record<string, unknown>)[cfg.bin]
        : undefined;
  if (typeof binRel !== 'string' || !binRel.trim()) {
    return { reason: { code: 'lsp-bin-missing', message: `LSP bin not declared: ${cfg.bin}` } };
  }
  const pkgDirReal = path.dirname(pkgReal);
  const binAbs = path.resolve(pkgDirReal, binRel);
  const binReal = await realpath(binAbs).catch(() => null);
  if (!binReal || (binReal !== pkgDirReal && !binReal.startsWith(pkgDirReal + path.sep))) {
    return { reason: { code: 'lsp-bin-invalid', message: 'LSP bin escapes dependency package' } };
  }
  const st = await stat(binReal).catch(() => null);
  if (!st?.isFile()) return { reason: { code: 'lsp-bin-missing', message: `LSP bin entry not found: ${cfg.bin}` } };
  if (/\.(?:cmd|bat)$/i.test(binReal)) {
    return { reason: { code: 'lsp-bin-invalid', message: 'LSP bin must be a JS module or native executable' } };
  }
  const extraArgs = Array.isArray(cfg.args) ? cfg.args : [];
  const isJs = /\.(?:js|mjs|cjs)$/i.test(binReal);
  return {
    launch: {
      command: isJs ? process.execPath : binReal,
      args: isJs ? [binReal, ...extraArgs] : extraArgs,
      binPath: binReal,
      packageName: pkgName,
      packageVersion: typeof depPkg.version === 'string' ? depPkg.version : 'unknown',
      languageId: cfg.languageId,
      ...(cfg.initializationOptions && typeof cfg.initializationOptions === 'object'
        ? { initializationOptions: cfg.initializationOptions as Record<string, unknown> }
        : {}),
    },
  };
}

function lspFingerprint(manifest: Record<string, unknown>, launch: LspLaunch): string {
  return createHash('sha256')
    .update(JSON.stringify({ lsp: manifest.lsp, bin: launch.binPath, dependency: launch.packageVersion }))
    .digest('hex');
}

export interface ValidateOptions {
  source: ProviderDiagnostic['source'];
  disabledIds?: readonly string[];
  packageDisplayPath?: string;
}

export async function validateProviderPackage(
  dir: string,
  opts: ValidateOptions,
): Promise<{ provider?: ValidatedProvider; diagnostic: ProviderDiagnostic }> {
  const reasons: ProviderReason[] = [];
  let packageName = path.basename(dir);
  let packageVersion = '0.0.0';
  let manifest: ProviderManifest | null = null;
  let entryPath: string | null = null;
  let lspLaunch: LspLaunch | undefined;
  let entryFingerprint = '';
  const manifestPath = path.join(dir, 'package.json');
  const display = opts.packageDisplayPath ?? displayPathOf(dir);

  const raw = await readFile(manifestPath, 'utf-8').catch(() => null);
  if (raw === null) {
    reasons.push({ code: 'package-json-missing', message: 'package.json is missing' });
  } else {
    try {
      const pkg = JSON.parse(raw) as Record<string, unknown>;
      if (typeof pkg.name === 'string' && pkg.name.trim()) packageName = pkg.name.trim();
      else reasons.push({ code: 'package-name-invalid', message: 'package name is missing' });
      if (typeof pkg.version === 'string' && isValidSemver(pkg.version)) packageVersion = pkg.version;
      else reasons.push({ code: 'package-version-invalid', message: 'package version is not valid semver' });
      const manifestRaw = (pkg.weave as Record<string, unknown> | undefined)?.provider;
      if (!manifestRaw || typeof manifestRaw !== 'object' || Array.isArray(manifestRaw)) {
        reasons.push({ code: 'manifest-missing', message: 'package weave.provider manifest is missing' });
      } else {
        const m = manifestRaw as Record<string, unknown>;
        if (m.schemaVersion !== 1) reasons.push({ code: 'manifest-schema-invalid', message: 'schemaVersion must be 1' });
        if (typeof m.id !== 'string' || !/^[a-z0-9][a-z0-9._-]{0,63}$/.test(m.id)) {
          reasons.push({ code: 'manifest-id-invalid', message: 'provider id is invalid' });
        }
        if (m.protocolVersion !== WAI_PROVIDER_PROTOCOL_VERSION) {
          reasons.push({
            code: 'protocol-version-mismatch',
            message: `protocolVersion must be ${WAI_PROVIDER_PROTOCOL_VERSION}`,
          });
        }
        const engines = m.engines;
        if (!engines || typeof engines !== 'object' || typeof (engines as { weave?: unknown }).weave !== 'string') {
          reasons.push({ code: 'engine-invalid', message: 'engines.weave must be a semver range' });
        } else {
          const weaveRange = (engines as { weave: string }).weave;
          if (!satisfiesRange(WEAVE_VERSION, weaveRange)) {
            reasons.push({
              code: 'engine-weave-mismatch',
              message: `requires weave ${weaveRange}, current ${WEAVE_VERSION}`,
            });
          }
          const nodeRange = (engines as { node?: unknown }).node;
          if (nodeRange !== undefined) {
            if (typeof nodeRange !== 'string' || !satisfiesRange(process.version, nodeRange)) {
              reasons.push({
                code: 'engine-node-mismatch',
                message: `requires node ${String(nodeRange)}, current ${process.version}`,
              });
            }
          }
        }
        const languages = m.languages;
        const extensions = m.extensions;
        if (!isStringArray(languages) || languages.length === 0) {
          reasons.push({ code: 'languages-invalid', message: 'languages must be a non-empty string array' });
        }
        if (!isStringArray(extensions) || extensions.length === 0 || extensions.some((e) => !/^\.[A-Za-z0-9]+$/.test(e))) {
          reasons.push({ code: 'extensions-invalid', message: 'extensions must be non-empty dot-prefixed strings' });
        }
        if (m.transport !== 'wai-jsonrpc' && m.transport !== 'lsp') {
          reasons.push({ code: 'transport-invalid', message: 'transport must be wai-jsonrpc or lsp' });
        }
        if (typeof m.analysisLevel !== 'string' || !(ANALYSIS_LEVELS as readonly string[]).includes(m.analysisLevel)) {
          reasons.push({ code: 'analysis-level-invalid', message: 'analysisLevel is invalid' });
        }
        const caps = m.capabilities as Record<string, unknown> | undefined;
        if (!caps || typeof caps !== 'object' || Array.isArray(caps)) {
          reasons.push({ code: 'capabilities-invalid', message: 'capabilities must be an object' });
        } else {
          const features = caps.features;
          if (
            !isStringArray(features) ||
            features.length === 0 ||
            features.some((f) => !(PROVIDER_FEATURE_NAMES as readonly string[]).includes(f)) ||
            !features.includes('symbols')
          ) {
            reasons.push({ code: 'capabilities-invalid', message: 'capabilities.features must include symbols and known features' });
          }
          if (caps.workspaceIsolation !== true) {
            reasons.push({ code: 'capabilities-invalid', message: 'workspaceIsolation must be true' });
          }
        }
        if (m.limits !== undefined) {
          if (!m.limits || typeof m.limits !== 'object' || Array.isArray(m.limits)) {
            reasons.push({ code: 'limits-invalid', message: 'limits must be an object' });
          } else {
            for (const [key, value] of Object.entries(m.limits as Record<string, unknown>)) {
              if (!['maxFileBytes', 'maxFilesPerRequest', 'maxSymbolsPerFile', 'maxEdgesPerFile'].includes(key)) continue;
              if (typeof value !== 'number' || !Number.isInteger(value) || value <= 0) {
                reasons.push({ code: 'limits-invalid', message: `limits.${key} must be a positive integer` });
              }
            }
          }
        }
        if (m.transport === 'wai-jsonrpc') {
          const checked = await validateEntry(m.entry, dir);
          if (checked.reason) reasons.push(checked.reason);
          else {
            entryPath = checked.entryPath ?? null;
            if (entryPath) entryFingerprint = await fingerprintEntryDir(entryPath);
          }
        } else if (m.transport === 'lsp') {
          const resolved = await resolveLspLaunch(m, dir);
          if (resolved.reason) reasons.push(resolved.reason);
          else if (resolved.launch) {
            lspLaunch = resolved.launch;
            entryPath = resolved.launch.binPath;
            entryFingerprint = lspFingerprint(m, resolved.launch);
          }
        }
        manifest = m as unknown as ProviderManifest;
      }
    } catch {
      reasons.push({ code: 'package-json-invalid', message: 'package.json is not valid JSON' });
    }
  }

  const degradedReasons: ProviderReason[] = [];
  if (manifest?.requires?.externalBins !== undefined) {
    if (!Array.isArray(manifest.requires.externalBins)) {
      reasons.push({ code: 'requires-invalid', message: 'requires.externalBins must be an array' });
    } else {
      for (const entry of manifest.requires.externalBins) {
        if (!entry || typeof entry !== 'object' || typeof entry.bin !== 'string' || !entry.bin.trim()) {
          reasons.push({ code: 'requires-invalid', message: 'requires.externalBins entries need a bin string' });
          continue;
        }
        if (!externalBinExists(entry.bin)) {
          if (entry.optional) {
            degradedReasons.push({ code: 'external-bin-missing', message: `optional tool not found: ${entry.bin}` });
          } else {
            reasons.push({ code: 'external-bin-missing', message: `required tool not found: ${entry.bin}` });
          }
        }
      }
    }
  }
  const disabled = manifest && typeof manifest.id === 'string' && opts.disabledIds?.includes(manifest.id);
  const allReasons = [...reasons, ...degradedReasons];
  const status = disabled
    ? 'disabled'
    : reasons.length > 0
      ? 'incompatible'
      : degradedReasons.length > 0
        ? 'degraded'
        : 'available';
  const diagnostic: ProviderDiagnostic = {
    id: manifest?.id && typeof manifest.id === 'string' ? manifest.id : packageName,
    packageName,
    version: packageVersion,
    protocolVersion: typeof manifest?.protocolVersion === 'number' ? manifest.protocolVersion : null,
    manifestPath: reasons.some((r) => r.code === 'manifest-missing') ? null : 'package.json',
    packageDisplayPath: display,
    source: opts.source,
    status,
    reasons: allReasons,
    languages: Array.isArray(manifest?.languages) ? manifest.languages : [],
    extensions: Array.isArray(manifest?.extensions) ? manifest.extensions : [],
    transport: typeof manifest?.transport === 'string' ? manifest.transport : null,
    analysisLevel: typeof manifest?.analysisLevel === 'string' ? manifest.analysisLevel : null,
    capabilities: manifest?.capabilities ?? null,
    license: manifest?.license ?? null,
    checksum: null,
    executable: entryPath,
    lastError: allReasons.length > 0 ? allReasons[0]!.code : null,
    errorCount: 0,
    detectedAt: new Date().toISOString(),
  };
  if ((status !== 'available' && status !== 'degraded') || !manifest) return { diagnostic };
  return {
    diagnostic,
    provider: {
      dir,
      packageName,
      packageVersion,
      manifest,
      entryPath,
      ...(lspLaunch ? { lspLaunch } : {}),
      entryFingerprint,
      diagnostic,
    },
  };
}
