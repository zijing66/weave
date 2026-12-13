import { z } from 'zod';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { WeaveServerDeps } from '../server.js';
import { readJson, sendJson } from '../http.js';
import {
  isNotifyChannelKind,
  type NotifyChannelConfig,
} from '../../repositories/notify-channels.js';
import { sendToChannel, sendEmailDirect } from '../../hooks/notify-channels.js';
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
    sendKey: z.string().max(300).optional(),
    token: z.string().max(300).optional(),
    allowedToDomain: z.string().max(300).optional(),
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

/** 每类通道的必填字段——只答「这个 kind 至少要有哪些键」。 */
function configProblem(kind: string, config: NotifyChannelConfig): string | null {
  if (kind === 'email') {
    return config.host && config.to ? null : 'email channel needs host and to';
  }
  if (kind === 'serverchan') return config.sendKey ? null : 'serverchan channel needs sendKey';
  if (kind === 'pushplus') return config.token ? null : 'pushplus channel needs token';
  return config.url ? null : `${kind} channel needs url`;
}

export async function handleNotifyChannelRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  deps: WeaveServerDeps,
  pathname: string,
  _url: URL,
): Promise<boolean> {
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
  const caller = tokenProject ? { superagent: tokenProject.superagent === true } : undefined;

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
    const result = await send(channel, {
      title: 'weave',
      body: 'Test notification from weave',
      tag: 'weave-test',
      url: '/',
    });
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
