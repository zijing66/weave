import type { WebhookResult } from './handlers/webhook.js';
import type { NotifyChannelRow } from '../repositories/notify-channels.js';
import { checkMediaSize, channelAllowedTypes, CHANNEL_TYPE_SUPPORT } from './notify/shared.js';
import { wecomAdapter } from './notify/wecom.js';
import { feishuAdapter, feishuAppAdapter } from './notify/feishu.js';
import { dingtalkAdapter, dingtalkAppAdapter } from './notify/dingtalk.js';
import { emailAdapter } from './notify/email.js';
import type { ChannelContent, NotifyChannelAdapter, NotifyPayload } from './notify/types.js';

export {
  DEFAULT_CHANNEL_TYPES,
  CHANNEL_TYPE_LIMITS,
  CHANNEL_TYPE_SUPPORT,
  channelAllowedTypes,
  emailRecipientAllowed,
} from './notify/shared.js';
export { feishuSign } from './notify/feishu.js';
export { dingtalkSign } from './notify/dingtalk.js';
export { sendEmailDirect } from './notify/email.js';
export type {
  NotifyPayload,
  NotifySendType,
  ChannelContent,
  EmailOverride,
} from './notify/types.js';

const ADAPTERS: Record<string, NotifyChannelAdapter> = {
  wecom: wecomAdapter,
  feishu: feishuAdapter,
  dingtalk: dingtalkAdapter,
  'feishu-app': feishuAppAdapter,
  'dingtalk-app': dingtalkAppAdapter,
  email: emailAdapter,
};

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
  const adapter = ADAPTERS[channel.kind];
  if (!adapter) return { ok: false, status: 'failed', error: `unsupported channel kind "${channel.kind}"` };
  return adapter.sendMessage(channel.config, payload, fetchImpl, target);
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
  const adapter = ADAPTERS[channel.kind];
  if (!adapter) {
    return { ok: false, status: 'failed', error: `${channel.kind} channel does not support type "${content.type}"` };
  }
  const config = channel.config;
  const title = content.title?.trim();
  switch (content.type) {
    case 'text': {
      const text = title ? `${title}\n${content.content}` : content.content;
      return adapter.text(config, text, fetchImpl, target);
    }
    case 'markdown': {
      const text = title ? `${title}\n${content.content}` : content.content;
      return adapter.markdown(config, title, content.content, text, fetchImpl, target);
    }
    case 'link':
      return adapter.link(config, title, content, fetchImpl, target);
    case 'card':
      return adapter.card(config, content, fetchImpl, target);
    case 'image':
    case 'file': {
      const path = content.attachments?.[0] ?? content.url;
      if (!path) {
        return { ok: false, status: 'failed', error: `${content.type} send needs a daemon-local path (attachments[0])` };
      }
      const sizeProblem = checkMediaSize(channel.kind, content.type, path);
      if (sizeProblem) return sizeProblem;
      if (adapter.media) return adapter.media(config, content, path, fetchImpl, target);
      return { ok: false, status: 'failed', error: `${channel.kind} channel does not support type "${content.type}"` };
    }
  }
}
