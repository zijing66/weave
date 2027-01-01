import type { HookDispatchRepository } from '../repositories/hook-dispatches.js';
import type { HookEventRepository } from '../repositories/hook-events.js';
import type { OrchestrationRepository } from '../repositories/orchestrations.js';
import type { SessionWatchRepository } from '../repositories/session-watches.js';
import type { SideQuestionRepository } from '../repositories/side-questions.js';
import type { SessionRepository } from '../repositories/sessions.js';
import type { MessageDeliverer } from './message-deliverer.js';
import type { QuestionTracker } from './question-tracker.js';
import type { ActivityTracker } from './activity-tracker.js';

export interface SessionPurgeDeps {
  sessions: SessionRepository;
  events: HookEventRepository;
  dispatches?: Pick<HookDispatchRepository, 'deleteBySession'>;
  /** 消息域（消息域重塑）：内存态 + promptbox 队列行级联清（计数口径同旧 DB）。 */
  deliverer?: Pick<MessageDeliverer, 'forgetSession'>;
  /** 空闲订阅（批 2）：目标或订阅方任一指向该会话的行一并清（不计数）。 */
  watches?: Pick<SessionWatchRepository, 'deleteBySession'>;
  /** 跨会话编排：起始会话或任一节点指向该会话的定义一并清（不计数；运行日志仍留）。 */
  orchestrations?: Pick<OrchestrationRepository, 'deleteMentioningSession'>;
  /** 阻塞问答：待答内存态一并清（不计数）。 */
  questions?: Pick<QuestionTracker, 'forgetSession'>;
  /** 会话活动：子 agent/shell/任务事件账一并清（不计数）。 */
  activity?: Pick<ActivityTracker, 'forgetSession'>;
  /** 转录探测：内存里的 transcriptPath 一并清（不计数）。 */
  probe?: { forget(sessionId: string): void };
  /** 旁路会话历史：该会话的侧问行一并清（不计数；这是会话的附属品）。 */
  sideQuestions?: Pick<SideQuestionRepository, 'deleteBySession'>;
  /** 会话扩展点：该会话的会话级绑定 + 执行行一并清（不计数；项目级绑定不动）。 */
  extensionBindings?: Pick<import('../repositories/extension-bindings.js').ExtensionBindingRepository, 'deleteSessionScoped'>;
  extensionExecutions?: Pick<import('../repositories/extension-bindings.js').ExtensionExecutionRepository, 'deleteBySession'>;
  /** 决策分级路由（G6）：该会话的裁决行一并清（保留期 = 会话生命周期；无会话
   *  语境的行——如用户当场批的晋升——不受此闸，随项目级联走）。 */
  routingDecisions?: Pick<import('../rpg/routing.js').RpgRoutingDecisionRepository, 'deleteBySession'>;
  /** 上传件（不计数）：事件清完顺带回收再没有人引用的图（文件 + 行）。 */
  uploads?: { pruneUnreferenced(): number };
  /** 转录派生事实库：删会话时一并清掉该 scope（可重建缓存，不计数）。 */
  transcriptStore?: { deleteScope(sessionId: string): void };
  /** 会话输出产物索引（可重建缓存，不计数）。 */
  artifacts?: { deleteBySession(sessionId: string): void; pruneExpired?(): number };
  /** 每会话跨项目元信息：清物化档并落 tombstone/state；sweep 由 sweeper 定时重试。 */
  sessionContexts?: {
    deleteSessionContext(sessionId: string): { ok: boolean; pending?: boolean; error?: string };
    sweep?(now?: number): number;
  };
}

/**
 * 删会话的数据清理：会话行 + 该会话的采集事件 + 指令池派发 + 消息管道在途一并清。
 * 手动删除（`DELETE /sessions/:id`）与空会话自动清理走同一条路径——两处清理口径不分家。
 */
export function purgeSession(
  deps: SessionPurgeDeps,
  sessionId: string,
): { events: number; dispatches: number; messages: number; sessionContextPending?: boolean } {
  const contextResult = deps.sessionContexts?.deleteSessionContext(sessionId);
  const events = deps.events.deleteBySession(sessionId);
  // 事件清完（event_images 随 hook_events 级联删）再回收，否则指针还在、图一条都删不掉
  deps.uploads?.pruneUnreferenced();
  const dispatches = deps.dispatches?.deleteBySession(sessionId) ?? 0;
  const messages = deps.deliverer?.forgetSession(sessionId) ?? 0;
  deps.watches?.deleteBySession(sessionId);
  deps.orchestrations?.deleteMentioningSession(sessionId);
  deps.questions?.forgetSession(sessionId);
  deps.activity?.forgetSession(sessionId);
  deps.sideQuestions?.deleteBySession(sessionId);
  deps.extensionExecutions?.deleteBySession(sessionId);
  deps.extensionBindings?.deleteSessionScoped(sessionId);
  deps.routingDecisions?.deleteBySession(sessionId);
  deps.probe?.forget(sessionId);
  deps.transcriptStore?.deleteScope(sessionId);
  deps.artifacts?.deleteBySession(sessionId);
  deps.sessions.remove(sessionId);
  return {
    events,
    dispatches,
    messages,
    ...(contextResult?.pending ? { sessionContextPending: true } : {}),
  };
}
