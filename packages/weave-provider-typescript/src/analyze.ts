import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import ts from 'typescript';
import type {
  AnalyzeRequest,
  AnalyzeResponse,
  ProviderEdge,
  ProviderFileResult,
  ProviderSymbol,
  WorkspaceOpenRequest,
} from '@weavecode/weave-provider-sdk';
import { extractTypeScriptRouteEdges } from './framework-routes.js';

export type {
  AnalyzeRequest,
  AnalyzeResponse,
  ProviderEdge,
  ProviderFileResult,
  ProviderSymbol,
  WorkspaceOpenRequest,
} from '@weavecode/weave-provider-sdk';

const MAX_FILES = 5000;
const MAX_PROGRAM_BYTES = 64 * 1024 * 1024;
const MAX_SYMBOLS = 5000;
const MAX_EDGES = 10000;
const SOURCE_EXT = new Set(['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs']);

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function symbolKey(file: string, kind: string, qualifiedName: string, line: number, col: number): string {
  return `ts1_${sha256(['typescript', 'syntax-location-v1', file, kind, qualifiedName, line, col].join('\0')).slice(0, 32)}`;
}

export function moduleSymbolKey(file: string): string {
  return `ts1f_${sha256(['typescript', 'syntax-location-v1', file].join('\0')).slice(0, 32)}`;
}

function relPosix(root: string, abs: string): string {
  return path.relative(root, abs).split(path.sep).join('/');
}

function isInside(root: string, abs: string): boolean {
  const rel = path.relative(root, abs);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

function kindOfNode(node: ts.Node): ProviderSymbol['kind'] | null {
  if (ts.isClassDeclaration(node)) return 'class';
  if (ts.isInterfaceDeclaration(node)) return 'interface';
  if (ts.isTypeAliasDeclaration(node)) return 'type';
  if (ts.isEnumDeclaration(node)) return 'enum';
  if (ts.isFunctionDeclaration(node)) return 'function';
  if (ts.isMethodDeclaration(node)) return 'method';
  if (ts.isPropertyDeclaration(node)) return 'property';
  if (ts.isVariableDeclaration(node)) return 'variable';
  if (ts.isModuleDeclaration(node)) return 'namespace';
  return null;
}

function hasExport(node: ts.Node): boolean {
  const mods = ts.canHaveModifiers(node) ? ts.getModifiers(node) : undefined;
  return Boolean(mods?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword));
}

function declarationName(node: ts.Node): string | null {
  if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name)) return node.name.text;
  if ('name' in node && node.name && ts.isIdentifier(node.name as ts.Node)) return (node.name as ts.Identifier).text;
  return null;
}

function makeSymbol(file: string, node: ts.Node, sourceFile: ts.SourceFile, container?: string): ProviderSymbol | null {
  const kind = kindOfNode(node);
  if (!kind) return null;
  const name = declarationName(node);
  if (!name) return null;
  const start = node.getStart(sourceFile);
  const end = node.getEnd();
  const startPos = sourceFile.getLineAndCharacterOfPosition(start);
  const endPos = sourceFile.getLineAndCharacterOfPosition(end);
  const qualifiedName = container ? `${container}.${name}` : name;
  const signature = node.getText(sourceFile).split(/\r?\n/)[0]!.slice(0, 512);
  return {
    key: symbolKey(file, kind, qualifiedName, startPos.line + 1, startPos.character),
    kind,
    name,
    qualifiedName,
    container,
    exported: hasExport(node),
    span: {
      startLine: startPos.line + 1,
      startColumn: startPos.character,
      endLine: endPos.line + 1,
      endColumn: endPos.character,
    },
    signature,
    identityQuality: 'syntax-location-v1',
  };
}

function isFunctionValuedVariable(node: ts.VariableDeclaration, checker?: ts.TypeChecker | null): boolean {
  if (checker) {
    try {
      if (checker.getTypeAtLocation(node.name).getCallSignatures().length > 0) return true;
    } catch {
      /* fall back to syntax heuristic */
    }
  }
  const init = node.initializer;
  if (!init) return false;
  if (ts.isArrowFunction(init) || ts.isFunctionExpression(init)) return true;
  return ts.isCallExpression(init) && init.arguments.some((arg) => ts.isArrowFunction(arg) || ts.isFunctionExpression(arg));
}

function isTopLevelDeclaration(node: ts.Node): boolean {
  if (ts.isVariableDeclaration(node)) {
    const list = node.parent;
    const statement = list?.parent;
    return Boolean(statement && ts.isVariableStatement(statement) && statement.parent && ts.isSourceFile(statement.parent));
  }
  return Boolean(node.parent && ts.isSourceFile(node.parent));
}

function isSymbolNode(node: ts.Node, checker?: ts.TypeChecker | null): boolean {
  if (ts.isFunctionDeclaration(node)) return true;
  if (ts.isVariableDeclaration(node)) return isTopLevelDeclaration(node) || isFunctionValuedVariable(node, checker);
  if (
    ts.isClassDeclaration(node) ||
    ts.isInterfaceDeclaration(node) ||
    ts.isTypeAliasDeclaration(node) ||
    ts.isEnumDeclaration(node) ||
    ts.isModuleDeclaration(node)
  ) {
    return true;
  }
  if (ts.isMethodDeclaration(node) || ts.isPropertyDeclaration(node)) {
    const parent = node.parent;
    return Boolean(parent && (ts.isClassDeclaration(parent) || ts.isInterfaceDeclaration(parent)));
  }
  return false;
}

function containerPathOf(node: ts.Node, checker?: ts.TypeChecker | null): string | null {
  const names: string[] = [];
  let current = node.parent;
  while (current && !ts.isSourceFile(current)) {
    if (
      ts.isClassDeclaration(current) ||
      ts.isInterfaceDeclaration(current) ||
      ts.isModuleDeclaration(current) ||
      ts.isFunctionDeclaration(current) ||
      ts.isMethodDeclaration(current) ||
      ts.isPropertyDeclaration(current) ||
      (ts.isVariableDeclaration(current) && isFunctionValuedVariable(current, checker))
    ) {
      const name = declarationName(current);
      if (name) names.push(name);
    }
    current = current.parent;
  }
  return names.length > 0 ? names.reverse().join('.') : null;
}

function collectSymbols(file: string, sourceFile: ts.SourceFile, checker?: ts.TypeChecker | null): ProviderSymbol[] {
  const symbols: ProviderSymbol[] = [];
  const moduleSymbol: ProviderSymbol = {
    key: moduleSymbolKey(file),
    kind: 'module',
    name: path.posix.basename(file),
    qualifiedName: file,
    span: {
      startLine: 1,
      startColumn: 0,
      endLine: sourceFile.getLineAndCharacterOfPosition(sourceFile.getEnd()).line + 1,
      endColumn: 0,
    },
    identityQuality: 'syntax-location-v1',
  };
  symbols.push(moduleSymbol);
  const walk = (node: ts.Node): void => {
    if (symbols.length >= MAX_SYMBOLS) return;
    if (isSymbolNode(node, checker)) {
      const sym = makeSymbol(file, node, sourceFile, containerPathOf(node, checker) ?? undefined);
      if (sym) symbols.push(sym);
    }
    if (symbols.length >= MAX_SYMBOLS) return;
    ts.forEachChild(node, walk);
  };
  ts.forEachChild(sourceFile, walk);
  return symbols.slice(0, MAX_SYMBOLS);
}

interface WorkspaceState {
  root: string;
  workspaceId: string;
  workspaceSetHash: string;
  workspaceFiles: Set<string>;
  workspaceFilesList: string[];
  tooLarge: boolean;
  options: ts.CompilerOptions;
  configFiles: Set<string>;
  configOptions: Map<string, ts.CompilerOptions | null>;
  rootNames: string[];
  scopedRoots: string[] | null;
  includeDiagnostics: boolean;
  program: ts.Program | null;
  oldProgram: ts.Program | null;
  checker: ts.TypeChecker | null;
  targetCache: WeakMap<ts.Symbol, { file: string; key: string } | null>;
  programBuiltForSemantic: boolean;
  hashesByAbs: Map<string, string>;
  sourceCache: Map<string, { hash: string; sourceFile: ts.SourceFile }>;
}

let workspaceState: WorkspaceState | null = null;

const DEFAULT_TS_OPTIONS: ts.CompilerOptions = {
  target: ts.ScriptTarget.ES2022,
  module: ts.ModuleKind.ESNext,
  moduleResolution: ts.ModuleResolutionKind.Bundler,
  allowJs: true,
  checkJs: false,
  jsx: ts.JsxEmit.ReactJSX,
  esModuleInterop: true,
  resolveJsonModule: true,
};

function normalizedOptions(options: ts.CompilerOptions): ts.CompilerOptions {
  return {
    ...DEFAULT_TS_OPTIONS,
    ...options,
    noEmit: true,
    skipLibCheck: true,
    incremental: false,
    composite: false,
  };
}

function tsconfigOptions(root: string, requestedPath?: string): { options: ts.CompilerOptions; files: string[] } | null {
  const configPath =
    requestedPath && path.isAbsolute(requestedPath)
      ? requestedPath
      : ts.findConfigFile(root, ts.sys.fileExists, 'tsconfig.json');
  if (!configPath || !isInside(root, configPath)) return null;
  const read = ts.readConfigFile(configPath, ts.sys.readFile);
  if (read.error) return null;
  const parsed = ts.parseJsonConfigFileContent(read.config, ts.sys, path.dirname(configPath));
  if (parsed.errors.length > 0 && parsed.fileNames.length === 0) return null;
  return {
    options: normalizedOptions(parsed.options),
    files: parsed.fileNames,
  };
}

function fileTsconfigOptions(
  root: string,
  file: string,
  configFiles: Set<string>,
  cache: Map<string, ts.CompilerOptions | null>,
): ts.CompilerOptions | null {
  let dir = path.posix.dirname(file);
  if (dir === '.') dir = '';
  while (true) {
    const candidate = dir ? `${dir}/tsconfig.json` : 'tsconfig.json';
    if (configFiles.has(candidate)) {
      if (!cache.has(candidate)) {
        const abs = path.resolve(root, candidate);
        const read = ts.readConfigFile(abs, ts.sys.readFile);
        if (read.error) {
          cache.set(candidate, null);
        } else {
          const parsed = ts.parseJsonConfigFileContent(read.config, ts.sys, path.dirname(abs));
          cache.set(candidate, normalizedOptions(parsed.options));
        }
      }
      const opts = cache.get(candidate);
      if (opts) return opts;
    }
    if (!dir) return null;
    const parent = path.posix.dirname(dir);
    dir = parent === '.' ? '' : parent;
  }
}

export async function openWorkspace(
  req: WorkspaceOpenRequest,
  rootOverride?: string,
): Promise<{ workspaceId: string; files: number; workspaceSetHash: string }> {
  const root = path.resolve(req.root ?? rootOverride ?? process.cwd());
  const workspaceId = req.workspaceId ?? 'baseline';
  const workspaceFilesList = (req.files ?? []).map((f) => f.path.replace(/\\/g, '/'));
  const workspaceFiles = new Set(workspaceFilesList);
  const totalBytes = (req.files ?? []).reduce((sum, f) => sum + (f.sizeBytes ?? 0), 0);
  const tooLarge = workspaceFilesList.length > MAX_FILES || totalBytes > MAX_PROGRAM_BYTES;
  const cfg = tsconfigOptions(root, req.options?.tsconfigPath);
  const rootNames =
    workspaceFilesList.length > 0
      ? workspaceFilesList.map((p) => path.resolve(root, p)).filter((p) => SOURCE_EXT.has(path.extname(p).toLowerCase()))
      : (cfg?.files ?? []);
  const prior = workspaceState && workspaceState.root === root ? workspaceState : null;
  const previous =
    prior &&
    !req.reset &&
    prior.workspaceId === workspaceId &&
    prior.workspaceSetHash === req.workspaceSetHash &&
    prior.programBuiltForSemantic
      ? prior
      : null;
  const declarationRoots = rootNames.filter((p) => p.toLowerCase().endsWith('.d.ts')).map((p) => path.resolve(p));
  const priorHasFullProgram = prior?.scopedRoots === null && prior.programBuiltForSemantic === true;
  const scopedRoots = req.reset
    ? null
    : previous
      ? previous.scopedRoots
      : priorHasFullProgram
        ? null
        : prior?.scopedRoots != null
          ? [...prior.scopedRoots]
          : [...declarationRoots];
  const hashesByAbs = new Map<string, string>();
  for (const file of req.files ?? []) {
    hashesByAbs.set(file.path.replace(/\\/g, '/').replace(/^\.\//, ''), file.contentHash ?? '');
  }
  const sourceCache =
    prior
      ? prior.sourceCache
      : new Map<string, { hash: string; sourceFile: ts.SourceFile }>();
  workspaceState = {
    root,
    workspaceId,
    workspaceSetHash: req.workspaceSetHash,
    workspaceFiles,
    workspaceFilesList,
    tooLarge,
    options: cfg?.options ?? normalizedOptions({}),
    configFiles: new Set(workspaceFilesList.filter((f) => /(^|\/)tsconfig(?:\.[^/]+)?\.json$/.test(f))),
    configOptions: new Map(),
    rootNames,
    scopedRoots,
    includeDiagnostics: Boolean(req.options?.includeDiagnostics),
    program: previous?.program ?? null,
    oldProgram: req.reset ? null : previous ? null : (prior?.program ?? null),
    checker: previous?.checker ?? null,
    targetCache: previous?.targetCache ?? new WeakMap(),
    programBuiltForSemantic: Boolean(previous),
    hashesByAbs,
    sourceCache,
  };
  return { workspaceId, files: workspaceFilesList.length, workspaceSetHash: req.workspaceSetHash };
}

function ensureProgram(state: WorkspaceState, mode: 'syntax' | 'semantic', requestedRoots: string[]): ts.Program | null {
  if (mode !== 'semantic' || state.tooLarge) return state.program;
  if (state.scopedRoots !== null) {
    for (const abs of requestedRoots) {
      if (!state.scopedRoots.includes(abs)) state.scopedRoots.push(abs);
    }
  }
  if (state.programBuiltForSemantic && state.program) {
    if (state.scopedRoots === null) return state.program;
    const missing = requestedRoots.some((abs) => !state.program!.getSourceFile(abs));
    if (!missing) return state.program;
    state.oldProgram = state.program;
    state.program = null;
    state.checker = null;
    state.targetCache = new WeakMap();
    state.programBuiltForSemantic = false;
  }
  const host = ts.createCompilerHost(state.options, true);
  const originalRead = host.readFile.bind(host);
  const originalGetSourceFile = host.getSourceFile.bind(host);
  const tsLibDir = path.dirname(ts.sys.getExecutingFilePath());
  host.readFile = (fileName: string): string | undefined => {
    const resolved = path.resolve(fileName);
    if (isInside(state.root, resolved) || resolved.startsWith(tsLibDir)) return originalRead(fileName);
    return undefined;
  };
  host.getSourceFile = (fileName, languageVersion, onError, shouldCreateNew) => {
    const resolved = path.resolve(fileName);
    const inRoot = isInside(state.root, resolved);
    if (inRoot || resolved.startsWith(tsLibDir)) {
      const hash = inRoot ? state.hashesByAbs.get(relPosix(state.root, resolved)) : `lib:${resolved}`;
      if (hash !== undefined) {
        const cached = state.sourceCache.get(resolved);
        if (cached && cached.hash === hash) return cached.sourceFile;
        const text = originalRead(fileName);
        if (text === undefined) return undefined;
        const sourceFile = ts.createSourceFile(fileName, text, languageVersion, true);
        state.sourceCache.set(resolved, { hash, sourceFile });
        return sourceFile;
      }
    }
    return originalGetSourceFile(fileName, languageVersion, onError, shouldCreateNew);
  };
  const resolutionCache = new Map<string, ts.ResolvedModuleFull | undefined>();
  host.resolveModuleNames = (moduleNames, containingFile) => {
    const absContaining = path.resolve(containingFile);
    const inRoot = isInside(state.root, absContaining);
    const fromRel = inRoot ? relPosix(state.root, absContaining) : '';
    const fileOptions = inRoot
      ? fileTsconfigOptions(state.root, fromRel, state.configFiles, state.configOptions) ?? state.options
      : state.options;
    return moduleNames.map((name) => {
      const key = `${containingFile}\0${name}`;
      if (resolutionCache.has(key)) return resolutionCache.get(key);
      const resolved = inRoot
        ? resolveSpecifier(state.root, fromRel, name, fileOptions, state.workspaceFiles).resolvedModule
        : ts.resolveModuleName(name, containingFile, state.options, ts.sys).resolvedModule;
      resolutionCache.set(key, resolved);
      return resolved;
    });
  };
  let program: ts.Program | null = null;
  try {
    const oldProgram = state.oldProgram && !state.tooLarge ? state.oldProgram : undefined;
    program = ts.createProgram({
      rootNames: state.scopedRoots === null ? state.rootNames : state.scopedRoots,
      options: state.options,
      host,
      ...(oldProgram ? { oldProgram } : {}),
    });
  } catch {
    program = null;
  }
  state.program = program;
  state.oldProgram = null;
  state.checker = program?.getTypeChecker() ?? null;
  state.targetCache = new WeakMap();
  state.programBuiltForSemantic = true;
  return program;
}

function workspaceSourceForDeclaration(
  root: string,
  resolvedFileName: string,
  workspaceFiles: Set<string>,
): string | null {
  const real = ts.sys.realpath ? ts.sys.realpath(resolvedFileName) : resolvedFileName;
  const rel = relPosix(root, path.resolve(real));
  if (workspaceFiles.has(rel)) return rel;
  if (!resolvedFileName.endsWith('.d.ts') && !resolvedFileName.endsWith('.d.mts') && !resolvedFileName.endsWith('.d.cts')) {
    return null;
  }
  const stem = rel
    .replace(/\.d\.(?:m|c)?ts$/i, '')
    .replace(/(^|\/)dist\//, '$1src/');
  if (stem === rel) return null;
  for (const ext of ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs']) {
    if (workspaceFiles.has(`${stem}${ext}`)) return `${stem}${ext}`;
  }
  for (const suffix of ['/index.ts', '/index.tsx', '/index.js']) {
    if (workspaceFiles.has(`${stem}${suffix}`)) return `${stem}${suffix}`;
  }
  return null;
}

function extensionOfPath(file: string): ts.Extension {
  const lower = file.toLowerCase();
  if (lower.endsWith('.tsx')) return ts.Extension.Tsx;
  if (lower.endsWith('.mts')) return ts.Extension.Mts;
  if (lower.endsWith('.cts')) return ts.Extension.Cts;
  if (lower.endsWith('.jsx')) return ts.Extension.Jsx;
  if (lower.endsWith('.mjs')) return ts.Extension.Mjs;
  if (lower.endsWith('.cjs')) return ts.Extension.Cjs;
  if (lower.endsWith('.ts')) return ts.Extension.Ts;
  return ts.Extension.Js;
}

function resolveSpecifier(
  root: string,
  fromFile: string,
  specifier: string,
  options: ts.CompilerOptions,
  workspaceFiles: Set<string>,
): {
  resolution: 'resolved' | 'external' | 'unresolved';
  to?: string;
  resolvedModule?: ts.ResolvedModuleFull;
} {
  const fromAbs = path.resolve(root, fromFile);
  if (!specifier.startsWith('.') && !specifier.startsWith('/')) {
    const resolved = ts.resolveModuleName(specifier, fromAbs, options, ts.sys).resolvedModule;
    if (!resolved) return { resolution: 'external' };
    const real = ts.sys.realpath ? ts.sys.realpath(resolved.resolvedFileName) : resolved.resolvedFileName;
    const rel = relPosix(root, path.resolve(real));
    if (workspaceFiles.has(rel)) {
      return { resolution: 'resolved', to: rel, resolvedModule: { ...resolved, resolvedFileName: path.resolve(root, rel) } };
    }
    if (resolved.isExternalLibraryImport) {
      const mapped = workspaceSourceForDeclaration(root, resolved.resolvedFileName, workspaceFiles);
      if (mapped) {
        const abs = path.resolve(root, mapped);
        return {
          resolution: 'resolved',
          to: mapped,
          resolvedModule: {
            resolvedFileName: abs,
            extension: extensionOfPath(mapped),
            isExternalLibraryImport: false,
            ...(resolved.packageId ? { packageId: resolved.packageId } : {}),
          },
        };
      }
    }
    if (resolved.isExternalLibraryImport || rel.includes('node_modules/') || !rel.startsWith('..')) {
      return { resolution: 'external', resolvedModule: resolved };
    }
    if (rel.startsWith('..')) return { resolution: 'external', resolvedModule: resolved };
    return { resolution: 'unresolved', resolvedModule: resolved };
  }
  const candidate = path.resolve(path.dirname(fromAbs), specifier);
  const candidates = [candidate, candidate.replace(/\.(?:mjs|cjs|js)$/, '.ts'), candidate.replace(/\.(?:mjs|cjs|js)$/, '.tsx')];
  for (const ext of ['', '.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs', '/index.ts', '/index.js']) {
    for (const base of candidates) {
      const abs = base + ext;
      const rel = relPosix(root, abs);
      if (workspaceFiles.has(rel)) {
        return {
          resolution: 'resolved',
          to: rel,
          resolvedModule: { resolvedFileName: abs, extension: extensionOfPath(rel) },
        };
      }
    }
  }
  return { resolution: 'unresolved' };
}

function resolveModule(
  root: string,
  fromFile: string,
  specifier: string,
  program: ts.Program | null,
  options: ts.CompilerOptions,
  workspaceFiles: Set<string>,
): { resolution: 'resolved' | 'external' | 'unresolved'; to?: string } {
  if (!program && !specifier.startsWith('.') && !specifier.startsWith('/')) {
    return { resolution: 'external' };
  }
  const resolved = resolveSpecifier(root, fromFile, specifier, options, workspaceFiles);
  return { resolution: resolved.resolution, ...(resolved.to ? { to: resolved.to } : {}) };
}

function typeOnlyImport(node: ts.ImportDeclaration): boolean {
  const clause = node.importClause;
  if (!clause) return false;
  if (clause.isTypeOnly) return true;
  const bindings = clause.namedBindings;
  if (bindings && ts.isNamedImports(bindings) && bindings.elements.length > 0) {
    return bindings.elements.every((el) => el.isTypeOnly);
  }
  return false;
}

function symbolForDeclaration(
  root: string,
  decl: ts.Declaration,
  checker?: ts.TypeChecker | null,
): { file: string; symbol: ProviderSymbol } | null {
  if (!isSymbolNode(decl, checker)) return null;
  const declSource = decl.getSourceFile();
  const rel = relPosix(root, path.resolve(declSource.fileName));
  const container = containerPathOf(decl, checker);
  const symbol = makeSymbol(rel, decl, declSource, container ?? undefined);
  return symbol ? { file: rel, symbol } : null;
}

function resolvedTargetAt(
  root: string,
  expr: ts.Node,
  checker: ts.TypeChecker,
  workspaceFiles: Set<string>,
  targetCache: WeakMap<ts.Symbol, { file: string; key: string } | null>,
): { file: string; key: string } | null {
  let located = checker.getSymbolAtLocation(expr);
  if (expr.parent && ts.isShorthandPropertyAssignment(expr.parent) && expr.parent.name === expr) {
    located = checker.getShorthandAssignmentValueSymbol(expr.parent) ?? located;
  }
  if (!located) return null;
  if (targetCache.has(located)) return targetCache.get(located) ?? null;
  let sym = located;
  if (sym.flags & ts.SymbolFlags.Alias) sym = checker.getAliasedSymbol(sym);
  const decl = sym.declarations?.find((d) => d.getSourceFile());
  let resolved: { file: string; key: string } | null = null;
  if (decl) {
    const declSource = decl.getSourceFile();
    const rel = relPosix(root, path.resolve(declSource.fileName));
    if (workspaceFiles.has(rel)) {
      const target = symbolForDeclaration(root, decl, checker);
      if (target) resolved = { file: rel, key: target.symbol.key };
    }
  }
  targetCache.set(located, resolved);
  return resolved;
}

function isDeclarationNameNode(node: ts.Identifier): boolean {
  const parent = node.parent;
  if (!parent) return false;
  if (ts.isShorthandPropertyAssignment(parent)) return false;
  if ('name' in parent && (parent as { name?: ts.Node }).name === node) return true;
  return (
    ts.isImportSpecifier(parent) ||
    ts.isExportSpecifier(parent) ||
    ts.isImportClause(parent) ||
    ts.isNamespaceImport(parent) ||
    ts.isNamespaceExport(parent)
  );
}

function enclosingOwnerKey(
  file: string,
  sourceFile: ts.SourceFile,
  node: ts.Node,
  cache: Map<string, string>,
  checker?: ts.TypeChecker | null,
): string {
  let current = node.parent;
  while (current) {
    const pos = current.getStart(sourceFile);
    const cached = cache.get(`${pos}`);
    if (cached) return cached;
    if (isSymbolNode(current, checker)) {
      const owner = makeSymbol(file, current, sourceFile, containerPathOf(current, checker) ?? undefined);
      if (owner) {
        cache.set(`${pos}`, owner.key);
        return owner.key;
      }
    }
    current = current.parent;
  }
  return moduleSymbolKey(file);
}

function collectEdges(
  root: string,
  file: string,
  sourceFile: ts.SourceFile,
  program: ts.Program | null,
  checker: ts.TypeChecker | null,
  options: ts.CompilerOptions,
  workspaceFiles: Set<string>,
  targetCache: WeakMap<ts.Symbol, { file: string; key: string } | null>,
): ProviderEdge[] {
  const edges: ProviderEdge[] = [];
  const moduleKey = moduleSymbolKey(file);
  const ownerKeyCache = new Map<string, string>();
  const push = (edge: ProviderEdge): void => {
    if (edges.length < MAX_EDGES) edges.push(edge);
  };
  const visit = (node: ts.Node): void => {
    if (edges.length >= MAX_EDGES) return;
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      const spec = node.moduleSpecifier.text;
      const res = resolveModule(root, file, spec, program, options, workspaceFiles);
      const pos = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile));
      push({
        relation: 'imports',
        from: { file, symbolKey: moduleKey },
        to: res.to ? { file: res.to, symbolKey: moduleSymbolKey(res.to) } : { ref: spec },
        resolution: res.resolution,
        typeOnly: typeOnlyImport(node),
        evidence: { file, line: pos.line + 1, column: pos.character },
      });
    } else if (ts.isExportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
      const spec = node.moduleSpecifier.text;
      const res = resolveModule(root, file, spec, program, options, workspaceFiles);
      const pos = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile));
      push({
        relation: 'exports',
        from: { file, symbolKey: moduleKey },
        to: res.to ? { file: res.to, symbolKey: moduleSymbolKey(res.to) } : { ref: spec },
        resolution: res.resolution,
        typeOnly: node.isTypeOnly,
        reExport: true,
        evidence: { file, line: pos.line + 1, column: pos.character },
      });
    } else if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
      const arg = node.arguments[0];
      if (arg && ts.isStringLiteral(arg)) {
        const res = resolveModule(root, file, arg.text, program, options, workspaceFiles);
        const pos = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile));
        push({
          relation: 'loads-dynamically',
          from: { file, symbolKey: moduleKey },
          to: res.to ? { file: res.to, symbolKey: moduleSymbolKey(res.to) } : { ref: arg.text },
          resolution: res.resolution,
          evidence: { file, line: pos.line + 1, column: pos.character },
        });
      }
    } else if (
      checker &&
      (ts.isCallExpression(node) || ts.isNewExpression(node)) &&
      !(ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword)
    ) {
      const target = resolvedTargetAt(root, node.expression, checker, workspaceFiles, targetCache);
      if (target) {
        const pos = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile));
        const ownerKey = enclosingOwnerKey(file, sourceFile, node, ownerKeyCache, checker);
        push({
          relation: ts.isNewExpression(node) ? 'instantiates' : 'calls',
          from: { file, symbolKey: ownerKey },
          to: { file: target.file, symbolKey: target.key },
          resolution: 'resolved',
          evidence: { file, line: pos.line + 1, column: pos.character },
        });
      }
    } else if (checker && ts.isIdentifier(node) && !isDeclarationNameNode(node)) {
      const parent = node.parent;
      const isCallee =
        parent &&
        ((ts.isCallExpression(parent) || ts.isNewExpression(parent)) &&
          parent.expression === node);
      if (!isCallee) {
        const target = resolvedTargetAt(root, node, checker, workspaceFiles, targetCache);
        const ownerKey = enclosingOwnerKey(file, sourceFile, node, ownerKeyCache, checker);
        if (target && target.key !== ownerKey && target.key !== moduleKey) {
          const pos = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile));
          push({
            relation: 'references',
            from: { file, symbolKey: ownerKey },
            to: { file: target.file, symbolKey: target.key },
            resolution: 'resolved',
            evidence: { file, line: pos.line + 1, column: pos.character },
          });
        }
      }
    } else if (
      (ts.isClassDeclaration(node) || ts.isInterfaceDeclaration(node)) &&
      node.heritageClauses
    ) {
      for (const clause of node.heritageClauses) {
        const relation = clause.token === ts.SyntaxKind.ExtendsKeyword ? 'extends' : 'implements';
        for (const type of clause.types) {
          const pos = sourceFile.getLineAndCharacterOfPosition(type.getStart(sourceFile));
          const exprText = type.expression.getText(sourceFile);
          let targetFile: string | null = null;
          let targetKey: string | undefined;
          let external = false;
          if (checker) {
            let sym = checker.getSymbolAtLocation(type.expression);
            if (sym && sym.flags & ts.SymbolFlags.Alias) sym = checker.getAliasedSymbol(sym);
            const decl = sym?.declarations?.[0];
            if (decl && decl.getSourceFile()) {
              const rel = relPosix(root, path.resolve(decl.getSourceFile().fileName));
              if (workspaceFiles.has(rel)) {
                const target = symbolForDeclaration(root, decl, checker);
                if (target) {
                  targetFile = rel;
                  targetKey = target.symbol.key;
                }
              } else if (rel.includes('node_modules/') || rel.startsWith('..') || decl.getSourceFile().fileName.includes('typescript/lib/')) {
                external = true;
              }
            }
          }
          push({
            relation,
            from: { file, symbolKey: moduleKey },
            to: targetFile ? { file: targetFile, symbolKey: targetKey } : { ref: exprText.slice(0, 512) },
            resolution: targetFile ? 'resolved' : checker ? (external ? 'external' : 'unresolved') : 'inferred',
            evidence: { file, line: pos.line + 1, column: pos.character },
          });
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return edges;
}

export async function analyzeWorkspace(req: AnalyzeRequest, rootOverride?: string): Promise<AnalyzeResponse> {
  const started = Date.now();
  if (!workspaceState) {
    await openWorkspace({ workspaceId: req.workspaceId ?? 'baseline', root: rootOverride, files: [], workspaceSetHash: '' });
  }
  const state = workspaceState!;
  const root = state.root;
  const mode = req.mode ?? 'semantic';
  const requestedRoots = req.files
    .map((file) => path.resolve(root, file.path.replace(/\\/g, '/')))
    .filter((abs) => SOURCE_EXT.has(path.extname(abs).toLowerCase()));
  const program = ensureProgram(state, mode, requestedRoots);
  const semantic = mode === 'semantic' && !state.tooLarge && program !== null;
  const checker = semantic ? (state.checker ?? program.getTypeChecker()) : null;
  const degraded: string[] = [];
  if (mode === 'semantic' && state.tooLarge) degraded.push('workspace-too-large-for-program');
  if (mode === 'semantic' && !state.tooLarge && program === null) degraded.push('semantic-program-failed');

  const loaded = await Promise.all(
    req.files.map(async (file) => {
      const rel = file.path.replace(/\\/g, '/');
      const abs = path.resolve(root, rel);
      if (!isInside(root, abs)) return { file, rel, abs, content: null as string | null, error: 'workspace-escaped' as const };
      try {
        return { file, rel, abs, content: await readFile(abs, 'utf-8'), error: null };
      } catch {
        return { file, rel, abs, content: null, error: 'file-missing' as const };
      }
    }),
  );

  const results: ProviderFileResult[] = [];
  let totalSymbols = 0;
  let totalEdges = 0;
  let truncated = false;
  for (const item of loaded) {
    const { file, rel, abs, content, error } = item;
    if (error !== null || content === null) {
      results.push({ file: rel, contentHash: file.contentHash, status: 'error', reason: error ?? 'file-missing', symbols: [], edges: [] });
      continue;
    }
    const actualHash = sha256(content);
    const fileSemantic = semantic && file.mode !== 'syntax' && program !== null;
    const sourceFile = fileSemantic
      ? program.getSourceFile(abs) ?? ts.createSourceFile(abs, content, ts.ScriptTarget.ES2022, true)
      : ts.createSourceFile(abs, content, ts.ScriptTarget.ES2022, true);
    const symbols = collectSymbols(rel, sourceFile, fileSemantic ? checker : null);
    const fileOptions =
      fileTsconfigOptions(root, rel, state.configFiles, state.configOptions) ?? state.options;
    const edges = collectEdges(
      root,
      rel,
      sourceFile,
      fileSemantic ? program : null,
      fileSemantic ? checker : null,
      fileOptions,
      state.workspaceFiles,
      state.targetCache,
    );
    edges.push(...extractTypeScriptRouteEdges(rel, content, symbols, moduleSymbolKey(rel)));
    let diagnostics: ProviderFileResult['diagnostics'];
    let status: ProviderFileResult['status'] = 'ok';
    if (fileSemantic && program) {
      const parseDiagnostics = (sourceFile as ts.SourceFile & { parseDiagnostics?: readonly ts.Diagnostic[] }).parseDiagnostics;
      const syntactic =
        state.includeDiagnostics || (parseDiagnostics?.length ?? 0) > 0
          ? program.getSyntacticDiagnostics(sourceFile)
          : [];
      const semanticDiags = state.includeDiagnostics ? program.getSemanticDiagnostics(sourceFile) : [];
      diagnostics = [...syntactic, ...semanticDiags].slice(0, 50).map((d) => ({
        severity: 'error' as const,
        message: ts.flattenDiagnosticMessageText(d.messageText, ' ').slice(0, 512),
        line: d.file && d.start !== undefined ? d.file.getLineAndCharacterOfPosition(d.start).line + 1 : undefined,
        column: d.file && d.start !== undefined ? d.file.getLineAndCharacterOfPosition(d.start).character : undefined,
      }));
      if (syntactic.length > 0) status = 'partial';
    }
    totalSymbols += symbols.length;
    totalEdges += edges.length;
    if (symbols.length >= MAX_SYMBOLS || edges.length >= MAX_EDGES) truncated = true;
    results.push({
      file: rel,
      contentHash: actualHash || file.contentHash,
      language: file.language,
      status,
      symbols,
      edges,
      diagnostics,
    });
  }
  return {
    workspaceId: req.workspaceId ?? state.workspaceId,
    files: results,
    deleted: req.deleted,
    stats: { files: results.length, symbols: totalSymbols, edges: totalEdges, elapsedMs: Date.now() - started },
    truncated,
    ...(degraded.length > 0 ? { degradedReasons: degraded } : {}),
  };
}

export function clearProgramCache(): void {
  workspaceState = null;
}
