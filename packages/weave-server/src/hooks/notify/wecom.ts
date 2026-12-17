import { basename } from 'node:path';
import { readFile } from 'node:fs/promises';
import { postJson, postMultipart, type WebhookResult } from '../handlers/webhook.js';
import type { NotifyChannelConfig } from '../../repositories/notify-channels.js';
import { jsonField, payloadText, platformCodeProblem } from './shared.js';
import type { ChannelContent, NotifyChannelAdapter, NotifyPayload } from './types.js';

function sendWecomText(
  config: NotifyChannelConfig,
  text: string,
  fetchImpl: typeof fetch,
): Promise<WebhookResult> {
  return postJson(config.url ?? '', undefined, { msgtype: 'text', text: { content: text } }, fetchImpl, platformCodeProblem);
}

function sendWecomMarkdown(
  config: NotifyChannelConfig,
  text: string,
  fetchImpl: typeof fetch,
): Promise<WebhookResult> {
  return postJson(config.url ?? '', undefined, { msgtype: 'markdown', markdown: { content: text } }, fetchImpl, platformCodeProblem);
}

function sendWecomLink(
  config: NotifyChannelConfig,
  title: string | undefined,
  content: ChannelContent,
  fetchImpl: typeof fetch,
): Promise<WebhookResult> {
  const url = content.url ?? '';
  return postJson(
    config.url ?? '',
    undefined,
    { msgtype: 'markdown', markdown: { content: `${title ? `**${title}**\n` : ''}[链接](${url})\n${content.content}` } },
    fetchImpl,
    platformCodeProblem,
  );
}

function sendWecomCard(
  config: NotifyChannelConfig,
  content: ChannelContent,
  fetchImpl: typeof fetch,
): Promise<WebhookResult> {
  const title = content.title?.trim() || 'weave';
  const fields = content.fields ?? [];
  const buttons = content.buttons ?? [];
  const cardUrl = content.url ?? buttons[0]?.url ?? '';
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

export const wecomAdapter: NotifyChannelAdapter = {
  sendMessage: (config: NotifyChannelConfig, payload: NotifyPayload, fetchImpl) =>
    sendWecomText(config, payloadText(payload), fetchImpl),
  text: (config, text, fetchImpl) => sendWecomText(config, text, fetchImpl),
  markdown: (config, _title, _body, text, fetchImpl) => sendWecomMarkdown(config, text, fetchImpl),
  link: (config, title, content, fetchImpl) => sendWecomLink(config, title, content, fetchImpl),
  card: (config, content, fetchImpl) => sendWecomCard(config, content, fetchImpl),
  media: (config, content, path, fetchImpl) =>
    sendWecomMedia(config, content.type as 'image' | 'file', path, fetchImpl),
};
