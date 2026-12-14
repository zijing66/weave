import type { IncomingMessage, ServerResponse } from 'node:http';
import { Readable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { openDatabase } from '../../db/db.js';
import { NotifyChannelRepository } from '../../repositories/notify-channels.js';
import { ProjectRepository } from '../../repositories/projects.js';
import { SessionRepository } from '../../repositories/sessions.js';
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

describe('notify-channels 通道选择级联路由', () => {
  let sessions: SessionRepository;

  beforeEach(() => {
    sessions = new SessionRepository(db);
    deps.hookSessions = sessions;
  });

  it('项目级 PUT/GET 往返 + 404', async () => {
    const p = projects.register({ path: '/tmp/proj-n', name: 'n', token: 'tok-n', source: 'init' });
    const a = repo.create({ kind: 'wecom', name: 'a', config: { url: 'https://qy' } }).id;
    const b = repo.create({ kind: 'wecom', name: 'b', config: { url: 'https://qy' } }).id;
    expect((await call(`/projects/${p.id}/notify-channels`, 'GET')).body.channelIds).toBeNull();
    expect((await call(`/projects/${p.id}/notify-channels`, 'PUT', { channelIds: [a, b] })).body.channelIds).toEqual([a, b]);
    expect((await call(`/projects/${p.id}/notify-channels`, 'PUT', { channelIds: [] })).body.channelIds).toEqual([]);
    expect((await call(`/projects/${p.id}/notify-channels`, 'PUT', { channelIds: null })).body.channelIds).toBeNull();
    expect((await call('/projects/9999/notify-channels', 'GET')).status).toBe(404);
    expect((await call('/projects/9999/notify-channels', 'PUT', { channelIds: [] })).status).toBe(404);
  });

  it('会话级 PUT/GET 往返 + 404', async () => {
    sessions.touch('s1', null);
    const c = repo.create({ kind: 'wecom', name: 'c', config: { url: 'https://qy' } }).id;
    expect((await call('/sessions/s1/notify-channels', 'GET')).body.channelIds).toBeNull();
    expect((await call('/sessions/s1/notify-channels', 'PUT', { channelIds: [c] })).body.channelIds).toEqual([c]);
    expect((await call('/sessions/s1/notify-channels', 'PUT', { channelIds: null })).body.channelIds).toBeNull();
    expect((await call('/sessions/nope/notify-channels', 'GET')).status).toBe(404);
    expect((await call('/sessions/nope/notify-channels', 'PUT', { channelIds: [] })).status).toBe(404);
  });
});

describe('/notify/send 发送闸（级联集 + 类型闸单点）', () => {
  let sessions: SessionRepository;
  const sendContent = vi.fn(async () => ({ ok: true, status: 'succeeded' as const }));
  const channelIds = (): string[] => repo.list().map((c) => c.id);

  beforeEach(() => {
    sessions = new SessionRepository(db);
    deps.hookSessions = sessions;
    deps.notifySendContent = sendContent as never;
    sendContent.mockClear();
    repo.create({ kind: 'wecom', name: 'a', config: { url: 'https://qy.example' } });
    repo.create({ kind: 'wecom', name: 'b', config: { url: 'https://qy.example' } });
  });

  it('不带 channelId = 解析集内允许该类型的通道全发（广播）', async () => {
    sessions.touch('s-all', null);
    sessions.setNotifyChannelIds('s-all', channelIds());
    const res = await call('/notify/send', 'POST', { sessionId: 's-all', type: 'text', content: 'hello' });
    expect(res.status).toBe(200);
    expect(sendContent).toHaveBeenCalledTimes(2);
    expect((res.body.result as { output: string }).output).toBe('sent to 2/2 channel(s)');
  });

  it('项目/会话都未接入通道 = 502（默认不接收）', async () => {
    sessions.touch('s-bare', null);
    const res = await call('/notify/send', 'POST', { sessionId: 's-bare', content: 'x' });
    expect(res.status).toBe(502);
    expect(String((res.body.result as { error: string }).error)).toContain('no outbound channel in scope');
  });

  it('带 channelId 点名：集内放行、集外 403', async () => {
    const [a, b] = channelIds();
    sessions.touch('s1', null);
    sessions.setNotifyChannelIds('s1', [a]);
    expect((await call('/notify/send', 'POST', { sessionId: 's1', channelId: a, content: 'x' })).status).toBe(200);
    expect(sendContent).toHaveBeenCalledTimes(1);
    const out = await call('/notify/send', 'POST', { sessionId: 's1', channelId: b, content: 'x' });
    expect(out.status).toBe(403);
    expect((out.body.result as { error: string }).error).toContain('not in this session/project notify scope');
  });

  it('会话级 [] 或类型被全关 = 502 带原因；未知会话 404', async () => {
    sessions.touch('s-none', null);
    sessions.setNotifyChannelIds('s-none', []);
    expect((await call('/notify/send', 'POST', { sessionId: 's-none', content: 'x' })).status).toBe(502);
    expect((await call('/notify/send', 'POST', { sessionId: 'ghost', content: 'x' })).status).toBe(404);
    repo.update(channelIds()[0]!, { config: { url: 'https://qy.example', allowedTypes: ['text'] } });
    sessions.touch('s-type', null);
    sessions.setNotifyChannelIds('s-type', channelIds().slice(0, 1));
    const res = await call('/notify/send', 'POST', { sessionId: 's-type', type: 'image', content: 'x' });
    expect(res.status).toBe(502);
    expect((res.body.result as { error: string }).error).toContain('allows type');
  });

  it('token 面：跨项目会话 403，本项目会话正常', async () => {
    deps.auth = { isAuthenticated: () => false } as never;
    const mine = projects.register({ path: '/tmp/proj-mine', name: 'm', token: 'tok-m', source: 'init' });
    const theirs = projects.register({ path: '/tmp/proj-their', name: 't', token: 'tok-t', source: 'init' });
    sessions.touch('s-mine', mine.id);
    sessions.touch('s-their', theirs.id);
    await call(`/projects/${mine.id}/notify-channels`, 'PUT', { channelIds: channelIds() }, 'tok-m');
    expect((await call('/notify/send', 'POST', { sessionId: 's-their', content: 'x' }, 'tok-m')).status).toBe(403);
    expect((await call('/notify/send', 'POST', { sessionId: 's-mine', content: 'x' }, 'tok-m')).status).toBe(200);
    // 不带 sessionId = 落到调用方项目级（项目已接入通道）
    expect((await call('/notify/send', 'POST', { content: 'x' }, 'tok-m')).status).toBe(200);
  });

  it('/notify/available 按级联集回读（带 types）；/notify/capabilities 出平台表', async () => {
    sessions.touch('s1', null);
    sessions.setNotifyChannelIds('s1', channelIds().slice(0, 1));
    const scoped = await call('/notify/available?sessionId=s1', 'GET');
    expect((scoped.body.channels as unknown[]).length).toBe(1);
    expect((scoped.body.channels as Array<{ types: string[] }>)[0]!.types).toEqual(['text', 'markdown']);
    // 不带会话/项目 = 未接入任何通道
    const all = await call('/notify/available', 'GET');
    expect((all.body.channels as unknown[]).length).toBe(0);
    const caps = await call('/notify/capabilities', 'GET');
    expect(caps.body.kinds).toMatchObject({ wecom: expect.anything() });
    expect(caps.body.limits).toMatchObject({ wecom: { fileBytes: expect.anything() } });
  });
});

describe('应用通道（认证在通道、目标群在项目/会话级）', () => {
  let sessions: SessionRepository;
  const sendContent = vi.fn(async () => ({ ok: true, status: 'succeeded' as const }));

  beforeEach(() => {
    sessions = new SessionRepository(db);
    deps.hookSessions = sessions;
    deps.notifySendContent = sendContent as never;
    sendContent.mockClear();
  });

  const createApp = async (kind: 'feishu-app' | 'dingtalk-app' = 'feishu-app') =>
    (await call('/notify/channels', 'POST', {
      kind,
      name: 'app',
      config: { appId: 'a', appSecret: 's', ...(kind === 'dingtalk-app' ? { robotCode: 'r' } : {}) },
    })).body.channel as { id: string };

  it('应用通道缺凭据 → 400；齐全 → 201', async () => {
    expect((await call('/notify/channels', 'POST', { kind: 'feishu-app', name: 'x', config: { appId: 'a' } })).status).toBe(400);
    expect((await call('/notify/channels', 'POST', { kind: 'dingtalk-app', name: 'x', config: { appId: 'a', appSecret: 's' } })).status).toBe(400);
    expect((await call('/notify/channels', 'POST', { kind: 'feishu-app', name: 'x', config: { appId: 'a', appSecret: 's' } })).status).toBe(201);
  });

  it('项目级选中应用通道必须带目标群；带上后往返', async () => {
    const p = projects.register({ path: '/tmp/proj-t', name: 't', token: 'tok-t', source: 'init' });
    const ch = await createApp();
    const missing = await call(`/projects/${p.id}/notify-channels`, 'PUT', { channelIds: [ch.id] });
    expect(missing.status).toBe(400);
    expect(String(missing.body.error)).toContain('needs a target group');
    const ok = await call(`/projects/${p.id}/notify-channels`, 'PUT', { channelIds: [ch.id], targets: { [ch.id]: 'proj-g' } });
    expect(ok.status).toBe(200);
    const read = await call(`/projects/${p.id}/notify-channels`, 'GET');
    expect(read.body.targets).toEqual({ [ch.id]: 'proj-g' });
  });

  it('会话级选中应用通道可缺目标（继承项目）；覆盖目标生效', async () => {
    const p = projects.register({ path: '/tmp/proj-u', name: 'u', token: 'tok-u', source: 'init' });
    const ch = await createApp();
    await call(`/projects/${p.id}/notify-channels`, 'PUT', { channelIds: [ch.id], targets: { [ch.id]: 'proj-g' } });
    sessions.touch('s-app', p.id);
    expect((await call('/sessions/s-app/notify-channels', 'PUT', { channelIds: [ch.id] })).status).toBe(200);
    // 发送按项目目标
    await call('/notify/send', 'POST', { sessionId: 's-app', channelId: ch.id, content: 'x' });
    expect(sendContent).toHaveBeenCalledTimes(1);
    expect(sendContent.mock.calls[0]![3]).toBe('proj-g');
    // 会话覆盖
    await call('/sessions/s-app/notify-channels', 'PUT', { channelIds: [ch.id], targets: { [ch.id]: 'sess-g' } });
    await call('/notify/send', 'POST', { sessionId: 's-app', channelId: ch.id, content: 'x' });
    expect(sendContent.mock.calls[1]![3]).toBe('sess-g');
  });

  it('available 行带解析后的目标群', async () => {
    const p = projects.register({ path: '/tmp/proj-v', name: 'v', token: 'tok-v', source: 'init' });
    const ch = await createApp();
    await call(`/projects/${p.id}/notify-channels`, 'PUT', { channelIds: [ch.id], targets: { [ch.id]: 'proj-g' } });
    sessions.touch('s-av', p.id);
    const res = await call('/notify/available?sessionId=s-av', 'GET');
    expect((res.body.channels as Array<{ target: string }>)[0]!.target).toBe('proj-g');
  });

  it('测试发送：应用通道缺 target 400，带 target 走内容发送', async () => {
    const ch = await createApp();
    expect((await call(`/notify/channels/${ch.id}/test`, 'POST')).status).toBe(400);
    const ok = await call(`/notify/channels/${ch.id}/test`, 'POST', { type: 'card', target: 'g1' });
    expect(ok.status).toBe(200);
    expect(sendContent.mock.calls[0]![1]).toMatchObject({ type: 'card' });
    expect(sendContent.mock.calls[0]![3]).toBe('g1');
  });

  it('测试发送：image/file 缺附件 400，带附件透传', async () => {
    const ch = await createApp();
    expect((await call(`/notify/channels/${ch.id}/test`, 'POST', { type: 'file', target: 'g1' })).status).toBe(400);
    const ok = await call(`/notify/channels/${ch.id}/test`, 'POST', { type: 'file', target: 'g1', attachments: ['C:/tmp/a.pdf'] });
    expect(ok.status).toBe(200);
    expect(sendContent.mock.calls[0]![1]).toMatchObject({ type: 'file', attachments: ['C:/tmp/a.pdf'] });
  });

  it('卡片类型走同一类型闸（默认关 → 502）', async () => {
    const w = repo.create({ kind: 'wecom', name: 'w', config: { url: 'https://qy' } });
    sessions.touch('s-card', null);
    sessions.setNotifyChannelIds('s-card', [w.id]);
    const res = await call('/notify/send', 'POST', { sessionId: 's-card', type: 'card', content: 'x' });
    expect(res.status).toBe(502);
    expect(String((res.body.result as { error: string }).error)).toContain('allows type');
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
