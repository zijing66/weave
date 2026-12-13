import { createHmac } from 'node:crypto';
import { postJson, type WebhookResult } from './handlers/webhook.js';
import type { NotifyChannelConfig, NotifyChannelRow } from '../repositories/notify-channels.js';

/**
 * 平台侧业务码探测：群机器人被限流/密钥错时也回 HTTP 200 + body errcode/code
 * 非零——只看 HTTP 状态会把「平台拒收」记成「发送成功」。
 */
function platformCodeProblem(bodyText: string): string | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(bodyText);
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null) return null;
  const o = parsed as Record<string, unknown>;
  for (const key of ['errcode', 'code']) {
    const v = o[key];
    if (typeof v === 'number' && v !== 0) {
      const msg = typeof o.errmsg === 'string' ? o.errmsg : typeof o.msg === 'string' ? o.msg : '';
      return `platform error ${key}=${v}${msg ? `: ${msg}` : ''}`;
    }
  }
  return null;
}

/** 统一载荷：提醒扇出与编排出口都按这一份喂给各平台适配器。 */
export interface NotifyPayload {
  title: string;
  body: string;
  tag?: string;
  url?: string;
}

/** 邮件通用发送的覆盖项（通知扇出不传 = 全走通道配置的旧行为）。 */
export interface EmailOverride {
  /** 收件人（分号/逗号分隔多个）；缺省 = 通道配置的 to。 */
  to?: string;
  /** 抄送 / 密送（分号/逗号分隔）。 */
  cc?: string;
  bcc?: string;
  /** 正文按 HTML 渲染（缺省纯文本）。 */
  html?: boolean;
  /** 附件：daemon 本机绝对路径清单。 */
  attachments?: string[];
}

/** 邮件地址是否落在通道允许的发件域内（allowedToDomain 空 = 不限）。 */
export function emailRecipientAllowed(config: NotifyChannelConfig, to: string): boolean {
  const domain = config.allowedToDomain?.trim().toLowerCase();
  if (!domain) return true;
  return to
    .split(/[,;]/)
    .map((a) => a.trim().toLowerCase())
    .filter(Boolean)
    .every((a) => a.endsWith(`@${domain.replace(/^@/, '')}`));
}

/** 飞书自定义机器人签名：key = `${timestamp}\n${secret}`，消息为空串，base64。 */
export function feishuSign(timestamp: number, secret: string): string {
  return createHmac('sha256', `${timestamp}\n${secret}`).update('').digest('base64');
}

/** 钉钉加签：key = secret，消息 = `${timestamp}\n${secret}`，base64 后 URL 编码。 */
export function dingtalkSign(timestamp: number, secret: string): string {
  return createHmac('sha256', secret).update(`${timestamp}\n${secret}`).digest('base64');
}

/**
 * 单个通道的发送：平台差异只在这里（载荷形状、签名放 body 还是 URL、SMTP）。
 * HTTP 类全部走 postJson（协议白名单/5s 超时/响应截断的唯一边界）；邮件是
 * SMTP 协议，走 nodemailer 动态导入（daemon 启动不硬载，测试可 mock）。
 */
export async function sendToChannel(
  channel: Pick<NotifyChannelRow, 'kind' | 'config'>,
  payload: NotifyPayload,
  fetchImpl: typeof fetch = fetch,
): Promise<WebhookResult> {
  const config = channel.config;
  const text = `${payload.title}\n${payload.body}`;
  switch (channel.kind) {
    case 'wecom':
      return postJson(config.url ?? '', undefined, { msgtype: 'text', text: { content: text } }, fetchImpl, platformCodeProblem);
    case 'feishu': {
      const ts = Math.floor(Date.now() / 1000);
      return postJson(
        config.url ?? '',
        undefined,
        {
          ...(config.secret ? { timestamp: String(ts), sign: feishuSign(ts, config.secret) } : {}),
          msg_type: 'text',
          content: { text },
        },
        fetchImpl,
        platformCodeProblem,
      );
    }
    case 'dingtalk': {
      const ts = Date.now();
      let url = config.url ?? '';
      if (config.secret) {
        const sign = encodeURIComponent(dingtalkSign(ts, config.secret));
        const sep = url.includes('?') ? '&' : '?';
        url = `${url}${sep}timestamp=${ts}&sign=${sign}`;
      }
      return postJson(url, undefined, { msgtype: 'text', text: { content: text } }, fetchImpl, platformCodeProblem);
    }
    case 'serverchan':
      return postJson(
        `https://sctapi.ftqq.com/${config.sendKey ?? ''}.send`,
        undefined,
        { title: payload.title, desp: payload.body },
        fetchImpl,
        platformCodeProblem,
      );
    case 'pushplus':
      return postJson(
        'https://www.pushplus.plus/send',
        undefined,
        { token: config.token ?? '', title: payload.title, content: payload.body, template: 'txt' },
        fetchImpl,
        platformCodeProblem,
      );
    case 'email':
      return sendEmail(config, payload);
  }
}

/** 通用邮件发送（通知扇出与 MCP `notify_send_email` 共用）：override 有值即覆盖通道配置。 */
export async function sendEmailDirect(
  config: NotifyChannelConfig,
  payload: NotifyPayload,
  override?: EmailOverride,
): Promise<WebhookResult> {
  return sendEmail(config, payload, override);
}

async function sendEmail(
  config: NotifyChannelConfig,
  payload: NotifyPayload,
  override?: EmailOverride,
): Promise<WebhookResult> {
  const host = config.host;
  const to = override?.to?.trim() || config.to;
  if (!host || !to) {
    return { ok: false, status: 'failed', error: 'email channel needs host and to' };
  }
  if (override?.to && !emailRecipientAllowed(config, override.to)) {
    return { ok: false, status: 'failed', error: `recipient outside allowed domain (${config.allowedToDomain})` };
  }
  try {
    const nodemailer = (await import('nodemailer')).default;
    const transport = nodemailer.createTransport({
      host,
      port: config.port ?? 465,
      secure: config.secure ?? (config.port ?? 465) === 465,
      ...(config.user ? { auth: { user: config.user, pass: config.pass ?? '' } } : {}),
    });
    const info = await transport.sendMail({
      from: config.from ?? config.user ?? 'weave@localhost',
      to,
      ...(override?.cc ? { cc: override.cc } : {}),
      ...(override?.bcc ? { bcc: override.bcc } : {}),
      subject: payload.title,
      ...(override?.html ? { html: payload.body, text: stripHtml(payload.body) } : { text: payload.body }),
      ...(override?.attachments?.length
        ? { attachments: override.attachments.map((path) => ({ path })) }
        : {}),
    });
    return { ok: true, status: 'succeeded', output: String(info.messageId ?? 'sent') };
  } catch (err) {
    return { ok: false, status: 'failed', error: err instanceof Error ? err.message : String(err) };
  }
}

/** HTML 正文给纯文本回退客户端时的极简降级：剥标签 + 还原常见块级换行。 */
function stripHtml(html: string): string {
  return html
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|li|h[1-6]|tr)>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}
