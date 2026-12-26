import type { IncomingMessage, ServerResponse } from 'node:http';
import type { WeaveServerDeps } from '../../server.js';
import { sendJson } from '../../http.js';
import { blockingPromptFor } from '../../../surfaces.js';
import { latestHarnessOf, projectOfSession } from './context.js';

/** 作答回显扫描窗口（最近事件条数）：问答是低频事件，覆盖最近几轮足够；全史
 *  翻旧账不值得（payload 解析成本随行数线性涨，与计划扫描同一条教训）。 */
const ANSWER_SCAN_WINDOW = 2_000;

/**
 * 阻塞提问域路由：提问前说明、作答回显。返回 true = 本路由认领。
 */
export async function handleSessionBlockingRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  deps: WeaveServerDeps,
  pathname: string,
): Promise<boolean> {
  // ---- 提问前说明：阻塞提问（AskUserQuestion/计划确认）前模型写下的那段话 ----
  // 阻塞提问不发 Stop ⇒ hook 事件里没有它，转录是唯一来源（提取归 harness 面）。
  const preQMatch = pathname.match(/^\/sessions\/([^/]+)\/pre-question$/);
  if (preQMatch && req.method === 'GET') {
    const sessionId = decodeURIComponent(preQMatch[1]!);
    if (!projectOfSession(res, deps, sessionId)) return true;
    const src = await latestHarnessOf(deps, sessionId);
    const spec = src ? blockingPromptFor(src) : null;
    const pre = await spec?.preQuestion?.(deps.sessionProbe?.transcriptPathOf(sessionId) ?? null);
    sendJson(res, 200, { preQuestion: pre ?? null });
    return true;
  }

  // ---- 作答回显：阻塞问答的落定笔里解析出的用户作答（hook 域没有 UPS，这段
  //  只在 PostToolUse 的 toolResponse 里——不解析对话面板就少一块）----
  const answersMatch = pathname.match(/^\/sessions\/([^/]+)\/answers$/);
  if (answersMatch && req.method === 'GET') {
    const sessionId = decodeURIComponent(answersMatch[1]!);
    if (!projectOfSession(res, deps, sessionId)) return true;
    const out: Array<{ at: string; question: string; answer: string }> = [];
    const src = await latestHarnessOf(deps, sessionId);
    const spec = src ? blockingPromptFor(src) : null;
    if (spec?.parseAnswers && (deps.dbReads || deps.hookEvents)) {
      const rows = deps.dbReads
        ? await deps.dbReads.listByTools(sessionId, spec.blockingTools, null, ANSWER_SCAN_WINDOW)
        : deps.hookEvents!.listByTools(sessionId, spec.blockingTools, null, ANSWER_SCAN_WINDOW);
      for (const row of rows.reverse()) {
        let parsed0: { eventType?: unknown; toolName?: unknown; toolResponse?: unknown };
        try {
          parsed0 = JSON.parse(row.payload) as typeof parsed0;
        } catch {
          continue;
        }
        const payload = parsed0;
        const toolName = payload.toolName;
        if (
          payload.eventType !== 'PostToolUse' ||
          typeof toolName !== 'string' ||
          !spec.blockingTools.includes(toolName)
        ) {
          continue;
        }
        const parsed = spec.parseAnswers(toolName, payload.toolResponse ?? null);
        if (!parsed) continue;
        for (const a of parsed) out.push({ at: row.createdAt, ...a });
      }
    }
    sendJson(res, 200, { answers: out });
    return true;
  }

  return false;
}
