import { stat } from 'node:fs/promises';
import path from 'node:path';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { isHarness, type Harness } from '@weavecode/core';
import type { PathRefLines, PathRefSpec } from '@weavecode/harness';
import type { WeaveServerDeps } from '../server.js';
import { readJson, sendJson } from '../http.js';
import { messagingSurfaceFor } from '../../surfaces.js';
import { normalizeProjectRelativePath, resolveRealProjectPath } from '../project-path.js';
import { projectInScope } from '../caller-scope.js';
import type { ProjectRow } from '../../repositories/projects.js';

/**
 * 路径引用域路由（session 维度）：引用表达式现算、反向认引用。文件数据面
 * （索引浏览/搜索/预览）是项目的，在 project-files.ts；表达式才是会话域——
 * 文法按会话 harness 的能力面取，web 只当不透明字符串。
 */

/** 会话 → 项目（路径引用的四条路由共用）：判定不过就写好响应并返回 null。 */
function projectOfSession(
  res: ServerResponse,
  deps: WeaveServerDeps,
  sessionId: string,
): ProjectRow | null {
  if (!deps.hookSessions || !deps.hookEvents) {
    sendJson(res, 503, { error: 'Hooks subsystem unavailable' });
    return null;
  }
  const session = deps.hookSessions.getBySessionId(sessionId);
  if (!session) {
    sendJson(res, 404, { error: 'Session not found' });
    return null;
  }
  if (session.projectId == null) {
    sendJson(res, 400, { error: 'Session is not bound to a project' });
    return null;
  }
  const project = deps.projects.getById(session.projectId);
  if (!project) {
    sendJson(res, 404, { error: 'Project not found' });
    return null;
  }
  if (!projectInScope(project.id)) {
    sendJson(res, 403, { error: 'Project outside the sharing scope of this peer' });
    return null;
  }
  return project;
}

/** harness 归属 = 最新事件的 source（与 open-terminal / 投递器同口径）。 */
function latestHarnessOf(deps: WeaveServerDeps, sessionId: string): Harness | null {
  if (!deps.hookEvents) return null;
  const latest = deps.hookEvents.listBySession(sessionId, 1);
  const src = latest[latest.length - 1]?.source;
  return isHarness(src) ? src : null;
}

/** 会话所属 harness 的路径引用面；没有文法时写好 409 并返回 null。 */
function pathRefSpecOf(
  res: ServerResponse,
  deps: WeaveServerDeps,
  sessionId: string,
): PathRefSpec | null {
  const src = latestHarnessOf(deps, sessionId);
  const surface = src ? messagingSurfaceFor(src) : null;
  const spec = surface?.pathRefs ?? null;
  if (spec) return spec;
  sendJson(res, 409, {
    error: src
      ? (surface?.unsupportedReasons?.pathRefs ?? `Harness "${src}" has no path reference syntax`)
      : 'Session has no hook events to determine its harness',
  });
  return null;
}

/** 正整数行号（`Number('')` 是 0，故先挡空串——缺省与非法要分开）。 */
function lineOf(raw: string | null): { value: number | null; invalid: boolean } {
  if (raw == null || raw === '') return { value: null, invalid: false };
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 ? { value: n, invalid: false } : { value: null, invalid: true };
}

function kindOf(raw: string | null): { kind: 'file' | 'dir'; invalid: boolean } {
  if (raw == null || raw === '') return { kind: 'file', invalid: false };
  if (raw === 'file' || raw === 'dir') return { kind: raw, invalid: false };
  return { kind: 'file', invalid: true };
}

function pathFromSpec(res: ServerResponse, refSpec: PathRefSpec | null, src: Harness | null): PathRefSpec | null {
  if (refSpec) return refSpec;
  sendJson(res, 409, {
    error: src
      ? (messagingSurfaceFor(src).unsupportedReasons?.pathRefs ?? `Harness "${src}" has no path reference syntax`)
      : 'Session has no hook events to determine its harness',
  });
  return null;
}

function parseLines(raw: unknown): { lines?: PathRefLines; invalid?: boolean } {
  if (raw === undefined || raw === null) return {};
  if (typeof raw !== 'object' || Array.isArray(raw)) return { invalid: true };
  const obj = raw as { start?: unknown; end?: unknown };
  if (
    typeof obj.start !== 'number' ||
    !Number.isInteger(obj.start) ||
    obj.start <= 0
  ) {
    return { invalid: true };
  }
  const end = obj.end === undefined ? obj.start : obj.end;
  if (typeof end !== 'number' || !Number.isInteger(end) || end <= 0 || end < obj.start) {
    return { invalid: true };
  }
  return { lines: { start: obj.start, end } };
}

interface PathRefBody {
  targetProjectId?: unknown;
  relativePath?: unknown;
  kind?: unknown;
  lines?: unknown;
  rootId?: unknown;
}

async function resolveTargetProjectPath(
  res: ServerResponse,
  deps: WeaveServerDeps,
  body: PathRefBody,
  defaultProjectId: number,
  refSpec: PathRefSpec,
): Promise<
  | {
      project: ProjectRow;
      rel: string;
      abs: string;
      kind: 'file' | 'dir';
      lines?: PathRefLines;
    }
  | null
> {
  if (body.rootId !== undefined && body.rootId !== null && body.rootId !== '' && body.rootId !== 'main') {
    sendJson(res, 409, { error: 'worktree_root_unsupported' });
    return null;
  }
  let targetProjectId = defaultProjectId;
  if (body.targetProjectId !== undefined && body.targetProjectId !== null) {
    if (
      typeof body.targetProjectId !== 'number' ||
      !Number.isInteger(body.targetProjectId) ||
      body.targetProjectId <= 0
    ) {
      sendJson(res, 400, { error: 'Invalid "targetProjectId"' });
      return null;
    }
    targetProjectId = body.targetProjectId;
  }
  const project = deps.projects.getById(targetProjectId);
  if (!project) {
    sendJson(res, 404, { error: 'Project not found' });
    return null;
  }
  if (!projectInScope(project.id)) {
    sendJson(res, 403, { error: 'project_context_forbidden' });
    return null;
  }
  if (project.archivedAt) {
    sendJson(res, 409, { error: 'project_archived' });
    return null;
  }
  if (typeof body.relativePath !== 'string') {
    sendJson(res, 400, { error: '"relativePath" must be a string' });
    return null;
  }
  let rel: string;
  try {
    rel = normalizeProjectRelativePath(body.relativePath);
  } catch {
    sendJson(res, 400, { error: 'Invalid "relativePath"' });
    return null;
  }
  const kindParsed = kindOf(body.kind === undefined ? null : typeof body.kind === 'string' ? body.kind : '');
  if (body.kind !== undefined && typeof body.kind !== 'string') {
    sendJson(res, 400, { error: '"kind" must be "file" or "dir"' });
    return null;
  }
  if (kindParsed.invalid) {
    sendJson(res, 400, { error: '"kind" must be "file" or "dir"' });
    return null;
  }
  const kind = kindParsed.kind;
  if (!refSpec.kinds.includes(kind)) {
    sendJson(res, 409, { error: `Harness does not accept "${kind}" references` });
    return null;
  }
  const linesParsed = parseLines(body.lines);
  if (linesParsed.invalid) {
    sendJson(res, 400, { error: 'Invalid "lines"' });
    return null;
  }
  if (kind === 'dir' && linesParsed.lines) {
    sendJson(res, 400, { error: '"lines" is not allowed for directory references' });
    return null;
  }
  if (rel === '' && kind === 'file') {
    sendJson(res, 400, { error: 'Invalid "relativePath"' });
    return null;
  }
  let located;
  try {
    located = await resolveRealProjectPath(project.path, rel);
  } catch (err) {
    const reason = (err as { reason?: string })?.reason;
    if (reason === 'not_found') {
      sendJson(res, 404, { error: 'Path not found' });
    } else {
      sendJson(res, 400, { error: 'Invalid "relativePath"' });
    }
    return null;
  }
  let s;
  try {
    s = await stat(located.real);
  } catch {
    sendJson(res, 404, { error: 'Path not found' });
    return null;
  }
  const actual = s.isDirectory() ? 'dir' : 'file';
  if (actual !== kind) {
    sendJson(res, 400, { error: '"kind" does not match the target path' });
    return null;
  }
  return {
    project,
    rel: located.rel,
    abs: located.abs,
    kind,
    ...(linesParsed.lines && refSpec.lines ? { lines: linesParsed.lines } : {}),
  };
}

async function respondPathRef(
  req: IncomingMessage,
  res: ServerResponse,
  deps: WeaveServerDeps,
  refSpec: PathRefSpec,
  defaultProjectId: number,
): Promise<void> {
  if (!refSpec.absolute) {
    sendJson(res, 409, { error: 'Harness does not accept absolute path references' });
    return;
  }
  let body: PathRefBody;
  try {
    body = (await readJson(req)) as PathRefBody;
  } catch {
    sendJson(res, 400, { error: 'Body must be JSON' });
    return;
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    sendJson(res, 400, { error: 'Body must be a JSON object' });
    return;
  }
  const target = await resolveTargetProjectPath(res, deps, body, defaultProjectId, refSpec);
  if (!target) return;
  const ref = refSpec.expression({
    path: target.abs,
    kind: target.kind,
    ...(target.lines ? { lines: target.lines } : {}),
    base: 'absolute',
  });
  sendJson(res, 200, {
    ref,
    targetProjectId: target.project.id,
    relativePath: target.rel,
    path: target.abs,
    kind: target.kind,
    ...(target.lines ? { lines: target.lines } : {}),
  });
}

async function mapAbsoluteToProject(
  deps: WeaveServerDeps,
  absPath: string,
): Promise<
  | { project: ProjectRow; rel: string; abs: string; kind: 'file' | 'dir' }
  | { ambiguous: true }
  | null
> {
  if (!absPath || /[\u0000-\u001f\u007f]/.test(absPath)) return null;
  const matches: Array<{ project: ProjectRow; rel: string; abs: string; kind: 'file' | 'dir' }> = [];
  for (const project of deps.projects.list()) {
    if (!projectInScope(project.id)) continue;
    const relNative = path.relative(path.resolve(project.path), path.resolve(absPath));
    if (relNative === '..' || relNative.startsWith(`..${path.sep}`) || path.isAbsolute(relNative)) {
      continue;
    }
    const relPosix = relNative.replaceAll('\\', '/');
    try {
      const located = await resolveRealProjectPath(project.path, relPosix);
      const s = await stat(located.real);
      matches.push({
        project,
        rel: located.rel,
        abs: located.abs,
        kind: s.isDirectory() ? 'dir' : 'file',
      });
    } catch {
      // 路径不在项目真实边界内或不存在：不算命中
    }
  }
  if (matches.length > 1) return { ambiguous: true };
  return matches[0] ?? null;
}

/**
 * 路径引用域路由。返回 true = 本路由认领；false = 未命中，主链继续。
 */
export async function handlePathRefRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  deps: WeaveServerDeps,
  pathname: string,
  url: URL,
): Promise<boolean> {
  // ---- 路径引用的表达式：带行区间时由这里现算（前端不拼 `#L` 这类文法） ----
  const refMatch = pathname.match(/^\/sessions\/([^/]+)\/ref$/);
  if (refMatch && req.method === 'GET') {
    const sessionId = decodeURIComponent(refMatch[1]!);
    if (!projectOfSession(res, deps, sessionId)) return true;
    const refSpec = pathRefSpecOf(res, deps, sessionId);
    if (!refSpec) return true;
    const rawPath = url.searchParams.get('path') ?? '';
    if (!rawPath) {
      sendJson(res, 400, { error: 'Missing "path" query parameter' });
      return true;
    }
    let relPath: string;
    try {
      relPath = normalizeProjectRelativePath(rawPath);
    } catch {
      sendJson(res, 400, { error: 'Invalid "path" query parameter' });
      return true;
    }
    if (!relPath) {
      sendJson(res, 400, { error: 'Invalid "path" query parameter' });
      return true;
    }
    const kindParsed = kindOf(url.searchParams.get('kind'));
    if (kindParsed.invalid) {
      sendJson(res, 400, { error: '"kind" must be "file" or "dir"' });
      return true;
    }
    const kind = kindParsed.kind;
    if (!refSpec.kinds.includes(kind)) {
      sendJson(res, 409, { error: `Harness does not accept "${kind}" references` });
      return true;
    }
    const startParsed = lineOf(url.searchParams.get('start'));
    const endParsed = lineOf(url.searchParams.get('end'));
    if (startParsed.invalid || endParsed.invalid) {
      sendJson(res, 400, { error: '"start"/"end" must be positive integers' });
      return true;
    }
    const start = startParsed.value;
    const end = endParsed.value;
    if (end != null && start == null) {
      sendJson(res, 400, { error: '"end" requires "start"' });
      return true;
    }
    if (end != null && start != null && end < start) {
      sendJson(res, 400, { error: '"end" must not precede "start"' });
      return true;
    }
    if (!refSpec.lines || start == null) {
      sendJson(res, 200, { ref: refSpec.expression({ path: relPath, kind }) });
      return true;
    }
    sendJson(res, 200, {
      ref: refSpec.expression({ path: relPath, kind, lines: { start, end: end ?? start } }),
    });
    return true;
  }

  // ---- 跨项目绝对路径引用：服务端按项目根拼真实路径并生成表达式 ----
  const pathRefMatch = pathname.match(/^\/sessions\/([^/]+)\/path-ref$/);
  if (pathRefMatch && req.method === 'POST') {
    const sessionId = decodeURIComponent(pathRefMatch[1]!);
    const project = projectOfSession(res, deps, sessionId);
    if (!project) return true;
    const refSpec = pathRefSpecOf(res, deps, sessionId);
    if (!refSpec) return true;
    await respondPathRef(req, res, deps, refSpec, project.id);
    return true;
  }

  // ---- 反向认引用：一段现成文本里的表达式还原成「路径 + 类型 + 行区间」 ----
  // 粘贴 / 取回队列消息时前端要把 `@src/a.ts#L3-5` 摆成胶囊，而语法是 harness 知识：
  // 文法由 `recognize` 认、存在性由文件索引判（索引里没有的路径不算引用），
  // web 只拿到「哪一段、换成什么胶囊」。
  const recognizeMatch = pathname.match(/^\/sessions\/([^/]+)\/refs\/recognize$/);
  if (recognizeMatch && req.method === 'POST') {
    const sessionId = decodeURIComponent(recognizeMatch[1]!);
    const project = projectOfSession(res, deps, sessionId);
    if (!project) return true;
    const refSpec = pathRefSpecOf(res, deps, sessionId);
    if (!refSpec) return true;
    let text = '';
    try {
      const body = (await readJson(req)) as { text?: unknown };
      text = typeof body?.text === 'string' ? body.text : '';
    } catch {
      sendJson(res, 400, { error: 'Body must be JSON' });
      return true;
    }
    const refs: {
      start: number;
      end: number;
      ref: string;
      path: string;
      kind: 'file' | 'dir';
      lines?: { start: number; end: number };
      base?: 'absolute';
      targetProjectId?: number;
      projectId?: number;
      relativePath?: string;
    }[] = [];
    for (const hit of refSpec.recognize(text)) {
      // 盘上真有这条路径才算引用（否则 `@types/node` 这类字样也会变胶囊）——
      // 存在性判定逐路径 stat 就够，不为它背全树索引（冷项目粘贴不再触发重建）
      let kind: 'file' | 'dir' | null = null;
      let normalizedPath = hit.path;
      try {
        const located = await resolveRealProjectPath(project.path, hit.path);
        const s = await stat(located.real);
        normalizedPath = located.rel;
        kind = s.isDirectory() ? 'dir' : 'file';
      } catch {
        kind = null;
      }
      if (!kind || !refSpec.kinds.includes(kind)) continue;
      const lines = hit.lines && refSpec.lines ? hit.lines : undefined;
      refs.push({
        start: hit.start,
        end: hit.end,
        // 归一：`@docs` 与 `@docs/` 都摆成文法那种形状
        ref: refSpec.expression({ path: normalizedPath, kind, ...(lines ? { lines } : {}) }),
        path: normalizedPath,
        kind,
        ...(lines ? { lines } : {}),
      });
    }
    if (refSpec.absolute) {
      for (const hit of refSpec.recognize(text, { base: 'absolute' })) {
        if (refs.some((r) => hit.start < r.end && hit.end > r.start)) continue;
        const mapped = await mapAbsoluteToProject(deps, hit.path);
        if (mapped && 'ambiguous' in mapped) {
          sendJson(res, 409, { error: 'ambiguous_project_root' });
          return true;
        }
        if (!mapped) continue;
        const kind = mapped.kind;
        if (!refSpec.kinds.includes(kind)) continue;
        const lines = hit.lines && refSpec.lines ? hit.lines : undefined;
        refs.push({
          start: hit.start,
          end: hit.end,
          ref: refSpec.expression({
            path: mapped.abs,
            kind,
            ...(lines ? { lines } : {}),
            base: 'absolute',
          }),
          path: hit.path,
          kind,
          base: 'absolute',
          targetProjectId: mapped.project.id,
          projectId: mapped.project.id,
          relativePath: mapped.rel,
          ...(lines ? { lines } : {}),
        });
      }
      refs.sort((a, b) => a.start - b.start);
    }
    sendJson(res, 200, { refs });
    return true;
  }

  // ---- 创建期无 session id：按 pending / operation 记录的 harness 解析 ----
  const pendingRefMatch = pathname.match(/^\/session-context\/pending\/([^/]+)\/path-ref$/);
  const opRefMatch = pathname.match(/^\/session-context\/operations\/([^/]+)\/path-ref$/);
  if ((pendingRefMatch || opRefMatch) && req.method === 'POST') {
    const svc = deps.sessionContexts;
    if (!svc) {
      sendJson(res, 503, { error: 'Session context subsystem unavailable' });
      return true;
    }
    const id = decodeURIComponent((pendingRefMatch ?? opRefMatch)![1]!);
    const pending = pendingRefMatch ? svc.getPending(id) : null;
    const op = opRefMatch ? svc.getOperation(id) : null;
    const record = pending ?? op;
    if (!record) {
      sendJson(res, 404, {
        error: pendingRefMatch ? 'Pending instance not found' : 'Operation not found',
      });
      return true;
    }
    if (!projectInScope(record.projectId)) {
      sendJson(res, 403, { error: 'project_context_forbidden' });
      return true;
    }
    if (!isHarness(record.harness)) {
      sendJson(res, 409, { error: 'harness_unknown' });
      return true;
    }
    const spec = messagingSurfaceFor(record.harness).pathRefs;
    const refSpec = pathFromSpec(res, spec, record.harness);
    if (!refSpec) return true;
    await respondPathRef(req, res, deps, refSpec, record.projectId);
    return true;
  }

  return false;
}
