/** 条件边的判断结果：ok = 放行投递；拦下时 reason 记进 RunEvent。source/detail 落日志（谁判的、依据）。 */
export interface ConditionDecision {
  ok: boolean;
  reason?: string;
  /** 谁做的判断：决策模型（Jev）/ fork 子 Agent。缺省 = 未知（旧引擎/测试）。 */
  source?: 'decision-model' | 'fork';
  /** 判断依据（如 `P(yes)=0.85`）；放行与拦下都带，日志可见。 */
  detail?: string;
}

/**
 * 条件边判断引擎：输入上游会话与放行条件，答放行还是拦下。内核只认这个
 * 接口、不关心判断怎么做出来——缺省 = fork 子 Agent（createForkConditionJudge），
 * 装配侧注入决策模型链即整体替换。
 */
export interface ConditionJudge {
  judge(input: {
    sessionId: string;
    condition: string;
    /** 上游这一轮最终输出（`{upstream}` 同源）；无会话上下文的判断方案用它。 */
    upstream: string | null;
  }): Promise<ConditionDecision>;
  /**
   * 批量判定（可选实现）：同一节点同一轮的多条条件边一次判定——fork 型引擎
   * 用它把 N 次 fork 合成 1 次（token 成本 ÷N）。缺省回落逐条 judge；返回
   * 数组与输入同序。抛错 = 整批按逐条回落。
   */
  judgeBatch?(input: {
    sessionId: string;
    /** 每条的判定键（引擎用它对回答案），condition 原文随行。 */
    items: { key: string; condition: string }[];
    upstream: string | null;
  }): Promise<ConditionDecision[]>;
}

/** 条件边回答的认法：子 Agent 回答的首个词（中英都认），其余一律判不出。 */
const CONDITION_YES = new Set(['yes', 'y', 'true', '是', '对的', '对', '需要', '发']);
const CONDITION_NO = new Set(['no', 'n', 'false', '否', '不对', '不需要', '不发']);

export function parseConditionAnswer(answer: string | null | undefined): boolean | null {
  const first = (answer ?? '').trim().toLowerCase().split(/\s+/)[0] ?? '';
  const word = first.replace(/[.。!！?？]/g, '');
  if (CONDITION_YES.has(word)) return true;
  if (CONDITION_NO.has(word)) return false;
  return null;
}

/**
 * 决策模型的 noul 阈值（判断三级链第一档，从 decision-judge 收敛到内核：
 * 两处共用同一组数，改阈值只动这里）。≥YES 认 yes（放行）、≤NO 认 no（真拦截
 * 省 fork）、中间带 = 判不准 → 降级下一档。
 */
export const DECISION_YES_THRESHOLD = 0.7;
export const DECISION_NO_THRESHOLD = 0.3;

export function judgeByNoul(noul: number): 'yes' | 'no' | 'uncertain' {
  if (noul >= DECISION_YES_THRESHOLD) return 'yes';
  if (noul <= DECISION_NO_THRESHOLD) return 'no';
  return 'uncertain';
}

/** when 预筛 / 判断三级链末档的文本匹配：关键词（逗号/换行/分号分隔）任一为文本子串即命中（不区分大小写）。 */
export function matchWhen(when: string, text: string | null): boolean {
  const hay = (text ?? '').toLowerCase();
  return when
    .split(/[,，\n;；]/)
    .map((k) => k.trim().toLowerCase())
    .filter((k) => k.length > 0)
    .some((k) => hay.includes(k));
}

/**
 * 决策模型的**裸通道**（判断三级链第一档）：只问 P(yes)，未配置 / 网络 / 超时 /
 * 坏响应一律 null（不回落、不烧 fork）——回不回落、回落到哪是内核的裁决，
 * 通道只负责把数取回来。与 decision-judge 的 ConditionJudge 包装链（自带回落）
 * 分开：包装链服务单问语义（MCP / RPG 选角），内核批判提合一走这档。
 */
export interface DecisionModelTier {
  ask(input: {
    /** 问题键 → instructions（放行条件的表述）。 */
    questions: Record<string, { type: 'noul'; instructions: string }>;
    /** 判断证据（与边正文同账 32k 的那份）。 */
    upstream: string;
  }): Promise<Record<string, number> | null>;
}

/** 缺省判断引擎：对上游会话 fork 一次上下文子 Agent，只认 yes/no 回答。 */
export function createForkConditionJudge(deps: {
  supports(sessionId: string): boolean;
  extract(input: { sessionId: string; prompt: string }): Promise<string | null>;
}): ConditionJudge {
  const single = (verdict: boolean | null): ConditionDecision =>
    verdict === null
      ? {
          ok: false,
          source: 'fork',
          reason: 'condition could not be evaluated (no clear yes/no answer) — delivery blocked',
        }
      : verdict
        ? { ok: true, source: 'fork' }
        : { ok: false, source: 'fork', reason: 'condition answered no — delivery skipped' };
  return {
    async judge({ sessionId, condition }) {
      if (!deps.supports(sessionId)) {
        return {
          ok: false,
          source: 'fork',
          reason: 'condition not evaluable — harness has no context sub-agent face',
        };
      }
      const answer = await deps.extract({
        sessionId,
        prompt: `${condition}\n\nBased on the conversation context above, answer with exactly one word: yes or no.`,
      });
      return single(parseConditionAnswer(answer));
    },
    // 批量：一次 fork 问全部（JSON 逐键答 yes/no）——N 条条件边的 token 成本 ÷N。
    // fork 自带会话上下文，upstream 只是兜底信号，这里不单独拼进 prompt。
    async judgeBatch({ sessionId, items }) {
      if (!deps.supports(sessionId)) {
        return items.map(() => ({
          ok: false,
          source: 'fork' as const,
          reason: 'condition not evaluable — harness has no context sub-agent face',
        }));
      }
      const lines = items
        .map((item, i) => `${i + 1}. key=${item.key}: ${item.condition}`)
        .join('\n');
      const answer = await deps.extract({
        sessionId,
        prompt: `For EACH item below, decide yes/no based on the conversation context.\n${lines}\n\nRespond with ONLY a JSON object mapping each key to true or false, e.g. {"k1":true,"k2":false}. No other text.`,
      });
      const parsed = parseBatchAnswer(answer, items.map((i) => i.key));
      if (!parsed) return items.map(() => single(null));
      return items.map((item) => {
        const verdict = parsed.get(item.key);
        if (verdict === undefined) return single(null);
        return single(verdict);
      });
    },
  };
}

/** 批量回答解析：首个 JSON 对象里逐键取布尔；缺键/解析失败 = null（整批判不出）。 */
function parseBatchAnswer(
  answer: string | null | undefined,
  keys: readonly string[],
): Map<string, boolean> | null {
  if (!answer) return null;
  const json = answer.match(/\{[\s\S]*\}/);
  if (!json) return null;
  try {
    const value = JSON.parse(json[0]) as Record<string, unknown>;
    const out = new Map<string, boolean>();
    for (const key of keys) {
      const v = value[key];
      if (typeof v !== 'boolean') return null;
      out.set(key, v);
    }
    return out;
  } catch {
    return null;
  }
}
