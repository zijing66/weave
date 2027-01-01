import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openDatabase } from '../../db/db.js';
import { HookEventRepository } from '../../repositories/hook-events.js';
import { ProjectRepository } from '../../repositories/projects.js';
import { SessionRepository } from '../../repositories/sessions.js';
import { handleHooksRoutes } from '../hooks-routes.js';
import { runWithCallerScope } from '../caller-scope.js';
import { SessionProjectContextService } from '../session-context.js';
import type { WeaveServerDeps } from '../server.js';

/**
 * 路径引用的两条 session 路由：`GET /sessions/:id/ref`（带行区间时现算表达式）
 * 与 `POST /sessions/:id/refs/recognize`（反向认引用）。表达式是会话域——文法按
 * 会话 harness 的能力面取，web 只当不透明字符串；文件数据面（浏览/搜索/预览）
 * 是项目的，在 project-files-routes.test.ts。
 */
// 首次走到文件索引与 harness 能力面的用例要等模块图与索引建好（本机实测 4–6s，
// vitest 默认 5s 会卡在边界上）；断言的是状态码，不是耗时。
describe('路径引用路由', { timeout: 30_000 }, () => {
  let db: ReturnType<typeof openDatabase>;
  let root: string;
  let projectPath: string;
  let deps: WeaveServerDeps;

  const call = async (
    path: string,
    body?: unknown,
  ): Promise<{ handled: boolean; status: number; body: unknown; headers: Record<string, string> }> => {
    const req = Readable.from([Buffer.from(body === undefined ? '' : JSON.stringify(body))]) as unknown as IncomingMessage;
    req.method = body === undefined ? 'GET' : 'POST';
    let bodyOut: unknown = null;
    const headers: Record<string, string> = {};
    const res = {
      statusCode: 0,
      setHeader: (k: string, v: string) => {
        headers[k.toLowerCase()] = v;
      },
      writeHead: (code: number, hdrs?: Record<string, string>) => {
        res.statusCode = code;
        for (const [k, v] of Object.entries(hdrs ?? {})) headers[k.toLowerCase()] = v;
      },
      end: (chunk?: unknown) => {
        bodyOut = typeof chunk === 'string' ? JSON.parse(chunk) : chunk;
      },
    };
    // 第 4 个参数是**不带查询串**的 pathname（路由器按它匹配），查询串在第 5 个
    const url = new URL(path, 'http://x');
    const handled = await handleHooksRoutes(
      req,
      res as unknown as ServerResponse,
      deps,
      url.pathname,
      url,
    );
    return { handled, status: res.statusCode, body: bodyOut, headers };
  };

  const registerSession = (source: string): void => {
    const project = new ProjectRepository(db).register({
      path: projectPath,
      name: 'p',
      token: 'tok',
      source: 'init',
    });
    new SessionRepository(db).touch('sess', project.id);
    new HookEventRepository(db).insert({
      projectId: project.id,
      source,
      eventType: 'SessionStart',
      sessionId: 'sess',
      payload: '{}',
    });
  };

  beforeEach(() => {
    db = openDatabase(':memory:');
    root = mkdtempSync(join(tmpdir(), 'weave-paths-'));
    projectPath = join(root, 'proj');
    mkdirSync(join(projectPath, 'src'), { recursive: true });
    writeFileSync(join(projectPath, 'src', 'a.ts'), 'export const a = 1;\n');
    deps = {
      projects: new ProjectRepository(db),
      hookSessions: new SessionRepository(db),
      hookEvents: new HookEventRepository(db),
    } as unknown as WeaveServerDeps;
  });

  afterEach(() => {
    db.close();
    rmSync(root, { recursive: true, force: true });
  });

  it('① 行引用：带行区间由服务端现算（单行 / 区间 / 不带 / 目录）', async () => {
    registerSession('claude');
    const ref = async (qs: string): Promise<string> =>
      ((await call(`/sessions/sess/ref?${qs}`)).body as { ref: string }).ref;
    expect(await ref('path=src/a.ts&start=12&end=34')).toBe('@src/a.ts#L12-34');
    expect(await ref('path=src/a.ts&start=12')).toBe('@src/a.ts#L12');
    expect(await ref('path=src/a.ts&start=12&end=12')).toBe('@src/a.ts#L12');
    expect(await ref('path=src/a.ts')).toBe('@src/a.ts');
    expect(await ref('path=src&kind=dir')).toBe('@src/');
  });

  it('② 行引用的非法入参：倒序 400、缺路径 400；codex 无行区间 = 整文件形状照出', async () => {
    registerSession('claude');
    expect((await call('/sessions/sess/ref?path=src/a.ts&start=9&end=3')).status).toBe(400);
    expect((await call('/sessions/sess/ref')).status).toBe(400);
    registerSession('codex');
    const hit = await call('/sessions/sess/ref?path=src/a.ts');
    expect(hit.status).toBe(200);
    expect((hit.body as { ref: string }).ref).toBe('src/a.ts');
  });

  it('③ 能力矩阵带 pathRefLines / pathRefKinds / pathRefAbsolute（选择器据它决定摆不摆行号与目录引用）', async () => {
    const hit = await call('/messaging/capabilities');
    const body = hit.body as {
      capabilities: {
        harness: string;
        pathRefs: boolean;
        pathRefLines: boolean;
        pathRefAbsolute: boolean;
        pathRefKinds: string[];
      }[];
    };
    const claude = body.capabilities.find((c) => c.harness === 'claude')!;
    expect(claude.pathRefs).toBe(true);
    expect(claude.pathRefLines).toBe(true);
    expect(claude.pathRefAbsolute).toBe(true);
    expect(claude.pathRefKinds).toEqual(['file', 'dir']);
    const codex = body.capabilities.find((c) => c.harness === 'codex')!;
    expect(codex.pathRefs).toBe(true);
    expect(codex.pathRefLines).toBe(false);
    expect(codex.pathRefAbsolute).toBe(true);
    expect(codex.pathRefKinds).toEqual(['file', 'dir']);
  });

  it('③b 非法 kind / 绝对路径 / 越界 path / scope 越界都拒', async () => {
    registerSession('claude');
    expect((await call('/sessions/sess/ref?path=src/a.ts&kind=weird')).status).toBe(400);
    expect((await call('/sessions/sess/ref?path=../escape')).status).toBe(400);
    expect((await call('/sessions/sess/ref?path=%2Fetc%2Fpasswd')).status).toBe(400);
    expect((await call('/sessions/sess/ref?path=src/a.ts&start=x')).status).toBe(400);
    expect((await call('/sessions/sess/ref?path=src/a.ts&end=3')).status).toBe(400);
    const scoped = await runWithCallerScope({ scopeProjects: [] }, () =>
      call('/sessions/sess/ref?path=src/a.ts'),
    );
    expect(scoped.status).toBe(403);
  });

  it('④ 反向认引用：只认文法、存在性由索引判（索引里没有的不变胶囊）', async () => {
    registerSession('claude');
    const text = '看 @src/a.ts#L3-5 这处，还有 @src/nope.ts 与 @src/ 都行，别碰 foo@bar.com';
    const hit = await call('/sessions/sess/refs/recognize', { text });
    expect(hit.handled).toBe(true);
    expect(hit.status).toBe(200);
    const body = hit.body as {
      refs: { start: number; end: number; ref: string; path: string; kind: string; lines?: object }[];
    };
    expect(body.refs.map(({ start, end, ...rest }) => rest)).toEqual([
      { ref: '@src/a.ts#L3-5', path: 'src/a.ts', kind: 'file', lines: { start: 3, end: 5 } },
      // 文法是文件形、索引说它是目录 → 归一成目录表达式
      { ref: '@src/', path: 'src', kind: 'dir' },
    ]);
    // 区间覆盖的正是原文那一段（前端按它切文本）
    for (const r of body.refs) expect(text.slice(r.start, r.end)).toBe(r.ref);
    // 前后粘着别的字的不算引用（服务端与输入框那条 `@` 判据同一套）
    expect((await call('/sessions/sess/refs/recognize', { text: '看@src/a.ts' })).body).toEqual({ refs: [] });
  });

  it('⑤ 反向认引用：坏 body 400、没有文法 409', async () => {
    registerSession('claude');
    const bad = Readable.from([Buffer.from('not json')]) as unknown as IncomingMessage;
    bad.method = 'POST';
    const res = { statusCode: 0, setHeader: () => {}, writeHead: () => {}, end: () => {} };
    const handled = await handleHooksRoutes(
      bad,
      res as unknown as ServerResponse,
      deps,
      '/sessions/sess/refs/recognize',
      new URL('http://x/sessions/sess/refs/recognize'),
    );
    expect(handled).toBe(true);
    expect(res.statusCode).toBe(400);

    registerSession('codex');
    // codex 文法认裸相对路径：`src/a.ts` 在索引里 → 出胶囊
    const hit = await call('/sessions/sess/refs/recognize', { text: '看 src/a.ts' });
    expect(hit.status).toBe(200);
    const body = hit.body as { refs: { path: string; ref: string }[] };
    expect(body.refs.map((r) => [r.path, r.ref])).toEqual([['src/a.ts', 'src/a.ts']]);
  });

  it('⑥ 跨项目绝对路径引用：按项目根生成表达式、行区间、rootId/worktree 拒绝、scope 与归档校验', async () => {
    const projects = new ProjectRepository(db);
    const otherPath = join(root, 'other');
    mkdirSync(join(otherPath, 'lib'), { recursive: true });
    writeFileSync(join(otherPath, 'lib', 'b.ts'), 'export const b = 2;\n');
    const host = projects.register({ path: projectPath, name: 'host', token: 'tok-host', source: 'init', superagent: true });
    const other = projects.register({ path: otherPath, name: 'other', token: 'tok-other', source: 'init' });
    new SessionRepository(db).touch('sess', host.id);
    new HookEventRepository(db).insert({
      projectId: host.id,
      source: 'claude',
      eventType: 'SessionStart',
      sessionId: 'sess',
      payload: '{}',
    });
    const abs = join(otherPath, 'lib', 'b.ts');
    const made = await call('/sessions/sess/path-ref', {
      targetProjectId: other.id,
      relativePath: 'lib/b.ts',
      lines: { start: 2, end: 4 },
    });
    expect(made.status).toBe(200);
    expect(made.body).toMatchObject({
      targetProjectId: other.id,
      relativePath: 'lib/b.ts',
      kind: 'file',
      lines: { start: 2, end: 4 },
    });
    expect((made.body as { path: string }).path).toBe(abs);
    expect((made.body as { ref: string }).ref).toBe(`@${abs}#L2-4`);
    // 目录 + kind 校验
    expect(
      (
        await call('/sessions/sess/path-ref', {
          targetProjectId: other.id,
          relativePath: 'lib',
          kind: 'file',
        })
      ).status,
    ).toBe(400);
    const dirRef = await call('/sessions/sess/path-ref', {
      targetProjectId: other.id,
      relativePath: 'lib',
      kind: 'dir',
    });
    expect(dirRef.status).toBe(200);
    expect((dirRef.body as { ref: string }).ref).toBe(`@${join(otherPath, 'lib')}/`);
    // rootId 非 main 拒绝
    expect(
      (
        await call('/sessions/sess/path-ref', {
          targetProjectId: other.id,
          relativePath: 'lib/b.ts',
          rootId: 'wt:demo',
        })
      ).status,
    ).toBe(409);
    // 越界路径 / 不存在 / 行区间非法 / dir 带 lines
    expect(
      (
        await call('/sessions/sess/path-ref', {
          targetProjectId: other.id,
          relativePath: '../host/src/a.ts',
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await call('/sessions/sess/path-ref', {
          targetProjectId: other.id,
          relativePath: 'lib/nope.ts',
        })
      ).status,
    ).toBe(404);
    expect(
      (
        await call('/sessions/sess/path-ref', {
          targetProjectId: other.id,
          relativePath: 'lib/b.ts',
          lines: { start: 4, end: 2 },
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await call('/sessions/sess/path-ref', {
          targetProjectId: other.id,
          relativePath: 'lib',
          kind: 'dir',
          lines: { start: 1, end: 1 },
        })
      ).status,
    ).toBe(400);
    // scope 越界
    const scoped = await runWithCallerScope({ scopeProjects: [host.id] }, () =>
      call('/sessions/sess/path-ref', { targetProjectId: other.id, relativePath: 'lib/b.ts' }),
    );
    expect(scoped.status).toBe(403);
    // 归档项目拒
    projects.setArchived(other.id, true);
    expect(
      (
        await call('/sessions/sess/path-ref', {
          targetProjectId: other.id,
          relativePath: 'lib/b.ts',
        })
      ).status,
    ).toBe(409);
  });

  it('⑦ 绝对引用反向识别：映射到唯一项目；多项目根重叠命中 409 ambiguous_project_root', async () => {
    const projects = new ProjectRepository(db);
    const wrapped = join(projectPath, 'nested');
    mkdirSync(wrapped, { recursive: true });
    writeFileSync(join(wrapped, 'c.ts'), 'export const c = 3;\n');
    const host = projects.register({ path: projectPath, name: 'host', token: 'tok-host', source: 'init' });
    const nested = projects.register({ path: wrapped, name: 'nested', token: 'tok-nested', source: 'init' });
    new SessionRepository(db).touch('sess', host.id);
    new HookEventRepository(db).insert({
      projectId: host.id,
      source: 'claude',
      eventType: 'SessionStart',
      sessionId: 'sess',
      payload: '{}',
    });
    const nestedFile = join(wrapped, 'c.ts');
    const hit = await call('/sessions/sess/refs/recognize', { text: `改 @${nestedFile}#L3` });
    expect(hit.status).toBe(409);
    expect((hit.body as { error: string }).error).toBe('ambiguous_project_root');
    const direct = join(projectPath, 'src', 'a.ts');
    const ok = await call('/sessions/sess/refs/recognize', { text: `改 @${direct}` });
    expect(ok.status).toBe(200);
    const refs = (ok.body as {
      refs: {
        ref: string;
        path: string;
        kind: string;
        base: string;
        projectId: number;
        targetProjectId: number;
        relativePath: string;
        lines?: object;
      }[];
    }).refs;
    expect(refs).toHaveLength(1);
    expect(refs[0]).toMatchObject({
      ref: `@${direct}`,
      path: direct,
      kind: 'file',
      base: 'absolute',
      projectId: host.id,
      targetProjectId: host.id,
      relativePath: 'src/a.ts',
    });
    // codex 绝对裸路径（无行区间文法）
    new SessionRepository(db).touch('sess-codex', host.id);
    new HookEventRepository(db).insert({
      projectId: host.id,
      source: 'codex',
      eventType: 'SessionStart',
      sessionId: 'sess-codex',
      payload: '{}',
    });
    const codexRef = await call('/sessions/sess-codex/path-ref', {
      targetProjectId: host.id,
      relativePath: 'src/a.ts',
      lines: { start: 1, end: 1 },
    });
    expect(codexRef.status).toBe(200);
    expect(codexRef.body).toMatchObject({ ref: direct, path: direct, targetProjectId: host.id });
    const codexHits = await call('/sessions/sess-codex/refs/recognize', { text: `看 ${direct}` });
    expect(codexHits.status).toBe(200);
    expect((codexHits.body as { refs: unknown[] }).refs).toHaveLength(1);
    // nested 项目存在但未在同名会命中两项目 → 仅测 host 外不存在路径不误命中
    const half = join(root, 'nope.ts');
    expect((await call('/sessions/sess/refs/recognize', { text: `看 @${half}` })).body).toEqual({ refs: [] });
    void nested;
  });

  it('⑧ pending / operation path-ref：按记录 harness 生成、缺记录 404、scope 403', async () => {
    const projects = new ProjectRepository(db);
    const host = projects.register({ path: projectPath, name: 'host', token: 'tok-host', source: 'init', superagent: true });
    const svc = new SessionProjectContextService(db, { dataDir: root, projects });
    deps.sessionContexts = svc;
    svc.createOperation({ operationId: 'op-1', projectId: host.id, harness: 'claude', requestHash: 'h' });
    svc.createPending({
      instanceId: 'inst-1',
      operationId: 'op-1',
      projectId: host.id,
      harness: 'claude',
      context: {},
    });
    const pending = await call('/session-context/pending/inst-1/path-ref', {
      relativePath: 'src/a.ts',
    });
    expect(pending.status).toBe(200);
    expect((pending.body as { ref: string }).ref).toBe(`@${join(projectPath, 'src', 'a.ts')}`);
    const op = await call('/session-context/operations/op-1/path-ref', {
      relativePath: 'src/a.ts',
      kind: 'file',
    });
    expect(op.status).toBe(200);
    expect((op.body as { targetProjectId: number }).targetProjectId).toBe(host.id);
    expect((await call('/session-context/pending/nope/path-ref', { relativePath: 'a' })).status).toBe(404);
    expect((await call('/session-context/operations/nope/path-ref', { relativePath: 'a' })).status).toBe(404);
    const scoped = await runWithCallerScope({ scopeProjects: [] }, () =>
      call('/session-context/operations/op-1/path-ref', { relativePath: 'src/a.ts' }),
    );
    expect(scoped.status).toBe(403);
  });
});
