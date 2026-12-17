import type { DecisionKernel } from './decision-kernel.js';

/** upstream 的上限（对齐编排 CARRY_OUTPUT_MAX_CHARS——宿主整段总结不进模板）。 */
export const UPSTREAM_MAX_CHARS = 4_000;

/** `{summary}` / `{upstream}` 占位残留判据：渲染后仍在 = 没值可填（不投半截模板）。 */
export const UNRESOLVED_VAR = /\{(upstream|summary|session)\}/;

export function truncateUpstream(raw: string | null): string | null {
  return raw && raw.length > UPSTREAM_MAX_CHARS ? `${raw.slice(0, UPSTREAM_MAX_CHARS)}…` : raw;
}

/** when 预筛（廉：子串不命中即止，不花 token；复用编排 matchWhen 语义）。 */
export function whenMatches(when: string | null | undefined, upstream: string | null): boolean {
  if (!when?.trim()) return true;
  const keywords = when
    .split(/[,，\n;；]/)
    .map((k) => k.trim().toLowerCase())
    .filter((k) => k.length > 0);
  const hay = (upstream ?? '').toLowerCase();
  return keywords.some((k) => hay.includes(k));
}

export interface DecisionOutcome {
  ok: boolean;
  summary: string | null;
  source: string | null;
  detail: string | null;
  error?: string;
}

/**
 * 决策内核两档分流：summarize 在场 → evaluate（组合 fork，一次出判断与总结）；
 * 仅 condition → judge。两档都拦下即 ok=false 收尾。
 */
export async function decideWithKernel(
  kernel: Pick<DecisionKernel, 'judge' | 'evaluate'>,
  input: {
    sessionId: string;
    condition?: string | null;
    summarize?: string | null;
    upstream: string | null;
  },
): Promise<DecisionOutcome> {
  if (!input.condition?.trim() && !input.summarize?.trim()) {
    return { ok: true, summary: null, source: null, detail: null };
  }
  try {
    if (input.summarize?.trim()) {
      const result = await kernel.evaluate({
        sessionId: input.sessionId,
        condition: input.condition?.trim() || undefined,
        summarize: input.summarize.trim(),
        upstream: input.upstream,
      });
      return {
        ok: result.ok,
        summary: result.summary,
        source: result.source,
        detail: result.detail ?? null,
      };
    }
    const decision = await kernel.judge({
      sessionId: input.sessionId,
      condition: input.condition!.trim(),
      upstream: input.upstream,
    });
    return {
      ok: decision.ok,
      summary: null,
      source: decision.source ?? 'fork',
      detail: decision.detail ?? null,
      ...(decision.ok ? {} : { error: decision.reason ?? 'condition not satisfied — delivery blocked' }),
    };
  } catch (err) {
    return {
      ok: false,
      summary: null,
      source: null,
      detail: null,
      error: `condition judge failed — delivery blocked: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}
