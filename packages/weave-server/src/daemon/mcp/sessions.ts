import type { McpHttpContext, McpToolRequest } from './registry.js';
import { api, ApiHttpError } from './api.js';
import { SESSIONS_TOOLS } from './session-tools.js';

export { SESSIONS_TOOLS };

/**
 * 会话域内置 MCP 服务 `weave-sessions`：活会话的观察 / 投递 / 问答 / 中断 / 订阅 /
 * 改动汇总 / 全局检索。工具面只转发 daemon 自己的 HTTP API，**不缓存任何状态、
 * 不自带业务逻辑**——投递层序、判活、问答键序白名单等一切裁决仍在 daemon。
 */

const qs = (params: Record<string, string | number | undefined>): string => {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== '') search.set(key, String(value));
  }
  const s = search.toString();
  return s ? `?${s}` : '';
};

type Args = Record<string, unknown>;
const num = (v: unknown): number | undefined => (typeof v === 'number' ? v : undefined);
const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);
const idOf = (args: Args): string => encodeURIComponent(str(args.sessionId) ?? '');

/**
 * 工具 → 它转发的 daemon 请求（对账测试遍历这张映射，逐条比对 daemon 路由表）。
 */
export function toolRequest(name: string, args: Args): McpToolRequest {
  switch (name) {
    case 'list_sessions':
      return { method: 'GET', path: `/sessions${qs({ projectId: num(args.projectId) })}` };
    case 'get_session':
      // 服务端没有单条 GET（只有列表）：按 id 过滤，找不到明确报错，
      // 绝不让 SPA 的 HTML 兜底页冒充会话行。
      return { method: 'GET', path: '/sessions' };
    case 'verify_session_target':
      return {
        method: 'GET',
        path: `/sessions/${idOf(args)}/target-check${qs({
          expectedProjectId: num(args.expectedProjectId),
          expectedProjectPath: str(args.expectedProjectPath),
        })}`,
      };
    case 'send_message':
      return {
        method: 'POST',
        path: `/sessions/${idOf(args)}/messages`,
        body: {
          text: args.text,
          fromKind: 'session',
          ...(num(args.expectedProjectId) !== undefined ? { expectedProjectId: num(args.expectedProjectId) } : {}),
          ...(str(args.expectedProjectPath) ? { expectedProjectPath: str(args.expectedProjectPath) } : {}),
        },
      };
    case 'get_message_status':
      return {
        method: 'GET',
        path: `/sessions/${idOf(args)}/messages/${encodeURIComponent(String(args.messageId))}/status`,
      };
    case 'search': {
      const params = new URLSearchParams({ q: String(args.q ?? '') });
      const group = str(args.group);
      if (group) params.set('group', group);
      const cursor = str(args.cursor);
      if (cursor) params.set('cursor', cursor);
      const limit = num(args.limit);
      if (limit !== undefined) params.set('limit', String(limit));
      const budgetMs = num(args.budgetMs);
      if (budgetMs !== undefined) params.set('budgetMs', String(budgetMs));
      return { method: 'GET', path: `/search?${params.toString()}` };
    }
    case 'list_questions':
      return { method: 'GET', path: '/messaging/questions' };
    case 'request_user_input':
      throw new Error('request_user_input is rendered by its MCP App card');
    case 'answer_question':
      return { method: 'POST', path: `/sessions/${idOf(args)}/answer`, body: { answers: args.answers } };
    case 'interrupt_session':
      return { method: 'POST', path: `/sessions/${idOf(args)}/interrupt` };
    case 'watch_session':
      return {
        method: 'POST',
        path: `/sessions/${idOf(args)}/watch`,
        body: {
          ...(str(args.notify) ? { notify: args.notify } : {}),
          ...(Array.isArray(args.on) ? { on: args.on } : {}),
          ...(num(args.times) !== undefined ? { times: num(args.times) } : {}),
        },
      };
    case 'get_session_edits':
      return {
        method: 'GET',
        path: `/sessions/${idOf(args)}/edits${qs({ since: str(args.since), until: str(args.until) })}`,
      };
    case 'get_session_activity':
      return { method: 'GET', path: `/sessions/${idOf(args)}/activity` };
    case 'set_model':
      return {
        method: 'POST',
        path: `/sessions/${idOf(args)}/model`,
        body: { model: str(args.model) },
      };
    case 'set_effort':
      return {
        method: 'POST',
        path: `/sessions/${idOf(args)}/effort`,
        body: { level: str(args.level) },
      };
    case 'resend_message':
      return {
        method: 'POST',
        path: `/sessions/${idOf(args)}/messages/${encodeURIComponent(String(args.messageId))}/resend`,
      };
    case 'dismiss_message':
      return {
        method: 'POST',
        path: `/sessions/${idOf(args)}/messages/${encodeURIComponent(String(args.messageId))}/dismiss`,
      };
    case 'send_side_question':
      return {
        method: 'POST',
        path: `/sessions/${idOf(args)}/side-question`,
        body: { question: args.question },
      };
    case 'list_side_questions':
      return {
        method: 'GET',
        path: `/sessions/${idOf(args)}/side-questions${qs({ limit: num(args.limit), beforeId: num(args.beforeId) })}`,
      };
    case 'open_terminal':
      return {
        method: 'POST',
        path: `/sessions/${idOf(args)}/open-terminal`,
        body: {
          ...(args.target === undefined ? {} : { target: args.target }),
          wait: args.wait !== false,
        },
      };
    case 'rename_session':
      return {
        method: 'PATCH',
        path: `/sessions/${idOf(args)}`,
        body: { title: str(args.title) },
      };
    case 'get_plan':
      return { method: 'GET', path: `/sessions/${idOf(args)}/plan` };
    case 'list_commands':
      return { method: 'GET', path: `/sessions/${idOf(args)}/commands` };
    case 'get_session_project_context':
      return { method: 'GET', path: `/sessions/${idOf(args)}/project-context` };
    case 'save_session_project_context':
      return {
        method: 'PUT',
        path: `/sessions/${idOf(args)}/project-context`,
        body: { revision: args.revision, projectIds: args.projectIds },
      };
    case 'consider_session_project_context':
      return {
        method: 'POST',
        path: `/sessions/${idOf(args)}/project-context/consider`,
        body: { candidateProjectIds: args.candidateProjectIds },
      };
    default:
      throw new Error(`Unknown tool: ${name}`);
  }
}

/** 转发回包的策展整形（get_session 按 id 过滤；投递回包只留投递语义字段）。 */
function postProcess(name: string, data: unknown, args: Args): unknown {
  switch (name) {
    case 'get_session': {
      const all = data as { sessions: Array<{ sessionId: string }> };
      const found = all.sessions.find((s) => s.sessionId === args.sessionId);
      if (!found) throw new Error(`Session not found: ${String(args.sessionId)}`);
      return { session: found };
    }
    case 'send_message': {
      const r = data as { ok?: boolean; messageId?: string; status?: string; message?: string | null };
      return {
        ok: r.ok ?? true,
        ...(r.messageId === undefined ? {} : { messageId: r.messageId }),
        ...(r.status === undefined ? {} : { status: r.status }),
        ...(r.message === undefined ? {} : { message: r.message }),
      };
    }
    case 'get_message_status': {
      const m = (data as { message?: Record<string, unknown> }).message;
      if (!m) throw new Error('Message status unavailable');
      return {
        status: m.status as string,
        executed: (m.executed as boolean | null) ?? false,
        acked: (m.acked as boolean | null) ?? undefined,
        at: m.at as string | undefined,
        settledAt: m.settledAt as string | undefined,
        completedAt: m.completedAt as string | undefined,
        via: m.via as string | undefined,
      };
    }
    case 'watch_session': {
      const r = data as { watchId?: number; watch?: unknown };
      return { ok: true, watchId: r.watchId, ...(r.watch === undefined ? {} : { watch: r.watch }) };
    }
    case 'resend_message': {
      const r = data as { ok?: boolean; messageId?: string; status?: string };
      return { ok: r.ok ?? true, ...(r.messageId === undefined ? {} : { messageId: r.messageId }), ...(r.status === undefined ? {} : { status: r.status }) };
    }
    case 'dismiss_message':
    case 'set_model':
    case 'set_effort':
    case 'answer_question':
    case 'rename_session':
      return data;
    default:
      return data;
  }
}

export async function callTool(ctx: McpHttpContext, name: string, args: Args): Promise<unknown> {
  if (name === 'request_user_input') {
    return { ok: true, awaitingUser: true };
  }
  const req = toolRequest(name, args);
  try {
    const data = await api(ctx, req.method, req.path, req.body);
    return postProcess(name, data, args);
  } catch (err) {
    if (
      err instanceof ApiHttpError &&
      name === 'save_session_project_context' &&
      err.status === 409 &&
      err.body &&
      typeof err.body === 'object' &&
      (err.body as { error?: unknown }).error === 'revision_conflict'
    ) {
      return {
        ok: false,
        error: 'revision_conflict',
        currentRevision: (err.body as { currentRevision?: unknown }).currentRevision,
      };
    }
    throw err;
  }
}
