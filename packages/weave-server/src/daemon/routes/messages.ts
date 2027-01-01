import type { IncomingMessage, ServerResponse } from 'node:http';
import { z } from 'zod';
import { PROMPT_MAX_CHARS, PROMPT_PASTE_THRESHOLD_CHARS } from '@weavecode/core';
import { pidAliveOf, type CaptureScriptHealth, type MessagingSurface } from '@weavecode/harness';
import type { WeaveServerDeps } from '../server.js';
import { readJson, sendJson } from '../http.js';
import { MessageDeliverer, type MessageAttachment, type SessionDeliveryDiagnosis } from '../../hooks/message-deliverer.js';
import { referencedSessionIds } from '../../hooks/session-refs.js';
import { combinedLivenessOf, refreshCombinedLivenessFor } from '../liveness.js';
import { captureSurfaces, messagingSurfaces } from '../../surfaces.js';
import { WEAVE_VERSION } from '../../version.js';
import { getDataDir } from '../../db/paths.js';
import { readDaemonSettingsSync, readHooksEnabled } from '../settings.js';
import { verifySessionTarget } from '../session-target.js';
import { scopedProjectIds } from '../caller-scope.js';
import { sessionIdleRetentionMs } from '../../repositories/session-retention.js';
import type { SessionRow } from '../../repositories/session-rows.js';

/** 点对点消息投递（消息域重塑）：无模式入参——恒走 prompt 通道三层递送
 * （默认 = 原生 SendMessage 中继 + 未开会话积压队列；降级 = 终端 send-text，
 * 全自动）。inject/headless/auto 只活在编排域（序列步显式选项）。 */
const SendMessageBody = z.object({
  // 硬顶只防内存爆炸：阈值以内的直投、以上的整块粘贴都由投递侧分流（用户裁决
  // 2026-11-06，原 20k 一刀切会把 paste 通道装得下的长文也拦掉）
  text: z.string().max(PROMPT_MAX_CHARS),
  fromKind: z.enum(['dashboard', 'session']).optional(),
  /** 投递来源（诱导回合登记的依据；缺省 manual）。扩展端点/插件 outbox 两源批 2b 接入。 */
  origin: z.enum(['manual', 'orchestration', 'extension', 'plugin']).optional(),
  fromSessionId: z.string().min(1).nullable().optional(),
  /** 随附文件（上传件 id）；带文件且目标 harness 的 `attach` 面不收该类型即 409。 */
  attachments: z.array(z.string().regex(/^[a-f0-9]{64}$/)).max(8).optional(),
  /** 旧名（图片随附）；与 `attachments` 等价，读侧合并。 */
  images: z.array(z.string().regex(/^[a-f0-9]{64}$/)).max(8).optional(),
  /** 强制层② 终端 send-text（发送人下拉选的通道；缺省 = 直投优先的自动层序）。 */
  forceTerminal: z.boolean().optional(),
  /** MCP App 卡片实例 id：该实例已封口（用户提交过）时拒绝再次投递。 */
  widgetCallId: z.string().min(1).optional(),
  /** 派单归属校验：目标会话所属项目必须匹配；不匹配 409 project-mismatch。 */
  expectedProjectId: z.number().int().positive().optional(),
  expectedProjectPath: z.string().trim().min(1).optional(),
  /** 用户点发送的时刻（前端排队串行时保住原点击时间；劣质/未来时刻回落服务端时刻）。 */
  sentAt: z.string().optional(),
});

/** prompt 通道可用性：派生单点 = MessageDeliverer.promptChannelOf（投递裁决同口径）。 */
function promptChannelOf(surface: MessagingSurface, terminalChannel: boolean): boolean {
  return MessageDeliverer.promptChannelOf(surface, terminalChannel);
}

/**
 * 投递诊断的「修法码」：每条 = 一个「消息为什么送不到」的成因（判定条件见
 * `MessageDeliverer.diagnose` 与 `CaptureScriptHealth`）。只出机器码，文案归 CLI/web。
 * 与通道 reason 重叠的不重复报（脚本压根不上报时，「没凭据」不是独立成因）。
 */
function deliveryHints(input: {
  diag: SessionDeliveryDiagnosis | null;
  capture: CaptureScriptHealth | null;
  eventCount: number;
}): string[] {
  const { diag, capture, eventCount } = input;
  const hints: string[] = [];
  if (!capture || capture.source === 'none' || !capture.present) hints.push('no-hook-script');
  else if (!capture.weaveOwned) hints.push('hook-script-not-weave');
  // 只有「该 harness 本来就有会话 inbox 通道」时，脚本不上报凭据才算陈旧——
  // 没有这个通道的 harness（codex）恒不上报，不是成因。
  else if (!capture.reportsInbox && diag?.inbox.reason !== 'no-mechanism') hints.push('hook-script-stale');
  if (eventCount === 0) hints.push('no-events');
  if (!diag) return hints;
  if (diag.alive === false) hints.push('not-running');
  if (diag.inbox.reason === 'no-credentials' && capture?.reportsInbox === true) {
    hints.push('no-inbox-credentials');
  }
  if (diag.inbox.reason === 'auth-token-required') hints.push('inbox-token-required');
  if (diag.relay.reason === 'no-peer-name') hints.push('no-peer-name');
  if (diag.terminal.reason === 'no-backend') hints.push('terminal-no-backend');
  if (diag.terminal.reason === 'no-pane-env') hints.push('terminal-no-pane-env');
  if (diag.terminal.reason === 'pane-env-conflict') hints.push('terminal-pane-env-conflict');
  if (diag.pending > 0) hints.push('queued');
  if (diag.stalled) hints.push('stalled');
  return hints;
}


/** 消息域：在途视图 / 投递 / 单条状态 / 重发 / 删除行 / 能力矩阵 / 投递诊断（hooks-routes 拆出）。 */
export async function handleMessageRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  deps: WeaveServerDeps,
  pathname: string,
): Promise<boolean> {
  // ---- 消息域（消息域重塑：纯递送管道）：在途视图读 + 投递 ----
  const messagesMatch = pathname.match(/^\/sessions\/([^/]+)\/messages$/);
  if (messagesMatch) {
    const sessionId = decodeURIComponent(messagesMatch[1]!);
    if (req.method === 'GET') {
      if (!deps.messageDeliverer) {
        sendJson(res, 503, { error: 'Messaging subsystem unavailable' });
        return true;
      }
      // 占位会话（懒建档宿主，sessionId = instanceId）无库行——经 unboundInstanceOf
      // 同源解析（与投递器 send() 同一闸），否则对话面板挂载即 404。
      if (!deps.hookSessions?.getBySessionId(sessionId) && !deps.unboundInstanceOf?.(sessionId)) {
        sendJson(res, 404, { error: 'Session not found' });
        return true;
      }
      sendJson(res, 200, { messages: deps.messageDeliverer.listVisible(sessionId) });
      return true;
    }
    if (req.method === 'POST') {
      if (!deps.messageDeliverer || !deps.hookSessions) {
        sendJson(res, 503, { error: 'Messaging subsystem unavailable' });
        return true;
      }
      const hookSessions = deps.hookSessions;
      let body: z.infer<typeof SendMessageBody>;
      try {
        body = SendMessageBody.parse(await readJson(req));
      } catch (err) {
        sendJson(res, 400, { error: err instanceof Error ? err.message : 'Invalid body' });
        return true;
      }
      // 发送时刻以请求到达为准：后面可能先自动拉起会话（数秒），不能把排队/展示时间推后
      const now = Date.now();
      const clientAt = body.sentAt ? Date.parse(body.sentAt) : NaN;
      const receivedAt =
        Number.isFinite(clientAt) && clientAt <= now && clientAt >= now - 300_000
          ? new Date(clientAt).toISOString()
          : new Date(now).toISOString();
      if (body.widgetCallId && deps.widgetStates?.instance(sessionId, body.widgetCallId)) {
        sendJson(res, 409, { error: 'Widget instance is read-only (already completed)' });
        return true;
      }
      // 两种入参名并存：`attachments` 是新名，`images` 是既有调用方的旧名
      const attachmentIds = [...(body.attachments ?? []), ...(body.images ?? [])];
      if (!body.text.trim() && attachmentIds.length === 0) {
        sendJson(res, 400, { error: 'Message is empty' });
        return true;
      }
      if (body.expectedProjectId !== undefined || body.expectedProjectPath !== undefined) {
        const target = verifySessionTarget(hookSessions, deps.projects, sessionId, {
          ...(body.expectedProjectId !== undefined ? { projectId: body.expectedProjectId } : {}),
          ...(body.expectedProjectPath !== undefined ? { projectPath: body.expectedProjectPath } : {}),
        });
        if (!target.ok) {
          sendJson(res, 409, {
            error: `project-mismatch: ${target.reason}`,
            reason: 'project-mismatch',
            detail: target,
          });
          return true;
        }
      }
      let attachments: MessageAttachment[] = [];
      if (attachmentIds.length > 0) {
        const refs = deps.uploads?.refsOf(attachmentIds) ?? null;
        if (!refs) {
          sendJson(res, 404, { error: 'Attachment not found' });
          return true;
        }
        attachments = refs;
      }
      // 目标会话自己判死、或引用标注的目标判死，都先拉起（复用编排的 ensureOpen）：
      // 没开着的会话发不进消息，与其回「先打开再重发」，不如替你打开；`#` 只算收件人
      // 标注（代投仍归宿主模型），但目标没开时宿主 SendMessage 必 unreachable。
      // 拉起失败即拒发（不当没看见）。
      const refs = referencedSessionIds(body.text).filter((id) => id !== sessionId);
      // 判活要用带派生的行（harness / lastEventType / eventCount），单条查询没有
      const lookupIds = [...new Set([sessionId, ...refs])];
      const scopeProjects = scopedProjectIds();
      const idleRetentionMs = sessionIdleRetentionMs();
      let rows: SessionRow[];
      if (deps.dbReads) {
        try {
          rows = await deps.dbReads.listWithCounts(
            undefined,
            lookupIds,
            scopeProjects,
            idleRetentionMs,
          );
        } catch {
          rows = hookSessions.listWithCounts(undefined, lookupIds);
        }
      } else {
        rows = hookSessions.listWithCounts(undefined, lookupIds);
      }
      const asyncHarnesses = lookupIds
        .filter((id) => (deps.agentInstances?.liveBySession(id).length ?? 0) === 0)
        .map((id) => rows.find((r) => r.sessionId === id)?.harness)
        .filter((h): h is NonNullable<SessionRow['harness']> => !!h);
      const liveness =
        deps.ensureOpen && asyncHarnesses.length > 0
          ? await refreshCombinedLivenessFor(asyncHarnesses)
          : combinedLivenessOf();
      const isDead = (id: string): boolean => {
        const row = rows.find((r) => r.sessionId === id);
        return !!row && pidAliveOf(row, liveness) === false;
      };
      const dead: string[] = [];
      if (isDead(sessionId)) dead.push(sessionId);
      for (const id of refs) {
        if (!rows.some((r) => r.sessionId === id)) {
          sendJson(res, 404, { error: `Referenced session not found: ${id}` });
          return true;
        }
        if (isDead(id)) dead.push(id);
      }
      if (dead.length > 0) {
        if (!deps.ensureOpen) {
          sendJson(res, 503, { error: 'Terminal auto-open unavailable' });
          return true;
        }
        // 拉起最长 15s：先广播一帧，发送方的乐观行改显「拉起会话中」再等
        deps.hookBus?.emit({
          kind: 'message.opening',
          sessionId,
          targets: dead,
          at: new Date().toISOString(),
        });
        for (const id of dead) {
          const opened = await deps.ensureOpen(id);
          if (!opened.ok) {
            sendJson(res, 502, {
              error: id === sessionId
                ? `会话未运行，自动打开失败：${opened.error}`
                : `Failed to open referenced session ${id}: ${opened.error}`,
            });
            return true;
          }
          // 拉起成功那一拍把已积压的队列立即试递（不等 15s 兜底/下一条事件）
          deps.messageDeliverer.kickFlush(id);
        }
      }
      const result = await deps.messageDeliverer.send({
        toSessionId: sessionId,
        text: body.text,
        ...(attachments.length > 0 ? { attachments } : {}),
        ...(body.forceTerminal === true ? { forceTerminal: true } : {}),
        mode: 'prompt',
        fromKind: body.fromKind ?? 'dashboard',
        ...(body.origin ? { origin: body.origin } : {}),
        fromSessionId: body.fromSessionId ?? null,
        // 手动面 = 单向注入：没有接收方会话，中继载荷带「无需回复」注记
        // （编排域不置 = 双向对话保留）。
        oneWay: true,
        at: receivedAt,
      });
      if (result.ok) {
        sendJson(res, 201, {
          ok: true,
          messageId: result.messageId,
          status: result.status,
          message: result.message,
        });
      } else {
        sendJson(res, result.status, { error: result.error });
      }
      return true;
    }
  }

  return false;
}

export async function handleMessageOpsRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  deps: WeaveServerDeps,
  pathname: string,
): Promise<boolean> {
  // ---- 单条状态现查（「确认执行」缺口的消息面）：pending/delivering/delivered/
  //      acked/completed/failed 的投递管道全事实 + 时刻戳。pending 只活在队列文件里
  //      （内存从未持有），内存态行被 dismiss/TTL 清掉后即 404——历史在转录。----
  const statusMatch = pathname.match(/^\/sessions\/([^/]+)\/messages\/([^/]+)\/status$/);
  if (statusMatch && req.method === 'GET') {
    if (!deps.messageDeliverer) {
      sendJson(res, 503, { error: 'Messaging subsystem unavailable' });
      return true;
    }
    const message = deps.messageDeliverer.statusOf(
      decodeURIComponent(statusMatch[1]!),
      decodeURIComponent(statusMatch[2]!),
    );
    if (!message) {
      sendJson(res, 404, { error: 'Message not found' });
      return true;
    }
    sendJson(res, 200, { message: { ...message, executed: message.completedAt != null } });
    return true;
  }

  // ---- 手动重发（暂停闸解除动作）：prompt 通道 failed / delivered-未回执 才可重发 ----
  const resendMatch = pathname.match(/^\/sessions\/([^/]+)\/messages\/([^/]+)\/resend$/);
  if (resendMatch && req.method === 'POST') {
    if (!deps.messageDeliverer) {
      sendJson(res, 503, { error: 'Messaging subsystem unavailable' });
      return true;
    }
    const result = await deps.messageDeliverer.resend(decodeURIComponent(resendMatch[2]!));
    if (result.ok) {
      sendJson(res, 200, { ok: true, messageId: result.messageId, status: result.status, message: result.message });
    } else {
      sendJson(res, result.status, { error: result.error });
    }
    return true;
  }

  // ---- 删除在途视图里的消息行（暂停闸成因也能删：删即解闸并续排空；
  //      队列待递送行删 = 取消发送）----
  const dismissMatch = pathname.match(/^\/sessions\/([^/]+)\/messages\/([^/]+)\/dismiss$/);
  if (dismissMatch && req.method === 'POST') {
    if (!deps.messageDeliverer) {
      sendJson(res, 503, { error: 'Messaging subsystem unavailable' });
      return true;
    }
    const result = deps.messageDeliverer.dismiss(
      decodeURIComponent(dismissMatch[1]!),
      decodeURIComponent(dismissMatch[2]!),
    );
    if (result.ok) {
      sendJson(res, 200, { ok: true });
    } else {
      sendJson(res, result.status, { error: result.error });
    }
    return true;
  }

  return false;
}

export async function handleMessagingMetaRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  deps: WeaveServerDeps,
  pathname: string,
  url: URL,
): Promise<boolean> {
  // ---- 能力矩阵：纯派生自 MessagingSurface + 终端通道装配态（无第二事实源） ----
  if (pathname === '/messaging/capabilities' && req.method === 'GET') {
    // prompt 列 = 层① 原生中继 || 层② 终端 send-text 兜底（随 settings/机器变）。
    const terminalChannel = deps.messageDeliverer?.hasTerminalChannel() ?? false;
    sendJson(res, 200, {
      // prompt 长度策略（数值只在 core 一份，web 据此提前提示、不自带第二份）
      promptLimits: {
        maxChars: PROMPT_MAX_CHARS,
        pasteThreshold: PROMPT_PASTE_THRESHOLD_CHARS,
      },
      capabilities: messagingSurfaces().map(({ harness, surface }) => ({
        harness,
        discovery: surface.discovery,
        prompt: promptChannelOf(surface, terminalChannel),
        inject: surface.inject !== null,
        headless: surface.headless !== null,
        watch: surface.idleSignals.length > 0,
        /** 附件随 prompt 的对齐面收哪些类型（空 = 该 harness 不收附件，附件钮置灰）。 */
        attachKinds: surface.attach?.kinds ?? [],
        /** 项目内路径的引用文法（false = 该 harness 没有这种文法，文件钮置灰）。 */
        pathRefs: surface.pathRefs !== null,
        /** 该文法认不认行区间（false = 选择器只给整文件引用，不摆行号选择）。 */
        pathRefLines: surface.pathRefs?.lines === true,
        /** 该文法认不认绝对路径引用（false = 跨项目/绝对路径入口置灰）。 */
        pathRefAbsolute: surface.pathRefs?.absolute === true,
        /** 该文法能引用什么（`dir` 缺席 = 只给文件引用，目录行不摆「引用此文件夹」）。 */
        pathRefKinds: surface.pathRefs?.kinds ?? [],
        /** 旁路会话（侧问）通道；false = 该 harness 没有这种机制（入口不渲染）。 */
        sideQuestion: surface.sideQuestion !== null,
        unsupportedReasons: surface.unsupportedReasons ?? null,
      })),
    });
    return true;
  }

  // ---- 投递诊断：daemon + 项目采集脚本健康 + 会话通道矩阵（被动只读现算） ----
  // 判据集 = 各通道「何时不可用」的全部条件（见 MessageDeliverer.diagnose / CaptureSurface.
  // scriptHealth），不探端口、不起子进程、不落库、不回传凭据值。?session= / ?project= 收窄。
  if (pathname === '/messaging/diagnostics' && req.method === 'GET') {
    if (!deps.messageDeliverer || !deps.hookSessions) {
      sendJson(res, 503, { error: 'Message subsystem unavailable' });
      return true;
    }
    const sessionFilter = url.searchParams.get('session');
    const projectFilter = url.searchParams.get('project');
    const captures = captureSurfaces();
    const projects = deps.projects.list();

    const projectRows = await Promise.all(
      projects.map(async (p) => ({
        id: p.id,
        name: p.name,
        path: p.path,
        captures: await Promise.all(
          captures.map(async ({ harness, surface }) => ({
            harness,
            ...(await surface.scriptHealth({ projectPath: p.path })),
          })),
        ),
      })),
    );
    const captureOf = (projectId: number | null, harness: string | null) =>
      projectRows
        .find((p) => p.id === projectId)
        ?.captures.find((c) => c.harness === harness) ?? null;

    const liveness = combinedLivenessOf();
    const listProjectId = sessionFilter ? undefined : projectFilter ? Number(projectFilter) : undefined;
    const scopeProjects = scopedProjectIds();
    const idleRetentionMs = sessionIdleRetentionMs();
    let rows: SessionRow[];
    if (deps.dbReads) {
      try {
        rows = await deps.dbReads.listWithCounts(
          listProjectId,
          undefined,
          scopeProjects,
          idleRetentionMs,
        );
      } catch {
        rows = deps.hookSessions.listWithCounts(listProjectId);
      }
    } else {
      rows = deps.hookSessions.listWithCounts(listProjectId);
    }
    const sessions = rows
      .filter((s) => (sessionFilter ? s.sessionId === sessionFilter : pidAliveOf(s, liveness) !== false))
      .map((s) => {
        const diag = deps.messageDeliverer!.diagnose(s.sessionId);
        const capture = captureOf(s.projectId, s.harness ?? null);
        const channels = { inbox: diag.inbox, queue: diag.queue, relay: diag.relay, terminal: diag.terminal };
        return {
          sessionId: s.sessionId,
          projectId: s.projectId,
          harness: s.harness ?? null,
          title: s.title,
          lastSeenAt: s.lastSeenAt,
          eventCount: s.eventCount ?? 0,
          lastEventType: s.lastEventType ?? null,
          alive: diag.alive,
          paneEnvReported: diag.paneEnvReported,
          channels,
          queue: { pending: diag.pending, stalled: diag.stalled },
          reachable: Object.values(channels).some((c) => c.status === 'ready'),
          hints: deliveryHints({ diag, capture, eventCount: s.eventCount ?? 0 }),
        };
      });

    sendJson(res, 200, {
      daemon: {
        version: WEAVE_VERSION,
        platform: process.platform,
        dataDir: getDataDir(),
        uptimeMs: Math.round(process.uptime() * 1000),
        terminalPreset: readDaemonSettingsSync().terminal.preset,
        terminalTextChannel: deps.messageDeliverer.hasTerminalChannel(),
        hooksEnabled: readHooksEnabled(),
      },
      projects: projectRows,
      sessions,
    });
    return true;
  }

  return false;
}
