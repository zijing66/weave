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
} from '@weavecode/weave-provider-sdk';

export type {
  AnalyzeRequest,
  AnalyzeResponse,
  ProviderEdge,
  ProviderFileResult,
  ProviderSymbol,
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

function collectSymbols(file: string, sourceFile: ts.SourceFile): ProviderSymbol[] {
  const symbols: ProviderSymbol[] = [];
  const add = (node: ts.Node, container?: string): void => {
    if (symbols.length >= MAX_SYMBOLS) return;
    const sym = makeSymbol(file, node, sourceFile, container);
    if (sym) symbols.push(sym);
  };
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
  for (const stmt of sourceFile.statements) {
    if (ts.isVariableStatement(stmt)) {
      for (const decl of stmt.declarationList.declarations) add(decl);
      continue;
    }
    if (ts.isClassDeclaration(stmt) || ts.isInterfaceDeclaration(stmt)) {
      const className = stmt.name?.text;
      add(stmt);
      for (const member of stmt.members) {
        if (ts.isMethodDeclaration(member) || ts.isPropertyDeclaration(member)) add(member, className);
      }
      continue;
    }
    add(stmt);
  }
  return symbols.slice(0, MAX_SYMBOLS);
}

interface ProgramCache {
  root: string;
  workspaceSetHash: string;
  program: ts.Program | null;
  options: ts.CompilerOptions;
  files: Set<string>;
}

let programCache: ProgramCache | null = null;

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

function buildProgram(
  root: string,
  workspaceFiles: string[],
  workspaceSetHash: string,
  req: AnalyzeRequest,
  semantic: boolean,
  reset: boolean,
): ProgramCache {
  if (!reset && programCache && programCache.root === root && programCache.workspaceSetHash === workspaceSetHash) {
    return programCache;
  }
  if (!semantic) {
    programCache = { root, workspaceSetHash, program: null, options: {}, files: new Set() };
    return programCache;
  }
  const cfg = tsconfigOptions(root, req.options?.tsconfigPath);
  const rootNames =
    workspaceFiles.length > 0
      ? workspaceFiles.map((p) => path.resolve(root, p)).filter((p) => SOURCE_EXT.has(path.extname(p).toLowerCase()))
      : (cfg?.files ?? []);
  const options: ts.CompilerOptions = cfg?.options ?? normalizedOptions({});
  const host = ts.createCompilerHost(options, true);
  const originalRead = host.readFile.bind(host);
  const tsLibDir = path.dirname(ts.sys.getExecutingFilePath());
  host.readFile = (fileName: string): string | undefined => {
    const resolved = path.resolve(fileName);
    if (isInside(root, resolved) || resolved.startsWith(tsLibDir)) return originalRead(fileName);
    return undefined;
  };
  let program: ts.Program | null = null;
  try {
    program = ts.createProgram({ rootNames, options, host });
  } catch {
    program = null;
  }
  programCache = {
    root,
    workspaceSetHash,
    program,
    options,
    files: new Set(rootNames.map((p) => relPosix(root, p))),
  };
  return programCache;
}

function resolveModule(
  root: string,
  fromFile: string,
  specifier: string,
  program: ts.Program | null,
  options: ts.CompilerOptions,
  workspaceFiles: Set<string>,
): { resolution: 'resolved' | 'external' | 'unresolved'; to?: string } {
  const fromAbs = path.resolve(root, fromFile);
  if (!specifier.startsWith('.') && !specifier.startsWith('/')) {
    if (program) {
      const resolved = ts.resolveModuleName(specifier, fromAbs, options, ts.sys).resolvedModule;
      if (resolved) {
        const rel = relPosix(root, path.resolve(resolved.resolvedFileName));
        if (workspaceFiles.has(rel)) return { resolution: 'resolved', to: rel };
        if (resolved.isExternalLibraryImport || rel.includes('node_modules/') || !rel.startsWith('..')) {
          return { resolution: 'external' };
        }
        if (rel.startsWith('..')) return { resolution: 'external' };
        return { resolution: 'unresolved' };
      }
    }
    return { resolution: 'external' };
  }
  const candidate = path.resolve(path.dirname(fromAbs), specifier);
  const candidates = [candidate, candidate.replace(/\.(?:mjs|cjs|js)$/, '.ts'), candidate.replace(/\.(?:mjs|cjs|js)$/, '.tsx')];
  for (const ext of ['', '.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs', '/index.ts', '/index.js']) {
    for (const base of candidates) {
      const abs = base + ext;
      const rel = relPosix(root, abs);
      if (workspaceFiles.has(rel)) return { resolution: 'resolved', to: rel };
    }
  }
  return { resolution: 'unresolved' };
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

function resolvedTargetAt(
  root: string,
  expr: ts.Node,
  checker: ts.TypeChecker,
  workspaceFiles: Set<string>,
): { file: string; key: string } | null {
  let sym = checker.getSymbolAtLocation(expr);
  if (sym && sym.flags & ts.SymbolFlags.Alias) sym = checker.getAliasedSymbol(sym);
  if (!sym) return null;
  const decl = sym.declarations?.find((d) => d.getSourceFile());
  if (!decl) return null;
  const declSource = decl.getSourceFile();
  const rel = relPosix(root, path.resolve(declSource.fileName));
  if (!workspaceFiles.has(rel)) return null;
  const target = makeSymbol(rel, decl, declSource);
  if (!target) return null;
  return { file: rel, key: target.key };
}

function isDeclarationNameNode(node: ts.Identifier): boolean {
  const parent = node.parent;
  if (!parent) return false;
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
): string {
  let current = node.parent;
  while (current) {
    const pos = current.getStart(sourceFile);
    const cached = cache.get(`${pos}`);
    if (cached) return cached;
    let owner: ProviderSymbol | null = null;
    if (ts.isMethodDeclaration(current) || ts.isPropertyDeclaration(current)) {
      let parent: ts.Node | undefined = current.parent;
      while (parent && !ts.isClassDeclaration(parent) && !ts.isInterfaceDeclaration(parent)) parent = parent.parent;
      const container =
        parent && (ts.isClassDeclaration(parent) || ts.isInterfaceDeclaration(parent))
          ? parent.name?.text
          : undefined;
      owner = makeSymbol(file, current, sourceFile, container);
    } else if (
      ts.isFunctionDeclaration(current) ||
      ts.isClassDeclaration(current) ||
      ts.isInterfaceDeclaration(current) ||
      ts.isVariableDeclaration(current)
    ) {
      owner = makeSymbol(file, current, sourceFile);
    }
    if (owner) {
      cache.set(`${pos}`, owner.key);
      return owner.key;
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
  options: ts.CompilerOptions,
  workspaceFiles: Set<string>,
): ProviderEdge[] {
  const edges: ProviderEdge[] = [];
  const moduleKey = moduleSymbolKey(file);
  const ownerKeyCache = new Map<string, string>();
  const checker = program?.getTypeChecker() ?? null;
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
      const target = resolvedTargetAt(root, node.expression, checker, workspaceFiles);
      if (target) {
        const pos = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile));
        const ownerKey = enclosingOwnerKey(file, sourceFile, node, ownerKeyCache);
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
        const target = resolvedTargetAt(root, node, checker, workspaceFiles);
        const ownerKey = enclosingOwnerKey(file, sourceFile, node, ownerKeyCache);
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
                targetFile = rel;
                targetKey = makeSymbol(rel, decl, decl.getSourceFile())?.key ?? moduleSymbolKey(rel);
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
  const root = path.resolve(req.root ?? rootOverride ?? process.cwd());
  const workspaceFilesList = (req.workspaceFiles ?? []).map((f) => f.path.replace(/\\/g, '/'));
  const workspaceFiles = new Set(workspaceFilesList);
  const workspaceSetHash = req.workspaceSetHash ?? '';
  const totalBytes = (req.workspaceFiles ?? []).reduce((sum, f) => sum + (f.sizeBytes ?? 0), 0);
  const tooLarge = workspaceFilesList.length > MAX_FILES || totalBytes > MAX_PROGRAM_BYTES;
  const wantsSemantic = req.mode === 'semantic' && !tooLarge;
  let cache = buildProgram(root, workspaceFilesList, workspaceSetHash, req, wantsSemantic, Boolean(req.reset));
  const semantic = wantsSemantic && cache.program !== null;
  const degraded: string[] = [];
  if (req.mode === 'semantic' && tooLarge) degraded.push('workspace-too-large-for-program');
  if (req.mode === 'semantic' && !tooLarge && cache.program === null) degraded.push('semantic-program-failed');

  const results: ProviderFileResult[] = [];
  let totalSymbols = 0;
  let totalEdges = 0;
  let truncated = false;
  for (const file of req.files) {
    const rel = file.path.replace(/\\/g, '/');
    const abs = path.resolve(root, rel);
    if (!isInside(root, abs)) {
      results.push({ file: rel, contentHash: file.contentHash, status: 'error', reason: 'workspace-escaped', symbols: [], edges: [] });
      continue;
    }
    let content: string;
    try {
      content = await readFile(abs, 'utf-8');
    } catch {
      results.push({ file: rel, contentHash: file.contentHash, status: 'error', reason: 'file-missing', symbols: [], edges: [] });
      continue;
    }
    const actualHash = sha256(content);
    const fileSemantic = semantic && file.mode !== 'syntax' && cache.program !== null;
    const sourceFile = fileSemantic
      ? cache.program!.getSourceFile(abs) ?? ts.createSourceFile(abs, content, ts.ScriptTarget.ES2022, true)
      : ts.createSourceFile(abs, content, ts.ScriptTarget.ES2022, true);
    const symbols = collectSymbols(rel, sourceFile);
    const edges = collectEdges(root, rel, sourceFile, fileSemantic ? cache.program : null, cache.options, workspaceFiles);
    let diagnostics: ProviderFileResult['diagnostics'];
    let status: ProviderFileResult['status'] = 'ok';
    if (fileSemantic && cache.program) {
      const syntactic = cache.program.getSyntacticDiagnostics(sourceFile);
      const semanticDiags = req.options?.includeDiagnostics ? cache.program.getSemanticDiagnostics(sourceFile) : [];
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
    workspaceId: req.workspaceId ?? 'baseline',
    files: results,
    deleted: req.deleted,
    stats: { files: results.length, symbols: totalSymbols, edges: totalEdges, elapsedMs: Date.now() - started },
    truncated,
    ...(degraded.length > 0 ? { degradedReasons: degraded } : {}),
  };
}

export function clearProgramCache(): void {
  programCache = null;
}
