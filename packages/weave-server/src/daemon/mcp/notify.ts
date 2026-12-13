import type { McpHttpContext, McpToolDef, McpToolRequest } from './registry.js';
import { api } from './api.js';

/**
 * 通知域内置 MCP 服务 `weave-notify`：外发通道的列表/测试 + 通用邮件发送
 * （附件/HTML/CC）。工具面只转发 daemon 自己的 HTTP API（`/notify/*`）——
 * 通道凭据的增删改仍归 dashboard 设置页，MCP 只给「用」不给「改凭据」。
 */

const SEND_RESULT = {
  type: 'object',
  properties: {
    result: {
      type: 'object',
      properties: {
        ok: { type: 'boolean' },
        status: { type: 'string', enum: ['succeeded', 'failed', 'timeout'] },
        output: { type: 'string' },
        error: { type: 'string' },
      },
      required: ['ok', 'status'],
      additionalProperties: true,
    },
  },
  required: ['result'],
} as const;

export const NOTIFY_TOOLS = [
  {
    name: 'notify_channels',
    description:
      'List configured outbound notify channels (WeCom / Lark / DingTalk bots, email, ServerChan, PushPlus) with id / kind / name / enabled. Read this before notify_test / notify_send_email to pick a channel id. Channel management (create/update/delete) is dashboard-only. Returns { channels }.',
    inputSchema: { type: 'object', properties: {} },
    outputSchema: {
      type: 'object',
      properties: { channels: { type: 'array', items: { type: 'object', additionalProperties: true } } },
      required: ['channels'],
    },
  },
  {
    name: 'notify_test',
    description:
      "Send a fixed test message through one configured channel to verify it works. Returns { result } with ok=true only when the platform accepted the message (business error codes are detected); ok=false carries the platform error. 404 when the channel id is unknown.",
    inputSchema: { type: 'object', required: ['channelId'], properties: { channelId: { type: 'string' } } },
    outputSchema: SEND_RESULT,
  },
  {
    name: 'notify_send_email',
    description:
      "Send a general-purpose email through a configured email channel (pass channelId). Supports attachments (daemon-local absolute file paths), CC/BCC and an HTML body. Inline SMTP config is accepted only from the dashboard / superagent project — other callers must use a configured channel. Recipients must fall inside the channel's allowedToDomain when it is set. Returns { result }; 502 carries the SMTP error.",
    inputSchema: {
      type: 'object',
      required: ['to', 'subject', 'body'],
      properties: {
        channelId: { type: 'string', description: 'use a configured email channel; inline config is ignored when set' },
        config: {
          type: 'object',
          description: 'inline SMTP config (host/port/secure/user/pass/from/allowedToDomain) when no channelId',
          additionalProperties: true,
        },
        to: { type: 'string', description: 'recipients, semicolon/comma separated' },
        cc: { type: 'string' },
        bcc: { type: 'string' },
        subject: { type: 'string' },
        body: { type: 'string', description: 'plain text, or HTML when html=true' },
        html: { type: 'boolean' },
        attachments: {
          type: 'array',
          maxItems: 20,
          items: { type: 'string' },
          description: 'absolute file paths on the daemon machine; at most 20',
        },
      },
    },
    outputSchema: SEND_RESULT,
  },
] as const satisfies readonly McpToolDef[];

type Args = Record<string, unknown>;
const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);

/** 工具 → 它转发的 daemon 请求（对账测试遍历这张映射，逐条比对 daemon 路由表）。 */
export function toolRequest(name: string, args: Args): McpToolRequest {
  switch (name) {
    case 'notify_channels':
      return { method: 'GET', path: '/notify/channels' };
    case 'notify_test':
      return {
        method: 'POST',
        path: `/notify/channels/${encodeURIComponent(str(args.channelId) ?? '')}/test`,
      };
    case 'notify_send_email': {
      const cfg = args.config;
      return {
        method: 'POST',
        path: '/notify/email',
        body: {
          ...(str(args.channelId) ? { channelId: str(args.channelId) } : {}),
          ...(cfg && typeof cfg === 'object' ? { config: cfg } : {}),
          to: str(args.to) ?? '',
          ...(args.cc === undefined ? {} : { cc: args.cc }),
          ...(args.bcc === undefined ? {} : { bcc: args.bcc }),
          subject: str(args.subject) ?? 'weave',
          body: typeof args.body === 'string' ? args.body : '',
          ...(args.html === undefined ? {} : { html: args.html }),
          ...(args.attachments === undefined ? {} : { attachments: args.attachments }),
        },
      };
    }
    default:
      throw new Error(`Unknown tool: ${name}`);
  }
}

export async function callTool(ctx: McpHttpContext, name: string, args: Args): Promise<unknown> {
  const req = toolRequest(name, args);
  return api(ctx, req.method, req.path, req.body);
}
