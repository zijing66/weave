import { randomUUID } from 'node:crypto';
import type {
  ActorRef,
  ArchitectureContract,
  ArchitectureException,
  ArchitectureModule,
  ArchitectureProposal,
  ArchitectureRule,
  DecisionIndexEntry,
  DocRef,
  ExceptionScope,
  ProposalKind,
} from '@weavecode/core';
import { ArchitectureError } from '../service-errors.js';
import { validateDocRefs, type DocRefCheck } from './doc-refs.js';
import {
  contractFileSchema,
  contractSchema,
  decisionIndexSchema,
  exceptionSchema,
  moduleFileSchema,
  moduleSchema,
  parseSchema,
  proposalSchema,
  ruleFileSchema,
  ruleSchema,
} from './schemas.js';
import { YamlStore, encodeIdForFile } from './yaml-store.js';

function nowIso(): string {
  return new Date().toISOString();
}

function normalizeActorInput(input: Partial<ActorRef> | undefined, projectId: number, fallbackAuth: ActorRef['authType']): ActorRef {
  return {
    authType: input?.authType ?? fallbackAuth,
    projectId: input?.projectId ?? projectId,
    at: input?.at ?? nowIso(),
  };
}

function invalid(message: string, code = 'invalid-input'): never {
  throw new ArchitectureError(code, code === 'doc-ref-required' || code === 'invalid-input' ? 400 : 409, message);
}

export interface CreateProposalInput {
  id?: string;
  kind: ProposalKind;
  title: string;
  summary: string;
  targetRef?: string | null;
  proposedValue: Record<string, unknown>;
  rationale: string;
  evidenceRefs?: ArchitectureProposal['evidenceRefs'];
  docRefs?: DocRef[];
  source?: ArchitectureProposal['source'];
  model?: string;
  promptVersion?: string;
  snapshotId?: string;
  actor?: Partial<ActorRef>;
}

export interface UpdateProposalInput {
  title?: string;
  summary?: string;
  proposedValue?: Record<string, unknown>;
  rationale?: string;
  docRefs?: DocRef[];
  evidenceRefs?: ArchitectureProposal['evidenceRefs'];
  etag?: string | null;
  actor?: Partial<ActorRef>;
}

export interface DecideProposalInput {
  decision: 'accept' | 'reject' | 'defer';
  note?: string;
  etag?: string | null;
  actor: Partial<ActorRef>;
}

export interface GrantExceptionInput {
  id?: string;
  ruleId: string;
  scope: ExceptionScope;
  reason: string;
  expiresAt: string | null;
  actor: Partial<ActorRef>;
}

export interface KnowledgeListResult<T> {
  items: T[];
  errors: Array<{ file: string; message: string }>;
}

export class KnowledgeService {
  readonly store: YamlStore;
  private lockTail: Promise<void> = Promise.resolve();

  constructor(
    readonly projectRoot: string,
    readonly projectId: number,
  ) {
    this.store = new YamlStore(projectRoot);
  }

  private withLock<T>(fn: () => Promise<T> | T): Promise<T> {
    const run = this.lockTail.then(fn, fn);
    this.lockTail = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private assertId(id: string): string {
    if (!id || id.length > 128) invalid('invalid id');
    encodeIdForFile(id);
    return id;
  }

  validateDocRefs(docRefs: readonly DocRef[]): DocRefCheck[] {
    return validateDocRefs(this.projectRoot, docRefs);
  }

  async listModules(status?: string): Promise<KnowledgeListResult<ArchitectureModule>> {
    const result = this.store.listFileItems<ArchitectureModule>('modules', 'modules', moduleFileSchema, moduleSchema);
    return { errors: result.errors, items: status ? result.items.filter((m) => m.status === status) : result.items };
  }

  async listContracts(status?: string): Promise<KnowledgeListResult<ArchitectureContract>> {
    const result = this.store.listFileItems<ArchitectureContract>('contracts', 'contracts', contractFileSchema, contractSchema);
    return { errors: result.errors, items: status ? result.items.filter((c) => c.status === status) : result.items };
  }

  async listRules(opts: { status?: string; mode?: string } = {}): Promise<KnowledgeListResult<ArchitectureRule>> {
    const result = this.store.listFileItems<ArchitectureRule>('rules', 'rules', ruleFileSchema, ruleSchema);
    let items = result.items;
    if (opts.status) items = items.filter((r) => r.status === opts.status);
    if (opts.mode) items = items.filter((r) => r.mode === opts.mode);
    return { items, errors: result.errors };
  }

  listProposals(filter: { status?: string; kind?: string; decision?: string } = {}): KnowledgeListResult<ArchitectureProposal> & {
    etags: Record<string, string>;
  } {
    const items: ArchitectureProposal[] = [];
    const errors: Array<{ file: string; message: string }> = [];
    const etags: Record<string, string> = {};
    for (const name of this.store.listYamlNames('proposals')) {
      try {
        const file = this.store.filePath('proposals', name);
        const parsed = this.store.readYamlFile<unknown>(file);
        if (!parsed) continue;
        const proposal = parseSchema(proposalSchema, parsed.value, name);
        if (filter.status && proposal.status !== filter.status) continue;
        if (filter.kind && proposal.kind !== filter.kind) continue;
        if (filter.decision && proposal.review.decision !== filter.decision) continue;
        items.push(proposal);
        etags[proposal.id] = parsed.etag;
      } catch (err) {
        errors.push({ file: name, message: err instanceof Error ? err.message : String(err) });
      }
    }
    items.sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
    return { items, errors, etags };
  }

  async getProposal(id: string): Promise<{ proposal: ArchitectureProposal; etag: string }> {
    this.assertId(id);
    const file = this.store.idPath('proposals', id);
    const parsed = this.store.readYamlFile<unknown>(file);
    if (!parsed) throw new ArchitectureError('proposal-not-found', 404, 'Proposal not found');
    try {
      return { proposal: parseSchema(proposalSchema, parsed.value, 'proposal'), etag: parsed.etag };
    } catch (err) {
      throw new ArchitectureError('yaml-invalid', 400, err instanceof Error ? err.message : String(err));
    }
  }

  currentTargetValue(proposal: ArchitectureProposal): Record<string, unknown> | null {
    const value = proposal.proposedValue;
    const rawId =
      (typeof value.id === 'string' && value.id) ||
      (proposal.targetRef ? proposal.targetRef : '');
    if (proposal.kind === 'module' || proposal.kind === 'contract' || proposal.kind === 'rule') {
      const id = rawId.replace(/^(?:module|contract|rule):/, '');
      if (!id) return null;
      try {
        if (proposal.kind === 'module') {
          const parsed = this.store.readYamlFile<{ modules?: ArchitectureModule[] }>(this.store.idPath('modules', id));
          return (parsed?.value?.modules?.find((m) => m.id === id) as unknown as Record<string, unknown>) ?? null;
        }
        if (proposal.kind === 'contract') {
          const parsed = this.store.readYamlFile<{ contracts?: ArchitectureContract[] }>(this.store.idPath('contracts', id));
          return (parsed?.value?.contracts?.find((c) => c.id === id) as unknown as Record<string, unknown>) ?? null;
        }
        const parsed = this.store.readYamlFile<{ rules?: ArchitectureRule[] }>(this.store.idPath('rules', id));
        return (parsed?.value?.rules?.find((r) => r.id === id) as unknown as Record<string, unknown>) ?? null;
      } catch {
        return null;
      }
    }
    return null;
  }

  async createProposal(input: CreateProposalInput): Promise<{ proposal: ArchitectureProposal; etag: string }> {
    return this.withLock(async () => {
      const now = nowIso();
      const source = input.source ?? 'human';
      if (source === 'ai-review') {
        if (!input.model || !input.promptVersion || !input.snapshotId) {
          invalid('ai-review proposals require model, promptVersion, and snapshotId');
        }
      }
      const id = input.id ? this.assertId(input.id) : `prop-${randomUUID()}`;
      const file = this.store.idPath('proposals', id);
      if (this.store.readRaw(file)) invalid('proposal id already exists');
      const proposal: ArchitectureProposal = {
        schemaVersion: 1,
        id,
        projectId: this.projectId,
        kind: input.kind,
        status: source === 'ai-review' ? 'inferred' : 'proposed',
        title: input.title,
        summary: input.summary ?? '',
        targetRef: input.targetRef ?? null,
        proposedValue: input.proposedValue ?? {},
        rationale: input.rationale ?? '',
        evidenceRefs: input.evidenceRefs ?? [],
        docRefs: input.docRefs ?? [],
        source,
        ...(input.model ? { model: input.model } : {}),
        ...(input.promptVersion ? { promptVersion: input.promptVersion } : {}),
        ...(input.snapshotId ? { snapshotId: input.snapshotId } : {}),
        review: { decision: 'pending', actor: null, at: null },
        revision: 1,
        createdAt: now,
        updatedAt: now,
      };
      let valid: ArchitectureProposal;
      try {
        valid = parseSchema(proposalSchema, proposal, 'proposal');
      } catch (err) {
        throw new ArchitectureError('invalid-input', 400, err instanceof Error ? err.message : String(err));
      }
      const written = this.store.writeYamlAtomic(file, valid, { expectedEtag: null });
      return { proposal: valid, etag: written.etag };
    });
  }

  async updateProposal(id: string, input: UpdateProposalInput): Promise<{ proposal: ArchitectureProposal; etag: string }> {
    return this.withLock(async () => {
      this.assertId(id);
      const current = await this.getProposal(id);
      if (current.proposal.review.decision !== 'pending') invalid('only pending proposals can be edited', 'yaml-revision-conflict');
      if (input.actor?.authType === 'project-token' && current.proposal.source !== 'mcp') {
        throw new ArchitectureError('forbidden-approval', 403, 'Project token can only edit proposals it created');
      }
      const expected = input.etag ?? null;
      if (expected !== null && expected !== current.etag) {
        throw new ArchitectureError('yaml-revision-conflict', 409, `etag mismatch (current=${current.etag})`);
      }
      const now = nowIso();
      const merged: ArchitectureProposal = {
        ...current.proposal,
        title: input.title ?? current.proposal.title,
        summary: input.summary ?? current.proposal.summary,
        proposedValue: input.proposedValue ?? current.proposal.proposedValue,
        rationale: input.rationale ?? current.proposal.rationale,
        docRefs: input.docRefs ?? current.proposal.docRefs,
        evidenceRefs: input.evidenceRefs ?? current.proposal.evidenceRefs,
        revision: current.proposal.revision + 1,
        updatedAt: now,
      };
      let valid: ArchitectureProposal;
      try {
        valid = parseSchema(proposalSchema, merged, 'proposal');
      } catch (err) {
        throw new ArchitectureError('invalid-input', 400, err instanceof Error ? err.message : String(err));
      }
      const file = this.store.idPath('proposals', id);
      const written = this.store.writeYamlAtomic(file, valid, { expectedEtag: current.etag });
      return { proposal: valid, etag: written.etag };
    });
  }

  async decideProposal(id: string, input: DecideProposalInput): Promise<{
    proposal: ArchitectureProposal;
    writtenFiles?: string[];
    etag: string;
  }> {
    return this.withLock(async () => {
      this.assertId(id);
      const current = await this.getProposal(id);
      if (current.proposal.review.decision !== 'pending') {
        throw new ArchitectureError('yaml-revision-conflict', 409, 'proposal already decided');
      }
      if (input.etag !== undefined && input.etag !== null && input.etag !== current.etag) {
        throw new ArchitectureError('yaml-revision-conflict', 409, `etag mismatch (current=${current.etag})`);
      }
      if (input.actor.authType === 'project-token') {
        throw new ArchitectureError('forbidden-approval', 403, 'project token cannot decide proposals');
      }
      const now = nowIso();
      const actor = normalizeActorInput(input.actor, this.projectId, 'system');
      actor.at = now;
      const writtenFiles: string[] = [];
      let status: ArchitectureProposal['status'] = current.proposal.status;
      let target: Partial<ArchitectureProposal> = {};
      if (input.decision === 'accept') {
        if (current.proposal.docRefs.length === 0) invalid('docRefs are required to accept a proposal', 'doc-ref-required');
        const written = this.applyAcceptedProposal(current.proposal, actor, now);
        writtenFiles.push(...written);
        status = 'approved';
        target = { review: { decision: 'accepted', actor, at: now, ...(input.note ? { note: input.note } : {}) } };
      } else if (input.decision === 'reject') {
        status = 'deprecated';
        target = { review: { decision: 'rejected', actor, at: now, ...(input.note ? { note: input.note } : {}) } };
      } else {
        status = 'proposed';
        target = { review: { decision: 'deferred', actor, at: now, ...(input.note ? { note: input.note } : {}) } };
      }
      const proposal: ArchitectureProposal = {
        ...current.proposal,
        ...target,
        status,
        revision: current.proposal.revision + 1,
        updatedAt: now,
      };
      let valid: ArchitectureProposal;
      try {
        valid = parseSchema(proposalSchema, proposal, 'proposal');
      } catch (err) {
        throw new ArchitectureError('invalid-input', 400, err instanceof Error ? err.message : String(err));
      }
      const written = this.store.writeYamlAtomic(this.store.idPath('proposals', id), valid, {
        expectedEtag: current.etag,
      });
      return { proposal: valid, ...(writtenFiles.length ? { writtenFiles } : {}), etag: written.etag };
    });
  }

  private applyAcceptedProposal(proposal: ArchitectureProposal, actor: ActorRef, now: string): string[] {
    const value = proposal.proposedValue;
    if (proposal.kind === 'module') {
      const merged = { ...value, status: 'approved', docRefs: (value.docRefs as DocRef[] | undefined)?.length ? value.docRefs : proposal.docRefs } as Record<string, unknown>;
      const id = String(merged.id ?? proposal.targetRef ?? '').replace(/^module:/, '');
      if (!id) invalid('module proposal needs id or targetRef');
      const existingFile = this.store.idPath('modules', id);
      const existing = this.store.readYamlFile<{ modules?: ArchitectureModule[] }>(existingFile);
      const old = existing?.value?.modules?.find((m) => m.id === id);
      const module: ArchitectureModule = parseSchema(moduleSchema, {
        ...merged,
        schemaVersion: 1,
        id,
        ...(old ? { createdAt: old.createdAt, revision: old.revision + 1 } : { createdAt: now, updatedAt: now, revision: 1 }),
        updatedAt: now,
      }, 'module');
      const modules = [...(existing?.value?.modules ?? []).filter((m) => m.id !== id), module];
      this.store.writeYamlAtomic(existingFile, { schemaVersion: 1, modules }, {});
      return [`.weave/architecture/modules/${encodeIdForFile(id)}.yaml`];
    }
    if (proposal.kind === 'contract') {
      const merged = { ...value, status: 'approved', docRefs: (value.docRefs as DocRef[] | undefined)?.length ? value.docRefs : proposal.docRefs } as Record<string, unknown>;
      const id = String(merged.id ?? proposal.targetRef ?? '').replace(/^contract:/, '');
      if (!id) invalid('contract proposal needs id or targetRef');
      const existingFile = this.store.idPath('contracts', id);
      const existing = this.store.readYamlFile<{ contracts?: ArchitectureContract[] }>(existingFile);
      const old = existing?.value?.contracts?.find((c) => c.id === id);
      const contract: ArchitectureContract = parseSchema(contractSchema, {
        ...merged,
        schemaVersion: 1,
        id,
        ...(old ? { createdAt: old.createdAt, revision: old.revision + 1 } : { createdAt: now, updatedAt: now, revision: 1 }),
        updatedAt: now,
      }, 'contract');
      const contracts = [...(existing?.value?.contracts ?? []).filter((c) => c.id !== id), contract];
      this.store.writeYamlAtomic(existingFile, { schemaVersion: 1, contracts }, {});
      return [`.weave/architecture/contracts/${encodeIdForFile(id)}.yaml`];
    }
    if (proposal.kind === 'rule') {
      const rawRule = (value.rule && typeof value.rule === 'object' ? value.rule : value) as Record<string, unknown>;
      const ruleDocRefs = rawRule.docRefs as DocRef[] | undefined;
      const merged: Record<string, unknown> = {
        ...rawRule,
        status: 'approved',
        docRefs: ruleDocRefs?.length ? ruleDocRefs : proposal.docRefs,
        owner: typeof rawRule.owner === 'string' ? rawRule.owner : proposal.source,
      };
      const id = String(merged.id ?? proposal.targetRef ?? '').replace(/^rule:/, '');
      if (!id) invalid('rule proposal needs id or targetRef');
      const existingFile = this.store.idPath('rules', id);
      const existing = this.store.readYamlFile<{ rules?: ArchitectureRule[] }>(existingFile);
      const old = existing?.value?.rules?.find((r) => r.id === id);
      const rule: ArchitectureRule = parseSchema(ruleSchema, {
        ...merged,
        schemaVersion: 1,
        id,
        ...(old ? { createdAt: old.createdAt, revision: old.revision + 1 } : { createdAt: now, updatedAt: now, revision: 1 }),
        updatedAt: now,
      }, 'rule');
      const rules = [...(existing?.value?.rules ?? []).filter((r) => r.id !== id), rule];
      this.store.writeYamlAtomic(existingFile, { schemaVersion: 1, rules }, {});
      return [`.weave/architecture/rules/${encodeIdForFile(id)}.yaml`];
    }
    if (proposal.kind === 'exception') {
      const exception = this.createExceptionUnlocked({
        ruleId: String(value.ruleId ?? ''),
        scope: (value.scope ?? {}) as ExceptionScope,
        reason: String(value.reason ?? proposal.summary),
        expiresAt: (value.expiresAt === undefined ? null : value.expiresAt) as string | null,
        actor,
      });
      void exception;
      return [];
    }
    if (proposal.kind === 'decision-ref') {
      const existing = this.store.readYamlFile<{ schemaVersion: 1; decisions: DecisionIndexEntry[] }>(this.store.decisionsPath());
      const entry = parseSchema(
        decisionIndexSchema,
        {
          schemaVersion: 1,
          decisions: [
            ...(existing?.value?.decisions ?? []),
            {
              id: String(value.id ?? proposal.id),
              title: String(value.title ?? proposal.title),
              docRef: (value.docRef as DocRef | undefined) ?? proposal.docRefs[0],
              status: 'approved',
              relatedRuleIds: Array.isArray(value.relatedRuleIds) ? value.relatedRuleIds : [],
              relatedModuleIds: Array.isArray(value.relatedModuleIds) ? value.relatedModuleIds : [],
              revision: 1,
            },
          ],
        },
        'decisions',
      );
      this.store.writeYamlAtomic(this.store.decisionsPath(), entry, {});
      return ['.weave/architecture/decisions/index.yaml'];
    }
    return [];
  }

  async listExceptions(ruleId?: string): Promise<KnowledgeListResult<ArchitectureException>> {
    const result = this.store.listFileItems<ArchitectureException>('exceptions', 'exceptions', exceptionSchema, exceptionSchema);
    return { errors: result.errors, items: ruleId ? result.items.filter((e) => e.ruleId === ruleId) : result.items };
  }

  async listDecisions(): Promise<KnowledgeListResult<DecisionIndexEntry>> {
    const parsed = this.store.readYamlFile<unknown>(this.store.decisionsPath());
    if (!parsed) return { items: [], errors: [] };
    try {
      const value = parseSchema(decisionIndexSchema, parsed.value, 'decisions');
      return { items: value.decisions, errors: [] };
    } catch (err) {
      return { items: [], errors: [{ file: 'decisions/index.yaml', message: err instanceof Error ? err.message : String(err) }] };
    }
  }

  private createExceptionUnlocked(input: GrantExceptionInput): ArchitectureException {
    if (input.ruleId.trim() === '') invalid('ruleId is required');
    if (!Array.isArray(input.scope)) {
      const scope = input.scope ?? {};
      const dims = [scope.modules, scope.files, scope.symbols];
      const nonEmpty = dims.filter((d) => Array.isArray(d) && d.length > 0).length;
      const hasValidArray = dims.every((d) => d === undefined || (Array.isArray(d) && d.every((x) => typeof x === 'string' && x.length > 0)));
      if (nonEmpty === 0 || !hasValidArray) invalid('exception scope must have at least one non-empty dimension');
    }
    if (!input.expiresAt && input.expiresAt !== null) invalid('expiresAt is required (ISO string or null)');
    if (input.expiresAt !== null) {
      if (Number.isNaN(Date.parse(input.expiresAt))) invalid('expiresAt must be an ISO date string or null');
    }
    const now = nowIso();
    const actor = normalizeActorInput(input.actor, this.projectId, 'system');
    actor.at = now;
    const id = input.id ? this.assertId(input.id) : `exc-${randomUUID()}`;
    const exception: ArchitectureException = {
      schemaVersion: 1,
      id,
      projectId: this.projectId,
      ruleId: input.ruleId,
      scope: input.scope,
      reason: input.reason,
      status: 'approved',
      approval: actor,
      expiresAt: input.expiresAt,
      revokedAt: null,
      revokedBy: null,
      revision: 1,
      createdAt: now,
      updatedAt: now,
    };
    let valid: ArchitectureException;
    try {
      valid = parseSchema(exceptionSchema, exception, 'exception');
    } catch (err) {
      throw new ArchitectureError('invalid-input', 400, err instanceof Error ? err.message : String(err));
    }
    this.store.writeYamlAtomic(this.store.idPath('exceptions', id), valid, { expectedEtag: null });
    return valid;
  }

  async grantException(input: GrantExceptionInput): Promise<{ exception: ArchitectureException; etag: string }> {
    return this.withLock(() => {
      const exception = this.createExceptionUnlocked(input);
      const file = this.store.idPath('exceptions', exception.id);
      const raw = this.store.readRaw(file);
      return { exception, etag: raw?.etag ?? '' };
    });
  }

  async revokeException(id: string, actorInput: Partial<ActorRef>, etag?: string | null): Promise<{ exception: ArchitectureException; etag: string }> {
    return this.withLock(() => {
      this.assertId(id);
      const file = this.store.idPath('exceptions', id);
      const parsed = this.store.readYamlFile<unknown>(file);
      if (!parsed) throw new ArchitectureError('exception-not-found', 404, 'Exception not found');
      const existing = parseSchema(exceptionSchema, parsed.value, 'exception');
      if (etag !== undefined && etag !== null && etag !== parsed.etag) {
        throw new ArchitectureError('yaml-revision-conflict', 409, `etag mismatch (current=${parsed.etag})`);
      }
      if (existing.revokedAt) throw new ArchitectureError('yaml-revision-conflict', 409, 'exception already revoked');
      const now = nowIso();
      const actor = normalizeActorInput(actorInput, this.projectId, 'system');
      actor.at = now;
      const exception: ArchitectureException = {
        ...existing,
        status: 'deprecated',
        revokedAt: now,
        revokedBy: actor,
        revision: existing.revision + 1,
        updatedAt: now,
      };
      const written = this.store.writeYamlAtomic(file, exception, { expectedEtag: parsed.etag });
      return { exception, etag: written.etag };
    });
  }
}
