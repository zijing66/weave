import type { FactQuery, FactRow, SnapshotToken, SourceState, TranscriptStore } from './store.js';

export interface TranscriptMcpTool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  outputSchema: Record<string, unknown>;
}

export interface TranscriptMcpToolResult {
  content: Array<{ type: 'text'; text: string }>;
  structuredContent: Record<string, unknown>;
  isError?: boolean;
}

const FACT_ROW_SCHEMA = {
  type: 'object',
  properties: {
    scopeId: { type: 'string' },
    kind: { type: 'string' },
    key: { type: 'string' },
    seq: { type: 'integer' },
    bornSeq: { type: 'integer' },
    retiredSeq: { type: ['integer', 'null'] },
    at: { type: ['string', 'null'] },
    payload: {},
  },
  required: ['scopeId', 'kind', 'key', 'seq', 'bornSeq', 'retiredSeq', 'at', 'payload'],
};

const SOURCE_SCHEMA = {
  type: 'object',
  properties: {
    scopeId: { type: 'string' },
    sourceKey: { type: 'string' },
    harness: { type: 'string' },
    generation: { type: 'integer' },
    fileIdentity: { type: ['string', 'null'] },
    ingestedOffset: { type: 'integer' },
    ingestedSeq: { type: 'integer' },
    updatedAt: { type: 'string' },
  },
  required: [
    'scopeId',
    'sourceKey',
    'harness',
    'generation',
    'fileIdentity',
    'ingestedOffset',
    'ingestedSeq',
    'updatedAt',
  ],
};

const SNAPSHOT_SCHEMA = {
  type: 'object',
  properties: {
    scopeId: { type: 'string' },
    generation: { type: 'integer' },
    seq: { type: 'integer' },
  },
  required: ['scopeId', 'generation', 'seq'],
};

const TOOLS: TranscriptMcpTool[] = [
  {
    name: 'transcript_snapshot',
    description:
      'Return the current snapshot token for a scope. Pass snapshot.seq to transcript_query_facts for an as-of read.',
    inputSchema: {
      type: 'object',
      properties: { scopeId: { type: 'string' } },
      required: ['scopeId'],
      additionalProperties: false,
    },
    outputSchema: {
      type: 'object',
      properties: { snapshot: SNAPSHOT_SCHEMA },
      required: ['snapshot'],
    },
  },
  {
    name: 'transcript_query_facts',
    description:
      'Query versioned projection facts for a scope. By default returns the current live view; pass snapshot for an as-of view, or includeRetired to include retired rows.',
    inputSchema: {
      type: 'object',
      properties: {
        scopeId: { type: 'string' },
        kinds: { type: 'array', items: { type: 'string' } },
        snapshot: { type: 'integer' },
        includeRetired: { type: 'boolean' },
        key: { type: 'string' },
        atFrom: { type: 'string' },
        atTo: { type: 'string' },
        orderBy: { type: 'string', enum: ['seq', 'at'] },
        limit: { type: 'integer', minimum: 0 },
      },
      required: ['scopeId'],
      additionalProperties: false,
    },
    outputSchema: {
      type: 'object',
      properties: {
        snapshot: { type: 'integer' },
        rows: { type: 'array', items: FACT_ROW_SCHEMA },
      },
      required: ['snapshot', 'rows'],
    },
  },
  {
    name: 'transcript_list_sources',
    description: 'List ingested transcript sources, optionally filtered by scope.',
    inputSchema: {
      type: 'object',
      properties: { scopeId: { type: 'string' } },
      additionalProperties: false,
    },
    outputSchema: {
      type: 'object',
      properties: { sources: { type: 'array', items: SOURCE_SCHEMA } },
      required: ['sources'],
    },
  },
  {
    name: 'transcript_stats',
    description: 'Return source, event, fact and retired-row counts, optionally filtered by scope.',
    inputSchema: {
      type: 'object',
      properties: { scopeId: { type: 'string' } },
      additionalProperties: false,
    },
    outputSchema: {
      type: 'object',
      properties: {
        stats: {
          type: 'object',
          properties: {
            sources: { type: 'integer' },
            events: { type: 'integer' },
            facts: { type: 'integer' },
            retired: { type: 'integer' },
          },
          required: ['sources', 'events', 'facts', 'retired'],
        },
      },
      required: ['stats'],
    },
  },
];

function textResult(structuredContent: Record<string, unknown>, isError = false): TranscriptMcpToolResult {
  return {
    content: [{ type: 'text', text: JSON.stringify(structuredContent) }],
    structuredContent,
    ...(isError ? { isError: true } : {}),
  };
}

function recordOf(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('arguments must be an object');
  }
  return value as Record<string, unknown>;
}

function requiredString(args: Record<string, unknown>, key: string): string {
  const value = args[key];
  if (typeof value !== 'string' || value.length === 0) {
    throw new Error(`${key} must be a non-empty string`);
  }
  return value;
}

function optionalString(args: Record<string, unknown>, key: string): string | undefined {
  const value = args[key];
  if (value === undefined) return undefined;
  if (typeof value !== 'string') throw new Error(`${key} must be a string`);
  return value;
}

function optionalInteger(args: Record<string, unknown>, key: string): number | undefined {
  const value = args[key];
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isInteger(value)) {
    throw new Error(`${key} must be an integer`);
  }
  return value;
}

function optionalBoolean(args: Record<string, unknown>, key: string): boolean | undefined {
  const value = args[key];
  if (value === undefined) return undefined;
  if (typeof value !== 'boolean') throw new Error(`${key} must be a boolean`);
  return value;
}

function sourceView(source: SourceState): Record<string, unknown> {
  return {
    scopeId: source.scopeId,
    sourceKey: source.sourceKey,
    harness: source.harness,
    generation: source.generation,
    fileIdentity: source.fileIdentity,
    ingestedOffset: source.ingestedOffset,
    ingestedSeq: source.ingestedSeq,
    updatedAt: source.updatedAt,
  };
}

function factView(row: FactRow): Record<string, unknown> {
  return {
    scopeId: row.scopeId,
    kind: row.kind,
    key: row.key,
    seq: row.seq,
    bornSeq: row.bornSeq,
    retiredSeq: row.retiredSeq,
    at: row.at,
    payload: row.payload,
  };
}

export class TranscriptStoreMcp {
  constructor(private readonly store: TranscriptStore) {}

  listTools(): TranscriptMcpTool[] {
    return TOOLS.map((tool) => ({ ...tool }));
  }

  callTool(name: string, rawArgs: unknown): TranscriptMcpToolResult {
    try {
      const args = recordOf(rawArgs ?? {});
      switch (name) {
        case 'transcript_snapshot': {
          const snapshot = this.store.getSnapshot(requiredString(args, 'scopeId'));
          return textResult({ snapshot });
        }
        case 'transcript_query_facts': {
          const scopeId = requiredString(args, 'scopeId');
          const kinds = args.kinds;
          if (
            kinds !== undefined &&
            (!Array.isArray(kinds) || kinds.some((kind) => typeof kind !== 'string'))
          ) {
            throw new Error('kinds must be an array of strings');
          }
          const orderBy = optionalString(args, 'orderBy');
          if (orderBy !== undefined && orderBy !== 'seq' && orderBy !== 'at') {
            throw new Error('orderBy must be seq or at');
          }
          const query: FactQuery = {
            scopeId,
            ...(kinds !== undefined ? { kinds: kinds as string[] } : {}),
            snapshot: optionalInteger(args, 'snapshot'),
            includeRetired: optionalBoolean(args, 'includeRetired'),
            key: optionalString(args, 'key'),
            atFrom: optionalString(args, 'atFrom'),
            atTo: optionalString(args, 'atTo'),
            ...(orderBy !== undefined ? { orderBy } : {}),
            limit: optionalInteger(args, 'limit'),
          };
          const snapshot = query.snapshot ?? this.store.getSnapshot(scopeId).seq;
          const rows = this.store.readFacts(query).map(factView);
          return textResult({ snapshot, rows });
        }
        case 'transcript_list_sources': {
          const sources = this.store.listSources(optionalString(args, 'scopeId')).map(sourceView);
          return textResult({ sources });
        }
        case 'transcript_stats': {
          const stats = this.store.stats(optionalString(args, 'scopeId'));
          return textResult({ stats });
        }
        default:
          throw new Error(`unknown tool: ${name}`);
      }
    } catch (err) {
      return textResult(
        { error: err instanceof Error ? err.message : String(err) },
        true,
      );
    }
  }
}

export function createTranscriptStoreMcp(store: TranscriptStore): TranscriptStoreMcp {
  return new TranscriptStoreMcp(store);
}

export type { SnapshotToken };
