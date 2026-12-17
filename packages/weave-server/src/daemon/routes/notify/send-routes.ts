import { z } from 'zod';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { WeaveServerDeps } from '../../server.js';
import { sendJson } from '../../http.js';
import type { NotifyChannelConfig, NotifyChannelRow } from '../../../repositories/notify-channels.js';
import {
  sendEmailDirect,
  sendChannelContent,
  channelAllowedTypes,
  CHANNEL_TYPE_SUPPORT,
  CHANNEL_TYPE_LIMITS,
  DEFAULT_CHANNEL_TYPES,
  type ChannelContent,
} from '../../../hooks/notify-channels.js';
import { resolveNotifyChannelIds, resolveNotifyTarget } from '../../../hooks/notify-fanout.js';
import type { WebhookResult } from '../../../hooks/handlers/webhook.js';
import { ConfigBody, parseOr400, type NotifyCaller } from './shared.js';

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
  caller: NotifyCaller,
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
  const inScope = enabled.filter((c) => sel.includes(c.id));
  if (inScope.length === 0) {
    return {
      result: { ok: false, status: 'failed', error: 'no outbound channel in scope (attach channels to the project/session)' },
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
  const picked = enabled.filter((c) => sel.includes(c.id));
  return picked.map((channel) => ({
    channel,
    target: resolveNotifyTarget(channel.id, session?.notifyTargets, project?.notifyTargets),
  }));
}

/**
 * 外发发送路由：邮件、通用发送、能力与可用面。返回 true = 本路由认领。
 */
export async function handleNotifySendRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  deps: WeaveServerDeps,
  pathname: string,
  url: URL,
  caller: NotifyCaller,
): Promise<boolean> {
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

  return false;
}
