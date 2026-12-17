import {
  judgeByNoul,
  matchWhen,
  parseConditionAnswer,
  type DecisionModelTier,
} from './condition-judge.js';

/** 批量档的条目：条件（判断）与提炼指令，其一在场即参与。 */
export interface EvalBatchItem {
  key: string;
  condition?: string;
  summarize?: string;
}

/** 批量档的单条落点：判断与提炼同帧出（各自可缺席）。 */
export interface EvalBatchOutcome {
  ok: boolean;
  summary: string | null;
  source: 'decision-model' | 'fork' | 'text';
  reason?: string;
  detail?: string;
}

/** 档三组合 fork 的回答形状：一次无头回合同时出判断与总结（token ÷2）。 */
export interface CombinedAnswer {
  answer: boolean;
  summary: string | null;
}

/** 组合 fork 回答解析：首个 JSON 对象里取 answer（yes/no 词表或布尔）与 summary。 */
export function parseCombinedAnswer(text: string | null | undefined): CombinedAnswer | null {
  if (!text) return null;
  const json = text.match(/\{[\s\S]*\}/);
  if (!json) return null;
  try {
    const value = JSON.parse(json[0]) as { answer?: unknown; summary?: unknown };
    const answer: boolean | null =
      typeof value.answer === 'boolean' ? value.answer : parseConditionAnswer(String(value.answer ?? ''));
    if (answer === null) return null;
    return {
      answer,
      summary: typeof value.summary === 'string' && value.summary.trim() ? value.summary.trim() : null,
    };
  } catch {
    return null;
  }
}

/**
 * 组合 fork 的执行形状：判断键 + 提炼键各按需进 prompt，一次无头回合出
 * `{answers:{k:bool}, briefs:{k:string}}`（节空则整个省略）。bool 认布尔或
 * yes/no 首词；坏 JSON = null（调用方回落逐边）。
 */
async function runCombined(
  sessionId: string,
  judgments: { key: string; text: string }[],
  briefs: { key: string; text: string }[],
  fork: { extract(input: { sessionId: string; prompt: string }): Promise<string | null> },
): Promise<{ answers: Map<string, boolean>; briefs: Map<string, string> } | null> {
  const sections: string[] = [
    'Based on the conversation context above, complete the tasks below.',
  ];
  if (judgments.length > 0) {
    sections.push(
      `Judgments — decide yes/no for each key:\n${judgments
        .map((j) => `- ${j.key}: ${j.text}`)
        .join('\n')}`,
    );
  }
  if (briefs.length > 0) {
    sections.push(
      `Briefs — produce the requested output for each key:\n${briefs
        .map((b) => `- ${b.key}: ${b.text}`)
        .join('\n')}`,
    );
  }
  const shape = [
    judgments.length > 0
      ? `"answers":{${judgments.map((j) => `"${j.key}":true or false`).join(',')}}`
      : null,
    briefs.length > 0 ? `"briefs":{${briefs.map((b) => `"${b.key}":"..."`).join(',')}}` : null,
  ].filter(Boolean);
  sections.push(
    `Respond with ONLY a JSON object: {${shape.join(',')}}. Omit a section if there is nothing for it. No other text.`,
  );
  const answer = await fork.extract({ sessionId, prompt: sections.join('\n\n') });
  if (!answer) return null;
  const json = answer.match(/\{[\s\S]*\}/);
  if (!json) return null;
  try {
    const value = JSON.parse(json[0]) as {
      answers?: Record<string, unknown>;
      briefs?: Record<string, unknown>;
    };
    const answers = new Map<string, boolean>();
    for (const [key, raw] of Object.entries(value.answers ?? {})) {
      const verdict = typeof raw === 'boolean' ? raw : parseConditionAnswer(String(raw ?? ''));
      if (verdict !== null) answers.set(key, verdict);
    }
    const outs = new Map<string, string>();
    for (const [key, raw] of Object.entries(value.briefs ?? {})) {
      if (typeof raw === 'string' && raw.trim()) outs.set(key, raw.trim());
    }
    return { answers, briefs: outs };
  } catch {
    return null;
  }
}

export interface EvalBatchDeps {
  /** 批量档档一：决策模型裸通道（不回落、不烧 fork）。 */
  decisionModel?: DecisionModelTier;
  fork: {
    supports(sessionId: string): boolean;
    extract(input: { sessionId: string; prompt: string }): Promise<string | null>;
  };
}

/**
 * 档三批量：编排引擎的判提合一口——同节点一轮的全部边**一次**出齐判断与提炼。
 * 判断三级链：决策模型（配了裸通道且有证据；强 yes/no 直接出结论、中间带与
 * 失败降级）→ 组合 fork（判断 + 提炼一份 JSON 出，模型已放行的只挂提炼、
 * 模型缺席的判提合一）→ 文本匹配兜底（前三档都不出答案时 matchWhen 认
 * 条件关键词）。`forkGate` = 调用方的 token 预算闸（编排 = ORCH_MAX_FORKS）：
 * 拒绝 = 判断落「预算耗尽」拦下、提炼回落 null，**不走文本兜底**（预算闸是
 * 引擎的硬规则，不是判断不出）。
 */
export async function evaluateBatchDecision(
  deps: EvalBatchDeps,
  input: {
    sessionId: string;
    items: EvalBatchItem[];
    upstream: string | null;
    forkGate?: () => boolean;
  },
): Promise<Map<string, EvalBatchOutcome>> {
  const { sessionId, items, upstream, forkGate } = input;
  const out = new Map<string, EvalBatchOutcome>();
  const judged = new Map<string, string>();
  const briefs = new Map<string, string>();
  for (const item of items) {
    if (item.condition?.trim()) judged.set(item.key, item.condition.trim());
    if (item.summarize?.trim()) briefs.set(item.key, item.summarize.trim());
  }
  // 档一：决策模型快裁——强 yes/no 直接出结论（真拦截连 fork 都不烧），
  // 中间带 / 键缺答 / 通道失败留给组合 fork。模型已拦下的提炼不烧。
  if (upstream && deps.decisionModel && judged.size > 0) {
    const questions: Record<string, { type: 'noul'; instructions: string }> = {};
    for (const [key, cond] of judged) questions[key] = { type: 'noul', instructions: cond };
    let answers: Record<string, number> | null = null;
    try {
      answers = await deps.decisionModel.ask({ questions, upstream });
    } catch {
      answers = null;
    }
    if (answers) {
      for (const [key] of [...judged]) {
        const noul = answers[key];
        if (typeof noul !== 'number' || !Number.isFinite(noul)) continue;
        const verdict = judgeByNoul(noul);
        if (verdict === 'uncertain') continue;
        judged.delete(key);
        if (verdict === 'yes') {
          out.set(key, {
            ok: true,
            summary: null,
            source: 'decision-model',
            detail: `P(yes)=${noul}`,
          });
        } else {
          out.set(key, {
            ok: false,
            summary: null,
            source: 'decision-model',
            reason: 'condition answered no — delivery skipped',
            detail: `P(yes)=${noul}`,
          });
          briefs.delete(key);
        }
      }
    }
  }
  // 档二：组合 fork（双形——判断与提炼各按需进 prompt，一次回合出齐）。
  const settleGated = (): void => {
    for (const key of [...judged.keys()]) {
      out.set(key, {
        ok: false,
        summary: null,
        source: 'fork',
        reason: 'fork budget exhausted — condition not evaluated',
      });
    }
    // 提炼回落 null（outcome 缺席即 null），不走文本兜底——预算闸是引擎硬规则。
    judged.clear();
    briefs.clear();
  };
  const gateTake = (): boolean => !forkGate || forkGate();
  const applyParsed = (
    parsed: { answers: Map<string, boolean>; briefs: Map<string, string> },
  ): void => {
    for (const [key] of [...judged]) {
      const answer = parsed.answers.get(key);
      if (answer === undefined) continue;
      judged.delete(key);
      out.set(key, {
        ok: answer,
        summary: null,
        source: 'fork',
        ...(answer ? {} : { reason: 'condition answered no — delivery skipped' }),
      });
    }
    for (const [key] of [...briefs]) {
      if (out.get(key)?.ok === false) {
        briefs.delete(key);
        continue;
      }
      const text = parsed.briefs.get(key);
      if (text === undefined) continue;
      briefs.delete(key);
      const prev = out.get(key);
      out.set(key, {
        ok: prev?.ok ?? true,
        summary: text,
        source: 'fork',
        ...(prev?.reason ? { reason: prev.reason } : {}),
        ...(prev?.detail ? { detail: prev.detail } : {}),
      });
    }
  };
  if ((judged.size > 0 || briefs.size > 0) && deps.fork.supports(sessionId)) {
    if (!gateTake()) {
      settleGated();
      return out;
    }
    const batchParsed = await runCombined(
      sessionId,
      [...judged].map(([key, cond]) => ({ key, text: cond })),
      [...briefs].map(([key, summ]) => ({ key, text: summ })),
      deps.fork,
    );
    if (batchParsed) {
      applyParsed(batchParsed);
    } else {
      // JSON 坏 → 回落逐边：每边一份单键组合 prompt（各自过预算闸）。条件与
      // 提炼同边的合并成一次单边组合（判提合一不在逐边回落下退化为两 fork）。
      for (const key of new Set([...judged.keys(), ...briefs.keys()])) {
        if (!gateTake()) {
          settleGated();
          return out;
        }
        const singleParsed = await runCombined(
          sessionId,
          judged.has(key) ? [{ key, text: judged.get(key)! }] : [],
          briefs.has(key) ? [{ key, text: briefs.get(key)! }] : [],
          deps.fork,
        );
        if (singleParsed) applyParsed(singleParsed);
      }
    }
  }
  // 档三：文本匹配兜底——前三档都不出答案的条件，关键词命中证据 = 放行。
  if (upstream && judged.size > 0) {
    for (const [key, cond] of judged) {
      const hit = matchWhen(cond, upstream);
      out.set(key, {
        ok: hit,
        summary: null,
        source: 'text',
        ...(hit
          ? { detail: 'text fallback: condition keyword matched upstream' }
          : { reason: 'condition inconclusive (model/fork unavailable or unclear) and no keyword match — delivery blocked' }),
      });
    }
  } else {
    // 无证据可匹配（上游无文本）：判不出的维持「宁可不发错包」。
    for (const [key] of judged) {
      out.set(key, {
        ok: false,
        summary: null,
        source: 'text',
        reason: 'condition inconclusive and no upstream evidence — delivery blocked',
      });
    }
  }
  return out;
}
