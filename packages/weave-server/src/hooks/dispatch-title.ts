import { TITLE_EFFECTIVE_EVENTS, type Harness } from '@weavecode/core';
import type { NormalizedHookPayload } from './types.js';
import type { SessionRepository } from '../repositories/sessions.js';
import type { HookEventBus } from './bus.js';

export interface TitleSyncDeps {
  /** 会话标题双向 rename（session_title diff + pending 下发）。 */
  sessions: Pick<SessionRepository, 'getBySessionId' | 'applyReportedTitle' | 'confirmPendingTitle'>;
  bus: Pick<HookEventBus, 'emit'>;
  /**
   * 宿主侧用户自定义名（titles 面；装配侧按会话 harness 分派，claude 无此
   * 通道恒 null）。读方向 diff 采纳：TUI 改名后下一次 hook 事件反显前端。
   */
  sessionTitleOf?: (sessionId: string) => Promise<string | null>;
  /** 当前名的记账来源（titles 面 `titleSourceOf`）：`user`/`hook` = 用户意志
   *  已落盘——hook 上报的滞后内存名不再回写（否则与已生效的改名拉锯跳变）。 */
  titleSourceOf?: (sessionId: string) => Promise<string | null>;
}

export interface TitleSyncContext {
  sessionId: string | null;
  payload: NormalizedHookPayload;
  source: Harness;
  /** hook-handler 的改名交付回执：随响应实际下发的 sessionTitle（未下发 = null）。 */
  deliveredTitle?: string | null;
}

/**
 * 会话 rename 双向（独立于规则匹配）：
 * 读——payload 的 session_title（/rename 或 --name 后下一次上报）做 diff 采纳；
 * 写——dashboard 挂的 pending_title 经 mirror 随 hook 响应下发（hook-handler
 * 本地渲染，sessionTitle 与 /rename 同效）。落定闸门 = 交付回执：回执值与
 * pending 同值、且事件在标题生效表内（TITLE_EFFECTIVE_EVENTS——Claude Code
 * 只在 SessionStart/UserPromptSubmit 应用 sessionTitle，工具事件下发即弃；
 * 旧 handler 在工具事件也带回执，照单落定会把 pending 误清、改名永不再投递）。
 * 旧 handler 无回执时维持「携带 session_title 上报」启发式（同为两事件）。
 * 回执与 pending 不同值（hook 之后用户又改过名）→ 旧回执作废不落定。
 * 会话未真正应用时，下一次上报的旧标题经 diff 通道把 title 改回（自纠）。
 */
export async function syncSessionTitles(
  deps: TitleSyncDeps,
  ctx: TitleSyncContext,
): Promise<{ sessionTitle?: string }> {
  if (!ctx.sessionId) return {};
  // 会话行由 server 路由 ingest 前 touch（单一 owner），此处只读。
  // codex 无 hook session_title 通道：宿主侧名字经 titles 面查（session_index
  // 快照 diff 采纳）；读失败静默不拦 ingest。快照只走 applyReportedTitle
  // 的 diff 臂——不进下方 pending 的 confirm 条件（「reported 非 null = 宿主
  // 上报过标题」是 hook 上报语义，宿主侧名字快照没有这层含义）。
  const reported = extractReportedTitle(ctx.payload);
  let hostTitle: string | null = null;
  if (reported === null && deps.sessionTitleOf) {
    try {
      hostTitle = await deps.sessionTitleOf(ctx.sessionId);
      // 派生名（derived = 宿主按「目录-后缀」现编的默认名，每次 resume 换一份）
      // 没有用户意志：只给还没名字的会话填空，绝不覆盖已有标题——否则改名在
      // 确认后的下一个工具事件（无 session_title 上报）就被打回派生名
      // （2026-11-30 实测：改完秒变 weave-60，续 resume 的会话全中）。
      if (hostTitle !== null && deps.titleSourceOf) {
        const src = await deps.titleSourceOf(ctx.sessionId);
        if (src === 'derived' && deps.sessions.getBySessionId(ctx.sessionId)?.title) {
          hostTitle = null;
        }
      }
    } catch {
      // 宿主侧读失败不拦 ingest
    }
  }
  // diff 仲裁：宿主注册表已记账 `user`/`hook`（用户意志落盘）时，hook 上报的
  // 旧内存名不作数，改采注册表名——宿主消费到下发值前每条 UPS 都带旧名，
  // 照单采纳会与已生效的改名来回拉锯（列表名反复跳变，2026-11-24 实测）。
  // derived/无记账（titleSourceOf 缺位或 null）不仲裁，上报名照常采纳。
  let overrideTitle: string | null = null;
  if (reported !== null && deps.titleSourceOf) {
    try {
      const src = await deps.titleSourceOf(ctx.sessionId);
      if ((src === 'user' || src === 'hook') && deps.sessionTitleOf) {
        overrideTitle = await deps.sessionTitleOf(ctx.sessionId);
      }
    } catch {
      // 读失败不拦 ingest
    }
  }
  const effectiveTitle = overrideTitle ?? reported ?? hostTitle;
  if (
    effectiveTitle !== null &&
    deps.sessions.applyReportedTitle(ctx.sessionId, effectiveTitle)
  ) {
    // 更名生效确认：pending 落地/外部改名被采纳 → 广播，dashboard 校验
    // 「实际是否更名」并把待生效徽标切换为新名字。
    deps.bus.emit({
      kind: 'session.renamed',
      sessionId: ctx.sessionId,
      title: effectiveTitle,
      at: new Date().toISOString(),
    });
  }
  const pending = deps.sessions.getBySessionId(ctx.sessionId)?.pendingTitle;
  if (pending) {
    const titleEffective = (TITLE_EFFECTIVE_EVENTS[ctx.source] as readonly string[]).includes(
      ctx.payload.eventType,
    );
    if (
      ((ctx.deliveredTitle === pending && titleEffective) || reported !== null) &&
      deps.sessions.confirmPendingTitle(ctx.sessionId, pending)
    ) {
      deps.bus.emit({
        kind: 'session.renamed',
        sessionId: ctx.sessionId,
        title: pending,
        at: new Date().toISOString(),
      });
    }
    return { sessionTitle: pending };
  }
  return {};
}

/** payload.raw 中的自定义会话标题（SessionStart / UserPromptSubmit 携带）。 */
function extractReportedTitle(payload: NormalizedHookPayload): string | null {
  const raw = payload.raw;
  if (typeof raw !== 'object' || raw === null) return null;
  const title = (raw as Record<string, unknown>)['session_title'];
  return typeof title === 'string' && title.length > 0 ? title : null;
}
