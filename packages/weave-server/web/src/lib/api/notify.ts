/** 外发提醒通道域：设置页 CRUD + 测试发送（编排画布的下拉也读同一份列表）。 */

import { apiFetch } from './client';

export type NotifyChannelKind = 'wecom' | 'feishu' | 'dingtalk' | 'email' | 'feishu-app' | 'dingtalk-app';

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
  /** 应用通道认证（目标群按项目/会话级指定）。 */
  appId?: string;
  appSecret?: string;
  robotCode?: string;
  allowedToDomain?: string;
  /** 通用发送放行的类型（缺省 text/markdown；image/file/card 默认关）。 */
  allowedTypes?: string[];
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

/** 各通道的官方入口：表单 hint 给「去哪申请 key / 建机器人 / 建应用」的指引。 */
export const NOTIFY_GUIDE_URL: Record<NotifyChannelKind, string> = {
  wecom: 'https://developer.work.weixin.qq.com/document/path/91770',
  feishu: 'https://open.feishu.cn/document/client-docs/bot-v3/add-custom-bot',
  dingtalk: 'https://open.dingtalk.com/document/robots/custom-robot-access',
  email: 'https://support.microsoft.com/zh-cn/office/outlook-%E7%9A%84-imap-%E8%AE%BE%E7%BD%AE',
  'feishu-app': 'https://open.feishu.cn/document/home/introduction-to-custom-app-development/self-built-application-development-process',
  'dingtalk-app': 'https://open.dingtalk.com/document/orgapp/develop-org-robot',
};

/** 通道选择（项目级/会话级）：null = 继承上游（项目级 null = 全部启用），[] = 不发。 */
export type NotifyChannelSelection = string[] | null;

/** 应用通道目标群（channelId → 群 id）。 */
export type NotifyTargets = Record<string, string> | null;

export interface NotifySelection {
  channelIds: NotifyChannelSelection;
  targets?: NotifyTargets;
}

export const notifyApi = {
  getSessionNotifyChannels: (sessionId: string): Promise<NotifySelection> =>
    apiFetch<NotifySelection>(`/sessions/${encodeURIComponent(sessionId)}/notify-channels`),
  putSessionNotifyChannels: (sessionId: string, selection: NotifySelection) =>
    apiFetch<NotifySelection>(`/sessions/${encodeURIComponent(sessionId)}/notify-channels`, {
      method: 'PUT',
      body: JSON.stringify(selection),
    }),
  getProjectNotifyChannels: (projectId: number): Promise<NotifySelection> =>
    apiFetch<NotifySelection>(`/projects/${projectId}/notify-channels`),
  putProjectNotifyChannels: (projectId: number, selection: NotifySelection) =>
    apiFetch<NotifySelection>(`/projects/${projectId}/notify-channels`, {
      method: 'PUT',
      body: JSON.stringify(selection),
    }),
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
  testNotifyChannel: (id: string, body?: { type?: string; target?: string; attachments?: string[] }) =>
    apiFetch<{ result: NotifySendResult }>(`/notify/channels/${encodeURIComponent(id)}/test`, {
      method: 'POST',
      ...(body ? { body: JSON.stringify(body) } : {}),
    }),
  sendEmail: (input: NotifyEmailInput) =>
    apiFetch<{ result: NotifySendResult }>('/notify/email', {
      method: 'POST',
      body: JSON.stringify(input),
    }),
};
