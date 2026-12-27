import type { IncomingMessage, ServerResponse } from 'node:http';
import type { WeaveServerDeps } from '../../server.js';
import { sendJson } from '../../http.js';
import { blockingPromptFor } from '../../../surfaces.js';
import { latestHarnessOf, projectOfSession } from './context.js';
import { collectAnswerEchoes } from './conversation-sources.js';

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
    const src = await latestHarnessOf(deps, sessionId);
    const out = (await collectAnswerEchoes(deps, sessionId, src)).map(({ at, question, answer }) => ({
      at,
      question,
      answer,
    }));
    sendJson(res, 200, { answers: out });
    return true;
  }

  return false;
}
