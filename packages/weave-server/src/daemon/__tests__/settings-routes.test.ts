import { mkdtempSync, rmSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { openDatabase } from '../../db/db.js';
import { setDaemonSettingsDb } from '../settings.js';
import { handleSettingsRoutes } from '../routes/settings-statusline.js';
import type { WeaveServerDeps } from '../server.js';

// readAiKey/readDecisionKey 缺省路径走真数据目录——mock 掉 db/paths 隔离到临时目录
const paths = vi.hoisted(() => ({ root: '' }));
vi.mock('../../db/paths.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../db/paths.js')>()),
  getAiKeyPath: () => join(paths.root, 'ai.json'),
  getDecisionKeyPath: () => join(paths.root, 'decision.json'),
  getProcessInjectConfigPath: () => join(paths.root, 'process-inject.json'),
}));

/** GET /settings 的「关于」展示面：version/repoUrl 随行下发（设置页只读）。 */
describe('GET /settings — 关于字段', () => {
  let db: ReturnType<typeof openDatabase>;
  let root: string;
  let deps: WeaveServerDeps;

  const callRoute = async (
    method: string,
    pathname: string,
    body?: unknown,
  ): Promise<{ status: number; body: Record<string, unknown> }> => {
    const req = Readable.from([Buffer.from(body === undefined ? '' : JSON.stringify(body))]) as unknown as IncomingMessage;
    req.method = method;
    req.headers = { 'content-type': 'application/json' };
    let out: unknown = null;
    const res = {
      statusCode: 0,
      setHeader: () => undefined,
      writeHead: (code: number) => {
        res.statusCode = code;
      },
      end: (chunk?: unknown) => {
        out = typeof chunk === 'string' ? JSON.parse(chunk) : chunk;
      },
    };
    const url = new URL(pathname, 'http://x');
    await handleSettingsRoutes(req, res as unknown as ServerResponse, deps, url.pathname, url);
    return { status: res.statusCode, body: out as Record<string, unknown> };
  };
  const call = () => callRoute('GET', '/settings');

  beforeEach(() => {
    db = openDatabase(':memory:');
    setDaemonSettingsDb(db);
    root = mkdtempSync(join(tmpdir(), 'weave-settings-routes-'));
    paths.root = root;
    deps = {
      port: 6420,
      aiKeyPath: join(root, 'ai.json'),
      decisionKeyPath: join(root, 'decision.json'),
    } as unknown as WeaveServerDeps;
  });

  afterEach(() => {
    setDaemonSettingsDb(null);
    db.close();
    rmSync(root, { recursive: true, force: true });
  });

  it('version 与 repoUrl 随 GET /settings 下发', async () => {
    const { status, body } = await call();
    expect(status).toBe(200);
    expect(typeof body.version).toBe('string');
    expect((body.version as string).length).toBeGreaterThan(0);
    expect(body.repoUrl).toBe('https://github.com/zijing66/weave');
    // settings/presets/platform 既有字段不因新增而缺席
    expect(body.settings).toBeTruthy();
    expect(Array.isArray(body.presets)).toBe(true);
    expect(typeof body.platform).toBe('string');
    expect(Array.isArray(body.processInjectBuiltins)).toBe(true);
    expect((body.processInjectBuiltins as Array<{ id: string }>).some((r) => r.id === 'builtin-cdp-chromium')).toBe(true);
  });

  it('PUT /settings 统一保存 backup 与 processInject 并同步快照', async () => {
    const put = await callRoute('PUT', '/settings', {
      backup: { enabled: false, hour: 3, includeHistory: true, retentionDays: 14 },
      processInject: {
        enabled: true,
        rules: [
          {
            id: 'custom',
            name: 'custom rule',
            enabled: true,
            match: { command: 'node', argsAll: ['--inspect'] },
            inject: { args: ['--trace-warnings'] },
          },
        ],
      },
    });
    expect(put.status).toBe(200);
    const saved = put.body as {
      backup?: { enabled: boolean; hour: number; includeHistory: boolean; retentionDays: number };
      processInject?: { rules: Array<{ id: string }> };
    };
    expect(saved.backup).toEqual({ enabled: false, hour: 3, includeHistory: true, retentionDays: 14 });
    expect(saved.processInject?.rules.map((r) => r.id)).toEqual(['custom']);
    const snapshot = JSON.parse(
      (await import('node:fs')).readFileSync(join(root, 'process-inject.json'), 'utf-8'),
    ) as { rules: Array<{ id: string }> };
    expect(snapshot.rules.map((r) => r.id)).toEqual(['custom']);
  });

  it('GET/PUT /process-inject 读写规则并写快照；reset-builtins 补回内置规则', async () => {
    const initial = await callRoute('GET', '/process-inject');
    expect(initial.status).toBe(200);
    const initialSettings = initial.body.processInject as {
      enabled: boolean;
      rules: Array<{ id: string; builtin?: boolean }>;
    };
    expect(initialSettings.enabled).toBe(true);
    expect(initialSettings.rules.some((r) => r.id === 'builtin-cdp-chromium')).toBe(true);

    const put = await callRoute('PUT', '/process-inject', {
      enabled: false,
      rules: [
        {
          id: 'custom',
          name: 'custom rule',
          enabled: true,
          match: { command: 'node', argsAll: ['--inspect'] },
          inject: { args: ['--trace-warnings'], env: { FOO: 'bar' } },
        },
      ],
    });
    expect(put.status).toBe(200);
    expect(put.body.processInject).toMatchObject({
      enabled: false,
      rules: [{ id: 'custom', name: 'custom rule', match: { command: 'node' } }],
    });
    const snapshot = JSON.parse(
      (await import('node:fs')).readFileSync(join(root, 'process-inject.json'), 'utf-8'),
    ) as { enabled: boolean; rules: unknown[] };
    expect(snapshot.enabled).toBe(false);
    expect(snapshot.rules).toHaveLength(0);

    const reset = await callRoute('POST', '/process-inject/reset-builtins');
    expect(reset.status).toBe(200);
    const rules = (reset.body.processInject as { rules: Array<{ id: string }> }).rules;
    expect(rules.map((r) => r.id)).toEqual(['custom', 'builtin-cdp-chromium']);
  });
});
