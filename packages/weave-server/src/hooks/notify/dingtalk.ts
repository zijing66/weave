import { createHmac } from 'node:crypto';
import { basename } from 'node:path';
import { readFile } from 'node:fs/promises';
import { postJson, postMultipart, type WebhookResult } from '../handlers/webhook.js';
import type { NotifyChannelConfig } from '../../repositories/notify-channels.js';
import { jsonField, missingTarget, payloadText, platformCodeProblem } from './shared.js';
import type { ChannelContent, NotifyChannelAdapter, NotifyPayload } from './types.js';

/** 钉钉加签：key = secret，消息 = `${timestamp}\n${secret}`，base64 后 URL 编码。 */
export function dingtalkSign(timestamp: number, secret: string): string {
  return createHmac('sha256', secret).update(`${timestamp}\n${secret}`).digest('base64');
}

/** 钉钉自定义机器人加签 URL（签名进查询串）。 */
function signedWebhookUrl(config: NotifyChannelConfig): string {
  let url = config.url ?? '';
  if (config.secret) {
    const ts = Date.now();
    const sign = encodeURIComponent(dingtalkSign(ts, config.secret));
    const sep = url.includes('?') ? '&' : '?';
    url = `${url}${sep}timestamp=${ts}&sign=${sign}`;
  }
  return url;
}

/** 钉钉 actionCard 正文（键值行拼进 markdown 文本）。 */
export function dingtalkCardText(body: string, fields: Array<{ key: string; value: string }>): string {
  return [body, ...fields.map((f) => `- ${f.key}：${f.value}`)].join('\n');
}

/** 钉钉 actionCard 体（自定义机器人；多按钮只取前 6 个）。 */
export function dingtalkCard(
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

function sendDingtalkWebhookText(config: NotifyChannelConfig, text: string, fetchImpl: typeof fetch): Promise<WebhookResult> {
  return postJson(signedWebhookUrl(config), undefined, { msgtype: 'text', text: { content: text } }, fetchImpl, platformCodeProblem);
}

function sendDingtalkWebhookMarkdown(
  config: NotifyChannelConfig,
  title: string | undefined,
  text: string,
  fetchImpl: typeof fetch,
): Promise<WebhookResult> {
  return postJson(
    signedWebhookUrl(config),
    undefined,
    { msgtype: 'markdown', markdown: { title: title ?? 'weave', text } },
    fetchImpl,
    platformCodeProblem,
  );
}

function sendDingtalkWebhookLink(
  config: NotifyChannelConfig,
  title: string | undefined,
  content: ChannelContent,
  fetchImpl: typeof fetch,
): Promise<WebhookResult> {
  const url = content.url ?? '';
  const msg = { title: title ?? 'weave', text: content.content, messageUrl: url, picUrl: '' };
  return postJson(signedWebhookUrl(config), undefined, { msgtype: 'link', link: msg }, fetchImpl, platformCodeProblem);
}

function sendDingtalkWebhookCard(
  config: NotifyChannelConfig,
  content: ChannelContent,
  fetchImpl: typeof fetch,
): Promise<WebhookResult> {
  const title = content.title?.trim() || 'weave';
  const fields = content.fields ?? [];
  const buttons = content.buttons ?? [];
  return postJson(
    signedWebhookUrl(config),
    undefined,
    { msgtype: 'actionCard', actionCard: dingtalkCard(title, content, fields, buttons) },
    fetchImpl,
    platformCodeProblem,
  );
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

/** 钉钉自定义机器人（webhook）：文本 / 原生 markdown / link / actionCard。 */
export const dingtalkAdapter: NotifyChannelAdapter = {
  sendMessage: (config: NotifyChannelConfig, payload: NotifyPayload, fetchImpl) =>
    sendDingtalkWebhookText(config, payloadText(payload), fetchImpl),
  text: (config, text, fetchImpl) => sendDingtalkWebhookText(config, text, fetchImpl),
  markdown: (config, title, _body, text, fetchImpl) =>
    sendDingtalkWebhookMarkdown(config, title, text, fetchImpl),
  link: (config, title, content, fetchImpl) => sendDingtalkWebhookLink(config, title, content, fetchImpl),
  card: (config, content, fetchImpl) => sendDingtalkWebhookCard(config, content, fetchImpl),
};

/** 钉钉应用机器人：目标群按项目/会话级指定，消息走企业内部应用 token。 */
export const dingtalkAppAdapter: NotifyChannelAdapter = {
  sendMessage: (config: NotifyChannelConfig, payload: NotifyPayload, fetchImpl, target) =>
    sendDingtalkApp(config, target, 'sampleText', { content: payloadText(payload) }, fetchImpl),
  text: (config, text, fetchImpl, target) =>
    sendDingtalkApp(config, target, 'sampleText', { content: text }, fetchImpl),
  markdown: (config, title, _body, text, fetchImpl, target) =>
    sendDingtalkApp(config, target, 'sampleMarkdown', { title: title ?? 'weave', text }, fetchImpl),
  link: (config, title, content, fetchImpl, target) => {
    const url = content.url ?? '';
    const msg = { title: title ?? 'weave', text: content.content, messageUrl: url, picUrl: '' };
    return sendDingtalkApp(config, target, 'sampleLink', msg, fetchImpl);
  },
  card: (config, content, fetchImpl, target) => {
    const title = content.title?.trim() || 'weave';
    const fields = content.fields ?? [];
    const buttons = content.buttons ?? [];
    const cardUrl = content.url ?? buttons[0]?.url ?? '';
    const first = buttons[0];
    return sendDingtalkApp(
      config,
      target,
      'sampleActionCard',
      {
        title,
        text: dingtalkCardText(content.content, fields),
        singleTitle: first?.title ?? '打开',
        singleURL: first?.url ?? cardUrl,
      },
      fetchImpl,
    );
  },
  media: (config, content, path, fetchImpl, target) =>
    sendDingtalkMedia(config, content.type as 'image' | 'file', path, target, fetchImpl),
};
