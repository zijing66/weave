import type { IncomingMessage, ServerResponse } from 'node:http';
import { Readable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { openDatabase } from '../../db/db.js';
import { NotifyChannelRepository } from '../../repositories/notify-channels.js';
import { ProjectRepository } from '../../repositories/projects.js';
import { handleNotifyChannelRoutes } from '../routes/notify-channels.js';
import type { sendEmailDirect } from '../../hooks/notify-channels.js';
import type { WeaveServerDeps } from '../server.js';

/** 外发通道路由：CRUD + 按 kind 校验必填 + 测试发送走注入的发送器 + token 面。 */

let db: ReturnType<typeof openDatabase>;
let repo: NotifyChannelRepository;
let projects: ProjectRepository;
let send: ReturnType<typeof vi.fn>;
let deps: WeaveServerDeps;

beforeEach(() => {
  db = openDatabase(':memory:');
  repo = new NotifyChannelRepository(db);
  projects = new ProjectRepository(db);
  send = vi.fn(async () => ({ ok: true, status: 'succeeded' }));
  deps = { projects, port: 0, notifyChannels: repo, notifySend: send as never };
});

afterEach(() => db.close());

const call = async (
  path: string,
  method: 'GET' | 'POST' | 'PUT' | 'DELETE',
  body?: unknown,
  token?: string,
): Promise<{ handled: boolean; status: number; body: Record<string, unknown> }> => {
  const req = Readable.from([
    Buffer.from(body === undefined ? '' : JSON.stringify(body)),
  ]) as unknown as IncomingMessage;
  req.method = method;
  if (token) req.headers = { authorization: `Bearer ${token}` };
  let out: unknown = null;
  const res = {
    statusCode: 0,
    setHeader: () => undefined,
    end: (chunk?: unknown) => {
      out = typeof chunk === 'string' ? JSON.parse(chunk) : chunk;
    },
  };
  const url = new URL(path, 'http://x');
  const handled = await handleNotifyChannelRoutes(
    req,
    res as unknown as ServerResponse,
    deps,
    url.pathname,
    url,
  );
  return { handled, status: res.statusCode, body: out as Record<string, unknown> };
};

describe('notify channel routes', () => {
  it('非本域路径不认领', async () => {
    expect((await call('/settings', 'GET')).handled).toBe(false);
  });

  it('创建 → 列表 → 删除', async () => {
    const created = await call('/notify/channels', 'POST', {
      kind: 'wecom',
      name: '群',
      config: { url: 'https://qy.example/hook?key=k' },
    });
    expect(created.status).toBe(201);
    const id = (created.body.channel as { id: string }).id;
    expect((await call('/notify/channels', 'GET')).body.channels).toHaveLength(1);
    expect((await call(`/notify/channels/${id}`, 'DELETE')).status).toBe(200);
    expect((await call('/notify/channels', 'GET')).body.channels).toHaveLength(0);
  });

  it('未知 kind / 缺必填 → 400', async () => {
    const bad = await call('/notify/channels', 'POST', { kind: 'sms', name: 'x', config: {} });
    expect(bad.status).toBe(400);
    const missing = await call('/notify/channels', 'POST', { kind: 'wecom', name: 'x', config: {} });
    expect(missing.status).toBe(400);
    const email = await call('/notify/channels', 'POST', {
      kind: 'email',
      name: 'x',
      config: { host: 'smtp.example' },
    });
    expect(email.status).toBe(400);
  });

  it('PUT 局部更新（只改 enabled）', async () => {
    const c = repo.create({ kind: 'feishu', name: 'a', config: { url: 'https://fs' } });
    const res = await call(`/notify/channels/${c.id}`, 'PUT', { enabled: false });
    expect(res.status).toBe(200);
    expect(repo.getById(c.id)!.enabled).toBe(false);
    expect(repo.getById(c.id)!.config.url).toBe('https://fs');
  });

  it('测试发送走注入发送器并回结果', async () => {
    const c = repo.create({ kind: 'wecom', name: 'a', config: { url: 'https://qy' } });
    const res = await call(`/notify/channels/${c.id}/test`, 'POST');
    expect(res.status).toBe(200);
    expect(send).toHaveBeenCalledTimes(1);
    send.mockResolvedValueOnce({ ok: false, status: 'failed', error: 'boom' });
    expect((await call(`/notify/channels/${c.id}/test`, 'POST')).status).toBe(502);
  });

  it('不存在的 id → 404', async () => {
    expect((await call('/notify/channels/nope/test', 'POST')).status).toBe(404);
    expect((await call('/notify/channels/nope', 'DELETE')).status).toBe(404);
  });

  it('通用邮件 /notify/email 走注入发送器，ok=false 回 502', async () => {
    const emailSend = vi.fn(async () => ({ ok: true, status: 'succeeded' as const }));
    deps.notifyEmailSend = emailSend as unknown as typeof sendEmailDirect;
    const res = await call('/notify/email', 'POST', {
      config: { host: 'smtp.example', user: 'u', pass: 'p', from: 'weave@b.c' },
      to: 'a@b.c',
      subject: '报告',
      body: '正文',
      attachments: ['C:/tmp/x.pdf'],
    });
    expect(res.status).toBe(200);
    expect(emailSend).toHaveBeenCalledWith(
      expect.objectContaining({ host: 'smtp.example' }),
      { title: '报告', body: '正文' },
      { to: 'a@b.c', attachments: ['C:/tmp/x.pdf'] },
    );
    emailSend.mockResolvedValueOnce({ ok: false, status: 'failed', error: 'smtp down' });
    expect((await call('/notify/email', 'POST', { to: 'a@b.c', subject: 's', body: 'b' })).status).toBe(502);
    expect((await call('/notify/email', 'POST', { subject: 's', body: 'b' })).status).toBe(400);
  });

  it('notify/email 带 channelId = 通道凭据优先、白名单不可被内联放宽', async () => {
    const emailSend = vi.fn(async () => ({ ok: true, status: 'succeeded' as const }));
    deps.notifyEmailSend = emailSend as unknown as typeof sendEmailDirect;
    const ch = repo.create({
      kind: 'email',
      name: 'work',
      config: { host: 'smtp.example', user: 'u', pass: 'p', to: 'a@b.c', allowedToDomain: 'b.c' },
    });
    await call('/notify/email', 'POST', { channelId: ch.id, to: 'x@b.c', subject: 's', body: 'b' });
    expect(emailSend).toHaveBeenCalledWith(
      expect.objectContaining({ host: 'smtp.example', allowedToDomain: 'b.c' }),
      expect.anything(),
      expect.objectContaining({ to: 'x@b.c' }),
    );
    // 非 email kind 通道 / 不存在的 id → 404
    const bot = repo.create({ kind: 'wecom', name: 'bot', config: { url: 'https://qy' } });
    expect((await call('/notify/email', 'POST', { channelId: bot.id, to: 'x@y.z', subject: 's', body: 'b' })).status).toBe(404);
    expect((await call('/notify/email', 'POST', { channelId: 'nope', to: 'x@y.z', subject: 's', body: 'b' })).status).toBe(404);
  });

  it('notify/email 未配置通道且无 config = 502 带指引错误', async () => {
    deps.notifyEmailSend = (async () => ({ ok: true, status: 'succeeded' as const })) as unknown as typeof sendEmailDirect;
    const res = await call('/notify/email', 'POST', { to: 'a@b.c', subject: 's', body: 'b' });
    expect(res.status).toBe(502);
    expect((res.body.result as { error: string }).error).toContain('no email channel configured');
  });
});

describe('notify token 面（项目会话只发不改，2026-12-13 裁决）', () => {
  const emailSend = vi.fn(async () => ({ ok: true, status: 'succeeded' as const }));

  beforeEach(() => {
    deps.notifyEmailSend = emailSend as unknown as typeof sendEmailDirect;
    // token 面豁免段的 401 闸在路由里自把：给个「一律未认证」的 auth stub
    deps.auth = { isAuthenticated: () => false } as never;
    projects.register({ path: '/tmp/proj-a', name: 'a', token: 'tok-a', source: 'init' });
    projects.register({ path: '/tmp/proj-s', name: 's', token: 'tok-s', source: 'init', superagent: true });
    repo.create({ kind: 'email', name: 'work', config: { host: 'smtp.example', to: 'a@b.c', allowedToDomain: 'b.c' } });
  });

  it('无凭据 → 401（豁免段门由路由自把）', async () => {
    expect((await call('/notify/channels', 'GET')).status).toBe(401);
    expect((await call('/notify/email', 'POST', { to: 'a@b.c', subject: 's', body: 'b' })).status).toBe(401);
  });

  it('坏 token → 401', async () => {
    expect((await call('/notify/channels', 'GET', undefined, 'bad')).status).toBe(401);
  });

  it('普通项目：清单脱敏（无 config）+ 发邮件走 channelId 可以 + 改配置/内联 config 403', async () => {
    const list = await call('/notify/channels', 'GET', undefined, 'tok-a');
    expect(list.status).toBe(200);
    const rows = list.body.channels as Array<{ config?: unknown; host?: unknown }>;
    expect(rows).toHaveLength(1);
    expect(rows[0]).not.toHaveProperty('config');
    // 测试发送：可以（发送类）
    expect((await call(`/notify/channels/${(repo.list()[0] as { id: string }).id}/test`, 'POST', undefined, 'tok-a')).status).toBe(200);
    // 发邮件走 channelId：可以
    const sent = await call('/notify/email', 'POST', { channelId: (repo.list()[0] as { id: string }).id, to: 'x@b.c', subject: 's', body: 'b' }, 'tok-a');
    expect(sent.status).toBe(200);
    // 内联 config：403
    expect((await call('/notify/email', 'POST', { config: { host: 'x' }, to: 'a@b.c', subject: 's', body: 'b' }, 'tok-a')).status).toBe(403);
    // 通道增删改：403
    expect((await call('/notify/channels', 'POST', { kind: 'wecom', name: 'x', config: { url: 'https://qy' } }, 'tok-a')).status).toBe(403);
    expect((await call(`/notify/channels/${(repo.list()[0] as { id: string }).id}`, 'PUT', { enabled: false }, 'tok-a')).status).toBe(403);
    expect((await call(`/notify/channels/${(repo.list()[0] as { id: string }).id}`, 'DELETE', undefined, 'tok-a')).status).toBe(403);
  });

  it('superagent 项目 token：全量读写（清单不脱敏、可增改删）', async () => {
    const list = await call('/notify/channels', 'GET', undefined, 'tok-s');
    expect((list.body.channels as Array<{ config?: unknown }>).at(0)).toHaveProperty('config');
    expect((await call('/notify/channels', 'POST', { kind: 'wecom', name: 'x', config: { url: 'https://qy' } }, 'tok-s')).status).toBe(201);
    expect((await call(`/notify/channels/${(repo.list()[0] as { id: string }).id}`, 'PUT', { enabled: false }, 'tok-s')).status).toBe(200);
    expect((await call(`/notify/channels/${(repo.list()[0] as { id: string }).id}`, 'DELETE', undefined, 'tok-s')).status).toBe(200);
    // 内联 SMTP config 也放行
    expect((await call('/notify/email', 'POST', { config: { host: 'smtp2.example' }, to: 'a@b.c', subject: 's', body: 'b' }, 'tok-s')).status).toBe(200);
  });
});
