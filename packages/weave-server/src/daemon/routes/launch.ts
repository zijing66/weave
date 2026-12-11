import type { IncomingMessage, ServerResponse } from 'node:http';
import { sendJson, readBody } from '../http.js';
import type { WeaveServerDeps } from '../server.js';
import {
  listEntries,
  createEntry,
  updateEntry,
  deleteEntry,
  runEntry,
  stopInstance,
  launchState,
  sandboxCapabilities,
  LaunchError,
  type EntryInput,
} from '../../launch/core.js';

/**
 * launch 条目路由（2026-12-10 计划）：
 * - `/launch/*`：项目 token 即凭证（webhook 豁免段同款；Bearer 头恒时比对，
 *   projectId 只从 token 派生）——项目会话经内置 skill 调用的面。
 * - `/projects/:id/launch/*`：dashboard 认证门内（主链已过门）——web 弹层用。
 * 两扇门各自解析项目，共用同一执行核（launch/core.ts）。
 */

export async function handleLaunchRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  deps: WeaveServerDeps,
  pathname: string,
): Promise<boolean> {
  if (pathname === '/launch' || pathname.startsWith('/launch/')) {
    await handleTokenLaunchRoutes(req, res, deps, pathname);
    return true;
  }
  const projectLaunch = pathname.match(/^\/projects\/(\d+)\/launch/);
  if (projectLaunch) {
    await handleDashboardLaunchRoutes(req, res, deps, Number(projectLaunch[1]), pathname);
    return true;
  }
  return false;
}

// ---- token 门（/launch/*）----

function bearerOf(req: IncomingMessage): string | null {
  const header = req.headers['authorization'];
  if (typeof header !== 'string') return null;
  const m = header.match(/^Bearer\s+(.+)$/i);
  return m ? m[1]!.trim() : null;
}

/** token 面的子路径：'/launch/entries' / '/launch/entries/:id' / '/launch/entries/:id/run'
 *  / '/launch/instances/:id/stop' / '/launch/state'。 */
async function handleTokenLaunchRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  deps: WeaveServerDeps,
  pathname: string,
): Promise<void> {
  const token = bearerOf(req);
  const project = token ? deps.projects.getByToken(token) : undefined;
  if (!project) {
    sendJson(res, 401, { error: 'Invalid or missing project token' });
    return;
  }
  if (project.archivedAt) {
    sendJson(res, 409, { error: 'Project is archived' });
    return;
  }
  await dispatchLaunch(req, res, deps, project.id, pathname.slice('/launch'.length));
}

// ---- dashboard 门（/projects/:id/launch/*）----

async function handleDashboardLaunchRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  deps: WeaveServerDeps,
  projectId: number,
  pathname: string,
): Promise<void> {
  const project = deps.projects.getById(projectId);
  if (!project) {
    sendJson(res, 404, { error: 'Project not found' });
    return;
  }
  await dispatchLaunch(req, res, deps, projectId, pathname.slice(`/projects/${projectId}/launch`.length));
}

// ---- 共用分派：sub = 门剥掉后的子路径 ----

async function dispatchLaunch(
  req: IncomingMessage,
  res: ServerResponse,
  deps: WeaveServerDeps,
  projectId: number,
  sub: string,
): Promise<void> {
  try {
    if (sub === '/entries' && req.method === 'GET') {
      sendJson(res, 200, { entries: await listEntries(deps, projectId) });
      return;
    }
    if (sub === '/entries' && req.method === 'POST') {
      const body = (await readBody(req).catch(() => '')) || '{}';
      sendJson(res, 200, { entry: await createEntry(deps, projectId, safeParse(body) as EntryInput) });
      return;
    }
    const entryMatch = sub.match(/^\/entries\/([A-Za-z0-9_-]+)$/);
    if (entryMatch && req.method === 'PUT') {
      const body = (await readBody(req).catch(() => '')) || '{}';
      sendJson(res, 200, {
        entry: await updateEntry(deps, projectId, entryMatch[1]!, safeParse(body) as EntryInput),
      });
      return;
    }
    if (entryMatch && req.method === 'DELETE') {
      await deleteEntry(deps, projectId, entryMatch[1]!);
      sendJson(res, 200, { ok: true });
      return;
    }
    const runMatch = sub.match(/^\/entries\/([A-Za-z0-9_-]+)\/run$/);
    if (runMatch && req.method === 'POST') {
      const body = (await readBody(req).catch(() => '')) || '{}';
      const parsed = safeParse(body) as { target?: unknown; sandbox?: unknown };
      const result = await runEntry(deps, projectId, runMatch[1]!, parsed);
      sendJson(res, 200, { instanceId: result.instanceId, target: result.entry.target });
      return;
    }
    const stopMatch = sub.match(/^\/instances\/([A-Za-z0-9_-]+)\/stop$/);
    if (stopMatch && req.method === 'POST') {
      await stopInstance(deps, projectId, stopMatch[1]!);
      sendJson(res, 200, { ok: true });
      return;
    }
    if (sub === '/state' && req.method === 'GET') {
      sendJson(res, 200, { entries: await launchState(deps, projectId) });
      return;
    }
    if (sub === '/sandbox-capabilities' && req.method === 'GET') {
      sendJson(res, 200, await sandboxCapabilities());
      return;
    }
    sendJson(res, 404, { error: 'Unknown launch endpoint' });
  } catch (e) {
    if (e instanceof LaunchError) {
      sendJson(res, e.status, { error: e.message });
      return;
    }
    sendJson(res, 500, { error: e instanceof Error ? e.message : 'launch failed' });
  }
}

function safeParse(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return {};
  }
}
