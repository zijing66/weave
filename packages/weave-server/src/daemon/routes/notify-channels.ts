import type { IncomingMessage, ServerResponse } from 'node:http';
import type { WeaveServerDeps } from '../server.js';
import { readJson, sendJson } from '../http.js';
import type { ProjectRow } from '../../repositories/projects.js';
import {
  sendToChannel,
  sendChannelContent,
  type ChannelContent,
} from '../../hooks/notify-channels.js';
import {
  ChannelBody,
  ChannelPatchBody,
  bearerOf,
  configProblem,
  parseOr400,
  type NotifyCaller,
} from './notify/shared.js';
import { handleNotifySendRoutes } from './notify/send-routes.js';
import { handleNotifySelectionRoutes } from './notify/selection-routes.js';

/**
 * 认证三分（launch token 面先例）：
 * - Bearer 项目 token：会话（项目 .weave/token）——只读脱敏清单、测试发送、发邮件
 *   （必须走已配置通道的 channelId）；**通道增删改与内联 SMTP config 仅 superagent
 *   项目**（用户裁决 2026-12-13：其他会话只可以发送邮件，不能修改邮件配置）。
 * - dashboard 凭据（cookie / x-weave-local）：全量读写。
 * - 都没有：401（/notify/* 在 isPublicRequest 豁免段内，门由本路由自把）。
 */
export async function handleNotifyChannelRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  deps: WeaveServerDeps,
  pathname: string,
  url: URL,
): Promise<boolean> {
  // 本模块同时挂 dashboard 面的通道选择（项目/会话级），不止 /notify 前缀。
  if (!pathname.startsWith('/notify') && !/^\/(sessions\/[^/]+|projects\/\d+)\/notify-channels$/.test(pathname)) {
    return false;
  }
  const token = bearerOf(req);
  let tokenProject: ProjectRow | undefined;
  if (token) {
    tokenProject = deps.projects?.getByToken(token);
    if (!tokenProject) {
      sendJson(res, 401, { error: 'Invalid or missing project token' });
      return true;
    }
    if (tokenProject.archivedAt) {
      sendJson(res, 409, { error: 'Project is archived' });
      return true;
    }
  } else if (deps.auth && !deps.auth.isAuthenticated(req.headers)) {
    sendJson(res, 401, { error: 'Unauthorized' });
    return true;
  }
  /** token 面调用方；undefined = dashboard 凭据（全量）。 */
  const caller: NotifyCaller = tokenProject ? { superagent: tokenProject.superagent === true, projectId: tokenProject.id } : undefined;

  if (await handleNotifySendRoutes(req, res, deps, pathname, url, caller)) return true;
  if (await handleNotifySelectionRoutes(req, res, deps, pathname)) return true;

  if (!pathname.startsWith('/notify/channels')) return false;
  const repo = deps.notifyChannels;
  if (!repo) {
    sendJson(res, 503, { error: 'Notify channels unavailable' });
    return true;
  }
  const send = deps.notifySend ?? sendToChannel;

  if (pathname === '/notify/channels') {
    if (req.method === 'GET') {
      // token 面的清单脱敏（凭据不出门；superagent 全量）：会话挑 channelId 只需要 id/kind/name/enabled
      const rows =
        caller && !caller.superagent
          ? repo.list().map(({ id, kind, name, enabled, createdAt }) => ({ id, kind, name, enabled, createdAt }))
          : repo.list();
      sendJson(res, 200, { channels: rows });
      return true;
    }
    if (req.method === 'POST') {
      if (caller && !caller.superagent) {
        sendJson(res, 403, { error: 'channel management is limited to the dashboard / superagent project' });
        return true;
      }
      const parsed = await parseOr400(req, res, ChannelBody);
      if (!parsed) return true;
      const problem = configProblem(parsed.kind, parsed.config);
      if (problem) {
        sendJson(res, 400, { error: problem });
        return true;
      }
      sendJson(res, 201, {
        channel: repo.create({
          kind: parsed.kind,
          name: parsed.name,
          config: parsed.config,
          enabled: parsed.enabled,
        }),
      });
      return true;
    }
  }

  const match = /^\/notify\/channels\/([^/]+)(\/test)?$/.exec(pathname);
  if (!match) return false;
  const id = decodeURIComponent(match[1]!);
  const isTest = Boolean(match[2]);

  if (isTest && req.method === 'POST') {
    const channel = repo.getById(id);
    if (!channel) {
      sendJson(res, 404, { error: 'Notify channel not found' });
      return true;
    }
    // 测试体可选：type（缺省 text）+ target（应用通道的目标群；webhook 类忽略）
    // + attachments（image/file 的 daemon 本机路径）
    let test: { type?: ChannelContent['type']; target?: string; attachments?: string[] } = {};
    try {
      const raw = await readJson(req);
      if (typeof raw === 'object' && raw !== null) test = raw as typeof test;
    } catch {
      // 空体/坏体按缺省
    }
    const type = test.type ?? 'text';
    const attachments = (test.attachments ?? []).map((p) => p.trim()).filter(Boolean);
    if ((type === 'image' || type === 'file') && attachments.length === 0) {
      sendJson(res, 400, { error: `${type} test needs an attachment path` });
      return true;
    }
    const sendContent = deps.notifySendContent ?? sendChannelContent;
    const content: ChannelContent = {
      type,
      title: 'weave',
      content: 'Test notification from weave',
      url: '/',
      ...(attachments.length ? { attachments } : {}),
    };
    if (channel.kind === 'feishu-app' || channel.kind === 'dingtalk-app') {
      if (!test.target) {
        sendJson(res, 400, { error: 'app channel test needs a target group id' });
        return true;
      }
      const result = await sendContent(channel, content, undefined, test.target);
      sendJson(res, result.ok ? 200 : 502, { result });
      return true;
    }
    if (type === 'text') {
      const result = await send(channel, {
        title: 'weave',
        body: 'Test notification from weave',
        tag: 'weave-test',
        url: '/',
      });
      sendJson(res, result.ok ? 200 : 502, { result });
      return true;
    }
    const result = await sendContent(channel, content);
    sendJson(res, result.ok ? 200 : 502, { result });
    return true;
  }

  if (match[1] === 'email' && !isTest && req.method === 'POST') {
    // `/notify/channels/email` 不再误入：通用邮件发送已上移到 `/notify/email`（前面处理）。
    return false;
  }

  if (req.method === 'PUT') {
    if (caller && !caller.superagent) {
      sendJson(res, 403, { error: 'channel management is limited to the dashboard / superagent project' });
      return true;
    }
    if (!repo.getById(id)) {
      sendJson(res, 404, { error: 'Notify channel not found' });
      return true;
    }
    const parsed = await parseOr400(req, res, ChannelPatchBody);
    if (!parsed) return true;
    const current = repo.getById(id)!;
    const problem = configProblem(parsed.kind ?? current.kind, parsed.config ?? current.config);
    if (problem) {
      sendJson(res, 400, { error: problem });
      return true;
    }
    sendJson(res, 200, { channel: repo.update(id, parsed) });
    return true;
  }

  if (req.method === 'DELETE') {
    if (caller && !caller.superagent) {
      sendJson(res, 403, { error: 'channel management is limited to the dashboard / superagent project' });
      return true;
    }
    if (!repo.delete(id)) {
      sendJson(res, 404, { error: 'Notify channel not found' });
      return true;
    }
    sendJson(res, 200, { ok: true });
    return true;
  }

  return false;
}
