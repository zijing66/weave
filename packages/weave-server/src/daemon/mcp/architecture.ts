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
  {
    name: 'architecture_check',
    description:
      'Run approved deterministic architecture rules against the active snapshot (optional scope/ruleIds). Returns violations, observations, insufficientEvidence, suppressedByException and notApplicableRuleIds. Read-only.',
    inputSchema: {
      type: 'object',
      required: ['projectId'],
      properties: {
        projectId: { type: 'number' },
        workspaceId: { type: 'string' },
        ruleIds: { type: 'array', items: { type: 'string' } },
        scope: {
          type: 'object',
          properties: {
            files: { type: 'array', items: { type: 'string' } },
            modules: { type: 'array', items: { type: 'string' } },
          },
        },
        includeObservations: { type: 'boolean' },
      },
    },
    outputSchema: {
      type: 'object',
      properties: {
        projectId: { type: 'number' },
        snapshotId: { type: 'string' },
        workspaceId: { type: 'string' },
        evaluatedRuleIds: STRING_ARRAY,
        status: { type: 'string' },
        violations: REF_ARRAY,
        observations: REF_ARRAY,
        insufficientEvidence: REF_ARRAY,
        suppressedByException: REF_ARRAY,
        notApplicableRuleIds: STRING_ARRAY,
      },
      required: ['projectId', 'snapshotId', 'workspaceId', 'evaluatedRuleIds', 'status', 'violations', 'observations', 'insufficientEvidence', 'suppressedByException', 'notApplicableRuleIds'],
    },
  },
  {
    name: 'architecture_propose_change',
    description:
      'Create a pending architecture proposal (status forced to proposed; project tokens cannot approve). Returns { proposal, etag }.',
    inputSchema: {
      type: 'object',
      required: ['projectId', 'kind', 'title'],
      properties: {
        projectId: { type: 'number' },
        kind: { type: 'string', enum: ['module', 'contract', 'rule', 'decision-ref', 'exception', 'reword', 'doc-sync'] },
        title: { type: 'string' },
        summary: { type: 'string' },
        targetRef: { type: 'string' },
        proposedValue: { type: 'object', additionalProperties: true },
        rationale: { type: 'string' },
        docRefs: { type: 'array', items: OBJECT },
        evidenceRefs: { type: 'array', items: OBJECT },
      },
    },
    outputSchema: {
      type: 'object',
      properties: { proposal: OBJECT, etag: { type: 'string' } },
      required: ['proposal', 'etag'],
    },
  },
  {
    name: 'architecture_dependencies',
    description:
      'Get grouped architecture dependency edges/matrix for a workspace (module or package grouping, optional relation/moduleId/direction). Read-only.',
    inputSchema: {
      type: 'object',
      required: ['projectId'],
      properties: {
        projectId: { type: 'number' },
        workspaceId: { type: 'string' },
        groupBy: { type: 'string', enum: ['module', 'package'] },
        relation: { type: 'string' },
        direction: { type: 'string', enum: ['in', 'out', 'both'] },
        moduleId: { type: 'string' },
        depth: { type: 'number' },
      },
    },
    outputSchema: {
      type: 'object',
      properties: {
        workspaceId: { type: 'string' },
        snapshotId: NULLABLE_STRING,
        groupBy: { type: 'string' },
        nodes: REF_ARRAY,
        edges: REF_ARRAY,
        matrix: REF_ARRAY,
        truncated: { type: 'boolean' },
      },
      required: ['workspaceId', 'snapshotId', 'groupBy', 'nodes', 'edges', 'matrix', 'truncated'],
    },
  },
  {
    name: 'architecture_evidence',
    description:
      'Query architecture evidence records by snapshot, subjectRef, predicate, source or ids. Read-only.',
    inputSchema: {
      type: 'object',
      required: ['projectId'],
      properties: {
        projectId: { type: 'number' },
        workspaceId: { type: 'string' },
        snapshotId: { type: 'string' },
        ids: { type: 'array', items: { type: 'string' } },
        subjectRef: { type: 'string' },
        predicate: { type: 'string' },
        source: { type: 'string' },
        limit: { type: 'number' },
        cursor: { type: 'string' },
      },
    },
    outputSchema: {
      type: 'object',
      properties: {
        snapshotId: NULLABLE_STRING,
        stale: { type: 'boolean' },
        items: REF_ARRAY,
        nextCursor: NULLABLE_STRING,
      },
      required: ['snapshotId', 'stale', 'items', 'nextCursor'],
    },
  },
  {
    name: 'architecture_analyze_impact',
    description:
      'Static change impact analysis for files/symbols: direct, transitive and inferred impact separated, with via paths, module boundaries, rule risks, tests and coverage. Does not call AI. Read-only.',
    inputSchema: {
      type: 'object',
      required: ['projectId'],
      properties: {
        projectId: { type: 'number' },
        workspaceId: { type: 'string' },
        snapshotId: { type: 'string' },
        files: { type: 'array', items: { type: 'string' } },
        symbols: { type: 'array', items: { type: 'string' } },
        maxDepth: { type: 'number' },
        includeTests: { type: 'boolean' },
        budgetChars: { type: 'number' },
      },
    },
    outputSchema: {
      type: 'object',
      properties: {
        projectId: { type: 'number' },
        workspaceId: { type: 'string' },
        snapshotId: NULLABLE_STRING,
        status: { type: 'string' },
        direct: REF_ARRAY,
        transitive: REF_ARRAY,
        inferred: REF_ARRAY,
        affectedModules: REF_ARRAY,
        boundaryChanges: REF_ARRAY,
        tests: REF_ARRAY,
        ruleRisks: REF_ARRAY,
        possibleCycles: REF_ARRAY,
        coverage: OBJECT,
        warnings: STRING_ARRAY,
        recommendedVerification: STRING_ARRAY,
      },
      required: ['projectId', 'workspaceId', 'snapshotId', 'status', 'direct', 'transitive', 'inferred', 'affectedModules', 'boundaryChanges', 'tests', 'ruleRisks', 'possibleCycles', 'coverage', 'warnings', 'recommendedVerification'],
    },
  },
  {
    name: 'architecture_provider_status',
    description: 'Get architecture provider discovery diagnostics, coverage and install directory. Read-only.',
    inputSchema: {
      type: 'object',
      required: ['projectId'],
      properties: { projectId: { type: 'number' } },
    },
    outputSchema: {
      type: 'object',
      properties: {
        installDir: { type: 'string' },
        discovery: OBJECT,
        providers: REF_ARRAY,
        coverage: REF_ARRAY,
      },
      required: ['installDir', 'discovery', 'providers', 'coverage'],
    },
  },
  {
    name: 'architecture_compare_workspaces',
    description:
      'Compare two indexed architecture snapshots/workspaces (A vs B): files, symbols, edges, module boundaries, public API, rule violations, risks and coverage. Read-only.',
    inputSchema: {
      type: 'object',
      required: ['projectId'],
      properties: {
        projectId: { type: 'number' },
        a: {
          type: 'object',
          properties: { workspaceId: { type: 'string' }, snapshotId: { type: 'string' } },
        },
        b: {
          type: 'object',
          properties: { workspaceId: { type: 'string' }, snapshotId: { type: 'string' } },
        },
        includeRules: { type: 'boolean' },
        includeEvidence: { type: 'boolean' },
      },
    },
    outputSchema: {
      type: 'object',
      properties: {
        a: OBJECT,
        b: OBJECT,
        diff: OBJECT,
        identityQuality: OBJECT,
        truncated: { type: 'boolean' },
        warnings: STRING_ARRAY,
      },
      required: ['a', 'b', 'diff', 'identityQuality', 'truncated', 'warnings'],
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
    case 'architecture_check':
      return {
        method: 'POST',
        path: `${base}/check`,
        body: {
          trigger: 'mcp',
          ...(workspaceId ? { workspaceId } : {}),
          ...(Array.isArray(args.ruleIds) ? { ruleIds: args.ruleIds } : {}),
          ...(args.scope && typeof args.scope === 'object' ? { scope: args.scope } : {}),
          ...(typeof args.includeObservations === 'boolean' ? { includeObservations: args.includeObservations } : {}),
        },
      };
    case 'architecture_propose_change':
      return {
        method: 'POST',
        path: `${base}/proposals`,
        body: {
          kind: str(args.kind),
          title: str(args.title),
          summary: str(args.summary) ?? '',
          targetRef: str(args.targetRef) ?? null,
          proposedValue: args.proposedValue && typeof args.proposedValue === 'object' ? args.proposedValue : {},
          rationale: str(args.rationale) ?? '',
          docRefs: Array.isArray(args.docRefs) ? args.docRefs : [],
          evidenceRefs: Array.isArray(args.evidenceRefs) ? args.evidenceRefs : [],
          source: 'mcp',
        },
      };
    case 'architecture_dependencies':
      return {
        method: 'GET',
        path: `${base}/dependencies${qs({
          workspaceId,
          groupBy: str(args.groupBy),
          relation: str(args.relation),
          direction: str(args.direction),
          moduleId: str(args.moduleId),
          depth: num(args.depth),
        })}`,
      };
    case 'architecture_evidence':
      return {
        method: 'GET',
        path: `${base}/evidence${qs({
          workspaceId,
          snapshotId: str(args.snapshotId),
          ids: list(args.ids),
          subjectRef: str(args.subjectRef),
          predicate: str(args.predicate),
          source: str(args.source),
          limit: num(args.limit),
          cursor: str(args.cursor),
        })}`,
      };
    case 'architecture_analyze_impact':
      return {
        method: 'POST',
        path: `${base}/impact`,
        body: {
          ...(workspaceId ? { workspaceId } : {}),
          ...(str(args.snapshotId) ? { snapshotId: str(args.snapshotId) } : {}),
          ...(Array.isArray(args.files) ? { files: args.files } : {}),
          ...(Array.isArray(args.symbols) ? { symbols: args.symbols } : {}),
          ...(num(args.maxDepth) !== undefined ? { maxDepth: num(args.maxDepth) } : {}),
          ...(typeof args.includeTests === 'boolean' ? { includeTests: args.includeTests } : {}),
          ...(num(args.budgetChars) !== undefined ? { budgetChars: num(args.budgetChars) } : {}),
        },
      };
    case 'architecture_provider_status':
      return { method: 'GET', path: `${base}/providers` };
    case 'architecture_compare_workspaces':
      return {
        method: 'POST',
        path: `${base}/workspaces/compare`,
        body: {
          ...(args.a && typeof args.a === 'object' ? { a: args.a } : {}),
          ...(args.b && typeof args.b === 'object' ? { b: args.b } : {}),
          ...(typeof args.includeRules === 'boolean' ? { includeRules: args.includeRules } : {}),
          ...(typeof args.includeEvidence === 'boolean' ? { includeEvidence: args.includeEvidence } : {}),
        },
      };
    default:
      throw new Error(`unknown tool: ${name}`);
  }
}

export async function callTool(ctx: McpHttpContext, name: string, args: Args): Promise<unknown> {
  const request = toolRequest(name, args);
  return api(ctx, request.method, request.path, request.body);
}
