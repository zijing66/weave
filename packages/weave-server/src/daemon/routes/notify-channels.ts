import { z } from 'zod';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { WeaveServerDeps } from '../server.js';
import { readJson, sendJson } from '../http.js';
import {
  isNotifyChannelKind,
  type NotifyChannelConfig,
  type NotifyChannelRow,
} from '../../repositories/notify-channels.js';
import {
  sendToChannel,
  sendEmailDirect,
  sendChannelContent,
  channelAllowedTypes,
  CHANNEL_TYPE_SUPPORT,
  CHANNEL_TYPE_LIMITS,
  DEFAULT_CHANNEL_TYPES,
  type ChannelContent,
} from '../../hooks/notify-channels.js';
import { resolveNotifyChannelIds, resolveNotifyTarget } from '../../hooks/notify-fanout.js';
import type { WebhookResult } from '../../hooks/handlers/webhook.js';
import type { ProjectRow } from '../../repositories/projects.js';

/**
 * 认证三分（launch token 面先例）：
 * - Bearer 项目 token：会话（项目 .weave/token）——只读脱敏清单、测试发送、发邮件
 *   （必须走已配置通道的 channelId）；**通道增删改与内联 SMTP config 仅 superagent
 *   项目**（用户裁决 2026-12-13：其他会话只可以发送邮件，不能修改邮件配置）。
 * - dashboard 凭据（cookie / x-weave-local）：全量读写。
 * - 都没有：401（/notify/* 在 isPublicRequest 豁免段内，门由本路由自把）。
 */
function bearerOf(req: IncomingMessage): string | null {
  const header = req.headers?.['authorization'];
  if (typeof header !== 'string') return null;
  const m = header.match(/^Bearer\s+(.+)$/i);
  return m ? m[1]!.trim() : null;
}

/** config 是平台凭据的并集；按 kind 校验必填项（写入口直接拒，不让坏通道落库）。 */
const ConfigBody = z
  .object({
    url: z.string().max(2_000).optional(),
    secret: z.string().max(400).optional(),
    host: z.string().max(300).optional(),
    port: z.number().int().min(1).max(65_535).optional(),
    secure: z.boolean().optional(),
    user: z.string().max(300).optional(),
    pass: z.string().max(1_000).optional(),
    from: z.string().max(300).optional(),
    to: z.string().max(1_000).optional(),
    appId: z.string().max(300).optional(),
    appSecret: z.string().max(1_000).optional(),
    robotCode: z.string().max(300).optional(),
    allowedToDomain: z.string().max(300).optional(),
    allowedTypes: z.array(z.enum(['text', 'markdown', 'image', 'file', 'link', 'card'])).max(6).optional(),
  })
  .strict();

/** 通用邮件发送体（`POST /notify/email`）：收件人必填，其余走通道配置覆盖。 */
const EmailBody = z
  .object({
    channelId: z.string().optional(),
    config: ConfigBody.partial().optional(),
    to: z.string().min(1).max(1_000),
    cc: z.string().max(1_000).optional(),
    bcc: z.string().max(1_000).optional(),
    subject: z.string().min(1).max(500),
    body: z.string().max(200_000),
    html: z.boolean().optional(),
    attachments: z.array(z.string().max(1_000)).max(20).optional(),
  })
  .strict();

const ChannelBody = z.object({
  kind: z.string().refine(isNotifyChannelKind, { message: 'unknown channel kind' }),
  name: z.string().min(1).max(100),
  config: ConfigBody,
  enabled: z.boolean().optional(),
});

const ChannelPatchBody = ChannelBody.partial();

/** 通道选择体（项目级/会话级）：null = 继承上游，[] = 不发，[id…] = 只发这些。
 *  targets = 应用通道目标群（channelId→群 id）；项目级对选中的应用通道必填。 */
const SelectionBody = z.object({
  channelIds: z.array(z.string().min(1).max(200)).max(50).nullable(),
  targets: z.record(z.string().max(200), z.string().min(1).max(500)).nullable().optional(),
});

/** 通用发送体（`POST /notify/send`）：类型词表封闭，title/url/attachments/卡片行可选。 */
const SendBody = z
  .object({
    channelId: z.string().min(1).max(200).optional(),
    /** 调用方会话（token 面建议传）：级联解析用它的会话/项目选择。 */
    sessionId: z.string().min(1).max(200).optional(),
    type: z.enum(['text', 'markdown', 'image', 'file', 'link', 'card']).default('text'),
    title: z.string().max(500).optional(),
    content: z.string().min(1).max(200_000),
    url: z.string().max(2_000).optional(),
    attachments: z.array(z.string().min(1).max(1_000)).max(20).optional(),
    fields: z.array(z.object({ key: z.string().min(1).max(200), value: z.string().max(1_000) })).max(20).optional(),
    buttons: z.array(z.object({ title: z.string().min(1).max(100), url: z.string().min(1).max(2_000) })).max(6).optional(),
  })
  .strict();

type SendBodyType = z.infer<typeof SendBody>;

/**
 * 发送闸唯一单点：级联解析可用集（带 sessionId 用会话级联，token 面落到自己的
 * 项目级，dashboard 面全集）→ 点名必须在集内 → 类型闸（config.allowedTypes）→
 * 平台发送。不带 channelId = 解析集内允许该类型的通道全发（与提醒扇出同面）。
 */
async function sendViaGate(
  deps: WeaveServerDeps,
  caller: { superagent: boolean; projectId: number } | undefined,
  body: SendBodyType,
): Promise<{ result: WebhookResult; status: number }> {
  const repo = deps.notifyChannels;
  const send = deps.notifySendContent ?? sendChannelContent;
  if (!repo) {
    return { result: { ok: false, status: 'failed', error: 'Notify channels unavailable' }, status: 503 };
  }
  // 级联解析：sessionId 显式给出（token 面只许自己项目的会话）；否则 token 面
  // 落到调用方项目级，dashboard 面无项目上下文 = 全部启用通道。
  let scopeProjectId = caller?.projectId;
  let session: ReturnType<NonNullable<typeof deps.hookSessions>['getBySessionId']> | undefined;
  if (body.sessionId) {
    session = deps.hookSessions?.getBySessionId(body.sessionId);
    if (!session) {
      return { result: { ok: false, status: 'failed', error: 'session not found' }, status: 404 };
    }
    if (caller && session.projectId != null && session.projectId !== caller.projectId) {
      return {
        result: { ok: false, status: 'failed', error: 'forbidden: session belongs to another project' },
        status: 403,
      };
    }
    scopeProjectId = session.projectId ?? scopeProjectId;
  }
  const project = scopeProjectId != null ? deps.projects?.getById(scopeProjectId) : undefined;
  const sel = resolveNotifyChannelIds(session?.notifyChannelIds, project?.notifyChannelIds);
  const enabled = repo.listEnabled();
  const inScope =
    sel === null ? enabled : enabled.filter((c) => sel.includes(c.id));
  if (inScope.length === 0) {
    return {
      result: { ok: false, status: 'failed', error: 'no outbound channel in scope (session/project selection or none enabled)' },
      status: 502,
    };
  }
  const targetOf = (channelId: string): string | null =>
    resolveNotifyTarget(channelId, session?.notifyTargets, project?.notifyTargets);
  const content: ChannelContent = {
    type: body.type,
    ...(body.title !== undefined ? { title: body.title } : {}),
    content: body.content,
    ...(body.url !== undefined ? { url: body.url } : {}),
    ...(body.attachments !== undefined ? { attachments: body.attachments } : {}),
    ...(body.fields !== undefined ? { fields: body.fields } : {}),
    ...(body.buttons !== undefined ? { buttons: body.buttons } : {}),
  };
  if (body.channelId) {
    const channel = inScope.find((c) => c.id === body.channelId);
    if (!channel) {
      return {
        result: { ok: false, status: 'failed', error: 'forbidden: channel not in this session/project notify scope' },
        status: 403,
      };
    }
    const result = await send(channel, content, undefined, targetOf(channel.id));
    return { result, status: result.ok ? 200 : 502 };
  }
  // 广播：解析集内允许该类型的通道全发（逐通道隔离失败，与提醒扇出同纪律）。
  const targets = inScope.filter((c) => channelAllowedTypes(c.config).includes(body.type));
  if (targets.length === 0) {
    return {
      result: { ok: false, status: 'failed', error: `no channel in scope allows type "${body.type}"` },
      status: 502,
    };
  }
  const results = await Promise.all(targets.map((c) => send(c, content, undefined, targetOf(c.id)).catch((err) => ({
    ok: false,
    status: 'failed' as const,
    error: err instanceof Error ? err.message : String(err),
  }))));
  const failed = results.filter((r) => !r.ok);
  return {
    result: {
      ok: failed.length < results.length,
      status: failed.length === 0 ? 'succeeded' : 'failed',
      output: `sent to ${results.length - failed.length}/${results.length} channel(s)`,
      ...(failed.length > 0 ? { error: failed.map((f) => f.error ?? f.status).join('; ') } : {}),
    },
    status: failed.length < results.length ? 200 : 502,
  };
}

/** 级联解析后的可用通道（/notify/available 面）：应用通道带解析好的目标群。 */
function availableChannelsOf(
  deps: WeaveServerDeps,
  sessionId?: string,
): Array<{ channel: NotifyChannelRow; target: string | null }> {
  const repo = deps.notifyChannels;
  if (!repo) return [];
  const enabled = repo.listEnabled();
  const session = sessionId ? deps.hookSessions?.getBySessionId(sessionId) : undefined;
  const project =
    session?.projectId != null ? deps.projects?.getById(session.projectId) : undefined;
  const sel = resolveNotifyChannelIds(session?.notifyChannelIds, project?.notifyChannelIds);
  const picked = sel === null ? enabled : enabled.filter((c) => sel.includes(c.id));
  return picked.map((channel) => ({
    channel,
    target: resolveNotifyTarget(channel.id, session?.notifyTargets, project?.notifyTargets),
  }));
}

/** 每类通道的必填字段——只答「这个 kind 至少要有哪些键」。 */
function configProblem(kind: string, config: NotifyChannelConfig): string | null {
  if (kind === 'email') {
    return config.host && config.to ? null : 'email channel needs host and to';
  }
  if (kind === 'feishu-app') {
    return config.appId && config.appSecret ? null : 'feishu-app channel needs appId and appSecret';
  }
  if (kind === 'dingtalk-app') {
    return config.appId && config.appSecret && config.robotCode
      ? null
      : 'dingtalk-app channel needs appId, appSecret and robotCode';
  }
  if (kind !== 'wecom' && kind !== 'feishu' && kind !== 'dingtalk') return null; // 退役 kind 不验
  return config.url ? null : `${kind} channel needs url`;
}

export async function handleNotifyChannelRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  deps: WeaveServerDeps,
  pathname: string,
  url: URL,
): Promise<boolean> {
  // 本模块同时挂 dashboard 面的通道选择（项目/会话级），不止 /notify 前缀。
  if (!pathname.startsWith('/notify') && !/^\/(sessions\/[^/]+|projects\/\d+)\/notify-channels$/.test(pathname)) {
    return false;
  }
  const token = bearerOf(req);
  let tokenProject: ProjectRow | undefined;
  if (token) {
    tokenProject = deps.projects?.getByToken(token);
    if (!tokenProject) {
      sendJson(res, 401, { error: 'Invalid or missing project token' });
      return true;
    }
    if (tokenProject.archivedAt) {
      sendJson(res, 409, { error: 'Project is archived' });
      return true;
    }
  } else if (deps.auth && !deps.auth.isAuthenticated(req.headers)) {
    sendJson(res, 401, { error: 'Unauthorized' });
    return true;
  }
  /** token 面调用方；undefined = dashboard 凭据（全量）。 */
  const caller = tokenProject ? { superagent: tokenProject.superagent === true, projectId: tokenProject.id } : undefined;

  if (pathname === '/notify/email' && req.method === 'POST') {
    const parsed = await parseOr400(req, res, EmailBody);
    if (!parsed) return true;
    const repo = deps.notifyChannels;
    // 内联 SMTP config 是管理面能力：普通项目会话只许走已配置通道的 channelId
    if (caller && !caller.superagent && parsed.config && Object.keys(parsed.config).length > 0) {
      sendJson(res, 403, {
        error: 'inline SMTP config is limited to the dashboard / superagent project — pass channelId of a configured email channel',
      });
      return true;
    }
    let config: Partial<NotifyChannelConfig> = parsed.config ?? {};
    if (parsed.channelId) {
      const channel = repo?.getById(parsed.channelId);
      if (!channel || channel.kind !== 'email') {
        sendJson(res, 404, { error: 'email channel not found' });
        return true;
      }
      // 通道凭据优先，内联 config 只补通道没存的键；白名单恒取通道的（管理决策，内联不得放宽）
      config = { ...parsed.config, ...channel.config, allowedToDomain: channel.config.allowedToDomain };
    } else if (!config.host) {
      sendJson(res, 502, {
        result: {
          ok: false,
          status: 'failed',
          error: 'no email channel configured — configure one in dashboard settings or pass inline SMTP config (host/user/pass/from)',
        },
      });
      return true;
    }
    const emailSend = deps.notifyEmailSend ?? sendEmailDirect;
    const result = await emailSend(config, { title: parsed.subject, body: parsed.body }, {
      to: parsed.to,
      ...(parsed.cc ? { cc: parsed.cc } : {}),
      ...(parsed.bcc ? { bcc: parsed.bcc } : {}),
      ...(parsed.html ? { html: true } : {}),
      ...(parsed.attachments ? { attachments: parsed.attachments } : {}),
    });
    sendJson(res, result.ok ? 200 : 502, { result });
    return true;
  }

  // ---- 通用发送（Agent 发结果的正式入口；提醒扇出同闸同集，见发送闸单点）----
  if (pathname === '/notify/send' && req.method === 'POST') {
    const parsed = await parseOr400(req, res, SendBody);
    if (!parsed) return true;
    const gated = await sendViaGate(deps, caller, parsed);
    sendJson(res, gated.status, { result: gated.result });
    return true;
  }

  // ---- 能力与可用面：Agent 发送前先读，不按 kind 猜 ----
  if (pathname === '/notify/capabilities' && req.method === 'GET') {
    sendJson(res, 200, { kinds: CHANNEL_TYPE_SUPPORT, limits: CHANNEL_TYPE_LIMITS, defaultTypes: DEFAULT_CHANNEL_TYPES });
    return true;
  }
  if (pathname === '/notify/available' && req.method === 'GET') {
    const available = availableChannelsOf(deps, url.searchParams.get('sessionId') ?? undefined);
    sendJson(res, 200, {
      channels: available.map(({ channel: c, target }) => ({
        id: c.id,
        kind: c.kind,
        name: c.name,
        types: channelAllowedTypes(c.config),
        target,
      })),
    });
    return true;
  }

  // ---- 通道选择级联（项目级 / 会话级）：dashboard 面，GET 回读 + PUT 落定 ----
  const selMatch =
    /^\/sessions\/([^/]+)\/notify-channels$/.exec(pathname) ??
    /^\/projects\/(\d+)\/notify-channels$/.exec(pathname);
  if (selMatch && (req.method === 'GET' || req.method === 'PUT')) {
    const isSession = pathname.startsWith('/sessions/');
    if (req.method === 'GET') {
      if (isSession) {
        const row = deps.hookSessions?.getBySessionId(decodeURIComponent(selMatch[1]!));
        if (!row) {
          sendJson(res, 404, { error: 'Session not found' });
          return true;
        }
        sendJson(res, 200, { channelIds: row.notifyChannelIds, targets: row.notifyTargets });
        return true;
      }
      const row = deps.projects?.getById(Number(selMatch[1]));
      if (!row) {
        sendJson(res, 404, { error: 'Project not found' });
        return true;
      }
      sendJson(res, 200, { channelIds: row.notifyChannelIds, targets: row.notifyTargets });
      return true;
    }
    let body: { channelIds: string[] | null; targets?: Record<string, string> | null };
    try {
      body = SelectionBody.parse(await readJson(req));
    } catch (err) {
      sendJson(res, 400, { error: err instanceof Error ? err.message : 'Invalid body' });
      return true;
    }
    // 项目级选中应用通道必须有目标群（会话级可缺 = 继承项目）；通道不存在/类型不符直接拒
    const repo = deps.notifyChannels;
    if (body.channelIds && body.channelIds.length > 0 && repo) {
      for (const id of body.channelIds) {
        const channel = repo.getById(id);
        if (!channel) {
          sendJson(res, 400, { error: `unknown channel: ${id}` });
          return true;
        }
        if (!isSession && (channel.kind === 'feishu-app' || channel.kind === 'dingtalk-app') && !body.targets?.[id]) {
          sendJson(res, 400, { error: `channel "${channel.name}" needs a target group at project level` });
          return true;
        }
      }
    }
    const targets = body.targets ?? null;
    if (isSession) {
      const sessionId = decodeURIComponent(selMatch[1]!);
      const row = deps.hookSessions?.setNotifyChannelIds(sessionId, body.channelIds);
      if (!row) {
        sendJson(res, 404, { error: 'Session not found' });
        return true;
      }
      const withTargets = deps.hookSessions?.setNotifyTargets(sessionId, targets) ?? row;
      sendJson(res, 200, { channelIds: withTargets.notifyChannelIds, targets: withTargets.notifyTargets });
      return true;
    }
    const projectId = Number(selMatch[1]);
    const row = deps.projects?.setNotifyChannelIds(projectId, body.channelIds);
    if (!row) {
      sendJson(res, 404, { error: 'Project not found' });
      return true;
    }
    const withTargets = deps.projects?.setNotifyTargets(projectId, targets) ?? row;
    sendJson(res, 200, { channelIds: withTargets.notifyChannelIds, targets: withTargets.notifyTargets });
    return true;
  }

  if (!pathname.startsWith('/notify/channels')) return false;
  const repo = deps.notifyChannels;
  if (!repo) {
    sendJson(res, 503, { error: 'Notify channels unavailable' });
    return true;
  }
  const send = deps.notifySend ?? sendToChannel;

  if (pathname === '/notify/channels') {
    if (req.method === 'GET') {
      // token 面的清单脱敏（凭据不出门；superagent 全量）：会话挑 channelId 只需要 id/kind/name/enabled
      const rows =
        caller && !caller.superagent
          ? repo.list().map(({ id, kind, name, enabled, createdAt }) => ({ id, kind, name, enabled, createdAt }))
          : repo.list();
      sendJson(res, 200, { channels: rows });
      return true;
    }
    if (req.method === 'POST') {
      if (caller && !caller.superagent) {
        sendJson(res, 403, { error: 'channel management is limited to the dashboard / superagent project' });
        return true;
      }
      const parsed = await parseOr400(req, res, ChannelBody);
      if (!parsed) return true;
      const problem = configProblem(parsed.kind, parsed.config);
      if (problem) {
        sendJson(res, 400, { error: problem });
        return true;
      }
      sendJson(res, 201, {
        channel: repo.create({
          kind: parsed.kind,
          name: parsed.name,
          config: parsed.config,
          enabled: parsed.enabled,
        }),
      });
      return true;
    }
  }

  const match = /^\/notify\/channels\/([^/]+)(\/test)?$/.exec(pathname);
  if (!match) return false;
  const id = decodeURIComponent(match[1]!);
  const isTest = Boolean(match[2]);

  if (isTest && req.method === 'POST') {
    const channel = repo.getById(id);
    if (!channel) {
      sendJson(res, 404, { error: 'Notify channel not found' });
      return true;
    }
    // 测试体可选：type（缺省 text）+ target（应用通道的目标群；webhook 类忽略）
    // + attachments（image/file 的 daemon 本机路径）
    let test: { type?: ChannelContent['type']; target?: string; attachments?: string[] } = {};
    try {
      const raw = await readJson(req);
      if (typeof raw === 'object' && raw !== null) test = raw as typeof test;
    } catch {
      // 空体/坏体按缺省
    }
    const type = test.type ?? 'text';
    const attachments = (test.attachments ?? []).map((p) => p.trim()).filter(Boolean);
    if ((type === 'image' || type === 'file') && attachments.length === 0) {
      sendJson(res, 400, { error: `${type} test needs an attachment path` });
      return true;
    }
    const sendContent = deps.notifySendContent ?? sendChannelContent;
    const content: ChannelContent = {
      type,
      title: 'weave',
      content: 'Test notification from weave',
      url: '/',
      ...(attachments.length ? { attachments } : {}),
    };
    if (channel.kind === 'feishu-app' || channel.kind === 'dingtalk-app') {
      if (!test.target) {
        sendJson(res, 400, { error: 'app channel test needs a target group id' });
        return true;
      }
      const result = await sendContent(channel, content, undefined, test.target);
      sendJson(res, result.ok ? 200 : 502, { result });
      return true;
    }
    if (type === 'text') {
      const result = await send(channel, {
        title: 'weave',
        body: 'Test notification from weave',
        tag: 'weave-test',
        url: '/',
      });
      sendJson(res, result.ok ? 200 : 502, { result });
      return true;
    }
    const result = await sendContent(channel, content);
    sendJson(res, result.ok ? 200 : 502, { result });
    return true;
  }

  if (match[1] === 'email' && !isTest && req.method === 'POST') {
    // `/notify/channels/email` 不再误入：通用邮件发送已上移到 `/notify/email`（前面处理）。
    return false;
  }

  if (req.method === 'PUT') {
    if (caller && !caller.superagent) {
      sendJson(res, 403, { error: 'channel management is limited to the dashboard / superagent project' });
      return true;
    }
    if (!repo.getById(id)) {
      sendJson(res, 404, { error: 'Notify channel not found' });
      return true;
    }
    const parsed = await parseOr400(req, res, ChannelPatchBody);
    if (!parsed) return true;
    const current = repo.getById(id)!;
    const problem = configProblem(parsed.kind ?? current.kind, parsed.config ?? current.config);
    if (problem) {
      sendJson(res, 400, { error: problem });
      return true;
    }
    sendJson(res, 200, { channel: repo.update(id, parsed) });
    return true;
  }

  if (req.method === 'DELETE') {
    if (caller && !caller.superagent) {
      sendJson(res, 403, { error: 'channel management is limited to the dashboard / superagent project' });
      return true;
    }
    if (!repo.delete(id)) {
      sendJson(res, 404, { error: 'Notify channel not found' });
      return true;
    }
    sendJson(res, 200, { ok: true });
    return true;
  }

  return false;
}

async function parseOr400<T extends z.ZodTypeAny>(
  req: IncomingMessage,
  res: ServerResponse,
  schema: T,
): Promise<z.infer<T> | null> {
  let raw: unknown;
  try {
    raw = await readJson(req);
  } catch {
    sendJson(res, 400, { error: 'Invalid JSON body' });
    return null;
  }
  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    sendJson(res, 400, { error: parsed.error.issues.map((i) => i.message).join('; ') });
    return null;
  }
  return parsed.data as z.infer<T>;
}
