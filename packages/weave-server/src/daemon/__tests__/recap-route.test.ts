import type { IncomingMessage, ServerResponse } from 'node:http';
import { Readable } from 'node:stream';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Harness } from '@weavecode/core';
import { openDatabase } from '../../db/db.js';
import { ProjectRepository } from '../../repositories/projects.js';
import { SessionRepository } from '../../repositories/sessions.js';
import { handleHooksRoutes } from '../hooks-routes.js';
import type { WeaveServerDeps } from '../server.js';

describe('会话 recap 路由', () => {
  let db: ReturnType<typeof openDatabase>;
  let deps: WeaveServerDeps;
  let dir: string;
  let source: Harness;
  let transcriptPath: string | null;

  interface Body {
    supported: boolean;
    recap: { at: string | null; text: string; uuid?: string } | null;
  }

  const call = async (): Promise<{ status: number; body: Body }> => {
    const req = Readable.from([Buffer.from('')]) as unknown as IncomingMessage;
    req.method = 'GET';
    let bodyOut = '';
    const res = {
      statusCode: 0,
      setHeader: () => {},
      writeHead: (code: number) => {
        res.statusCode = code;
      },
      end: (chunk?: unknown) => {
        bodyOut = typeof chunk === 'string' ? chunk : '';
      },
    };
    const url = new URL('/sessions/sess/recap', 'http://x');
    await handleHooksRoutes(req, res as unknown as ServerResponse, deps, url.pathname, url);
    return { status: res.statusCode, body: JSON.parse(bodyOut) as Body };
  };

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'weave-recap-route-'));
    db = openDatabase(':memory:');
    const projectId = new ProjectRepository(db).register({
      path: dir,
      name: 'p',
      token: 't',
      source: 'init',
    }).id;
    new SessionRepository(db).touch('sess', projectId);
    source = 'claude';
    transcriptPath = null;
    deps = {
      projects: new ProjectRepository(db),
      hookSessions: new SessionRepository(db),
      hookEvents: { listBySession: () => [{ source }] },
      sessionProbe: { transcriptPathOf: () => transcriptPath },
    } as unknown as WeaveServerDeps;
  });

  afterEach(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('claude 取最近一条 away_summary，并摘掉关闭提示后缀', async () => {
    transcriptPath = join(dir, 'sess.jsonl');
    writeFileSync(
      transcriptPath,
      [
        JSON.stringify({
          type: 'system',
          subtype: 'away_summary',
          uuid: 'r1',
          timestamp: '2026-12-22T07:19:01.716Z',
          content: '上一轮摘要 (turn off recaps in /config)',
        }),
      ].join('\n'),
    );
    const hit = await call();
    expect(hit.status).toBe(200);
    expect(hit.body).toEqual({
      supported: true,
      recap: { at: '2026-12-22T07:19:01.716Z', text: '上一轮摘要', uuid: 'r1' },
    });
  });

  it('无该面的 harness → supported:false + recap:null', async () => {
    source = 'codex';
    const hit = await call();
    expect(hit.body).toEqual({ supported: false, recap: null });
  });
});
