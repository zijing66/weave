import { z } from 'zod';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { readJson, sendJson } from '../../http.js';
import {
  isNotifyChannelKind,
  type NotifyChannelConfig,
} from '../../../repositories/notify-channels.js';

export type NotifyCaller = { superagent: boolean; projectId: number } | undefined;

export function bearerOf(req: IncomingMessage): string | null {
  const header = req.headers?.['authorization'];
  if (typeof header !== 'string') return null;
  const m = header.match(/^Bearer\s+(.+)$/i);
  return m ? m[1]!.trim() : null;
}

/** config 是平台凭据的并集；按 kind 校验必填项（写入口直接拒，不让坏通道落库）。 */
export const ConfigBody = z
  .object({
    url: z.string().max(2_000).optional(),
    secret: z.string().max(400).optional(),
    host: z.string().max(300).optional(),
    port: z.number().int().min(1).max(65_535).optional(),
    secure: z.boolean().optional(),
    user: z.string().max(300).optional(),
    pass: z.string().max(1_000).optional(),
    from: z.string().max(300).optional(),
    to: z.string().max(1_000).optional(),
    appId: z.string().max(300).optional(),
    appSecret: z.string().max(1_000).optional(),
    robotCode: z.string().max(300).optional(),
    allowedToDomain: z.string().max(300).optional(),
    allowedTypes: z.array(z.enum(['text', 'markdown', 'image', 'file', 'link', 'card'])).max(6).optional(),
  })
  .strict();

export const ChannelBody = z.object({
  kind: z.string().refine(isNotifyChannelKind, { message: 'unknown channel kind' }),
  name: z.string().min(1).max(100),
  config: ConfigBody,
  enabled: z.boolean().optional(),
});

export const ChannelPatchBody = ChannelBody.partial();

/** 每类通道的必填字段——只答「这个 kind 至少要有哪些键」。 */
export function configProblem(kind: string, config: NotifyChannelConfig): string | null {
  if (kind === 'email') {
    return config.host && config.to ? null : 'email channel needs host and to';
  }
  if (kind === 'feishu-app') {
    return config.appId && config.appSecret ? null : 'feishu-app channel needs appId and appSecret';
  }
  if (kind === 'dingtalk-app') {
    return config.appId && config.appSecret && config.robotCode
      ? null
      : 'dingtalk-app channel needs appId, appSecret and robotCode';
  }
  if (kind !== 'wecom' && kind !== 'feishu' && kind !== 'dingtalk') return null; // 退役 kind 不验
  return config.url ? null : `${kind} channel needs url`;
}

export async function parseOr400<T extends z.ZodTypeAny>(
  req: IncomingMessage,
  res: ServerResponse,
  schema: T,
): Promise<z.infer<T> | null> {
  let raw: unknown;
  try {
    raw = await readJson(req);
  } catch {
    sendJson(res, 400, { error: 'Invalid JSON body' });
    return null;
  }
  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    sendJson(res, 400, { error: parsed.error.issues.map((i) => i.message).join('; ') });
    return null;
  }
  return parsed.data as z.infer<T>;
}
