import { createHmac } from 'node:crypto';
import { basename } from 'node:path';
import { readFile } from 'node:fs/promises';
import { postJson, postMultipart, type WebhookResult } from '../handlers/webhook.js';
import type { NotifyChannelConfig } from '../../repositories/notify-channels.js';
import { jsonField, missingTarget, payloadText, platformCodeProblem } from './shared.js';
import type { NotifyChannelAdapter, NotifyPayload } from './types.js';

/** 飞书自定义机器人签名：key = `${timestamp}\n${secret}`，消息为空串，base64。 */
export function feishuSign(timestamp: number, secret: string): string {
  return createHmac('sha256', `${timestamp}\n${secret}`).update('').digest('base64');
}

/** 飞书 interactive 卡片 JSON（自定义机器人与应用机器人共用）。 */
export function feishuCard(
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

function sendFeishuWebhookText(
  config: NotifyChannelConfig,
  text: string,
  fetchImpl: typeof fetch,
): Promise<WebhookResult> {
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

function sendFeishuWebhookCard(
  config: NotifyChannelConfig,
  title: string,
  body: string,
  fields: Array<{ key: string; value: string }>,
  buttons: Array<{ title: string; url: string }>,
  fetchImpl: typeof fetch,
): Promise<WebhookResult> {
  const ts = Math.floor(Date.now() / 1000);
  return postJson(
    config.url ?? '',
    undefined,
    {
      ...(config.secret ? { timestamp: String(ts), sign: feishuSign(ts, config.secret) } : {}),
      msg_type: 'interactive',
      card: feishuCard(title, body, fields, buttons),
    },
    fetchImpl,
    platformCodeProblem,
  );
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

/** 飞书自定义机器人（webhook）：文本与卡片；markdown/link 降级为纯文本。 */
export const feishuAdapter: NotifyChannelAdapter = {
  sendMessage: (config: NotifyChannelConfig, payload: NotifyPayload, fetchImpl) =>
    sendFeishuWebhookText(config, payloadText(payload), fetchImpl),
  text: (config, text, fetchImpl) => sendFeishuWebhookText(config, text, fetchImpl),
  markdown: (config, _title, _body, text, fetchImpl) => sendFeishuWebhookText(config, text, fetchImpl),
  link: (config, title, content, fetchImpl) => {
    const url = content.url ?? '';
    return sendFeishuWebhookText(config, `${title ? `${title}\n` : ''}${url}\n${content.content}`, fetchImpl);
  },
  card: (config, content, fetchImpl) => {
    const title = content.title?.trim() || 'weave';
    return sendFeishuWebhookCard(
      config,
      title,
      content.content,
      content.fields ?? [],
      content.buttons ?? [],
      fetchImpl,
    );
  },
};

/** 飞书应用机器人：目标群按项目/会话级指定，消息走 tenant_access_token。 */
export const feishuAppAdapter: NotifyChannelAdapter = {
  sendMessage: (config: NotifyChannelConfig, payload: NotifyPayload, fetchImpl, target) =>
    sendFeishuApp(config, target, 'text', { text: payloadText(payload) }, fetchImpl),
  text: (config, text, fetchImpl, target) => sendFeishuApp(config, target, 'text', { text }, fetchImpl),
  markdown: (config, title, body, _text, fetchImpl, target) =>
    sendFeishuApp(config, target, 'interactive', feishuCard(title ?? 'weave', body, [], []), fetchImpl),
  link: (config, title, content, fetchImpl, target) => {
    const url = content.url ?? '';
    return sendFeishuApp(
      config,
      target,
      'interactive',
      feishuCard(title ?? 'weave', content.content, [], [{ title: title ?? '打开链接', url }]),
      fetchImpl,
    );
  },
  card: (config, content, fetchImpl, target) => {
    const title = content.title?.trim() || 'weave';
    return sendFeishuApp(
      config,
      target,
      'interactive',
      feishuCard(title, content.content, content.fields ?? [], content.buttons ?? []),
      fetchImpl,
    );
  },
  media: (config, content, path, fetchImpl, target) =>
    sendFeishuMedia(config, content.type as 'image' | 'file', path, target, fetchImpl),
};
