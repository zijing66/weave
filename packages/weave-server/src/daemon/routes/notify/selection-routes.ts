import { z } from 'zod';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { WeaveServerDeps } from '../../server.js';
import { readJson, sendJson } from '../../http.js';

/** 通道选择体（项目级/会话级）：null = 继承上游，[] = 不发，[id…] = 只发这些。
 *  targets = 应用通道目标群（channelId→群 id）；项目级对选中的应用通道必填。 */
const SelectionBody = z.object({
  channelIds: z.array(z.string().min(1).max(200)).max(50).nullable(),
  targets: z.record(z.string().max(200), z.string().min(1).max(500)).nullable().optional(),
});

/**
 * 通道选择级联路由（项目级 / 会话级）：dashboard 面，GET 回读 + PUT 落定。
 * 返回 true = 本路由认领。
 */
export async function handleNotifySelectionRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  deps: WeaveServerDeps,
  pathname: string,
): Promise<boolean> {
  const selMatch =
    /^\/sessions\/([^/]+)\/notify-channels$/.exec(pathname) ??
    /^\/projects\/(\d+)\/notify-channels$/.exec(pathname);
  if (!selMatch || (req.method !== 'GET' && req.method !== 'PUT')) return false;

  const isSession = pathname.startsWith('/sessions/');
  if (req.method === 'GET') {
    if (isSession) {
      const row = deps.hookSessions?.getBySessionId(decodeURIComponent(selMatch[1]!));
      if (!row) {
        sendJson(res, 404, { error: 'Session not found' });
        return true;
      }
      sendJson(res, 200, { channelIds: row.notifyChannelIds, targets: row.notifyTargets });
      return true;
    }
    const row = deps.projects?.getById(Number(selMatch[1]));
    if (!row) {
      sendJson(res, 404, { error: 'Project not found' });
      return true;
    }
    sendJson(res, 200, { channelIds: row.notifyChannelIds, targets: row.notifyTargets });
    return true;
  }
  let body: { channelIds: string[] | null; targets?: Record<string, string> | null };
  try {
    body = SelectionBody.parse(await readJson(req));
  } catch (err) {
    sendJson(res, 400, { error: err instanceof Error ? err.message : 'Invalid body' });
    return true;
  }
  // 项目级选中应用通道必须有目标群（会话级可缺 = 继承项目）；通道不存在/类型不符直接拒
  const repo = deps.notifyChannels;
  if (body.channelIds && body.channelIds.length > 0 && repo) {
    for (const id of body.channelIds) {
      const channel = repo.getById(id);
      if (!channel) {
        sendJson(res, 400, { error: `unknown channel: ${id}` });
        return true;
      }
      if (!isSession && (channel.kind === 'feishu-app' || channel.kind === 'dingtalk-app') && !body.targets?.[id]) {
        sendJson(res, 400, { error: `channel "${channel.name}" needs a target group at project level` });
        return true;
      }
    }
  }
  const targets = body.targets ?? null;
  if (isSession) {
    const sessionId = decodeURIComponent(selMatch[1]!);
    const row = deps.hookSessions?.setNotifyChannelIds(sessionId, body.channelIds);
    if (!row) {
      sendJson(res, 404, { error: 'Session not found' });
      return true;
    }
    const withTargets = deps.hookSessions?.setNotifyTargets(sessionId, targets) ?? row;
    sendJson(res, 200, { channelIds: withTargets.notifyChannelIds, targets: withTargets.notifyTargets });
    return true;
  }
  const projectId = Number(selMatch[1]);
  const row = deps.projects?.setNotifyChannelIds(projectId, body.channelIds);
  if (!row) {
    sendJson(res, 404, { error: 'Project not found' });
    return true;
  }
  const withTargets = deps.projects?.setNotifyTargets(projectId, targets) ?? row;
  sendJson(res, 200, { channelIds: withTargets.notifyChannelIds, targets: withTargets.notifyTargets });
  return true;
}
