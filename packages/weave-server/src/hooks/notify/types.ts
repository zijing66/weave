import type { WebhookResult } from '../handlers/webhook.js';
import type { NotifyChannelConfig, NotifyChannelRow } from '../../repositories/notify-channels.js';

/** 统一载荷：提醒扇出与编排出口都按这一份喂给各平台适配器。 */
export interface NotifyPayload {
  title: string;
  body: string;
  tag?: string;
  url?: string;
}

/** 通用发送的内容类型（`/notify/send` 与各通道 allowedTypes 的词表）。 */
export type NotifySendType = 'text' | 'markdown' | 'image' | 'file' | 'link' | 'card';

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

export type ChannelRef = Pick<NotifyChannelRow, 'kind' | 'config'>;

/**
 * 单个平台适配器：平台差异（载荷形状、签名放 body 还是 URL、SMTP）只在自己模块里。
 * text/markdown/link/card 的 `text` 已由调度侧按 title/body 拼好；media 的路径与
 * 大小闸也由调度侧先判。
 */
export interface NotifyChannelAdapter {
  sendMessage(
    config: NotifyChannelConfig,
    payload: NotifyPayload,
    fetchImpl: typeof fetch,
    target?: string | null,
  ): Promise<WebhookResult>;
  text(
    config: NotifyChannelConfig,
    text: string,
    fetchImpl: typeof fetch,
    target?: string | null,
  ): Promise<WebhookResult>;
  markdown(
    config: NotifyChannelConfig,
    title: string | undefined,
    body: string,
    text: string,
    fetchImpl: typeof fetch,
    target?: string | null,
  ): Promise<WebhookResult>;
  link(
    config: NotifyChannelConfig,
    title: string | undefined,
    content: ChannelContent,
    fetchImpl: typeof fetch,
    target?: string | null,
  ): Promise<WebhookResult>;
  card(
    config: NotifyChannelConfig,
    content: ChannelContent,
    fetchImpl: typeof fetch,
    target?: string | null,
  ): Promise<WebhookResult>;
  media?(
    config: NotifyChannelConfig,
    content: ChannelContent,
    path: string,
    fetchImpl: typeof fetch,
    target?: string | null,
  ): Promise<WebhookResult>;
}
