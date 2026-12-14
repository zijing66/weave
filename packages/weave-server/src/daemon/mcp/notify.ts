import type { McpHttpContext, McpToolDef, McpToolRequest } from './registry.js';
import { api } from './api.js';

/**
 * 通知域内置 MCP 服务 `weave-notify`，两组工具：
 * - **发送组**（全部项目）：`notify_channels` / `notify_send` / `notify_test` /
 *   `notify_capabilities`——只发不改，级联选择约束可用集。
 * - **控制组**（仅 superagent 项目）：`notify_channel_save` / `notify_channel_delete` /
 *   `notify_scope_get` / `notify_scope_set`——通道与三级通道选择的增删改，闸在
 *   REST 路由的三分认证（调用方经 MCP 配置的 `authorization` Bearer 项目 token
 *   透传判定；非 superagent 403）。
 * 工具面只转发 daemon 自己的 HTTP API（`/notify/*`），不自判权限。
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

const CHANNELS_RESULT = {
  type: 'object',
  properties: { channels: { type: 'array', items: { type: 'object', additionalProperties: true } } },
  required: ['channels'],
} as const;

export const NOTIFY_TOOLS = [
  {
    name: 'notify_channels',
    description:
      'List outbound notify channels in scope (WeCom / Lark / DingTalk bots, Lark / DingTalk app channels, email) with id / kind / name / types / target. Pass sessionId (your session id) to resolve the session/project selection; without it you get all enabled channels. Read this before notify_send to pick a channelId. Channel management is notify_channel_save / notify_channel_delete (superagent only). Returns { channels }.',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: { type: 'string', description: 'your session id — resolves the cascaded channel selection' },
      },
    },
    outputSchema: CHANNELS_RESULT,
  },
  {
    name: 'notify_send',
    description:
      "Send your own content through outbound notify channels (Agent-authored results, not the fixed daemon alerts). type: text | markdown | image | file | link | card. Without channelId = broadcast to every channel in the session/project notify scope that allows the type; with channelId = just that one (403 when it is outside the scope). image/file need a daemon-local absolute path in attachments[0] and the channel must allow the type (check notify_channels types first; WeCom: file ≤20MB, image ≤2MB JPG/PNG; app channels resolve their target group from the project/session selection). card = title + content + optional fields (key/value rows) + buttons (title/url). Pass sessionId so the scope resolves to your session's selection. Returns { result }.",
    inputSchema: {
      type: 'object',
      required: ['content'],
      properties: {
        sessionId: { type: 'string', description: 'your session id — resolves the cascaded channel scope' },
        channelId: { type: 'string', description: 'send to one specific channel instead of broadcasting' },
        type: { type: 'string', enum: ['text', 'markdown', 'image', 'file', 'link', 'card'] },
        title: { type: 'string' },
        content: { type: 'string', description: 'message body (text/markdown/link description; card body)' },
        url: { type: 'string', description: 'link target for type=link' },
        attachments: {
          type: 'array',
          maxItems: 20,
          items: { type: 'string' },
          description: 'absolute file paths on the daemon machine (image/file source, email attachments)',
        },
        fields: {
          type: 'array',
          maxItems: 20,
          items: {
            type: 'object',
            required: ['key', 'value'],
            properties: { key: { type: 'string' }, value: { type: 'string' } },
          },
          description: 'card key/value rows',
        },
        buttons: {
          type: 'array',
          maxItems: 6,
          items: {
            type: 'object',
            required: ['title', 'url'],
            properties: { title: { type: 'string' }, url: { type: 'string' } },
          },
          description: 'card jump buttons',
        },
      },
    },
    outputSchema: SEND_RESULT,
  },
  {
    name: 'notify_test',
    description:
      "Send a fixed test message through one configured channel to verify it works. Optional type (default text), target (required for app channels — the target group id) and attachments (required for image/file — one daemon-local absolute path). Returns { result } with ok=true only when the platform accepted the message (business error codes are detected); ok=false carries the platform error. 404 when the channel id is unknown.",
    inputSchema: {
      type: 'object',
      required: ['channelId'],
      properties: {
        channelId: { type: 'string' },
        type: { type: 'string', enum: ['text', 'markdown', 'image', 'file', 'link', 'card'] },
        target: { type: 'string', description: 'target group id (app channels only)' },
        attachments: {
          type: 'array',
          maxItems: 1,
          items: { type: 'string' },
          description: 'absolute file path on the daemon machine (required for image/file)',
        },
      },
    },
    outputSchema: SEND_RESULT,
  },
  {
    name: 'notify_capabilities',
    description:
      'Per-channel-kind capability table: which send types each platform supports and size limits (WeCom file 20MB / image 2MB; app channels per platform limits). Read before sending image/file or card. Returns { kinds, limits, defaultTypes }.',
    inputSchema: { type: 'object', properties: {} },
    outputSchema: {
      type: 'object',
      properties: {
        kinds: { type: 'object', additionalProperties: true },
        limits: { type: 'object', additionalProperties: true },
        defaultTypes: { type: 'array', items: { type: 'string' } },
      },
      required: ['kinds', 'limits', 'defaultTypes'],
    },
  },
  // ---- 控制组（仅 superagent 项目；REST 三分闸判，非 superagent 403） ----
  {
    name: 'notify_channel_save',
    description:
      'Create or update an outbound notify channel (superagent project only; others get 403). Pass id to update; omit it to create. config carries the platform credentials (url/secret for bots; host/port/user/pass/from/to for email; appId/appSecret (+robotCode) for feishu-app / dingtalk-app — their target group is set per project/session via notify_scope_set) plus allowedTypes (send-type gate, default text+markdown). Returns { channel }.',
    inputSchema: {
      type: 'object',
      required: ['kind', 'name', 'config'],
      properties: {
        id: { type: 'string', description: 'existing channel id = update; omit = create' },
        kind: { type: 'string', enum: ['wecom', 'feishu', 'dingtalk', 'email', 'feishu-app', 'dingtalk-app'] },
        name: { type: 'string' },
        config: { type: 'object', additionalProperties: true },
        enabled: { type: 'boolean' },
      },
    },
    outputSchema: {
      type: 'object',
      properties: { channel: { type: 'object', additionalProperties: true } },
      required: ['channel'],
    },
  },
  {
    name: 'notify_channel_delete',
    description:
      'Delete an outbound notify channel by id (superagent project only; others get 403). Returns { ok }.',
    inputSchema: {
      type: 'object',
      required: ['id'],
      properties: { id: { type: 'string' } },
    },
    outputSchema: {
      type: 'object',
      properties: { ok: { type: 'boolean' } },
      required: ['ok'],
    },
  },
  {
    name: 'notify_scope_get',
    description:
      'Read the notify-channel selection of a project or session (superagent project only; others get 403). Returns { channelIds, targets } — channelIds: at session level null = inherit project, at project level null = none; [] = none, [ids] = only these; targets maps app-channel id → target group id.',
    inputSchema: {
      type: 'object',
      properties: {
        projectId: { type: 'number' },
        sessionId: { type: 'string' },
      },
    },
    outputSchema: {
      type: 'object',
      properties: {
        channelIds: { type: ['array', 'null'], items: { type: 'string' } },
        targets: { type: ['object', 'null'], additionalProperties: { type: 'string' } },
      },
      required: ['channelIds'],
    },
  },
  {
    name: 'notify_scope_set',
    description:
      'Set the notify-channel selection of a project or session (superagent project only; others get 403). channelIds: null = inherit project at session level / none at project level, [] = send nothing outbound, [ids] = only these. targets: app-channel id → target group id (required at project level for every selected feishu-app / dingtalk-app channel; optional at session level = inherit project). Returns { channelIds, targets }.',
    inputSchema: {
      type: 'object',
      required: ['channelIds'],
      properties: {
        projectId: { type: 'number' },
        sessionId: { type: 'string' },
        channelIds: { type: ['array', 'null'], items: { type: 'string' } },
        targets: { type: ['object', 'null'], additionalProperties: { type: 'string' } },
      },
    },
    outputSchema: {
      type: 'object',
      properties: {
        channelIds: { type: ['array', 'null'], items: { type: 'string' } },
        targets: { type: ['object', 'null'], additionalProperties: { type: 'string' } },
      },
      required: ['channelIds'],
    },
  },
] as const satisfies readonly McpToolDef[];

type Args = Record<string, unknown>;
const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);
const num = (v: unknown): number | undefined => (typeof v === 'number' ? v : undefined);

/** 工具 → 它转发的 daemon 请求（对账测试遍历这张映射，逐条比对 daemon 路由表）。 */
export function toolRequest(name: string, args: Args): McpToolRequest {
  switch (name) {
    case 'notify_channels': {
      const qs = str(args.sessionId) ? `?sessionId=${encodeURIComponent(str(args.sessionId)!)}` : '';
      return { method: 'GET', path: `/notify/available${qs}` };
    }
    case 'notify_send': {
      return {
        method: 'POST',
        path: '/notify/send',
        body: {
          ...(str(args.sessionId) ? { sessionId: str(args.sessionId) } : {}),
          ...(str(args.channelId) ? { channelId: str(args.channelId) } : {}),
          ...(str(args.type) ? { type: str(args.type) } : {}),
          ...(str(args.title) ? { title: str(args.title) } : {}),
          content: str(args.content) ?? '',
          ...(str(args.url) ? { url: str(args.url) } : {}),
          ...(Array.isArray(args.attachments) ? { attachments: args.attachments } : {}),
          ...(Array.isArray(args.fields) ? { fields: args.fields } : {}),
          ...(Array.isArray(args.buttons) ? { buttons: args.buttons } : {}),
        },
      };
    }
    case 'notify_test':
      return {
        method: 'POST',
        path: `/notify/channels/${encodeURIComponent(str(args.channelId) ?? '')}/test`,
        body: {
          ...(str(args.type) ? { type: str(args.type) } : {}),
          ...(str(args.target) ? { target: str(args.target) } : {}),
          ...(Array.isArray(args.attachments) ? { attachments: args.attachments } : {}),
        },
      };
    case 'notify_capabilities':
      return { method: 'GET', path: '/notify/capabilities' };
    case 'notify_channel_save': {
      const id = str(args.id);
      const body = {
        kind: str(args.kind) ?? '',
        name: str(args.name) ?? '',
        config: (args.config && typeof args.config === 'object' ? args.config : {}) as Record<string, unknown>,
        ...(args.enabled === undefined ? {} : { enabled: args.enabled }),
      };
      return id
        ? { method: 'PUT', path: `/notify/channels/${encodeURIComponent(id)}`, body }
        : { method: 'POST', path: '/notify/channels', body };
    }
    case 'notify_channel_delete':
      return {
        method: 'DELETE',
        path: `/notify/channels/${encodeURIComponent(str(args.id) ?? '')}`,
      };
    case 'notify_scope_get': {
      if (str(args.sessionId)) {
        return { method: 'GET', path: `/sessions/${encodeURIComponent(str(args.sessionId)!)}/notify-channels` };
      }
      return { method: 'GET', path: `/projects/${num(args.projectId) ?? 0}/notify-channels` };
    }
    case 'notify_scope_set': {
      const body = {
        channelIds: args.channelIds === undefined ? null : args.channelIds,
        ...(args.targets === undefined ? {} : { targets: args.targets }),
      };
      if (str(args.sessionId)) {
        return {
          method: 'PUT',
          path: `/sessions/${encodeURIComponent(str(args.sessionId)!)}/notify-channels`,
          body,
        };
      }
      return { method: 'PUT', path: `/projects/${num(args.projectId) ?? 0}/notify-channels`, body };
    }
    default:
      throw new Error(`Unknown tool: ${name}`);
  }
}

export async function callTool(ctx: McpHttpContext, name: string, args: Args): Promise<unknown> {
  const req = toolRequest(name, args);
  return api(ctx, req.method, req.path, req.body);
}
