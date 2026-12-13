import { createHmac } from 'node:crypto';
import { basename } from 'node:path';
import { statSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { postJson, postMultipart, type WebhookResult } from './handlers/webhook.js';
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

/** 通用发送的内容类型（`/notify/send` 与各通道 allowedTypes 的词表）。 */
export type NotifySendType = 'text' | 'markdown' | 'image' | 'file' | 'link' | 'card';

/** 通道缺省放行的类型：image/file/card 是管理决策（默认关）。 */
export const DEFAULT_CHANNEL_TYPES: readonly NotifySendType[] = ['text', 'markdown'];

/** 类型全词表（config 里存的 allowedTypes 按它过滤坏值）。 */
const ALL_SEND_TYPES: readonly NotifySendType[] = ['text', 'markdown', 'image', 'file', 'link', 'card'];

/** 通道 config 放行的类型（缺省 = text/markdown；坏值剔除）。 */
export function channelAllowedTypes(config: NotifyChannelConfig): NotifySendType[] {
  const raw = config.allowedTypes;
  if (!Array.isArray(raw)) return [...DEFAULT_CHANNEL_TYPES];
  return raw.filter((v): v is NotifySendType => (ALL_SEND_TYPES as readonly string[]).includes(v));
}

/** 各通道的平台上限（capabilities 面 + 发送闸共用；字节）。 */
export const CHANNEL_TYPE_LIMITS: Record<string, { fileBytes?: number; imageBytes?: number }> = {
  wecom: { fileBytes: 20 * 1024 * 1024, imageBytes: 2 * 1024 * 1024 },
  'feishu-app': { fileBytes: 30 * 1024 * 1024, imageBytes: 10 * 1024 * 1024 },
  'dingtalk-app': { fileBytes: 20 * 1024 * 1024, imageBytes: 20 * 1024 * 1024 },
};

/** 各通道按类型可发什么（capabilities 面派生；平台能力事实，不随 config 变）。 */
export const CHANNEL_TYPE_SUPPORT: Record<string, readonly NotifySendType[]> = {
  wecom: ['text', 'markdown', 'image', 'file', 'link', 'card'],
  feishu: ['text', 'markdown', 'card'],
  dingtalk: ['text', 'markdown', 'link', 'card'],
  email: ['text', 'markdown', 'image', 'file', 'link', 'card'],
  'feishu-app': ['text', 'markdown', 'image', 'file', 'link', 'card'],
  'dingtalk-app': ['text', 'markdown', 'image', 'file', 'link', 'card'],
};

/** 通用发送请求（Agent 发结果的载荷形状；`/notify/send` 与 MCP 共用）。 */
export interface ChannelContent {
  type: NotifySendType;
  title?: string;
  /** 正文（text/markdown/link 的描述文字；card 的正文段落）。 */
  content: string;
  /** link 的跳转地址（image/file 的 daemon 本机绝对路径也可放 attachments）。 */
  url?: string;
  /** 附件：daemon 本机绝对路径（email 附件 / 媒体类通道的来源）。 */
  attachments?: string[];
  /** card 的键值行（平台卡片里的信息行）。 */
  fields?: Array<{ key: string; value: string }>;
  /** card 的跳转按钮（title + url）。 */
  buttons?: Array<{ title: string; url: string }>;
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

/** 应用通道缺目标群：发送前统一拒（目标群按项目/会话级指定，不在通道里）。 */
function missingTarget(kind: string, target: string | null | undefined): WebhookResult | null {
  if (target) return null;
  return {
    ok: false,
    status: 'failed',
    error: `${kind} channel needs a target group (set it in the project/session notify selection)`,
  };
}

/**
 * 单个通道的发送：平台差异只在这里（载荷形状、签名放 body 还是 URL、SMTP）。
 * HTTP 类全部走 postJson（协议白名单/5s 超时/响应截断的唯一边界）；邮件是
 * SMTP 协议，走 nodemailer 动态导入（daemon 启动不硬载，测试可 mock）。
 * target = 应用通道的目标群（chat_id / openConversationId）；webhook 类忽略。
 */
export async function sendToChannel(
  channel: Pick<NotifyChannelRow, 'kind' | 'config'>,
  payload: NotifyPayload,
  fetchImpl: typeof fetch = fetch,
  target?: string | null,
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
    case 'feishu-app':
      return sendFeishuApp(config, target, 'text', { text }, fetchImpl);
    case 'dingtalk-app':
      return sendDingtalkApp(config, target, 'sampleText', { content: text }, fetchImpl);
    case 'email':
      return sendEmail(config, payload);
    default:
      return { ok: false, status: 'failed', error: `unsupported channel kind "${channel.kind}"` };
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

/**
 * 通用内容发送（`/notify/send` 的执行端）：type → 平台消息形状映射。类型闸先判
 * config.allowedTypes（管理决策），再判平台支持（CHANNEL_TYPE_SUPPORT）；大小闸
 * 在读文件前拒。target = 应用通道的目标群（调用方按级联解析好传入）。
 */
export async function sendChannelContent(
  channel: Pick<NotifyChannelRow, 'kind' | 'config'>,
  content: ChannelContent,
  fetchImpl: typeof fetch = fetch,
  target?: string | null,
): Promise<WebhookResult> {
  const allowed = channelAllowedTypes(channel.config);
  if (!allowed.includes(content.type)) {
    return { ok: false, status: 'failed', error: `channel does not allow type "${content.type}" (allowed: ${allowed.join(', ')})` };
  }
  const supported = CHANNEL_TYPE_SUPPORT[channel.kind];
  if (!supported?.includes(content.type)) {
    return { ok: false, status: 'failed', error: `${channel.kind} channel does not support type "${content.type}"` };
  }
  const config = channel.config;
  const title = content.title?.trim();
  switch (content.type) {
    case 'text': {
      const text = title ? `${title}\n${content.content}` : content.content;
      return sendTextLike(channel, text, fetchImpl, target);
    }
    case 'markdown': {
      const text = title ? `${title}\n${content.content}` : content.content;
      return sendMarkdownLike(channel, title, content.content, text, fetchImpl, target);
    }
    case 'link': {
      return sendLinkLike(channel, title, content, fetchImpl, target);
    }
    case 'card': {
      return sendCard(channel, content, fetchImpl, target);
    }
    case 'image':
    case 'file': {
      const path = content.attachments?.[0] ?? content.url;
      if (!path) {
        return { ok: false, status: 'failed', error: `${content.type} send needs a daemon-local path (attachments[0])` };
      }
      const sizeProblem = checkMediaSize(channel.kind, content.type, path);
      if (sizeProblem) return sizeProblem;
      if (channel.kind === 'wecom') return sendWecomMedia(config, content.type, path, fetchImpl);
      if (channel.kind === 'feishu-app') return sendFeishuMedia(config, content.type, path, target, fetchImpl);
      if (channel.kind === 'dingtalk-app') return sendDingtalkMedia(config, content.type, path, target, fetchImpl);
      if (channel.kind === 'email') {
        return sendEmail(config, { title: title ?? 'weave', body: content.content || path }, { attachments: [path] });
      }
      return { ok: false, status: 'failed', error: `${channel.kind} channel does not support type "${content.type}"` };
    }
  }
}

/** 图片/文件大小闸（读文件前按 stat 拒；平台上限见 CHANNEL_TYPE_LIMITS）。 */
function checkMediaSize(kind: string, type: 'image' | 'file', path: string): WebhookResult | null {
  const limit = type === 'image' ? CHANNEL_TYPE_LIMITS[kind]?.imageBytes : CHANNEL_TYPE_LIMITS[kind]?.fileBytes;
  if (limit === undefined) return null;
  let size: number;
  try {
    size = statSync(path).size;
  } catch {
    return { ok: false, status: 'failed', error: `attachment not readable on daemon: ${path}` };
  }
  if (size > limit) {
    return { ok: false, status: 'failed', error: `${type} exceeds ${Math.floor(limit / 1024 / 1024)}MB limit (${size} bytes)` };
  }
  return null;
}

/** 纯文本类消息（text 降级与不支持 markdown 的通道共用）：签名/URL 形状与扇出同源。 */
async function sendTextLike(
  channel: Pick<NotifyChannelRow, 'kind' | 'config'>,
  text: string,
  fetchImpl: typeof fetch,
  target?: string | null,
): Promise<WebhookResult> {
  const config = channel.config;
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
    case 'feishu-app':
      return sendFeishuApp(config, target, 'text', { text }, fetchImpl);
    case 'dingtalk-app':
      return sendDingtalkApp(config, target, 'sampleText', { content: text }, fetchImpl);
    case 'email':
      return sendEmail(config, { title: 'weave', body: text });
    default:
      return { ok: false, status: 'failed', error: `unsupported channel kind "${channel.kind}"` };
  }
}

/** markdown 类：有原生 markdown 的走原生，其余降级为纯文本（应用通道走卡片承载）。 */
async function sendMarkdownLike(
  channel: Pick<NotifyChannelRow, 'kind' | 'config'>,
  title: string | undefined,
  body: string,
  text: string,
  fetchImpl: typeof fetch,
  target?: string | null,
): Promise<WebhookResult> {
  const config = channel.config;
  if (channel.kind === 'wecom') {
    return postJson(config.url ?? '', undefined, { msgtype: 'markdown', markdown: { content: text } }, fetchImpl, platformCodeProblem);
  }
  if (channel.kind === 'dingtalk') {
    const ts = Date.now();
    let url = config.url ?? '';
    if (config.secret) {
      const sign = encodeURIComponent(dingtalkSign(ts, config.secret));
      const sep = url.includes('?') ? '&' : '?';
      url = `${url}${sep}timestamp=${ts}&sign=${sign}`;
    }
    return postJson(url, undefined, { msgtype: 'markdown', markdown: { title: title ?? 'weave', text } }, fetchImpl, platformCodeProblem);
  }
  if (channel.kind === 'feishu-app') {
    return sendFeishuApp(config, target, 'interactive', feishuCard(title ?? 'weave', body, [], []), fetchImpl);
  }
  if (channel.kind === 'dingtalk-app') {
    return sendDingtalkApp(config, target, 'sampleMarkdown', { title: title ?? 'weave', text }, fetchImpl);
  }
  if (channel.kind === 'email') return sendEmail(config, { title: title ?? 'weave', body });
  return sendTextLike(channel, text, fetchImpl, target);
}

/** 链接类：钉钉原生 link 档，其余降级为 markdown 链接行/文本。 */
async function sendLinkLike(
  channel: Pick<NotifyChannelRow, 'kind' | 'config'>,
  title: string | undefined,
  content: ChannelContent,
  fetchImpl: typeof fetch,
  target?: string | null,
): Promise<WebhookResult> {
  const config = channel.config;
  const url = content.url ?? '';
  if (channel.kind === 'dingtalk' || channel.kind === 'dingtalk-app') {
    const msg = { title: title ?? 'weave', text: content.content, messageUrl: url, picUrl: '' };
    if (channel.kind === 'dingtalk-app') {
      return sendDingtalkApp(config, target, 'sampleLink', msg, fetchImpl);
    }
    const ts = Date.now();
    let hookUrl = config.url ?? '';
    if (config.secret) {
      const sign = encodeURIComponent(dingtalkSign(ts, config.secret));
      const sep = hookUrl.includes('?') ? '&' : '?';
      hookUrl = `${hookUrl}${sep}timestamp=${ts}&sign=${sign}`;
    }
    return postJson(hookUrl, undefined, { msgtype: 'link', link: msg }, fetchImpl, platformCodeProblem);
  }
  if (channel.kind === 'wecom') {
    return postJson(
      config.url ?? '',
      undefined,
      { msgtype: 'markdown', markdown: { content: `${title ? `**${title}**\n` : ''}[链接](${url})\n${content.content}` } },
      fetchImpl,
      platformCodeProblem,
    );
  }
  if (channel.kind === 'feishu-app') {
    return sendFeishuApp(config, target, 'interactive', feishuCard(title ?? 'weave', content.content, [], [{ title: title ?? '打开链接', url }]), fetchImpl);
  }
  if (channel.kind === 'email') {
    return sendEmail(config, { title: title ?? 'weave', body: `${content.content}\n${url}` });
  }
  return sendTextLike(channel, `${title ? `${title}\n` : ''}${url}\n${content.content}`, fetchImpl, target);
}

/** 卡片：标题 + 正文 + 键值行 + 跳转按钮（各平台原生卡片形状）。 */
async function sendCard(
  channel: Pick<NotifyChannelRow, 'kind' | 'config'>,
  content: ChannelContent,
  fetchImpl: typeof fetch,
  target?: string | null,
): Promise<WebhookResult> {
  const config = channel.config;
  const title = content.title?.trim() || 'weave';
  const fields = content.fields ?? [];
  const buttons = content.buttons ?? [];
  const cardUrl = content.url ?? buttons[0]?.url ?? '';
  switch (channel.kind) {
    case 'wecom':
      return postJson(
        config.url ?? '',
        undefined,
        {
          msgtype: 'template_card',
          template_card: {
            card_type: 'text_notice',
            main_title: { title },
            sub_title_text: content.content,
            ...(fields.length > 0
              ? { horizontal_content_list: fields.map((f) => ({ keyname: f.key, value: f.value })) }
              : {}),
            ...(buttons.length > 0
              ? { jump_list: buttons.map((b) => ({ type: 1, title: b.title, url: b.url })) }
              : {}),
            card_action: { type: 1, url: cardUrl },
          },
        },
        fetchImpl,
        platformCodeProblem,
      );
    case 'feishu':
      return postJson(
        config.url ?? '',
        undefined,
        {
          ...(config.secret
            ? { timestamp: String(Math.floor(Date.now() / 1000)), sign: feishuSign(Math.floor(Date.now() / 1000), config.secret) }
            : {}),
          msg_type: 'interactive',
          card: feishuCard(title, content.content, fields, buttons),
        },
        fetchImpl,
        platformCodeProblem,
      );
    case 'feishu-app':
      return sendFeishuApp(config, target, 'interactive', feishuCard(title, content.content, fields, buttons), fetchImpl);
    case 'dingtalk': {
      const ts = Date.now();
      let url = config.url ?? '';
      if (config.secret) {
        const sign = encodeURIComponent(dingtalkSign(ts, config.secret));
        const sep = url.includes('?') ? '&' : '?';
        url = `${url}${sep}timestamp=${ts}&sign=${sign}`;
      }
      return postJson(url, undefined, { msgtype: 'actionCard', actionCard: dingtalkCard(title, content, fields, buttons) }, fetchImpl, platformCodeProblem);
    }
    case 'dingtalk-app': {
      const first = buttons[0];
      return sendDingtalkApp(
        config,
        target,
        'sampleActionCard',
        { title, text: dingtalkCardText(content.content, fields), singleTitle: first?.title ?? '打开', singleURL: first?.url ?? cardUrl },
        fetchImpl,
      );
    }
    case 'email':
      return sendEmail(config, { title, body: emailCardHtml(title, content.content, fields, buttons) }, { html: true });
    default:
      return { ok: false, status: 'failed', error: `unsupported channel kind "${channel.kind}"` };
  }
}

/** 飞书 interactive 卡片 JSON（自定义机器人与应用机器人共用）。 */
function feishuCard(
  title: string,
  body: string,
  fields: Array<{ key: string; value: string }>,
  buttons: Array<{ title: string; url: string }>,
): Record<string, unknown> {
  return {
    config: { wide_screen_mode: true },
    header: { title: { tag: 'plain_text', content: title } },
    elements: [
      { tag: 'div', text: { tag: 'lark_md', content: body } },
      ...fields.map((f) => ({ tag: 'div', text: { tag: 'lark_md', content: `**${f.key}**：${f.value}` } })),
      ...(buttons.length > 0
        ? [{
            tag: 'action',
            actions: buttons.map((b) => ({
              tag: 'button',
              text: { tag: 'plain_text', content: b.title },
              url: b.url,
              type: 'primary',
            })),
          }]
        : []),
    ],
  };
}

/** 钉钉 actionCard 正文（键值行拼进 markdown 文本）。 */
function dingtalkCardText(body: string, fields: Array<{ key: string; value: string }>): string {
  return [body, ...fields.map((f) => `- ${f.key}：${f.value}`)].join('\n');
}

/** 钉钉 actionCard 体（自定义机器人；多按钮只取前 6 个）。 */
function dingtalkCard(
  title: string,
  content: ChannelContent,
  fields: Array<{ key: string; value: string }>,
  buttons: Array<{ title: string; url: string }>,
): Record<string, unknown> {
  const text = dingtalkCardText(content.content, fields);
  if (buttons.length >= 2) {
    return {
      title,
      text,
      btnOrientation: '0',
      btns: buttons.slice(0, 6).map((b) => ({ title: b.title, actionURL: b.url })),
    };
  }
  return {
    title,
    text,
    singleTitle: buttons[0]?.title ?? '打开',
    singleURL: buttons[0]?.url ?? content.url ?? '',
  };
}

/** 邮件卡片：极简 HTML（标题 + 正文 + 键值表 + 按钮链接）。 */
function emailCardHtml(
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

/** 企微图片/文件：upload_media 两段式（media_id 3 天有效，即传即发不缓存）。 */
async function sendWecomMedia(
  config: NotifyChannelConfig,
  type: 'image' | 'file',
  path: string,
  fetchImpl: typeof fetch,
): Promise<WebhookResult> {
  const key = new URL(config.url ?? '').searchParams.get('key');
  if (!key) {
    return { ok: false, status: 'failed', error: 'wecom channel webhook url has no key — cannot upload media' };
  }
  const filename = basename(path);
  const ext = filename.split('.').pop()?.toLowerCase() ?? '';
  let contentType = 'application/octet-stream';
  if (type === 'image') {
    if (ext !== 'jpg' && ext !== 'jpeg' && ext !== 'png') {
      return { ok: false, status: 'failed', error: `wecom image only supports JPG/PNG (got .${ext})` };
    }
    contentType = ext === 'png' ? 'image/png' : 'image/jpeg';
  }
  const upload = await postMultipart(
    `https://qyapi.weixin.qq.com/cgi-bin/webhook/upload_media?key=${encodeURIComponent(key)}&type=${type}`,
    {},
    { name: 'media', filename, contentType, data: await readFile(path) },
    fetchImpl,
    platformCodeProblem,
  );
  const mediaId = jsonField(upload.output, 'media_id');
  if (!upload.ok || !mediaId) {
    return { ok: false, status: 'failed', error: `media upload failed: ${upload.error ?? upload.output ?? upload.status}` };
  }
  const body =
    type === 'image'
      ? { msgtype: 'image', image: { media_id: mediaId } }
      : { msgtype: 'file', file: { media_id: mediaId } };
  return postJson(config.url ?? '', undefined, body, fetchImpl, platformCodeProblem);
}

/** 飞书 tenant_access_token（每次现取：2 小时有效，量小不值得缓存）。 */
async function feishuToken(config: NotifyChannelConfig, fetchImpl: typeof fetch): Promise<{ token?: string; error?: string }> {
  const res = await postJson(
    'https://open.feishu.cn/open-apis/auth/v3/tenant_access_token/internal',
    undefined,
    { app_id: config.appId ?? '', app_secret: config.appSecret ?? '' },
    fetchImpl,
    platformCodeProblem,
  );
  const token = jsonField(res.output, 'tenant_access_token');
  if (!res.ok || !token) return { error: `feishu token failed: ${res.error ?? res.output ?? res.status}` };
  return { token };
}

/** 飞书应用机器人发消息（receive_id_type=chat_id；content 一律 JSON 字符串）。 */
async function sendFeishuApp(
  config: NotifyChannelConfig,
  target: string | null | undefined,
  msgType: 'text' | 'interactive' | 'image' | 'file',
  content: Record<string, unknown>,
  fetchImpl: typeof fetch,
): Promise<WebhookResult> {
  const noTarget = missingTarget('feishu-app', target);
  if (noTarget) return noTarget;
  const { token, error } = await feishuToken(config, fetchImpl);
  if (!token) return { ok: false, status: 'failed', error };
  return postJson(
    'https://open.feishu.cn/open-apis/im/v1/messages?receive_id_type=chat_id',
    undefined,
    { receive_id: target, msg_type: msgType, content: JSON.stringify(content) },
    fetchImpl,
    platformCodeProblem,
    { authorization: `Bearer ${token}` },
  );
}

/** 飞书图片/文件：上传拿 key → 发对应消息。 */
async function sendFeishuMedia(
  config: NotifyChannelConfig,
  type: 'image' | 'file',
  path: string,
  target: string | null | undefined,
  fetchImpl: typeof fetch,
): Promise<WebhookResult> {
  const noTarget = missingTarget('feishu-app', target);
  if (noTarget) return noTarget;
  const { token, error } = await feishuToken(config, fetchImpl);
  if (!token) return { ok: false, status: 'failed', error };
  const filename = basename(path);
  const data = await readFile(path);
  const upload =
    type === 'image'
      ? await postMultipart(
          'https://open.feishu.cn/open-apis/im/v1/images',
          { image_type: 'message' },
          { name: 'image', filename, contentType: 'application/octet-stream', data },
          fetchImpl,
          platformCodeProblem,
          { authorization: `Bearer ${token}` },
        )
      : await postMultipart(
          'https://open.feishu.cn/open-apis/im/v1/files',
          { file_type: 'stream', file_name: filename },
          { name: 'file', filename, contentType: 'application/octet-stream', data },
          fetchImpl,
          platformCodeProblem,
          { authorization: `Bearer ${token}` },
        );
  const key = jsonField(upload.output, type === 'image' ? 'image_key' : 'file_key');
  if (!upload.ok || !key) {
    return { ok: false, status: 'failed', error: `feishu media upload failed: ${upload.error ?? upload.output ?? upload.status}` };
  }
  return sendFeishuApp(config, target, type, type === 'image' ? { image_key: key } : { file_key: key }, fetchImpl);
}

/** 钉钉企业内部应用 accessToken。 */
async function dingtalkToken(config: NotifyChannelConfig, fetchImpl: typeof fetch): Promise<{ token?: string; error?: string }> {
  const res = await postJson(
    'https://api.dingtalk.com/v1.0/oauth2/accessToken',
    undefined,
    { appKey: config.appId ?? '', appSecret: config.appSecret ?? '' },
    fetchImpl,
    platformCodeProblem,
  );
  const token = jsonField(res.output, 'accessToken');
  if (!res.ok || !token) return { error: `dingtalk token failed: ${res.error ?? res.output ?? res.status}` };
  return { token };
}

/** 钉钉应用机器人发群消息（robotCode + openConversationId；msgParam 为 JSON 字符串）。 */
async function sendDingtalkApp(
  config: NotifyChannelConfig,
  target: string | null | undefined,
  msgKey: string,
  msgParam: Record<string, unknown>,
  fetchImpl: typeof fetch,
): Promise<WebhookResult> {
  const noTarget = missingTarget('dingtalk-app', target);
  if (noTarget) return noTarget;
  if (!config.robotCode) {
    return { ok: false, status: 'failed', error: 'dingtalk-app channel needs robotCode' };
  }
  const { token, error } = await dingtalkToken(config, fetchImpl);
  if (!token) return { ok: false, status: 'failed', error };
  return postJson(
    'https://api.dingtalk.com/v1.0/robot/groupMessages/send',
    undefined,
    { robotCode: config.robotCode, openConversationId: target, msgKey, msgParam: JSON.stringify(msgParam) },
    fetchImpl,
    platformCodeProblem,
    { 'x-acs-dingtalk-access-token': token },
  );
}

/** 钉钉图片/文件：oapi 上传拿 media_id → sampleImageMsg(photoURL) / sampleFile(mediaId)。 */
async function sendDingtalkMedia(
  config: NotifyChannelConfig,
  type: 'image' | 'file',
  path: string,
  target: string | null | undefined,
  fetchImpl: typeof fetch,
): Promise<WebhookResult> {
  const noTarget = missingTarget('dingtalk-app', target);
  if (noTarget) return noTarget;
  const { token, error } = await dingtalkToken(config, fetchImpl);
  if (!token) return { ok: false, status: 'failed', error };
  const filename = basename(path);
  const upload = await postMultipart(
    `https://oapi.dingtalk.com/media/upload?access_token=${encodeURIComponent(token)}&type=${type}`,
    {},
    { name: 'media', filename, contentType: 'application/octet-stream', data: await readFile(path) },
    fetchImpl,
    platformCodeProblem,
  );
  const mediaId = jsonField(upload.output, 'media_id');
  if (!upload.ok || !mediaId) {
    return { ok: false, status: 'failed', error: `dingtalk media upload failed: ${upload.error ?? upload.output ?? upload.status}` };
  }
  return sendDingtalkApp(
    config,
    target,
    type === 'image' ? 'sampleImageMsg' : 'sampleFile',
    type === 'image' ? { photoURL: mediaId } : { mediaId },
    fetchImpl,
  );
}

/** 回执 JSON 取字符串字段（坏 JSON / 非字符串 → undefined）。 */
function jsonField(output: string | undefined, field: string): string | undefined {
  try {
    const parsed = JSON.parse(output ?? '') as Record<string, unknown>;
    const v = parsed[field];
    if (typeof v === 'string') return v;
    const data = parsed.data;
    if (typeof data === 'object' && data !== null) {
      const nested = (data as Record<string, unknown>)[field];
      if (typeof nested === 'string') return nested;
    }
    return undefined;
  } catch {
    return undefined;
  }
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
