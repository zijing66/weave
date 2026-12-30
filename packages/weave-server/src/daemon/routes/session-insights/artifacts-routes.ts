import { statSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { WeaveServerDeps } from '../../server.js';
import { sendJson } from '../../http.js';
import { readDaemonSettingsSync } from '../../settings.js';
import { DEFAULT_ARTIFACTS_SETTINGS } from '../../settings/schema.js';
import { latestHarnessOf, projectOfSession } from './context.js';
import { projectInScope } from '../../caller-scope.js';
import { sendFileDownload } from '../../file-response.js';
import { readSessionPreviewFile } from './session-files.js';

function artifactExtensions(): string[] {
  return readDaemonSettingsSync().artifacts?.extensions ?? DEFAULT_ARTIFACTS_SETTINGS.extensions;
}

export async function handleSessionArtifactRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  deps: WeaveServerDeps,
  pathname: string,
  url: URL,
): Promise<boolean> {
  const artifactsMatch = pathname.match(/^\/sessions\/([^/]+)\/artifacts$/);
  if (artifactsMatch && req.method === 'GET') {
    const sessionId = decodeURIComponent(artifactsMatch[1]!);
    const project = projectOfSession(res, deps, sessionId);
    if (!project) return true;
    if (!deps.sessionArtifacts) {
      sendJson(res, 503, { error: 'Session artifacts unavailable' });
      return true;
    }
    const harness = await latestHarnessOf(deps, sessionId);
    const includeHistory = url.searchParams.get('history') === '1';
    const result = deps.sessionArtifacts.list({
      sessionId,
      project,
      harness,
      extensions: artifactExtensions(),
      includeHistory,
    });
    if (includeHistory) {
      sendJson(res, 200, {
        ...result,
        history: result.items.filter((item) => item.status === 'archived'),
        items: result.items.filter((item) => item.status === 'active'),
      });
    } else {
      sendJson(res, 200, { ...result, items: result.items.filter((item) => item.status === 'active') });
    }
    return true;
  }

  const detailMatch = pathname.match(/^\/sessions\/([^/]+)\/artifacts\/([^/]+)$/);
  if (detailMatch && req.method === 'GET') {
    const sessionId = decodeURIComponent(detailMatch[1]!);
    if (!projectOfSession(res, deps, sessionId)) return true;
    if (!deps.sessionArtifacts) {
      sendJson(res, 503, { error: 'Session artifacts unavailable' });
      return true;
    }
    const detail = deps.sessionArtifacts.detail(sessionId, decodeURIComponent(detailMatch[2]!));
    if (!detail) {
      sendJson(res, 404, { error: 'Artifact not found' });
      return true;
    }
    sendJson(res, 200, detail);
    return true;
  }

  const fileMatch = pathname.match(/^\/sessions\/([^/]+)\/artifacts\/([^/]+)\/file$/);
  if (fileMatch && req.method === 'GET') {
    const sessionId = decodeURIComponent(fileMatch[1]!);
    const project = projectOfSession(res, deps, sessionId);
    if (!project) return true;
    if (!projectInScope(project.id)) {
      sendJson(res, 403, { error: 'project outside the sharing scope of this peer' });
      return true;
    }
    if (!deps.sessionArtifacts) {
      sendJson(res, 503, { error: 'Session artifacts unavailable' });
      return true;
    }
    const artifact = deps.sessionArtifacts.getArtifact(sessionId, decodeURIComponent(fileMatch[2]!));
    if (!artifact) {
      sendJson(res, 404, { error: 'Artifact not found' });
      return true;
    }
    try {
      if (!statSync(artifact.path).isFile()) {
        sendJson(res, 404, { error: 'Artifact file not found' });
        return true;
      }
    } catch {
      sendJson(res, 404, { error: 'Artifact file not found' });
      return true;
    }
    if (url.searchParams.get('dl') === '1') {
      sendFileDownload(req, res, artifact.path, artifact.name);
      return true;
    }
    await readSessionPreviewFile(req, res, artifact.path);
    return true;
  }

  const openMatch = pathname.match(/^\/sessions\/([^/]+)\/artifacts\/([^/]+)\/open-folder$/);
  if (openMatch && req.method === 'POST') {
    const sessionId = decodeURIComponent(openMatch[1]!);
    if (!projectOfSession(res, deps, sessionId)) return true;
    if (!deps.sessionArtifacts) {
      sendJson(res, 503, { error: 'Session artifacts unavailable' });
      return true;
    }
    const artifact = deps.sessionArtifacts.getArtifact(sessionId, decodeURIComponent(openMatch[2]!));
    if (!artifact) {
      sendJson(res, 404, { error: 'Artifact not found' });
      return true;
    }
    try {
      statSync(artifact.path);
    } catch {
      sendJson(res, 404, { error: 'Artifact file not found' });
      return true;
    }
    const { revealInExplorer } = await import('../../opener/facade.js');
    await revealInExplorer(artifact.path);
    sendJson(res, 200, { ok: true });
    return true;
  }

  return false;
}
