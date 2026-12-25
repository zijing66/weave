import { z } from 'zod';
import { ANALYSIS_LEVELS, EXPLICIT_CONTRACT_KINDS, EXPLICIT_CONTRACT_RELATIONS, KNOWLEDGE_STATUSES } from '@weavecode/core';

const knowledgeStatus = z.enum(KNOWLEDGE_STATUSES);
const docRef = z.object({
  file: z.string().min(1),
  section: z.string().min(1).optional(),
  quote: z.string().min(1).optional(),
  line: z.number().int().positive().optional(),
});
const evidenceRef = z.object({
  key: z.string().min(1),
  source: z.string().min(1),
  location: z
    .object({ file: z.string().min(1), line: z.number().int().positive().optional(), column: z.number().int().nonnegative().optional() })
    .optional(),
});
const actor = z.object({
  authType: z.enum(['dashboard-session', 'local-token', 'project-token', 'system']),
  projectId: z.number().int().nullable().optional(),
  at: z.string().min(1),
});

export const moduleSchema = z.object({
  schemaVersion: z.literal(1),
  id: z.string().min(1),
  name: z.string().min(1),
  description: z.string(),
  responsibility: z.array(z.string()),
  includedPaths: z.array(z.string()),
  excludedPaths: z.array(z.string()).optional(),
  publicSymbols: z.array(z.string()).optional(),
  allowedDependencies: z.array(z.string()),
  forbiddenDependencies: z.array(z.string()),
  owner: z.string().optional(),
  status: knowledgeStatus,
  evidenceRefs: z.array(evidenceRef),
  docRefs: z.array(docRef),
  decisionRefs: z.array(z.string()),
  revision: z.number().int().positive(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

export const contractSchema = z.object({
  schemaVersion: z.literal(1),
  id: z.string().min(1),
  name: z.string().min(1),
  description: z.string(),
  spec: z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('allowed-dependencies'), from: z.string(), to: z.array(z.string()) }),
    z.object({ kind: z.literal('forbidden-dependencies'), from: z.string(), to: z.array(z.string()) }),
    z.object({ kind: z.literal('public-api'), moduleId: z.string(), symbols: z.array(z.string()) }),
    z.object({ kind: z.literal('no-cycle'), modules: z.array(z.string()) }),
    z.object({
      kind: z.literal('explicit-contract'),
      contractKind: z.enum(EXPLICIT_CONTRACT_KINDS),
      key: z.string().min(1),
      from: z.string().min(1),
      to: z.string().min(1),
      relation: z.enum(EXPLICIT_CONTRACT_RELATIONS).optional(),
      confidence: z.number().min(0).max(1).optional(),
    }),
  ]),
  status: knowledgeStatus,
  docRefs: z.array(docRef),
  evidenceRefs: z.array(evidenceRef),
  revision: z.number().int().positive(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

const conditionSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('import-boundary'),
    importers: z.array(z.string()).min(1),
    forbiddenTargets: z.array(z.string()).min(1),
    excludePathGlobs: z.array(z.string()).optional(),
  }),
  z.object({
    kind: z.literal('import-type-only'),
    importers: z.array(z.string()).min(1),
    packages: z.array(z.string()).min(1),
    excludePathGlobs: z.array(z.string()).optional(),
  }),
  z.object({
    kind: z.literal('string-literal-pattern'),
    pathGlobs: z.array(z.string()).min(1),
    contexts: z.array(z.enum(['comparison', 'string-literal', 'import-specifier'])).min(1),
    patterns: z.array(z.string()).min(1),
    excludePathGlobs: z.array(z.string()).optional(),
  }),
  z.object({
    kind: z.literal('harness-branch'),
    pathGlobs: z.array(z.string()).min(1),
    excludePathGlobs: z.array(z.string()).optional(),
  }),
  z.object({
    kind: z.literal('file-metric'),
    pathGlobs: z.array(z.string()).min(1),
    metric: z.enum(['lines', 'symbols']),
    op: z.enum(['>=', '>']),
    value: z.number().int().nonnegative(),
    excludePathGlobs: z.array(z.string()).optional(),
  }),
  z.object({ kind: z.literal('structure-check'), checker: z.literal('mcp-registry-closure') }),
  z.object({
    kind: z.literal('semantic-review'),
    promptVersion: z.string(),
    question: z.string(),
    targets: z.array(z.enum(['module', 'rule', 'changed-files', 'diff'])),
  }),
]);

export const ruleSchema = z
  .object({
    schemaVersion: z.literal(1),
    id: z.string().min(1),
    name: z.string().min(1),
    description: z.string(),
    severity: z.enum(['info', 'warning', 'error', 'critical']),
    enforcement: z.enum(['mandatory', 'advisory']),
    minimumEvidenceLevel: z.enum(ANALYSIS_LEVELS),
    mode: z.enum(['deterministic', 'semantic-review']),
    status: knowledgeStatus,
    scope: z.array(z.string()),
    condition: conditionSchema,
    docRefs: z.array(docRef),
    owner: z.string().optional(),
    revision: z.number().int().positive(),
    createdAt: z.string(),
    updatedAt: z.string(),
  })
  .superRefine((rule, ctx) => {
    if (rule.mode === 'semantic-review' && rule.condition.kind !== 'semantic-review') {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['condition', 'kind'], message: 'semantic-review rule requires semantic-review condition' });
    }
    if (rule.mode === 'deterministic' && rule.condition.kind === 'semantic-review') {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['condition', 'kind'], message: 'deterministic rule cannot use semantic-review condition' });
    }
  });

export const proposalSchema = z
  .object({
    schemaVersion: z.literal(1),
    id: z.string().min(1),
    projectId: z.number().int().positive(),
    kind: z.enum(['module', 'contract', 'rule', 'decision-ref', 'exception', 'reword', 'doc-sync']),
    status: knowledgeStatus,
    title: z.string().min(1),
    summary: z.string(),
    targetRef: z.string().nullable(),
    proposedValue: z.record(z.unknown()),
    rationale: z.string(),
    evidenceRefs: z.array(evidenceRef),
    docRefs: z.array(docRef),
    source: z.enum(['human', 'mcp', 'scan', 'ai-review']),
    model: z.string().optional(),
    promptVersion: z.string().optional(),
    snapshotId: z.string().optional(),
    review: z.object({
      decision: z.enum(['pending', 'accepted', 'rejected', 'deferred']),
      actor: actor.nullable(),
      at: z.string().nullable(),
      note: z.string().optional(),
    }),
    supersededBy: z.string().nullable().optional(),
    revision: z.number().int().positive(),
    createdAt: z.string(),
    updatedAt: z.string(),
  })
  .superRefine((p, ctx) => {
    if (p.source === 'ai-review') {
      if (p.status !== 'inferred') ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['status'], message: 'ai-review proposal must be inferred' });
      for (const key of ['model', 'promptVersion', 'snapshotId'] as const) {
        if (!p[key]) ctx.addIssue({ code: z.ZodIssueCode.custom, path: [key], message: `${key} is required for ai-review` });
      }
    }
  });

export const exceptionSchema = z.object({
  schemaVersion: z.literal(1),
  id: z.string().min(1),
  projectId: z.number().int().positive(),
  ruleId: z.string().min(1),
  scope: z
    .object({
      modules: z.array(z.string()).optional(),
      files: z.array(z.string()).optional(),
      symbols: z.array(z.string()).optional(),
    })
    .refine(
      (s) => (s.modules?.length ?? 0) + (s.files?.length ?? 0) + (s.symbols?.length ?? 0) > 0,
      'exception scope must have at least one non-empty dimension',
    ),
  reason: z.string().min(1),
  status: knowledgeStatus,
  approval: actor.nullable(),
  expiresAt: z.string().nullable(),
  revokedAt: z.string().nullable(),
  revokedBy: actor.nullable(),
  revision: z.number().int().positive(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

export const decisionIndexSchema = z.object({
  schemaVersion: z.literal(1),
  decisions: z.array(
    z.object({
      id: z.string(),
      title: z.string(),
      docRef,
      status: knowledgeStatus,
      relatedRuleIds: z.array(z.string()),
      relatedModuleIds: z.array(z.string()),
      revision: z.number().int().positive(),
    }),
  ),
});

export const moduleFileSchema = z.object({ schemaVersion: z.literal(1), modules: z.array(moduleSchema) });
export const contractFileSchema = z.object({ schemaVersion: z.literal(1), contracts: z.array(contractSchema) });
export const ruleFileSchema = z.object({ schemaVersion: z.literal(1), rules: z.array(ruleSchema) });

export function parseSchema<T>(schema: z.ZodType<T>, value: unknown, label: string): T {
  const result = schema.safeParse(value);
  if (!result.success) {
    const message = result.error.issues.map((i) => `${i.path.join('.') || label}: ${i.message}`).join('; ');
    throw new Error(`${label} invalid: ${message}`);
  }
  return result.data;
}
