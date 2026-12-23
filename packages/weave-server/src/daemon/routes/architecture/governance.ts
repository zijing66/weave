import type { IncomingMessage, ServerResponse } from 'node:http';
import type { AuthType, DocRef, ExceptionScope, ProposalKind } from '@weavecode/core';
import type { WeaveServerDeps } from '../../server.js';
import { readBody, sendJson } from '../../http.js';
import { callerAuthType } from '../../caller-scope.js';
import { ArchitectureError } from '../../architecture/service.js';
import { activeExceptionsSummary } from '../../architecture/rules/engine.js';
import { encodeCursor, decodeCursor } from '../../architecture/persistence/query.js';

async function parseJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  let raw = '';
  try {
    raw = await readBody(req);
  } catch {
    throw new ArchitectureError('invalid-input', 400, 'Invalid request body');
  }
  if (!raw.trim()) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('body must be object');
    return parsed as Record<string, unknown>;
  } catch {
    throw new ArchitectureError('invalid-input', 400, 'Invalid JSON body');
  }
}

function actorFor(projectId: number) {
  const authType: AuthType = callerAuthType() ?? 'local-token';
  return { authType, projectId, at: new Date().toISOString() };
}

function etagOf(req: IncomingMessage, body: Record<string, unknown>): string | null | undefined {
  if (typeof body.etag === 'string') return body.etag;
  const header = req.headers?.['if-match'];
  if (typeof header === 'string' && header.trim()) return header.trim().replace(/^W\//, '').replace(/^"|"$/g, '');
  return undefined;
}

function page<T>(items: T[], url: URL): { items: T[]; nextCursor: string | null } {
  const limitRaw = Number(url.searchParams.get('limit') ?? 50);
  const limit = Number.isInteger(limitRaw) && limitRaw > 0 ? Math.min(limitRaw, 200) : 50;
  const cursor = decodeCursor(url.searchParams.get('cursor'));
  const offset = cursor && typeof cursor.o === 'number' && cursor.o >= 0 ? Math.floor(cursor.o) : 0;
  const slice = items.slice(offset, offset + limit);
  const nextOffset = offset + slice.length;
  return { items: slice, nextCursor: nextOffset < items.length ? encodeCursor({ o: nextOffset }) : null };
}

const PROPOSAL_KINDS: ProposalKind[] = ['module', 'contract', 'rule', 'decision-ref', 'exception', 'reword', 'doc-sync'];

export async function handleArchitectureGovernanceRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  deps: WeaveServerDeps,
  projectId: number,
  suffix: string,
  url: URL,
): Promise<boolean> {
  const service = deps.architecture!;
  const method = req.method ?? 'GET';

  if (suffix === '/modules' && method === 'GET') {
    const knowledge = await service.knowledgeFor(projectId);
    const result = await knowledge.listModules(url.searchParams.get('status') ?? undefined);
    sendJson(res, 200, { modules: result.items, warnings: result.errors });
    return true;
  }
  const moduleMatch = suffix.match(/^\/modules\/([^/]+)$/);
  if (moduleMatch && method === 'GET') {
    const knowledge = await service.knowledgeFor(projectId);
    const moduleId = decodeURIComponent(moduleMatch[1]!);
    const result = await knowledge.listModules();
    const module = result.items.find((m) => m.id === moduleId);
    if (!module) throw new ArchitectureError('module-not-found', 404, 'Module not found');
    const contracts = (await knowledge.listContracts()).items.filter(
      (c) => ('moduleId' in c.spec && c.spec.moduleId === moduleId) || c.spec.kind === 'no-cycle' && c.spec.modules.includes(moduleId),
    );
    const raw = knowledge.store.readRaw(knowledge.store.idPath('modules', moduleId));
    const dependencies = await service.dependencies(projectId, {
      groupBy: 'module',
      moduleId,
      direction: 'both',
      workspaceId: url.searchParams.get('workspaceId'),
    });
    const target = `module:${moduleId}`;
    const incoming = dependencies.edges.filter((edge) => edge.to === target);
    const outgoing = dependencies.edges.filter((edge) => edge.from === target);
    sendJson(res, 200, {
      module,
      contracts,
      incoming,
      outgoing,
      decisionRefs: module.decisionRefs,
      evidenceRefs: module.evidenceRefs,
      yamlEtag: raw?.etag ?? null,
    });
    return true;
  }
  if (suffix === '/contracts' && method === 'GET') {
    const knowledge = await service.knowledgeFor(projectId);
    const result = await knowledge.listContracts(url.searchParams.get('status') ?? undefined);
    sendJson(res, 200, { contracts: result.items, warnings: result.errors });
    return true;
  }
  if (suffix === '/rules' && method === 'GET') {
    const knowledge = await service.knowledgeFor(projectId);
    const result = await knowledge.listRules({
      status: url.searchParams.get('status') ?? undefined,
      mode: url.searchParams.get('mode') ?? undefined,
    });
    sendJson(res, 200, { rules: result.items, warnings: result.errors });
    return true;
  }
  if (suffix === '/decisions' && method === 'GET') {
    const knowledge = await service.knowledgeFor(projectId);
    const result = await knowledge.listDecisions();
    sendJson(res, 200, { decisions: result.items, warnings: result.errors });
    return true;
  }
  if (suffix === '/proposals' && method === 'GET') {
    const knowledge = await service.knowledgeFor(projectId);
    const result = knowledge.listProposals({
      status: url.searchParams.get('status') ?? undefined,
      kind: url.searchParams.get('kind') ?? undefined,
      decision: url.searchParams.get('decision') ?? undefined,
    });
    const paged = page(result.items, url);
    sendJson(res, 200, { proposals: paged.items, nextCursor: paged.nextCursor, warnings: result.errors });
    return true;
  }
  if (suffix === '/proposals' && method === 'POST') {
    const body = await parseJsonBody(req);
    const knowledge = await service.knowledgeFor(projectId);
    const kind = String(body.kind ?? '');
    if (!PROPOSAL_KINDS.includes(kind as ProposalKind)) invalid('invalid proposal kind');
    const authType = callerAuthType();
    const requestedSource = body.source === 'ai-review' ? 'ai-review' : body.source === 'mcp' ? 'mcp' : 'human';
    const source = authType === 'project-token' ? 'mcp' : requestedSource;
    const created = await knowledge.createProposal({
      kind: kind as ProposalKind,
      title: String(body.title ?? ''),
      summary: typeof body.summary === 'string' ? body.summary : '',
      targetRef: typeof body.targetRef === 'string' ? body.targetRef : null,
      proposedValue:
        body.proposedValue && typeof body.proposedValue === 'object' && !Array.isArray(body.proposedValue)
          ? (body.proposedValue as Record<string, unknown>)
          : {},
      rationale: typeof body.rationale === 'string' ? body.rationale : '',
      docRefs: Array.isArray(body.docRefs) ? (body.docRefs as DocRef[]) : [],
      evidenceRefs: Array.isArray(body.evidenceRefs) ? (body.evidenceRefs as never) : [],
      source,
      model: typeof body.model === 'string' ? body.model : undefined,
      promptVersion: typeof body.promptVersion === 'string' ? body.promptVersion : undefined,
      snapshotId: typeof body.snapshotId === 'string' ? body.snapshotId : undefined,
      actor: actorFor(projectId),
    });
    sendJson(res, 201, { proposal: created.proposal, etag: created.etag });
    return true;
  }
  const proposalMatch = suffix.match(/^\/proposals\/([^/]+)$/);
  if (proposalMatch && method === 'GET') {
    const knowledge = await service.knowledgeFor(projectId);
    const prop = await knowledge.getProposal(decodeURIComponent(proposalMatch[1]!));
    sendJson(res, 200, { ...prop, currentValue: knowledge.currentTargetValue(prop.proposal) });
    return true;
  }
  if (proposalMatch && method === 'PATCH') {
    const body = await parseJsonBody(req);
    const knowledge = await service.knowledgeFor(projectId);
    const updated = await knowledge.updateProposal(decodeURIComponent(proposalMatch[1]!), {
      title: typeof body.title === 'string' ? body.title : undefined,
      summary: typeof body.summary === 'string' ? body.summary : undefined,
      proposedValue:
        body.proposedValue && typeof body.proposedValue === 'object' && !Array.isArray(body.proposedValue)
          ? (body.proposedValue as Record<string, unknown>)
          : undefined,
      rationale: typeof body.rationale === 'string' ? body.rationale : undefined,
      docRefs: Array.isArray(body.docRefs) ? (body.docRefs as DocRef[]) : undefined,
      evidenceRefs: Array.isArray(body.evidenceRefs) ? (body.evidenceRefs as never) : undefined,
      etag: etagOf(req, body),
      actor: actorFor(projectId),
    });
    sendJson(res, 200, updated);
    return true;
  }
  const decideMatch = suffix.match(/^\/proposals\/([^/]+)\/decide$/);
  if (decideMatch && method === 'POST') {
    const body = await parseJsonBody(req);
    const decision = String(body.decision ?? '');
    if (decision !== 'accept' && decision !== 'reject' && decision !== 'defer') invalid('decision must be accept/reject/defer');
    const knowledge = await service.knowledgeFor(projectId);
    const result = await knowledge.decideProposal(decodeURIComponent(decideMatch[1]!), {
      decision,
      note: typeof body.note === 'string' ? body.note : undefined,
      etag: etagOf(req, body),
      actor: actorFor(projectId),
    });
    sendJson(res, 200, result);
    return true;
  }
  if (suffix === '/review' && method === 'GET') {
    const knowledge = await service.knowledgeFor(projectId);
    const statusParam = url.searchParams.get('status');
    const decision = statusParam === 'all' ? undefined : (statusParam ?? 'pending');
    const proposals = knowledge.listProposals({ decision }).items;
    const type = url.searchParams.get('type');
    const items = proposals
      .filter((p) => !type || p.kind === type || (type === 'doc-sync' && p.kind === 'doc-sync'))
      .map((p) => ({
        id: p.id,
        type: p.kind,
        status: p.review.decision,
        summary: p.summary || p.title,
        source: p.source,
        docRefs: p.docRefs,
        createdAt: p.createdAt,
      }));
    const paged = page(items, url);
    sendJson(res, 200, { items: paged.items, nextCursor: paged.nextCursor });
    return true;
  }
  if (suffix === '/check' && method === 'POST') {
    const body = await parseJsonBody(req);
    const result = await service.checkRules(projectId, body);
    const scope = body.scope && typeof body.scope === 'object' ? (body.scope as { files?: unknown[]; modules?: unknown[] }) : null;
    const scopeKind =
      Array.isArray(body.ruleIds) && body.ruleIds.length > 0
        ? 'rules'
        : scope && ((scope.files?.length ?? 0) > 0 || (scope.modules?.length ?? 0) > 0)
          ? 'scoped'
          : 'full';
    if (body.trigger !== 'mcp') {
      await service.workspaceOps.recordAuditCheck(projectId, result, {
        trigger: 'api',
        scopeKind,
        blocked: result.violations.length > 0,
      });
    }
    sendJson(res, 200, result);
    return true;
  }
  if (suffix === '/violations' && method === 'GET') {
    const raw: Record<string, string | null> = {};
    for (const [k, v] of url.searchParams.entries()) raw[k] = v;
    sendJson(res, 200, await service.violations(projectId, raw));
    return true;
  }
  if (suffix === '/exceptions' && method === 'GET') {
    const knowledge = await service.knowledgeFor(projectId);
    const result = await knowledge.listExceptions(url.searchParams.get('ruleId') ?? undefined);
    const status = url.searchParams.get('status');
    const includeInactive = url.searchParams.get('includeInactive') === 'true';
    const items = activeExceptionsSummary(result.items).filter((e) => {
      if (status && e.status !== status) return false;
      return includeInactive || e.active;
    });
    sendJson(res, 200, { exceptions: items, warnings: result.errors });
    return true;
  }
  if (suffix === '/exceptions' && method === 'POST') {
    const body = await parseJsonBody(req);
    if (!Object.prototype.hasOwnProperty.call(body, 'expiresAt')) invalid('expiresAt is required');
    const expiresAt = body.expiresAt === null ? null : String(body.expiresAt);
    const knowledge = await service.knowledgeFor(projectId);
    const result = await knowledge.grantException({
      ruleId: String(body.ruleId ?? ''),
      scope: (body.scope && typeof body.scope === 'object' ? body.scope : {}) as ExceptionScope,
      reason: String(body.reason ?? ''),
      expiresAt,
      actor: actorFor(projectId),
    });
    sendJson(res, 201, { exception: result.exception, etag: result.etag });
    return true;
  }
  const revokeMatch = suffix.match(/^\/exceptions\/([^/]+)\/revoke$/);
  if (revokeMatch && method === 'POST') {
    const body = await parseJsonBody(req);
    const knowledge = await service.knowledgeFor(projectId);
    const result = await knowledge.revokeException(
      decodeURIComponent(revokeMatch[1]!),
      actorFor(projectId),
      etagOf(req, body),
    );
    sendJson(res, 200, result);
    return true;
  }
  if (suffix === '/coverage' && method === 'GET') {
    sendJson(res, 200, await service.queries.architectureCoverage(projectId));
    return true;
  }
  if (suffix === '/semantic-review' && method === 'POST') {
    throw new ArchitectureError('semantic-review-unavailable', 409, 'Semantic review is not available in this build');
  }
  if (suffix === '/semantic-review/jobs' && method === 'GET') {
    sendJson(res, 200, { jobs: [], nextCursor: null });
    return true;
  }
  if (/^\/semantic-review\/jobs\/[^/]+(\/cancel)?$/.test(suffix) && (method === 'GET' || method === 'POST')) {
    throw new ArchitectureError('job-not-found', 404, 'Semantic review job not found');
  }
  return false;
}

function invalid(message: string): never {
  throw new ArchitectureError('invalid-input', 400, message);
}
