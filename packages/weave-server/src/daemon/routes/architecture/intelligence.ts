import type { IncomingMessage, ServerResponse } from 'node:http';
import type { AuthType } from '@weavecode/core';
import type { WeaveServerDeps } from '../../server.js';
import { readBody, sendJson } from '../../http.js';
import { callerAuthType } from '../../caller-scope.js';
import { ArchitectureError } from '../../architecture/service.js';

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

function queryRecord(url: URL): Record<string, string | null> {
  const out: Record<string, string | null> = {};
  for (const [key, value] of url.searchParams.entries()) out[key] = value;
  return out;
}

export async function handleArchitectureIntelligenceRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  deps: WeaveServerDeps,
  projectId: number,
  suffix: string,
  url: URL,
): Promise<boolean> {
  const service = deps.architecture!;
  const method = req.method ?? 'GET';

  if (suffix === '/runtime-evidence' && method === 'POST') {
    const authType: AuthType = callerAuthType() ?? 'local-token';
    if (authType === 'project-token') {
      throw new ArchitectureError('forbidden-direct-write', 403, 'Project token must submit runtime evidence proposals for approval');
    }
    const body = await parseJsonBody(req);
    sendJson(res, 200, await service.workspaceOps.ingestRuntimeEvidence(projectId, body));
    return true;
  }
  if (suffix === '/runtime-evidence/proposals' && method === 'POST') {
    const body = await parseJsonBody(req);
    const authType: AuthType = callerAuthType() ?? 'local-token';
    sendJson(res, 201, await service.workspaceOps.proposeRuntimeEvidence(projectId, body, authType));
    return true;
  }
  if (suffix === '/runtime-evidence/proposals' && method === 'GET') {
    sendJson(res, 200, await service.workspaceOps.listRuntimeEvidenceProposals(projectId, queryRecord(url)));
    return true;
  }
  const runtimeDecideMatch = suffix.match(/^\/runtime-evidence\/proposals\/([^/]+)\/decide$/);
  if (runtimeDecideMatch && method === 'POST') {
    const body = await parseJsonBody(req);
    const authType: AuthType = callerAuthType() ?? 'local-token';
    sendJson(
      res,
      200,
      await service.workspaceOps.decideRuntimeEvidenceProposal(
        projectId,
        decodeURIComponent(runtimeDecideMatch[1]!),
        body,
        authType,
      ),
    );
    return true;
  }
  if (suffix === '/health' && method === 'GET') {
    sendJson(res, 200, await service.workspaceOps.health(projectId, queryRecord(url)));
    return true;
  }
  if (suffix === '/map' && method === 'GET') {
    sendJson(res, 200, await service.workspaceOps.map(projectId, queryRecord(url)));
    return true;
  }
  if (suffix === '/audit-outcomes' && method === 'GET') {
    sendJson(res, 200, await service.workspaceOps.auditOutcomes(projectId, queryRecord(url)));
    return true;
  }
  if (suffix === '/change-context' && method === 'GET') {
    sendJson(res, 200, await service.changeContext(projectId, queryRecord(url)));
    return true;
  }
  if (suffix === '/explore' && method === 'POST') {
    const body = await parseJsonBody(req);
    sendJson(res, 200, await service.explore(projectId, body));
    return true;
  }
  if (suffix === '/impact' && method === 'POST') {
    const body = await parseJsonBody(req);
    sendJson(res, 200, await service.impact(projectId, body));
    return true;
  }
  const evidenceMatch = suffix.match(/^\/evidence\/([^/]+)$/);
  if (evidenceMatch && method === 'GET') {
    sendJson(res, 200, await service.evidenceById(projectId, decodeURIComponent(evidenceMatch[1]!)));
    return true;
  }
  if (suffix === '/semantic-review' && method === 'POST') {
    const body = await parseJsonBody(req);
    const authType: AuthType = callerAuthType() ?? 'local-token';
    sendJson(
      res,
      202,
      await service.enqueueSemanticReview(
        projectId,
        { targets: body.targets, forceRefresh: body.forceRefresh },
        { authType, at: new Date().toISOString() },
      ),
    );
    return true;
  }
  if (suffix === '/semantic-review/jobs' && method === 'GET') {
    sendJson(res, 200, await service.semanticReviewJobs(projectId, queryRecord(url)));
    return true;
  }
  const cancelMatch = suffix.match(/^\/semantic-review\/jobs\/([^/]+)\/cancel$/);
  if (cancelMatch && method === 'POST') {
    sendJson(res, 200, await service.cancelSemanticReviewJob(projectId, decodeURIComponent(cancelMatch[1]!)));
    return true;
  }
  const jobMatch = suffix.match(/^\/semantic-review\/jobs\/([^/]+)$/);
  if (jobMatch && method === 'GET') {
    sendJson(res, 200, await service.semanticReviewJob(projectId, decodeURIComponent(jobMatch[1]!)));
    return true;
  }
  return false;
}
