import { statSync } from 'node:fs';
import type { WebhookResult } from '../handlers/webhook.js';
import type { NotifyChannelConfig } from '../../repositories/notify-channels.js';
import type { NotifyPayload, NotifySendType } from './types.js';

/**
 * 平台侧业务码探测：群机器人被限流/密钥错时也回 HTTP 200 + body errcode/code
 * 非零——只看 HTTP 状态会把「平台拒收」记成「发送成功」。
 */
export function platformCodeProblem(bodyText: string): string | null {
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

/** 应用通道缺目标群：发送前统一拒（目标群按项目/会话级指定，不在通道里）。 */
export function missingTarget(kind: string, target: string | null | undefined): WebhookResult | null {
  if (target) return null;
  return {
    ok: false,
    status: 'failed',
    error: `${kind} channel needs a target group (set it in the project/session notify selection)`,
  };
}

/** 图片/文件大小闸（读文件前按 stat 拒；平台上限见 CHANNEL_TYPE_LIMITS）。 */
export function checkMediaSize(
  kind: string,
  type: 'image' | 'file',
  path: string,
): WebhookResult | null {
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

/** 回执 JSON 取字符串字段（坏 JSON / 非字符串 → undefined）。 */
export function jsonField(output: string | undefined, field: string): string | undefined {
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

/** 提醒载荷的文本形态（title 换行 body）。 */
export function payloadText(payload: NotifyPayload): string {
  return `${payload.title}\n${payload.body}`;
}
