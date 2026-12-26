import { readFile, readdir, realpath, stat } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import path from 'node:path';
import {
  ANALYSIS_LEVELS,
  PROVIDER_BUILD_METADATA_KINDS,
  PROVIDER_FEATURE_NAMES,
  WAI_PROVIDER_PROTOCOL_VERSION,
  type ManagedExternalTool,
  type ProviderBuildMetadataKind,
  type ProviderDiagnostic,
  type ProviderManagedToolInfo,
  type ProviderManifest,
  type ProviderReason,
} from '@weavecode/core';
import { dataRoots } from '../../../db/paths.js';
import { WEAVE_VERSION } from '../../../version.js';
import { isValidSemver, satisfiesRange } from './semver-range.js';
import {
  managedToolPlatformKey,
  readManagedToolLedger,
  resolveManagedToolBin,
  validateManagedDeclaration,
} from './managed-tools.js';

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

async function fingerprintEntryDir(packageDir: string): Promise<string> {
  const root = packageDir;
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
      if (!entry.isFile() || !/\.(?:js|mjs|cjs|json|wasm|scm)$/.test(entry.name)) continue;
      const st = await stat(full).catch(() => null);
      if (!st || st.size > 20 * 1024 * 1024) continue;
      count += 1;
      if (count > 500) break;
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

const BUILD_METADATA_FILES: Record<ProviderBuildMetadataKind, string[]> = {
  compile_commands: ['compile_commands.json'],
  'go.mod': ['go.mod'],
  'Cargo.toml': ['Cargo.toml'],
  tsconfig: ['tsconfig.json', 'jsconfig.json'],
  'package.json': ['package.json'],
};

export function missingBuildMetadata(
  manifest: ProviderManifest,
  projectRoot: string,
): Array<{ kind: ProviderBuildMetadataKind; file: string; optional: boolean; reason: ProviderReason }> {
  const requirements = manifest.requires?.buildMetadata;
  if (!Array.isArray(requirements) || requirements.length === 0) return [];
  const out: Array<{ kind: ProviderBuildMetadataKind; file: string; optional: boolean; reason: ProviderReason }> = [];
  for (const item of requirements) {
    if (!item || !(PROVIDER_BUILD_METADATA_KINDS as readonly string[]).includes(item.kind)) continue;
    const files = BUILD_METADATA_FILES[item.kind];
    if (files.some((file) => existsSync(path.join(projectRoot, file)))) continue;
    out.push({
      kind: item.kind,
      file: files[0]!,
      optional: item.optional === true,
      reason: { code: 'build-metadata-missing', message: `build metadata not found: ${files.join(' or ')}` },
    });
  }
  return out;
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
): Promise<{ launch?: LspLaunch; reason?: ProviderReason; degraded?: boolean }> {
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
    const requires = manifest.requires as { externalBins?: unknown } | undefined;
    const managedEntry = Array.isArray(requires?.externalBins)
      ? (requires.externalBins as Array<{ bin?: unknown; managed?: unknown }>).find((entry) => entry?.bin === command)
      : undefined;
    const managed = managedEntry?.managed as ManagedExternalTool | undefined;
    let launchCommand = command;
    let packageVersion = 'external';
    if (!externalBinExists(command)) {
      const installed = managed ? resolveManagedToolBin(command, { version: managed.version }) : null;
      if (!installed) {
        return {
          reason: { code: 'external-bin-missing', message: `LSP command not found: ${command}` },
          degraded: Boolean(managed),
        };
      }
      launchCommand = installed;
      packageVersion = managed!.version;
    }
    return {
      launch: {
        command: launchCommand,
        args: Array.isArray(cfg.args) ? cfg.args : [],
        binPath: launchCommand,
        packageName: `external:${command}`,
        packageVersion,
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
    return { reason: { code: 'dependencies-unresolved', message: `LSP dependency not installed: ${pkgName}` } };
  }
  const pkgReal = await realpath(pkgJsonPath).catch(() => null);
  if (!pkgReal) {
    return { reason: { code: 'dependencies-unresolved', message: `LSP dependency not installed: ${pkgName}` } };
  }
  let depPkg: Record<string, unknown>;
  try {
    depPkg = JSON.parse(await readFile(pkgReal, 'utf-8')) as Record<string, unknown>;
  } catch {
    return { reason: { code: 'dependencies-unresolved', message: `LSP dependency is unreadable: ${pkgName}` } };
  }
  const binField = depPkg.bin;
  const binRel =
    typeof binField === 'string'
      ? binField
      : binField && typeof binField === 'object' && !Array.isArray(binField)
        ? (binField as Record<string, unknown>)[cfg.bin]
        : undefined;
  if (typeof binRel !== 'string' || !binRel.trim()) {
    return { reason: { code: 'dependencies-unresolved', message: `LSP bin not declared: ${cfg.bin}` } };
  }
  const pkgDirReal = path.dirname(pkgReal);
  const binAbs = path.resolve(pkgDirReal, binRel);
  const binReal = await realpath(binAbs).catch(() => null);
  if (!binReal || (binReal !== pkgDirReal && !binReal.startsWith(pkgDirReal + path.sep))) {
    return { reason: { code: 'lsp-bin-invalid', message: 'LSP bin escapes dependency package' } };
  }
  const st = await stat(binReal).catch(() => null);
  if (!st?.isFile()) return { reason: { code: 'dependencies-unresolved', message: `LSP bin entry not found: ${cfg.bin}` } };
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
  const degradedReasons: ProviderReason[] = [];
  let packageName = path.basename(dir);
  let packageVersion = '0.0.0';
  let manifest: ProviderManifest | null = null;
  let entryPath: string | null = null;
  let lspLaunch: LspLaunch | undefined;
  let entryFingerprint = '';
  let contentFingerprint = '';
  let expectedChecksum: string | null = null;
  let installScripts: string[] = [];
  let manifestLicense: string | null = null;
  let manifestLifecycle: string | null = null;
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
      const scripts = pkg.scripts as Record<string, unknown> | undefined;
      if (scripts && typeof scripts === 'object') {
        installScripts = ['preinstall', 'install', 'postinstall'].filter((key) => typeof scripts[key] === 'string');
      }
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
        if (m.extensionsByLanguage !== undefined) {
          const map = m.extensionsByLanguage;
          if (!map || typeof map !== 'object' || Array.isArray(map)) {
            reasons.push({ code: 'extensions-invalid', message: 'extensionsByLanguage must be an object' });
          } else {
            const langs = new Set(isStringArray(languages) ? languages.map((l) => l.toLowerCase()) : []);
            for (const [lang, exts] of Object.entries(map as Record<string, unknown>)) {
              if (langs.size > 0 && !langs.has(lang.toLowerCase())) {
                reasons.push({ code: 'extensions-invalid', message: `extensionsByLanguage key not in languages: ${lang}` });
              }
              if (!isStringArray(exts) || exts.length === 0 || exts.some((e) => !/^\.[A-Za-z0-9]+$/.test(e))) {
                reasons.push({ code: 'extensions-invalid', message: `extensionsByLanguage.${lang} invalid` });
              }
            }
          }
        }
        if (m.priority !== undefined && (typeof m.priority !== 'number' || !Number.isFinite(m.priority))) {
          reasons.push({ code: 'manifest-priority-invalid', message: 'priority must be a finite number' });
        }
        if (m.role !== undefined && !['syntax', 'semantic', 'build', 'runtime'].includes(String(m.role))) {
          reasons.push({ code: 'manifest-role-invalid', message: 'role is invalid' });
        }
        if (m.lifecycle !== undefined && !['experimental', 'stable', 'deprecated'].includes(String(m.lifecycle))) {
          reasons.push({ code: 'manifest-lifecycle-invalid', message: 'lifecycle is invalid' });
        }
        if (typeof m.lifecycle === 'string') manifestLifecycle = m.lifecycle;
        if (typeof m.license === 'string') {
          manifestLicense = m.license;
          if (!/^(MIT|BSD-[23]-Clause|Apache-2\.0|ISC|Unlicense|0BSD|MPL-2\.0)$/i.test(m.license)) {
            reasons.push({ code: 'manifest-license-invalid', message: `license not allowed: ${m.license}` });
          }
        } else if (typeof pkg.license === 'string') {
          manifestLicense = pkg.license;
        }
        if (m.grammar && typeof m.grammar === 'object') {
          const grammar = m.grammar as Record<string, unknown>;
          if (grammar.sha256 !== undefined) {
            if (typeof grammar.sha256 !== 'string' || !/^[0-9a-f]{64}$/i.test(grammar.sha256)) {
              reasons.push({ code: 'grammar-invalid', message: 'grammar.sha256 must be sha256 hex' });
            } else {
              const grammarDir = path.join(dir, 'grammar');
              const expected = grammar.sha256.toLowerCase();
              let matched = false;
              const candidates: string[] = [];
              try {
                for (const entry of await readdir(grammarDir, { withFileTypes: true })) {
                  if (entry.isFile() && entry.name.endsWith('.wasm')) candidates.push(path.join(grammarDir, entry.name));
                }
              } catch {
                /* grammar dir is optional */
              }
              const wasmDir = path.join(dir, 'node_modules', 'tree-sitter-wasms', 'out');
              const wasmName = typeof grammar.id === 'string' ? `tree-sitter-${grammar.id}.wasm` : null;
              if (wasmName) candidates.push(path.join(wasmDir, wasmName));
              for (const candidate of candidates) {
                try {
                  const bytes = await readFile(candidate);
                  if (createHash('sha256').update(bytes).digest('hex') === expected) {
                    matched = true;
                    break;
                  }
                } catch {
                  /* try next */
                }
              }
              if (!matched) {
                reasons.push({ code: 'grammar-checksum-mismatch', message: 'grammar wasm checksum does not match manifest' });
              }
            }
          }
        }
        if (m.checksum !== undefined) {
          if (typeof m.checksum !== 'string' || !/^[0-9a-f]{64}$/i.test(m.checksum)) {
            reasons.push({ code: 'manifest-checksum-invalid', message: 'checksum must be sha256 hex' });
          } else {
            expectedChecksum = m.checksum.toLowerCase();
          }
        }
        if (m.runtime !== undefined) {
          const runtime = m.runtime as { nodeArgs?: unknown };
          if (!runtime || typeof runtime !== 'object' || Array.isArray(runtime)) {
            reasons.push({ code: 'manifest-runtime-invalid', message: 'runtime must be an object' });
          } else if (runtime.nodeArgs !== undefined) {
            if (
              !isStringArray(runtime.nodeArgs) ||
              runtime.nodeArgs.some((arg) => arg !== '--liftoff-only' && !/^--max-old-space-size=\d+$/.test(arg))
            ) {
              reasons.push({ code: 'manifest-runtime-invalid', message: 'runtime.nodeArgs contains unsupported argument' });
            }
          }
        }
        if (m.requires !== undefined) {
          if (!m.requires || typeof m.requires !== 'object' || Array.isArray(m.requires)) {
            reasons.push({ code: 'requires-invalid', message: 'requires must be an object' });
          } else {
            const buildMetadata = (m.requires as { buildMetadata?: unknown }).buildMetadata;
            if (buildMetadata !== undefined) {
              if (!Array.isArray(buildMetadata)) {
                reasons.push({ code: 'requires-invalid', message: 'requires.buildMetadata must be an array' });
              } else {
                for (const item of buildMetadata) {
                  if (!item || typeof item !== 'object' || Array.isArray(item)) {
                    reasons.push({ code: 'requires-invalid', message: 'requires.buildMetadata entries must be objects' });
                    continue;
                  }
                  const entry = item as { kind?: unknown; optional?: unknown };
                  if (
                    typeof entry.kind !== 'string' ||
                    !(PROVIDER_BUILD_METADATA_KINDS as readonly string[]).includes(entry.kind)
                  ) {
                    reasons.push({
                      code: 'requires-invalid',
                      message: `requires.buildMetadata kind must be one of ${PROVIDER_BUILD_METADATA_KINDS.join(', ')}`,
                    });
                  }
                  if (entry.optional !== undefined && typeof entry.optional !== 'boolean') {
                    reasons.push({ code: 'requires-invalid', message: 'requires.buildMetadata optional must be a boolean' });
                  }
                }
              }
            }
          }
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
            if (entryPath) {
              entryFingerprint = await fingerprintEntryDir(dir);
              contentFingerprint = entryFingerprint;
            }
          }
        } else if (m.transport === 'lsp') {
          const resolved = await resolveLspLaunch(m, dir);
          if (resolved.reason) {
            if (resolved.degraded) degradedReasons.push(resolved.reason);
            else reasons.push(resolved.reason);
          } else if (resolved.launch) {
            lspLaunch = resolved.launch;
            entryPath = resolved.launch.binPath;
            entryFingerprint = lspFingerprint(m, resolved.launch);
            contentFingerprint = entryFingerprint;
          }
        }
        manifest = m as unknown as ProviderManifest;
        if (entryFingerprint) {
          const manifestHash = createHash('sha256')
            .update(JSON.stringify({
              id: m.id,
              languages: m.languages,
              extensions: m.extensions,
              extensionsByLanguage: m.extensionsByLanguage,
              transport: m.transport,
              analysisLevel: m.analysisLevel,
              capabilities: m.capabilities,
              role: m.role,
              priority: m.priority,
              lifecycle: m.lifecycle,
              grammar: m.grammar,
              lsp: m.lsp,
              runtime: m.runtime,
              limits: m.limits,
            }))
            .digest('hex');
          entryFingerprint = createHash('sha256').update(`${entryFingerprint}\0${manifestHash}`).digest('hex');
          if (expectedChecksum && contentFingerprint && expectedChecksum !== contentFingerprint) {
            reasons.push({ code: 'checksum-mismatch', message: 'provider content checksum does not match manifest' });
          }
        }
      }
    } catch {
      reasons.push({ code: 'package-json-invalid', message: 'package.json is not valid JSON' });
    }
  }

  if (manifest?.requires?.externalBins !== undefined) {
    if (!Array.isArray(manifest.requires.externalBins)) {
      reasons.push({ code: 'requires-invalid', message: 'requires.externalBins must be an array' });
    } else {
      for (const entry of manifest.requires.externalBins) {
        if (!entry || typeof entry !== 'object' || typeof entry.bin !== 'string' || !entry.bin.trim()) {
          reasons.push({ code: 'requires-invalid', message: 'requires.externalBins entries need a bin string' });
          continue;
        }
        const external = entry as unknown as Record<string, unknown>;
        if (external.sha256 !== undefined && (typeof external.sha256 !== 'string' || !/^[0-9a-f]{64}$/i.test(external.sha256))) {
          reasons.push({ code: 'requires-invalid', message: `externalBin ${entry.bin} sha256 must be sha256 hex` });
        }
        for (const key of ['version', 'source', 'license', 'reason'] as const) {
          if (external[key] !== undefined && typeof external[key] !== 'string') {
            reasons.push({ code: 'requires-invalid', message: `externalBin ${entry.bin} ${key} must be a string` });
          }
        }
        const managedReasons =
          external.managed !== undefined ? validateManagedDeclaration(entry.bin, external.managed) : [];
        reasons.push(...managedReasons);
        if (!externalBinExists(entry.bin)) {
          let missingMessage = `tool not found: ${entry.bin}`;
          if (external.managed !== undefined && managedReasons.length === 0) {
            const managed = external.managed as ManagedExternalTool;
            const platformKey = managedToolPlatformKey();
            if (!managed.platforms[platformKey]) {
              missingMessage = `managed tool platform not declared: ${entry.bin} (${platformKey})`;
            } else if (!resolveManagedToolBin(entry.bin, { version: managed.version, platform: platformKey })) {
              missingMessage = `managed tool not installed: ${entry.bin}@${managed.version} (${platformKey})`;
            } else {
              missingMessage = '';
            }
          }
          if (missingMessage) {
            const managedDegradable = external.managed !== undefined && managedReasons.length === 0;
            if (!degradedReasons.some((reason) => reason.code === 'external-bin-missing')) {
              if (entry.optional || managedDegradable) {
                degradedReasons.push({ code: 'external-bin-missing', message: missingMessage });
              } else {
                reasons.push({ code: 'external-bin-missing', message: missingMessage });
              }
            }
          }
        }
      }
    }
  }
  const managedTools: ProviderManagedToolInfo[] = [];
  if (manifest?.requires?.externalBins) {
    const platform = managedToolPlatformKey();
    for (const entry of manifest.requires.externalBins) {
      const managed = entry.managed;
      if (!managed || typeof entry.bin !== 'string') continue;
      if (typeof managed.version !== 'string') continue;
      const platformInfo = managed.platforms?.[platform];
      const ledgerEntry = readManagedToolLedger().tools[entry.bin]?.[platform];
      const versionInstalled = resolveManagedToolBin(entry.bin, { version: managed.version, platform });
      const anyInstalled = resolveManagedToolBin(entry.bin, { platform });
      const installedVersion = anyInstalled ? ledgerEntry?.version : undefined;
      const installedPath = versionInstalled ?? (externalBinExists(entry.bin) ? entry.bin : null);
      managedTools.push({
        bin: entry.bin,
        version: managed.version,
        ...(typeof managed.license === 'string' ? { license: managed.license } : {}),
        ...(typeof managed.notice === 'string' ? { notice: managed.notice } : {}),
        ...(managed.archive ? { archive: managed.archive } : {}),
        installed: Boolean(installedPath),
        ...(installedVersion ? { installedVersion } : {}),
        platform,
        platformSupported: Boolean(platformInfo),
        ...(platformInfo
          ? {
              platformInfo: {
                ...(typeof platformInfo.url === 'string' ? { url: platformInfo.url } : {}),
                sha256: platformInfo.sha256,
                ...(platformInfo.archive ? { archive: platformInfo.archive } : {}),
                ...(typeof platformInfo.bin === 'string' ? { bin: platformInfo.bin } : {}),
                ...(Array.isArray(platformInfo.verifyArgs) ? { verifyArgs: platformInfo.verifyArgs } : {}),
                ...(typeof platformInfo.sizeBytes === 'number' ? { sizeBytes: platformInfo.sizeBytes } : {}),
              },
            }
          : {}),
      });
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
    license: manifest?.license ?? manifestLicense ?? null,
    checksum: entryFingerprint || null,
    expectedChecksum,
    observedChecksum: entryFingerprint || null,
    installScripts,
    lifecycle:
      manifestLifecycle === 'experimental' || manifestLifecycle === 'stable' || manifestLifecycle === 'deprecated'
        ? manifestLifecycle
        : null,
    executable: entryPath,
    lastError: allReasons.length > 0 ? allReasons[0]!.code : null,
    errorCount: 0,
    ...(managedTools.length > 0 ? { managedTools } : {}),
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
