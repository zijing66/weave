import { z } from 'zod';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { WeaveServerDeps } from '../../server.js';
import { readJson, sendJson } from '../../http.js';

// ---- 决策模型（条件边判断链）的观察与试判面：MCP `judge_condition` /
// `get_decision_model` 的转发目标。判断配置每次现读（settings + key 文件），
// 这里只消费注入的 ConditionJudge——不复制判断逻辑。----

const DecisionJudgeBody = z.object({
  condition: z.string().min(1).max(4_000),
  /** 上游这一轮最终输出（{upstream} 同源）；缺省 null（fork 链才吃会话上下文）。 */
  upstream: z.string().max(60_000).nullish(),
  sessionId: z.string().min(1).max(128).nullish(),
});

/** GET /decision/status — 判断链的可用性画像（配置读得到与否；不探网络）。 */
export function decisionStatusOf(deps: WeaveServerDeps): {
  available: boolean;
  reason: string | null;
} {
  if (!deps.conditionJudge) {
    return { available: false, reason: 'No condition judge wired (engine not started)' };
  }
  return { available: true, reason: null };
}

export function handleDecisionRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  deps: WeaveServerDeps,
  pathname: string,
): Promise<boolean> | boolean {
  if (pathname === '/decision/status' && req.method === 'GET') {
    sendJson(res, 200, decisionStatusOf(deps));
    return true;
  }
  if (pathname === '/decision/judge' && req.method === 'POST') {
    if (!deps.conditionJudge) {
      sendJson(res, 503, { error: 'Condition judge unavailable' });
      return true;
    }
    return (async () => {
      let body: z.infer<typeof DecisionJudgeBody>;
      try {
        body = DecisionJudgeBody.parse(await readJson(req));
      } catch (err) {
        sendJson(res, 400, { error: err instanceof Error ? err.message : 'Invalid body' });
        return true;
      }
      try {
        const decision = await deps.conditionJudge!.judge({
          sessionId: body.sessionId ?? '',
          condition: body.condition,
          upstream: body.upstream ?? null,
        });
        sendJson(res, 200, { decision });
      } catch (err) {
        sendJson(res, 502, {
          error: err instanceof Error ? err.message : 'Condition judge failed',
        });
      }
      return true;
    })();
  }
  return false;
}
