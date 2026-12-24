import type { ProviderEdge, ProviderSymbol } from '@weavecode/weave-provider-sdk';

interface RouteSpec {
  framework: string;
  method: string;
  path: string;
  handler: string;
  line: number;
  column: number;
}

const MAX_ROUTES = 1000;
const VERB_METHODS: Record<string, string> = {
  get: 'GET',
  post: 'POST',
  put: 'PUT',
  delete: 'DELETE',
  patch: 'PATCH',
  options: 'OPTIONS',
  head: 'HEAD',
  all: 'ANY',
};

function joinPath(prefix: string, path: string): string {
  const parts = [prefix, path].map((part) => part.trim()).filter(Boolean);
  if (parts.length === 0) return '/';
  return `/${parts.join('/').replace(/^\/+|\/+$/g, '').replace(/\/+/g, '/')}`;
}

function extractExpressRoutes(lines: string[]): RouteSpec[] {
  const routes: RouteSpec[] = [];
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    const match = line.match(
      /\b([A-Za-z_$][\w$]*)\.(get|post|put|delete|patch|options|head|all)\s*\(\s*['"`]([^'"`]+)['"`]\s*,\s*(?:async\s+)?([A-Za-z_$][\w$.]*)/,
    );
    if (!match) continue;
    const verb = match[2]!;
    const handler = match[4]!;
    if (handler.endsWith('.')) continue;
    routes.push({
      framework: 'express',
      method: VERB_METHODS[verb] ?? verb.toUpperCase(),
      path: match[3]!,
      handler,
      line: i + 1,
      column: Math.max(0, line.indexOf(`${match[1]}.${verb}`)),
    });
    if (routes.length >= MAX_ROUTES) break;
  }
  return routes;
}

function extractNestRoutes(lines: string[]): RouteSpec[] {
  const routes: RouteSpec[] = [];
  let controllerPrefix = '';
  let pending: Array<{ method: string; path: string; line: number; column: number }> = [];
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    const controller = line.match(/@Controller\s*\(\s*['"`]([^'"`]*)['"`]?\s*\)/);
    if (controller) {
      controllerPrefix = controller[1] ?? '';
      continue;
    }
    const verb = line.match(/@(Get|Post|Put|Delete|Patch|Options|Head|All)\s*\(\s*(?:['"`]([^'"`]*)['"`])?\s*\)/);
    if (verb) {
      pending.push({
        method: VERB_METHODS[verb[1]!.toLowerCase()] ?? verb[1]!.toUpperCase(),
        path: verb[2] ?? '',
        line: i + 1,
        column: Math.max(0, line.indexOf('@')),
      });
      continue;
    }
    if (pending.length === 0) continue;
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('@') || trimmed.startsWith('//') || trimmed.startsWith('*')) continue;
    const declaration = line.match(/(?:^|\s)([A-Za-z_$][\w$]*)\s*\([^;]*$/);
    if (declaration && !/^\s*(?:if|for|while|switch|catch)\b/.test(declaration[1]!)) {
      for (const item of pending) {
        routes.push({
          framework: 'nestjs',
          method: item.method,
          path: joinPath(controllerPrefix, item.path),
          handler: declaration[1]!,
          line: item.line,
          column: item.column,
        });
      }
      pending = [];
      if (routes.length >= MAX_ROUTES) break;
      continue;
    }
    pending = [];
  }
  return routes;
}

function handlerSymbolFor(symbols: ProviderSymbol[], handler: string, line: number): ProviderSymbol | null {
  const shortName = handler.includes('.') ? handler.slice(handler.lastIndexOf('.') + 1) : handler;
  const candidates = symbols.filter(
    (symbol) =>
      symbol.kind !== 'module' &&
      symbol.kind !== 'namespace' &&
      (symbol.name === handler ||
        symbol.qualifiedName === handler ||
        symbol.name === shortName ||
        symbol.qualifiedName.endsWith(`.${handler}`) ||
        symbol.qualifiedName.endsWith(`.${shortName}`)),
  );
  if (candidates.length === 0) return null;
  return [...candidates].sort(
    (a, b) => Math.abs(a.span.startLine - line) - Math.abs(b.span.startLine - line),
  )[0]!;
}

export function extractTypeScriptRouteEdges(
  file: string,
  source: string,
  symbols: ProviderSymbol[],
  moduleKey: string,
): ProviderEdge[] {
  const lines = source.split(/\r?\n/);
  const specs = [...extractNestRoutes(lines), ...extractExpressRoutes(lines)].slice(0, MAX_ROUTES);
  const edges: ProviderEdge[] = [];
  for (const spec of specs) {
    const target = handlerSymbolFor(symbols, spec.handler, spec.line);
    edges.push({
      relation: 'registers',
      from: { file, symbolKey: moduleKey },
      to: target ? { file, symbolKey: target.key } : { ref: spec.handler.slice(0, 512) },
      resolution: target ? 'resolved' : 'unresolved',
      origin: 'ast',
      analysisLevel: 'syntax',
      metadata: {
        route: {
          framework: spec.framework,
          method: spec.method,
          path: spec.path.trim().slice(0, 512) || '/',
        },
      },
      evidence: { file, line: spec.line, column: spec.column },
    });
  }
  return edges;
}
