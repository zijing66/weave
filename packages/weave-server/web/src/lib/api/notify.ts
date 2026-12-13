/** 外发提醒通道域：设置页 CRUD + 测试发送（编排画布的下拉也读同一份列表）。 */

import { apiFetch } from './client';

export type NotifyChannelKind = 'wecom' | 'feishu' | 'dingtalk' | 'email' | 'serverchan' | 'pushplus';

export interface NotifyChannelConfig {
  url?: string;
  secret?: string;
  host?: string;
  port?: number;
  secure?: boolean;
  user?: string;
  pass?: string;
  from?: string;
  to?: string;
  sendKey?: string;
  token?: string;
  allowedToDomain?: string;
}

export interface NotifyChannelRow {
  id: string;
  kind: NotifyChannelKind;
  name: string;
  config: NotifyChannelConfig;
  enabled: boolean;
  createdAt: string;
}

export interface NotifyChannelInput {
  kind: NotifyChannelKind;
  name: string;
  config: NotifyChannelConfig;
  enabled?: boolean;
}

export interface NotifySendResult {
  ok: boolean;
  status: 'succeeded' | 'failed' | 'timeout';
  output?: string;
  error?: string;
}

export interface NotifyEmailInput {
  channelId?: string;
  config?: Partial<NotifyChannelConfig>;
  to: string;
  cc?: string;
  bcc?: string;
  subject: string;
  body: string;
  html?: boolean;
  attachments?: string[];
}

/** 各通道的官方入口：表单 hint 给「去哪申请 key / 建机器人」的指引。 */
export const NOTIFY_GUIDE_URL: Record<NotifyChannelKind, string> = {
  wecom: 'https://developer.work.weixin.qq.com/document/path/91770',
  feishu: 'https://open.feishu.cn/document/client-docs/bot-v3/add-custom-bot',
  dingtalk: 'https://open.dingtalk.com/document/robots/custom-robot-access',
  email: 'https://support.microsoft.com/zh-cn/office/outlook-%E7%9A%84-imap-%E8%AE%BE%E7%BD%AE',
  serverchan: 'https://sct.ftqq.com/docs/getting-started/sendkey/',
  pushplus: 'https://www.pushplus.plus/doc/',
};

export const notifyApi = {
  listNotifyChannels: () => apiFetch<{ channels: NotifyChannelRow[] }>('/notify/channels'),
  createNotifyChannel: (input: NotifyChannelInput) =>
    apiFetch<{ channel: NotifyChannelRow }>('/notify/channels', {
      method: 'POST',
      body: JSON.stringify(input),
    }),
  updateNotifyChannel: (id: string, patch: Partial<NotifyChannelInput>) =>
    apiFetch<{ channel: NotifyChannelRow }>(`/notify/channels/${encodeURIComponent(id)}`, {
      method: 'PUT',
      body: JSON.stringify(patch),
    }),
  deleteNotifyChannel: (id: string) =>
    apiFetch<{ ok: true }>(`/notify/channels/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  testNotifyChannel: (id: string) =>
    apiFetch<{ result: NotifySendResult }>(`/notify/channels/${encodeURIComponent(id)}/test`, {
      method: 'POST',
    }),
  sendEmail: (input: NotifyEmailInput) =>
    apiFetch<{ result: NotifySendResult }>('/notify/email', {
      method: 'POST',
      body: JSON.stringify(input),
    }),
};
