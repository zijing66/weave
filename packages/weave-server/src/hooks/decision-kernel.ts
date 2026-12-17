import {
  createForkConditionJudge,
  type ConditionDecision,
  type ConditionJudge,
  type DecisionModelTier,
} from './condition-judge.js';
import {
  evaluateBatchDecision,
  parseCombinedAnswer,
  type EvalBatchItem,
  type EvalBatchOutcome,
} from './decision-batch.js';

export * from './condition-judge.js';
export * from './decision-batch.js';

/**
 * 决策内核（编排 L2 与扩展点 L1 共同消费的统一入口）：判断 / 提炼 / 决策并总结
 * 三档。内核是组装者，不复制任何一份实现——判断链（决策模型 + fork 回落）与
 * fork 提炼（EdgeExtract）都由装配侧注入；fork 并发与预算闸不在这里（编排的
 * ORCH_MAX_FORKS 留在引擎域，扩展域用独立 fork 池）。
 */

/**
 * 决策内核三档：档一 judge/judgeBatch（既有 ConditionJudge 语义）、档二 extract
 * （既有 EdgeExtract 语义）、档三 evaluate（决策并总结，一次组合 fork）。
 * evaluate 目前暂无生产调用方（编排档一/档二语义不变；扩展点绑定的
 * 「决策并总结」在批 2b 落引擎时才消费此档）。
 */
export interface DecisionKernel {
  /** 档一：纯判断。 */
  judge(input: { sessionId: string; condition: string; upstream: string | null }): Promise<ConditionDecision>;
  /** 档一批量（既有 judgeBatch 语义：同节点多条一次判定，token ÷N）。 */
  judgeBatch?(input: {
    sessionId: string;
    items: { key: string; condition: string }[];
    upstream: string | null;
  }): Promise<ConditionDecision[]>;
  /** 档二：纯提炼（单 fork 无头回合出文本；不支持/失败 = null）。 */
  extract(input: { sessionId: string; prompt: string }): Promise<string | null>;
  /** 档三：决策并总结（单边组合 fork）。 */
  evaluate(input: {
    sessionId: string;
    condition?: string;
    summarize?: string;
    upstream: string | null;
  }): Promise<{
    ok: boolean; // 放行与否（无 condition 恒 true）
    summary: string | null; // summarize 的产出（无/失败 = null）
    source: 'decision-model' | 'fork';
    detail?: string; // 谁判的、依据（落执行日志）
  }>;
  /**
   * 档三批量：编排引擎的判提合一口——同节点一轮的全部边**一次**出齐判断与提炼。
   * 判断三级链：决策模型（配了裸通道且有证据；强 yes/no 直接出结论、中间带与
   * 失败降级）→ 组合 fork（判断 + 提炼一份 JSON 出，模型已放行的只挂提炼、
   * 模型缺席的判提合一）→ 文本匹配兜底（前三档都不出答案时 matchWhen 认
   * 条件关键词）。`forkGate` = 调用方的 token 预算闸（编排 = ORCH_MAX_FORKS）：
   * 拒绝 = 判断落「预算耗尽」拦下、提炼回落 null，**不走文本兜底**（预算闸是
   * 引擎的硬规则，不是判断不出）。
   */
  evaluateBatch(input: {
    sessionId: string;
    items: EvalBatchItem[];
    upstream: string | null;
    forkGate?: () => boolean;
  }): Promise<Map<string, EvalBatchOutcome>>;
}

/**
 * 内核组装（纯函数，无类）：判断档缺省 = fork 子 Agent；fork 面（supports +
 * extract）由装配侧注入（server = EdgeExtract 实例），档三也只烧这个面。
 * 批量档（evaluateBatch）的档一走裸决策模型（decisionModel），不走自带回落的
 * 判断链——降级裁决收归内核。
 */
export function createDecisionKernel(deps: {
  /** 档一判断链（装配侧 = 决策模型优先 + fork 回落）；缺省 = fork 判断。 */
  conditionJudge?: ConditionJudge;
  /** 批量档档一：决策模型裸通道（不回落、不烧 fork）。 */
  decisionModel?: DecisionModelTier;
  /** fork 面：supports=false（无 extractArgs，codex）= 档二/档三回落 null/拦下。 */
  fork: {
    supports(sessionId: string): boolean;
    extract(input: { sessionId: string; prompt: string }): Promise<string | null>;
  };
}): DecisionKernel {
  const forkJudge = createForkConditionJudge(deps.fork);
  const judge = deps.conditionJudge ?? forkJudge;
  // 组合 fork 的提示词：判断与提炼一趟完成；回答收敛成 JSON 逐字段取。
  const combinedPrompt = (condition: string, summarize: string): string =>
    `${condition}\n\n${summarize}\n\nBased on the conversation context above, first decide yes/no on the question, then produce the summary as instructed.\n\nRespond with ONLY a JSON object: {"answer":"yes" or "no","summary":"..."}. No other text.`;
  return {
    judge: (input) => judge.judge(input),
    ...(judge.judgeBatch ? { judgeBatch: judge.judgeBatch.bind(judge) } : {}),
    extract: (input) => deps.fork.extract(input),
    async evaluate({ sessionId, condition, summarize, upstream }) {
      const cond = condition?.trim() || null;
      const summ = summarize?.trim() || null;
      if (cond && summ) {
        // 组合 fork：一次无头回合出 {answer, summary}（token ÷2）；解析失败回落
        // 「先 judge 后 extract」两段式，只多花这一次。
        if (deps.fork.supports(sessionId)) {
          const raw = await deps.fork.extract({
            sessionId,
            prompt: combinedPrompt(cond, summ),
          });
          const parsed = parseCombinedAnswer(raw);
          if (parsed) {
            return {
              ok: parsed.answer,
              summary: parsed.summary,
              source: 'fork',
              detail: parsed.answer ? 'combined fork: yes' : 'combined fork: no — delivery skipped',
            };
          }
        }
        const decision = await forkJudge.judge({ sessionId, condition: cond, upstream });
        if (!decision.ok) {
          return {
            ok: false,
            summary: null,
            source: 'fork',
            ...(decision.reason ? { detail: decision.reason } : {}),
          };
        }
        const summary = await deps.fork.extract({ sessionId, prompt: summ });
        return { ok: true, summary, source: 'fork' };
      }
      if (summ) {
        // 仅 summarize：单 fork 只出 summary，ok 恒 true；fork 面不可用 = null。
        const summary = deps.fork.supports(sessionId)
          ? await deps.fork.extract({ sessionId, prompt: summ })
          : null;
        return { ok: true, summary, source: 'fork' };
      }
      if (cond) {
        // 仅 condition：fork 判断（决策模型优先分支缓做——编排档一语义不变）。
        const decision = await forkJudge.judge({ sessionId, condition: cond, upstream });
        return {
          ok: decision.ok,
          summary: null,
          source: 'fork',
          ...(decision.reason ? { detail: decision.reason } : {}),
          ...(decision.detail ? { detail: decision.detail } : {}),
        };
      }
      return { ok: true, summary: null, source: 'fork' };
    },
    evaluateBatch: (input) =>
      evaluateBatchDecision({ decisionModel: deps.decisionModel, fork: deps.fork }, input),
  };
}
