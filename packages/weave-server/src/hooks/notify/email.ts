import type { WebhookResult } from '../handlers/webhook.js';
import type { NotifyChannelConfig } from '../../repositories/notify-channels.js';
import { emailRecipientAllowed } from './shared.js';
import type {
  ChannelContent,
  EmailOverride,
  NotifyChannelAdapter,
  NotifyPayload,
} from './types.js';

/** 邮件卡片：极简 HTML（标题 + 正文 + 键值表 + 按钮链接）。 */
export function emailCardHtml(
  title: string,
  body: string,
  fields: Array<{ key: string; value: string }>,
  buttons: Array<{ title: string; url: string }>,
): string {
  const esc = (s: string): string => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  return [
    `<div style="border:1px solid #ddd;border-radius:8px;padding:16px;max-width:560px;font-family:sans-serif">`,
    `<h3 style="margin:0 0 8px">${esc(title)}</h3>`,
    `<p style="white-space:pre-wrap;color:#333">${esc(body)}</p>`,
    ...(fields.length > 0
      ? [`<table style="font-size:13px;color:#555">${fields.map((f) => `<tr><td style="padding:2px 8px 2px 0">${esc(f.key)}</td><td>${esc(f.value)}</td></tr>`).join('')}</table>`]
      : []),
    ...(buttons.length > 0
      ? [`<p>${buttons.map((b) => `<a href="${esc(b.url)}" style="display:inline-block;margin-right:8px;padding:6px 12px;background:#1a73e8;color:#fff;border-radius:6px;text-decoration:none">${esc(b.title)}</a>`).join('')}</p>`]
      : []),
    `</div>`,
  ].join('');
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

/** 通用邮件发送（通知扇出与 MCP `notify_send_email` 共用）：override 有值即覆盖通道配置。 */
export async function sendEmailDirect(
  config: NotifyChannelConfig,
  payload: NotifyPayload,
  override?: EmailOverride,
): Promise<WebhookResult> {
  return sendEmail(config, payload, override);
}

export const emailAdapter: NotifyChannelAdapter = {
  sendMessage: (config: NotifyChannelConfig, payload: NotifyPayload) => sendEmail(config, payload),
  text: (config, text) => sendEmail(config, { title: 'weave', body: text }),
  markdown: (config, title, body) => sendEmail(config, { title: title ?? 'weave', body }),
  link: (config, title, content) => {
    const url = content.url ?? '';
    return sendEmail(config, { title: title ?? 'weave', body: `${content.content}\n${url}` });
  },
  card: (config, content) => {
    const title = content.title?.trim() || 'weave';
    return sendEmail(
      config,
      {
        title,
        body: emailCardHtml(title, content.content, content.fields ?? [], content.buttons ?? []),
      },
      { html: true },
    );
  },
  media: (config, content: ChannelContent, path) =>
    sendEmail(
      config,
      { title: content.title?.trim() ?? 'weave', body: content.content || path },
      { attachments: [path] },
    ),
};
