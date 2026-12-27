import path from 'node:path';
import { readFile } from 'node:fs/promises';
import { Parser, Language } from 'web-tree-sitter';
import {
  readWorkspaceFile,
  runProviderServer,
  stableSymbolKey,
  type AnalyzeRequest,
  type AnalyzeResponse,
  type ProviderCapabilities,
  type ProviderEdge,
  type ProviderFileResult,
  type ProviderSymbol,
  type ProviderSymbolKind,
} from '@weavecode/weave-provider-sdk';
import { analyzeWithNative } from './native.js';

export interface FrameworkRouteSpec {
  framework: string;
  method: string;
  path: string;
  handler: string;
  line: number;
  column?: number;
}

export interface RouteExtractionContext {
  file: string;
  source: string;
  symbols: ProviderSymbol[];
  moduleKey: string;
}

export interface TreeSitterImportBinding {
  local?: string;
  imported?: string;
  module?: string;
  kind?: 'named' | 'module' | 'namespace' | 'wildcard' | 'default';
  line?: number;
}

export interface TreeSitterImportSpec {
  specifier: string;
  bindings?: TreeSitterImportBinding[];
}

export interface TreeSitterLanguageSpec {
  id: string;
  extensions: string[];
  grammarPath: string;
  grammarPathByExtension?: Record<string, string>;
  grammarVersion?: string;
  preParseVersion?: string;
  preParse?: (source: string) => string;
  nodes: {
    function?: string[];
    method?: string[];
    class?: string[];
    interface?: string[];
    struct?: string[];
    enum?: string[];
    typeAlias?: string[];
    variable?: string[];
    field?: string[];
    property?: string[];
    namespace?: string[];
    import?: string[];
    call?: string[];
    instantiate?: string[];
  };
  fields?: {
    name?: string;
    body?: string;
    params?: string;
    returnType?: string;
    type?: string;
    value?: string;
    superclass?: string;
    interfaces?: string;
  };
  hooks?: {
    extractImport?: (nodeText: string, nodeType: string) => string[] | null;
    extractImportBindings?: (nodeText: string, nodeType: string) => TreeSitterImportSpec[] | null;
    extractImportBindingsFromSource?: (
      source: string,
      ctx: { file: string; workspaceRoot: string },
    ) => TreeSitterImportSpec[];
    moduleInfo?: (ctx: { file: string; source: string; workspaceRoot?: string }) => Record<string, unknown> | undefined;
    extractCallName?: (calleeText: string, nodeType: string) => string | null;
    isExported?: (nodeText: string) => boolean;
    resolveName?: (node: TreeSitterNodeLike) => string | null;
    isImport?: (nodeText: string, nodeType: string) => boolean;
    extractRoutes?: (ctx: RouteExtractionContext) => FrameworkRouteSpec[];
  };
  maxFileBytes?: number;
}

const MAX_EDGES_PER_FILE = 10_000;

function handlerSymbolFor(
  symbols: ProviderSymbol[],
  handler: string,
  line: number,
): ProviderSymbol | null {
  const candidates = symbols.filter(
    (symbol) =>
      symbol.kind !== 'module' &&
      symbol.kind !== 'namespace' &&
      (symbol.name === handler ||
        symbol.qualifiedName === handler ||
        symbol.qualifiedName.endsWith(`.${handler}`)),
  );
  if (candidates.length === 0) return null;
  return [...candidates].sort(
    (a, b) => Math.abs(a.span.startLine - line) - Math.abs(b.span.startLine - line),
  )[0]!;
}

export function routeEdgesFromSpecs(
  specs: readonly FrameworkRouteSpec[],
  file: string,
  symbols: ProviderSymbol[],
  moduleKey: string,
): ProviderEdge[] {
  const out: ProviderEdge[] = [];
  for (const spec of specs) {
    if (out.length >= MAX_EDGES_PER_FILE) break;
    const method = spec.method.trim().toUpperCase() || 'GET';
    const routePath = spec.path.trim().slice(0, 512) || '/';
    const handler = spec.handler.trim().slice(0, 512);
    if (!handler) continue;
    const target = handlerSymbolFor(symbols, handler, spec.line);
    out.push({
      relation: 'registers',
      from: { file, symbolKey: moduleKey },
      to: target ? { file, symbolKey: target.key } : { ref: handler },
      resolution: target ? 'resolved' : 'unresolved',
      origin: 'ast',
      analysisLevel: 'syntax',
      metadata: {
        route: {
          framework: spec.framework.slice(0, 64),
          method,
          path: routePath,
        },
      },
      evidence: {
        file,
        line: Math.max(1, Math.trunc(spec.line)),
        column: Math.max(0, Math.trunc(spec.column ?? 0)),
      },
    });
  }
  return out;
}

export interface TreeSitterProviderOptions {
  id: string;
  version: string;
  capabilities: ProviderCapabilities;
  spec: TreeSitterLanguageSpec;
}

let parserInit: Promise<void> | null = null;
const languageCache = new Map<string, Promise<Language>>();
const parserCache = new Map<string, Promise<Parser>>();

async function ensureParserInit(): Promise<void> {
  if (!parserInit) parserInit = Parser.init();
  await parserInit;
}

function loadLanguage(grammarPath: string): Promise<Language> {
  let cached = languageCache.get(grammarPath);
  if (!cached) {
    cached = (async () => {
      await ensureParserInit();
      const bytes = await readFile(grammarPath);
      return Language.load(new Uint8Array(bytes));
    })();
    cached = cached.catch((err) => {
      languageCache.delete(grammarPath);
      throw err;
    });
    languageCache.set(grammarPath, cached);
  }
  return cached;
}

async function parserFor(grammarPath: string): Promise<Parser> {
  let cached = parserCache.get(grammarPath);
  if (!cached) {
    cached = (async () => {
      const language = await loadLanguage(grammarPath);
      const parser = new Parser();
      parser.setLanguage(language);
      return parser;
    })();
    cached = cached.catch((err) => {
      parserCache.delete(grammarPath);
      throw err;
    });
    parserCache.set(grammarPath, cached);
  }
  return cached;
}

export function releaseTreeSitterParsers(): void {
  for (const pending of parserCache.values()) {
    void pending.then((parser) => parser.delete()).catch(() => undefined);
  }
  parserCache.clear();
}

export function applyPreParse(spec: TreeSitterLanguageSpec, source: string): { content: string; rejected: boolean } {
  if (!spec.preParse) return { content: source, rejected: false };
  const prepared = spec.preParse(source);
  if (prepared.length !== source.length) return { content: source, rejected: true };
  return { content: prepared, rejected: false };
}

export interface LineCol {
  line: number;
  column: number;
}

export function lineColAt(source: string, index: number): LineCol {
  const clamped = Math.max(0, Math.min(source.length, index));
  let line = 1;
  let lineStart = 0;
  for (let i = 0; i < clamped; i += 1) {
    if (source.charCodeAt(i) === 10) {
      line += 1;
      lineStart = i + 1;
    }
  }
  return { line, column: clamped - lineStart };
}

function nodeSpan(node: SyntaxNodeLike, source?: string) {
  if (source && typeof node.startIndex === 'number' && typeof node.endIndex === 'number') {
    const start = lineColAt(source, node.startIndex);
    const end = lineColAt(source, node.endIndex);
    return {
      startLine: start.line,
      startColumn: start.column,
      endLine: end.line,
      endColumn: end.column,
    };
  }
  return {
    startLine: node.startPosition.row + 1,
    startColumn: node.startPosition.column,
    endLine: node.endPosition.row + 1,
    endColumn: node.endPosition.column,
  };
}

function symbolKindFor(
  nodeType: string,
  spec: TreeSitterLanguageSpec,
  containerKind?: ProviderSymbolKind,
): ProviderSymbolKind | null {
  if (spec.nodes.method?.includes(nodeType)) return 'method';
  if (spec.nodes.function?.includes(nodeType)) return containerKind === 'class' || containerKind === 'interface' ? 'method' : 'function';
  if (spec.nodes.class?.includes(nodeType)) return 'class';
  if (spec.nodes.interface?.includes(nodeType)) return 'interface';
  if (spec.nodes.struct?.includes(nodeType)) return 'class';
  if (spec.nodes.enum?.includes(nodeType)) return 'enum';
  if (spec.nodes.typeAlias?.includes(nodeType)) return 'type';
  if (spec.nodes.namespace?.includes(nodeType)) return 'namespace';
  if (spec.nodes.field?.includes(nodeType)) return 'property';
  if (spec.nodes.property?.includes(nodeType)) return 'property';
  if (spec.nodes.variable?.includes(nodeType)) return 'variable';
  return null;
}

export interface TreeSitterNodeLike {
  type: string;
  text: string;
  startIndex?: number;
  endIndex?: number;
  startPosition: { row: number; column: number };
  endPosition: { row: number; column: number };
  namedChildren: TreeSitterNodeLike[];
  hasError?: boolean;
  isError?: boolean;
  isMissing?: boolean;
  childForFieldName(name: string): TreeSitterNodeLike | null;
}

type SyntaxNodeLike = TreeSitterNodeLike;

function extractImportSpecifiers(node: SyntaxNodeLike, hooks?: TreeSitterLanguageSpec['hooks']): string[] {
  const hooked = hooks?.extractImport?.(node.text, node.type);
  if (hooked) return hooked;
  const trimmed = node.text.trim();
  const includeMatch = trimmed.match(/^#\s*(?:include|import)\s*[<"]([^>"]+)[>"]/);
  if (includeMatch) return [includeMatch[1]!];
  const fromMatch = trimmed.match(/\bfrom\s+['"]([^'"]+)['"]/);
  if (fromMatch) return [fromMatch[1]!];
  const pyFrom = trimmed.match(/^from\s+([.\w]+)\s+import\b/);
  if (pyFrom) return [pyFrom[1]!];
  if (/^import\b/.test(trimmed)) {
    const quoted = [...trimmed.matchAll(/['"]([^'"]+)['"]/g)].map((m) => m[1]!).filter(Boolean);
    if (quoted.length > 0) return quoted;
    const rest = trimmed.replace(/^import\b/, '').replace(/;+\s*$/, '').trim();
    if (rest.includes(',')) {
      const names = rest
        .split(',')
        .map((part) => part.trim().split(/\s+as\s+/)[0]!.trim())
        .filter(Boolean);
      if (names.length > 0) return names;
    }
    const bare = rest.match(/^(?:static\s+)?([A-Za-z_][\w.:*]*)/);
    if (bare) return [bare[1]!];
    const names = rest
      .split(',')
      .map((part) => part.trim().split(/\s+as\s+/)[0]!.trim())
      .filter(Boolean);
    if (names.length > 0) return names;
  }
  if (/^using\b/.test(trimmed)) {
    const using = trimmed.match(/^using\s+(?:alias\s*=\s*)?[A-Za-z_][\w.]*\s*=\s*([A-Za-z_][\w.]*)/);
    if (using) return [using[1]!];
    const direct = trimmed.match(/^using\s+(?:static\s+)?([A-Za-z_][\w.]*)\s*;/);
    if (direct) return [direct[1]!];
  }
  if (/^use\b/.test(trimmed)) {
    const rustUse = trimmed.match(/^use\s+([^;]+);?/s);
    if (rustUse) {
      const cleaned = rustUse[1]!.replace(/\s+/g, '').replace(/^::/, '');
      if (cleaned) return [cleaned];
    }
  }
  const quoteMatch = trimmed.match(/['"]([^'"]+)['"]/);
  return quoteMatch ? [quoteMatch[1]!] : [];
}

function extractCallTarget(node: SyntaxNodeLike, hooks?: TreeSitterLanguageSpec['hooks']): { name: string; qualified: boolean } | null {
  const objectNode = node.childForFieldName('object');
  const nameNode = node.childForFieldName('name');
  const fn =
    node.childForFieldName('function') ??
    node.childForFieldName('callee') ??
    node.childForFieldName('name') ??
    node.childForFieldName('method') ??
    node.namedChildren[0] ??
    null;
  if (!fn) return null;
  const raw = objectNode && nameNode ? `${objectNode.text.trim()}.${nameNode.text.trim()}` : fn.text.trim();
  if (!raw) return null;
  const hooked = hooks?.extractCallName?.(raw, node.type);
  const text = hooked ?? raw;
  const qualified = /[.:]|->/.test(text);
  const last = text.split(/[.(:]+/).filter(Boolean).pop() ?? text;
  const cleaned = last.replace(/[^A-Za-z0-9_$\u0080-￿]/g, '').slice(0, 512);
  if (!cleaned) return null;
  const name = qualified ? text.trim().replace(/\s+/g, ' ').slice(0, 512) : cleaned;
  return { name, qualified };
}

export function extractTreeSitterFile(
  spec: TreeSitterLanguageSpec,
  file: string,
  contentHash: string,
  root: SyntaxNodeLike,
  source?: string,
): ProviderFileResult {
  const symbols: ProviderSymbol[] = [];
  const edges: ProviderEdge[] = [];
  const moduleKey = stableSymbolKey(spec.id, 'module', file);
  const maxSymbols = 5_000;
  const moduleInfo = spec.hooks?.moduleInfo?.({ file, source: source ?? '' });
  symbols.push({
    key: moduleKey,
    kind: 'module',
    name: path.posix.basename(file),
    qualifiedName: file,
    span: nodeSpan(root, source),
    identityQuality: 'syntax-location-v1',
    origin: 'ast',
    analysisLevel: 'syntax',
    ...(moduleInfo ? { metadata: moduleInfo } : {}),
  });
  const seenKeys = new Set<string>();
  const nameField = spec.fields?.name ?? 'name';
  let parseError = Boolean(root.hasError);

  const walk = (node: SyntaxNodeLike, container: ProviderSymbol | null): void => {
    if (node.isMissing || node.isError || node.type === 'ERROR') {
      parseError = true;
      return;
    }
    if (node.type === 'MISSING') {
      parseError = true;
      return;
    }
    const kind = symbolKindFor(node.type, spec, container?.kind);
    let nextContainer = container;
    if (kind && symbols.length < maxSymbols) {
      const nameNode = node.childForFieldName(nameField);
      const name = spec.hooks?.resolveName?.(node) ?? (nameNode?.text.trim() || null);
      if (name) {
        const qualifiedName = container ? `${container.qualifiedName}.${name}` : name;
        const span = nodeSpan(node, source);
        const key = stableSymbolKey(spec.id, file, kind, qualifiedName, span.startLine, span.startColumn);
        if (!seenKeys.has(key)) {
          seenKeys.add(key);
          const exported = spec.hooks?.isExported ? spec.hooks.isExported(node.text) : undefined;
          const symbol: ProviderSymbol = {
            key,
            kind,
            name: name.slice(0, 512),
            qualifiedName: qualifiedName.slice(0, 1024),
            ...(container ? { container: container.qualifiedName, parentSymbolKey: container.key } : {}),
            ...(exported !== undefined ? { exported } : {}),
            span,
            identityQuality: 'syntax-location-v1',
            origin: 'ast',
            analysisLevel: 'syntax',
          };
          symbols.push(symbol);
          nextContainer = symbol;
        }
      }
    }
    const isImportNode =
      spec.nodes.import?.includes(node.type) ||
      (spec.nodes.call?.includes(node.type) &&
        spec.hooks?.isImport?.(node.text, node.type) === true);
    if (isImportNode && edges.length < MAX_EDGES_PER_FILE) {
      const line = lineColAt(source ?? '', node.startIndex ?? 0).line;
      const evidenceLine = source && typeof node.startIndex === 'number' ? line : node.startPosition.row + 1;
      const evidenceColumn = source && typeof node.startIndex === 'number' ? lineColAt(source, node.startIndex).column : node.startPosition.column;
      const importSpecs: TreeSitterImportSpec[] = spec.hooks?.extractImportBindings?.(node.text, node.type) ?? [];
      const pendingImports: TreeSitterImportSpec[] = importSpecs.length > 0
        ? importSpecs
        : extractImportSpecifiers(node, spec.hooks).map((specifier) => ({ specifier }));
      for (const item of pendingImports) {
        if (!item.specifier || edges.length >= MAX_EDGES_PER_FILE) continue;
        edges.push({
          relation: 'imports',
          from: { file, symbolKey: moduleKey },
          to: { ref: item.specifier.slice(0, 512) },
          resolution: 'unresolved',
          origin: 'ast',
          analysisLevel: 'syntax',
          ...(item.bindings && item.bindings.length > 0 ? { metadata: { importBindings: item.bindings } } : {}),
          evidence: { file, line: evidenceLine, column: evidenceColumn },
        });
      }
    }
    if (spec.nodes.call?.includes(node.type) && !isImportNode && edges.length < MAX_EDGES_PER_FILE) {
      const target = extractCallTarget(node, spec.hooks);
      if (target) {
        const position =
          source && typeof node.startIndex === 'number'
            ? lineColAt(source, node.startIndex)
            : { line: node.startPosition.row + 1, column: node.startPosition.column };
        edges.push({
          relation: 'calls',
          from: { file, symbolKey: nextContainer?.key ?? moduleKey },
          to: { ref: target.name },
          resolution: 'unresolved',
          origin: 'ast',
          analysisLevel: 'syntax',
          ...(target.qualified ? { metadata: { qualifiedCallee: true } } : {}),
          evidence: { file, line: position.line, column: position.column },
        });
      }
    }
    if (spec.nodes.instantiate?.includes(node.type) && !isImportNode && edges.length < MAX_EDGES_PER_FILE) {
      const target = extractCallTarget(node);
      if (target) {
        const position =
          source && typeof node.startIndex === 'number'
            ? lineColAt(source, node.startIndex)
            : { line: node.startPosition.row + 1, column: node.startPosition.column };
        edges.push({
          relation: 'instantiates',
          from: { file, symbolKey: nextContainer?.key ?? moduleKey },
          to: { ref: target.name },
          resolution: 'unresolved',
          origin: 'ast',
          analysisLevel: 'syntax',
          ...(target.qualified ? { metadata: { qualifiedCallee: true } } : {}),
          evidence: { file, line: position.line, column: position.column },
        });
      }
    }
    for (const child of node.namedChildren) walk(child, nextContainer);
  };
  walk(root, null);
  if (spec.hooks?.extractRoutes) {
    const routeSpecs = spec.hooks.extractRoutes({ file, source: source ?? '', symbols, moduleKey });
    for (const edge of routeEdgesFromSpecs(routeSpecs, file, symbols, moduleKey)) {
      if (edges.length >= MAX_EDGES_PER_FILE) break;
      edges.push(edge);
    }
  }
  const truncated = symbols.length >= maxSymbols || edges.length >= MAX_EDGES_PER_FILE;
  return {
    file,
    contentHash,
    status: parseError ? 'partial' : 'ok',
    reason: parseError ? 'parse-errors' : undefined,
    analysisLevel: 'syntax',
    origin: 'ast',
    symbols: symbols.slice(0, maxSymbols),
    edges: edges.slice(0, MAX_EDGES_PER_FILE),
    diagnostics: parseError ? [{ severity: 'warning', message: 'parse produced ERROR/MISSING nodes' }] : undefined,
    ...(truncated ? { truncated: true } : {}),
    grammar: {
      id: spec.id,
      ...(spec.grammarVersion ? { version: spec.grammarVersion } : {}),
    },
  };
}

export interface GrammarHealthResult {
  ok: boolean;
  treeShapeHash?: string;
  error?: string;
  elapsedMs: number;
}

function grammarPathForFile(spec: TreeSitterLanguageSpec, file: string): string {
  if (spec.grammarPathByExtension) {
    const ext = path.posix.extname(file).toLowerCase();
    const mapped = spec.grammarPathByExtension[ext];
    if (mapped) return mapped;
  }
  return spec.grammarPath;
}

async function loadParser(spec: TreeSitterLanguageSpec, file?: string): Promise<Parser> {
  return parserFor(file ? grammarPathForFile(spec, file) : spec.grammarPath);
}

function treeShape(root: SyntaxNodeLike): string {
  const parts: string[] = [];
  const walk = (node: SyntaxNodeLike): void => {
    parts.push(node.type, String(node.isMissing ?? false));
    for (const child of node.namedChildren) walk(child);
  };
  walk(root);
  return parts.join('|');
}

export async function verifyTreeSitterGrammar(
  spec: TreeSitterLanguageSpec,
  opts: { sample: string; repeats?: number; largeBytes?: number; budgetMs?: number },
): Promise<GrammarHealthResult> {
  const started = Date.now();
  const budgetMs = opts.budgetMs ?? 10_000;
  try {
    const parser = await loadParser(spec);
    const prepared = applyPreParse(spec, opts.sample);
    if (prepared.rejected) return { ok: false, error: 'preparse-length-changed', elapsedMs: Date.now() - started };
    let expectedShape: string | null = null;
    for (let i = 0; i < (opts.repeats ?? 20); i += 1) {
      const tree = parser.parse(prepared.content);
      if (!tree) return { ok: false, error: 'parse-returned-null', elapsedMs: Date.now() - started };
      const root = tree.rootNode as unknown as SyntaxNodeLike;
      if (root.hasError) {
        tree.delete();
        return { ok: false, error: 'sample-has-parse-errors', elapsedMs: Date.now() - started };
      }
      const shape = treeShape(root);
      if (expectedShape === null) expectedShape = shape;
      else if (shape !== expectedShape) {
        tree.delete();
        return { ok: false, error: 'non-deterministic-tree', elapsedMs: Date.now() - started };
      }
      tree.delete();
    }
    const largeBytes = opts.largeBytes ?? 1_048_576;
    if (largeBytes >= 1_048_576) {
      const line = 'x = 1\n';
      const large = line.repeat(Math.ceil(largeBytes / line.length)).slice(0, largeBytes);
      const tree = parser.parse(applyPreParse(spec, large).content);
      if (!tree) return { ok: false, error: 'large-parse-failed', elapsedMs: Date.now() - started };
      tree.delete();
    }
    const elapsed = Date.now() - started;
    if (elapsed > budgetMs) return { ok: false, treeShapeHash: expectedShape ?? undefined, error: 'budget-exceeded', elapsedMs: elapsed };
    return { ok: true, treeShapeHash: expectedShape ?? undefined, elapsedMs: elapsed };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
      elapsedMs: Date.now() - started,
    };
  }
}

export async function parseWithSpec(
  spec: TreeSitterLanguageSpec,
  source: string,
): Promise<{ result: ProviderFileResult | null; rejectedPreParse: boolean }> {
  const prepared = applyPreParse(spec, source);
  if (prepared.rejected) return { result: null, rejectedPreParse: true };
  const parser = await loadParser(spec);
  const tree = parser.parse(prepared.content);
  if (!tree) return { result: null, rejectedPreParse: false };
  try {
    const root = tree.rootNode as unknown as SyntaxNodeLike;
    return {
      result: extractTreeSitterFile(spec, 'input', '', root, prepared.content),
      rejectedPreParse: false,
    };
  } finally {
    try {
      tree.delete();
    } catch {
      /* ignore */
    }
  }
}

async function analyzeFileWithWasm(
  spec: TreeSitterLanguageSpec,
  file: AnalyzeRequest['files'][number],
  workspaceRoot: string,
  maxFileBytes: number,
): Promise<ProviderFileResult> {
  const content = readWorkspaceFile(workspaceRoot, file.path, maxFileBytes);
  if (content === null) {
    return { file: file.path, contentHash: file.contentHash, status: 'skipped', reason: 'read-failed-or-too-large', symbols: [], edges: [] };
  }
  const prepared = applyPreParse(spec, content);
  if (prepared.rejected) {
    return {
      file: file.path,
      contentHash: file.contentHash,
      status: 'partial',
      reason: 'preparse-length-changed',
      analysisLevel: 'syntax',
      origin: 'ast',
      symbols: [],
      edges: [],
      degradedReasons: ['preparse-length-changed'],
    };
  }
  const parser = await loadParser(spec, file.path);
  const tree = parser.parse(prepared.content);
  if (!tree) {
    return { file: file.path, contentHash: file.contentHash, status: 'error', reason: 'parse-failed', symbols: [], edges: [] };
  }
  try {
    return extractTreeSitterFile(spec, file.path, file.contentHash, tree.rootNode as unknown as SyntaxNodeLike, prepared.content);
  } finally {
    try {
      tree.delete();
    } catch {
      /* ignore */
    }
  }
}

function applySourceProviderHooks(
  spec: TreeSitterLanguageSpec,
  result: ProviderFileResult,
  source: string,
  workspaceRoot: string,
): void {
  const moduleInfo = spec.hooks?.moduleInfo?.({ file: result.file, source, workspaceRoot });
  if (moduleInfo) {
    const moduleSymbol = result.symbols.find((symbol) => symbol.kind === 'module');
    if (moduleSymbol) moduleSymbol.metadata = { ...(moduleSymbol.metadata ?? {}), ...moduleInfo };
  }
  const sourceHook = spec.hooks?.extractImportBindingsFromSource;
  if (!sourceHook) return;
  const bySpecifier = new Map<string, TreeSitterImportSpec[]>();
  for (const item of sourceHook(source, { file: result.file, workspaceRoot })) {
    if (!item.specifier) continue;
    const list = bySpecifier.get(item.specifier) ?? [];
    list.push(item);
    bySpecifier.set(item.specifier, list);
  }
  for (const edge of result.edges) {
    if (edge.relation !== 'imports' || !edge.to?.ref) continue;
    const list = bySpecifier.get(edge.to.ref);
    const item = list?.shift();
    if (item?.bindings && item.bindings.length > 0) {
      edge.metadata = { ...(edge.metadata ?? {}), importBindings: item.bindings };
    }
  }
}

export function runTreeSitterProvider(options: TreeSitterProviderOptions): void {
  const { spec } = options;
  const maxFileBytes = spec.maxFileBytes ?? 1_048_576;
  runProviderServer({
    id: options.id,
    version: options.version,
    capabilities: options.capabilities,
    analysisLevel: 'syntax',
    limits: { maxFileBytes, maxFilesPerRequest: 200 },
    detect: () => ({
      available: true,
      analysisLevel: 'syntax',
      capabilities: options.capabilities,
    }),
    analyze: async ({ request, workspaceRoot }): Promise<AnalyzeResponse> => {
      const started = Date.now();
      const maxFileBytes = spec.maxFileBytes ?? 1_048_576;
      const slots: Array<ProviderFileResult | null> = request.files.map(() => null);
      const nativeIndexes: number[] = [];
      const fallbackIndexes: number[] = [];
      request.files.forEach((file, index) => {
        if (!spec.extensions.some((ext) => file.path.toLowerCase().endsWith(ext.toLowerCase()))) {
          slots[index] = { file: file.path, contentHash: file.contentHash, status: 'skipped', reason: 'unsupported-extension', symbols: [], edges: [] };
        } else if (spec.preParse) {
          fallbackIndexes.push(index);
        } else {
          nativeIndexes.push(index);
        }
      });
      if (nativeIndexes.length > 0) {
        const nativeFiles = nativeIndexes.map((index) => request.files[index]!);
        const nativeResults = await analyzeWithNative(spec, {
          workspaceId: request.workspaceId,
          root: workspaceRoot,
          files: nativeFiles.map((file) => ({ path: file.path, contentHash: file.contentHash })),
          maxFileBytes,
        });
        nativeIndexes.forEach((slotIndex, nativeIndex) => {
          const file = request.files[slotIndex]!;
          const result = nativeResults?.[nativeIndex];
          if (
            result &&
            result.file === file.path &&
            result.contentHash === file.contentHash &&
            result.status !== 'error' &&
            Array.isArray(result.symbols) &&
            Array.isArray(result.edges)
          ) {
            if (spec.hooks?.extractRoutes) {
              const source = readWorkspaceFile(workspaceRoot, file.path, maxFileBytes);
              if (source !== null) {
                const moduleKey =
                  result.symbols.find((symbol) => symbol.kind === 'module')?.key ??
                  stableSymbolKey(spec.id, 'module', file.path);
                const routeSpecs = spec.hooks.extractRoutes({
                  file: file.path,
                  source,
                  symbols: result.symbols,
                  moduleKey,
                });
                for (const edge of routeEdgesFromSpecs(routeSpecs, file.path, result.symbols, moduleKey)) {
                  if (result.edges.length >= MAX_EDGES_PER_FILE) break;
                  result.edges.push(edge);
                }
              }
            }
            slots[slotIndex] = result;
          } else {
            fallbackIndexes.push(slotIndex);
          }
        });
      }
      fallbackIndexes.sort((a, b) => a - b);
      for (const index of fallbackIndexes) {
        slots[index] = await analyzeFileWithWasm(spec, request.files[index]!, workspaceRoot, maxFileBytes);
      }
      if (spec.hooks?.moduleInfo || spec.hooks?.extractImportBindingsFromSource) {
        for (const result of slots) {
          if (!result || result.status === 'skipped' || result.status === 'error') continue;
          const source = readWorkspaceFile(workspaceRoot, result.file, maxFileBytes);
          if (source === null) continue;
          applySourceProviderHooks(spec, result, source, workspaceRoot);
        }
      }
      let symbolCount = 0;
      let edgeCount = 0;
      for (const result of slots) {
        if (!result) continue;
        symbolCount += result.symbols.length;
        edgeCount += result.edges.length;
      }
      const files = slots.map((file, index) => file ?? { file: request.files[index]!.path, contentHash: request.files[index]!.contentHash, status: 'error' as const, reason: 'native-missing-result', symbols: [], edges: [] });
      return {
        workspaceId: request.workspaceId ?? 'baseline',
        files,
        stats: { files: files.length, symbols: symbolCount, edges: edgeCount, elapsedMs: Date.now() - started },
        truncated: files.some((f) => f.truncated === true),
      };
    },
  });
}

export type { AnalyzeRequest };
