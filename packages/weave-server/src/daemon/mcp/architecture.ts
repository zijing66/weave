import type { McpHttpContext, McpToolDef, McpToolRequest } from './registry.js';
import { api } from './api.js';

function qs(params: Record<string, string | number | boolean | undefined>): string {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== '') search.set(key, String(value));
  }
  const s = search.toString();
  return s ? `?${s}` : '';
}

const OBJECT = { type: 'object', additionalProperties: true } as const;
const NULLABLE_STRING = { type: ['string', 'null'] } as const;
const STRING_ARRAY = { type: 'array', items: { type: 'string' } } as const;
const REF_ARRAY = { type: 'array', items: OBJECT } as const;

export const ARCHITECTURE_TOOLS = [
  {
    name: 'architecture_overview',
    description:
      'Get architecture index overview for a project: indexed state, baseline snapshot, counts (files/packages/symbols/edges/unresolved/parseFailures/modules/rules/proposals), provider coverage, languages, providers, health and warnings. Read-only.',
    inputSchema: {
      type: 'object',
      required: ['projectId'],
      properties: {
        projectId: { type: 'number', description: 'Registered project id' },
        workspaceId: { type: 'string', description: 'Workspace id (default baseline)' },
      },
    },
    outputSchema: {
      type: 'object',
      properties: {
        projectId: { type: 'number' },
        workspaceId: { type: 'string' },
        indexed: { type: 'boolean' },
        state: { type: 'string' },
        baseline: { anyOf: [OBJECT, { type: 'null' }] },
        counts: {
          type: 'object',
          properties: {
            files: { type: 'number' },
            packages: { type: 'number' },
            symbols: { type: 'number' },
            edges: { type: 'number' },
            unresolvedEdges: { type: 'number' },
            parseFailures: { type: 'number' },
            modules: { type: ['number', 'null'] },
            rules: { type: ['number', 'null'] },
            proposals: { type: ['number', 'null'] },
          },
          required: ['files', 'packages', 'symbols', 'edges', 'unresolvedEdges', 'parseFailures', 'modules', 'rules', 'proposals'],
        },
        coverage: REF_ARRAY,
        languages: REF_ARRAY,
        providers: REF_ARRAY,
        health: OBJECT,
        rulesEvaluatedAt: NULLABLE_STRING,
        warnings: STRING_ARRAY,
      },
      required: ['projectId', 'workspaceId', 'indexed', 'state', 'counts', 'coverage', 'languages', 'providers', 'warnings'],
    },
  },
  {
    name: 'architecture_get_module',
    description:
      'Get one approved architecture module by id with its contracts, incoming/outgoing dependencies, decisionRefs, evidenceRefs and YAML etag. Read-only.',
    inputSchema: {
      type: 'object',
      required: ['projectId', 'moduleId'],
      properties: {
        projectId: { type: 'number' },
        moduleId: { type: 'string' },
        workspaceId: { type: 'string' },
      },
    },
    outputSchema: {
      type: 'object',
      properties: {
        module: OBJECT,
        contracts: REF_ARRAY,
        incoming: REF_ARRAY,
        outgoing: REF_ARRAY,
        decisionRefs: STRING_ARRAY,
        evidenceRefs: REF_ARRAY,
        yamlEtag: NULLABLE_STRING,
      },
      required: ['module', 'contracts', 'incoming', 'outgoing', 'decisionRefs', 'evidenceRefs'],
    },
  },
  {
    name: 'architecture_find_symbol',
    description:
      'Find indexed symbols by name/qualified-name substring, optionally filtered by kind or file. Results carry stableSymbolKey, filePath, span, analysisLevel and resolutionStatus. Read-only.',
    inputSchema: {
      type: 'object',
      required: ['projectId', 'query'],
      properties: {
        projectId: { type: 'number' },
        query: { type: 'string', description: 'Non-empty symbol name substring' },
        kind: { type: 'string' },
        file: { type: 'string' },
        limit: { type: 'number', description: 'Default 20, max 50' },
        cursor: { type: 'string' },
        workspaceId: { type: 'string' },
      },
    },
    outputSchema: {
      type: 'object',
      properties: {
        projectId: { type: 'number' },
        snapshotId: NULLABLE_STRING,
        stale: { type: 'boolean' },
        items: REF_ARRAY,
        nextCursor: NULLABLE_STRING,
      },
      required: ['projectId', 'snapshotId', 'stale', 'items', 'nextCursor'],
    },
  },
  {
    name: 'architecture_change_context',
    description:
      'Get bounded, relevance-ranked architecture context for planned changes (files/symbols/task): module hints, related symbols, contracts, upstream/downstream dependencies, forbidden dependencies, related tests, decisions, rules, coverage and evidence refs. Read-only; never returns the whole graph.',
    inputSchema: {
      type: 'object',
      required: ['projectId'],
      properties: {
        projectId: { type: 'number' },
        files: { type: 'array', items: { type: 'string' } },
        symbols: { type: 'array', items: { type: 'string' } },
        task: { type: 'string' },
        budgetChars: { type: 'number', description: 'Default 8000, max 24000' },
        workspaceId: { type: 'string' },
      },
    },
    outputSchema: {
      type: 'object',
      properties: {
        moduleHints: REF_ARRAY,
        relatedSymbols: REF_ARRAY,
        contracts: REF_ARRAY,
        dependencies: {
          type: 'object',
          properties: { upstream: REF_ARRAY, downstream: REF_ARRAY },
          required: ['upstream', 'downstream'],
        },
        forbiddenDependencies: REF_ARRAY,
        relatedTests: REF_ARRAY,
        currentWorkspaceDiff: { anyOf: [OBJECT, { type: 'null' }] },
        recentDecisions: REF_ARRAY,
        rules: REF_ARRAY,
        warnings: STRING_ARRAY,
        coverage: OBJECT,
        budget: {
          type: 'object',
          properties: { usedChars: { type: 'number' }, truncated: { type: 'boolean' } },
          required: ['usedChars', 'truncated'],
        },
        evidenceRefs: REF_ARRAY,
      },
      required: [
        'moduleHints',
        'relatedSymbols',
        'contracts',
        'dependencies',
        'forbiddenDependencies',
        'relatedTests',
        'recentDecisions',
        'rules',
        'warnings',
        'coverage',
        'budget',
        'evidenceRefs',
      ],
    },
  },
  {
    name: 'architecture_index_status',
    description:
      'Get architecture index status: state, building/active snapshot, progress, staleness, commits, degraded reasons, stats, limits, cache size and provider coverage. Read-only.',
    inputSchema: {
      type: 'object',
      required: ['projectId'],
      properties: {
        projectId: { type: 'number' },
        workspaceId: { type: 'string' },
      },
    },
    outputSchema: {
      type: 'object',
      properties: {
        projectId: { type: 'number' },
        workspaceId: { type: 'string' },
        schemaVersion: { type: 'number' },
        index: OBJECT,
        limits: OBJECT,
        cache: OBJECT,
        providerCoverage: REF_ARRAY,
        warnings: STRING_ARRAY,
      },
      required: ['projectId', 'workspaceId', 'schemaVersion', 'index', 'limits', 'cache', 'providerCoverage', 'warnings'],
    },
  },
] satisfies readonly McpToolDef[];

type Args = Record<string, unknown>;
const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);
const num = (v: unknown): number | undefined => (typeof v === 'number' ? v : undefined);
const list = (v: unknown): string | undefined =>
  Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string' && x !== '').join(',') || undefined : undefined;

function projectIdOf(args: Args): number {
  const id = num(args.projectId);
  if (id === undefined || !Number.isInteger(id) || id <= 0) throw new Error('invalid-input: projectId must be a positive integer');
  return id;
}

export function toolRequest(name: string, args: Args): McpToolRequest {
  const projectId = projectIdOf(args);
  const base = `/projects/${projectId}/architecture`;
  const workspaceId = str(args.workspaceId);
  switch (name) {
    case 'architecture_overview':
      return { method: 'GET', path: `${base}/overview${qs({ workspaceId })}` };
    case 'architecture_get_module': {
      const moduleId = str(args.moduleId);
      if (!moduleId) throw new Error('invalid-input: moduleId is required');
      return { method: 'GET', path: `${base}/modules/${encodeURIComponent(moduleId)}${qs({ workspaceId })}` };
    }
    case 'architecture_find_symbol':
      return {
        method: 'GET',
        path: `${base}/symbols${qs({
          q: str(args.query),
          kind: str(args.kind),
          file: str(args.file),
          limit: num(args.limit),
          cursor: str(args.cursor),
          workspaceId,
        })}`,
      };
    case 'architecture_change_context':
      return {
        method: 'GET',
        path: `${base}/change-context${qs({
          files: list(args.files),
          symbols: list(args.symbols),
          task: str(args.task),
          budgetChars: num(args.budgetChars),
          workspaceId,
        })}`,
      };
    case 'architecture_index_status':
      return { method: 'GET', path: `${base}/status${qs({ workspaceId })}` };
    default:
      throw new Error(`unknown tool: ${name}`);
  }
}

export async function callTool(ctx: McpHttpContext, name: string, args: Args): Promise<unknown> {
  const request = toolRequest(name, args);
  return api(ctx, request.method, request.path, request.body);
}
