import {
  effortLevelOf,
  frameFacts,
  permissionModeOf,
  sessionHandoffOf,
  startedModelOf,
  switchedModelOf,
  type PaneEnvSource,
} from '@weavecode/harness';
import { HARNESS_LIFECYCLE, INJECTABLE_EVENTS, RUNTIME_INSTANCE_ENV, isHarness, type Harness } from '@weavecode/core';
import type { ProjectRepository } from '../repositories/projects.js';
import type { HookEventBus } from './bus.js';
import type { HookDispatcher } from './dispatcher.js';
import { appendOutbox } from './mirror.js';
import { editedFilePathOf } from './match.js';
import type { NormalizedHookPayload } from './types.js';
import { toolPreviewFor } from '../daemon/tool-previews.js';
import type { WatchEngine } from './watch-engine.js';
import type { OrchestrationEngine } from './orchestration-engine.js';
import type { MessageDeliverer } from './message-deliverer.js';
import type { QuestionTracker } from './question-tracker.js';
import type { ActivityTracker } from './activity-tracker.js';
import type { SideQuestionEvent } from './side-questions.js';
import { visualizeRefsIn } from './visualizations.js';
import type { InboxRecord } from './inbox-files.js';
import { terminalLocatorKeyOf } from '../daemon/session-context.js';

// ---- 主线程侧：worker 入库记录的后段（SSE + 规则分发 + outbox 顺延） ----

export interface IngestedHandlerDeps {
  projects: Pick<ProjectRepository, 'getById'>;
  hooksDir: string;
  bus?: HookEventBus;
  dispatcher?: HookDispatcher;
  /** 空闲订阅引擎（session-orchestration 批 2）：见目标会话的 idleSignals 即 fire。 */
  watchEngine?: Pick<WatchEngine, 'onEvent'>;
  /** 序列引擎（批 3）：inject 步的完成判据 = 目标 idleSignals 事件。 */
  orchestrationEngine?: Pick<OrchestrationEngine, 'onEvent'>;
  /** prompt 队列冲洗 + inbox 直投凭据上报 + 投递回执（消息域重塑）；缺省功能降级。 */
  messagePipe?: Pick<MessageDeliverer, 'hasQueued' | 'flushSession'> & {
    /** hook 旁路上报的会话 inbox 目标（内存态）。 */
    noteInboxSocket?(sessionId: string, target: { socket: string; token: string | null } | null): void;
    /** hook 旁路上报的会话 pane 定位 env（内存态；层② 精确定位用）。 */
    notePaneEnv?(sessionId: string, env: Record<string, string>, harness?: Harness | null): void;
    /** 该会话是否已有定位 env（新会话首条事件 = false，供拓扑即时对账判「变化」）。 */
    paneEnvKnown?(sessionId: string): boolean;
    /** 认领起点候选（weave 起会话的 spawn 回执；paneEnvSource='launch' 的 harness 用）。 */
    claimPendingOrigin?(sessionId: string, harness: Harness, projectId: number): void;
    /** UPS 事件 = 投递回执判据（prompt 原文与在途条目匹配）；返回命中消息的随附图 id。
     *  `eventId` 随回执记下（对话面按它把投递行挂到这条事件的气泡上）。 */
    onSessionPrompt?(sessionId: string, prompt: string, eventId?: number): string[];
    /** 活动旁证：内建命令没有 UPS，宿主后续任何 hook 事件即「命令已执行」的证据，
     *  及时翻牌该会话「已发出未回执」的命令行（5s 短窗口只是兜底）。 */
    noteActivity?(sessionId: string): void;
    /**
     * 会话退出事件（`HARNESS_LIFECYCLE[<harness>].sessionExit`）= 旁路事实作废点。
     * `handoff` = 同一 TUI 里 `/resume` 换会话（进程没死）：pane 归接班会话，不关。
     */
    sessionExited?(sessionId: string, opts?: { handoff?: boolean }): void;
  };
  /** 终端拓扑即时对账（会话退出摘出分组 / 新会话 env 记上立刻进分组，不等 30s 周期）；缺省跳过。 */
  terminalTopologyKick?: () => void;
  /** 渲染块续投：本轮最终回复带引用行 → 重写该项目镜像（会话 → 活跃引用）。 */
  onVisualization?: (projectId: number) => void;
  /**
   * pane 定位 env 的信源（能力面声明）：'hook' 采旁路上报（缺省 = 现行为）；
   * 'launch' 忽略上报（hook 由宿主共享 daemon 代跑、env 冻结失真），改认领
   * weave 起会话的起点候选。
   */
  paneEnvSource?: (harness: Harness) => PaneEnvSource;
  /** 阻塞式问答跟踪（toolName 不进帧域，挂点在此）；缺省不跟踪。 */
  questionTracker?: Pick<QuestionTracker, 'onEvent'>;
  /** 会话活动跟踪（子 agent / 后台 shell / 任务清单的事件账）；缺省不跟踪。 */
  activityTracker?: Pick<ActivityTracker, 'onEvent'>;
  /** 旁路会话回答认领（claude = `/btw`）：判据归 harness 能力面；缺省不认领。 */
  sideQuestions?: { onEvent(input: SideQuestionEvent): void };
  /** goal 驱动循环（第六消费者，G6 批4b）：回合落账 + 失控兜底两闸（预算/无进展）。 */
  goalEngine?: Pick<import('../rpg/goal-engine.js').RpgGoalEngine, 'onEvent'>;
  /** 会话扩展点引擎（第五消费者）：onEvent 带 payload——tool-failed 的错误摘要只在 payload 里。 */
  extensionEngine?: Pick<import('./extension-engine.js').ExtensionEngine, 'onEvent'>;
  /** 会话转录路径上报（中断态探测用；转录路径在 payload 里，帧域不带）+ 换模型落定 + 推理档位。 */
  sessionProbe?: {
    noteTranscript(sessionId: string, path: string | null): void;
    noteModel(sessionId: string, model: string): void;
    sessionStarted(sessionId: string, model: string | null): void;
    noteEffort(sessionId: string, level: string, at?: string | null): void;
    noteMode(sessionId: string, mode: string): void;
  };
  /** 上传件落库面：回执命中时把该消息的随附图挂到开轮事件上（气泡缩略图）。 */
  uploads?: { linkToEvent(eventId: number, uploadIds: readonly string[]): void };
  /** headless 实例绑定（B4）：terminal 旁路带 Runtime 实例身份时回写会话 ↔ 实例。 */
  agentInstances?: { bindSession(id: string, harnessSessionId: string, force?: boolean): void };
  /** 会话退出连带：杀掉绑定该会话的活 headless 实例（会话关了 TUI 不该再挂）。 */
  killInstancesOfSession?: (harnessSessionId: string) => void;
  /** 仪表盘速率快照：每条入库事件往当前 10 秒桶 +1（读侧不再扫时间窗口）。 */
  dashboardRate?: { record(): void };
  /** 架构上下文注入（M3-07，默认关）：仅对 harness 白名单事件取受控摘要。 */
  hookContext?: (input: { projectId: number; sessionId: string; eventType: string; source: string }) => Promise<string | null> | string | null;
  /** 会话跨项目上下文：首条 hook 事件认领 pending / 绑定 precreated。 */
  sessionContexts?: {
    bindPendingSession(params: {
      sessionId: string;
      harness?: string | null;
      instanceId?: string | null;
      terminalKey?: string | null;
      eventType?: string;
    }): unknown;
  };
}

/**
 * worker 入库记录的主线程消费：每条补发 `event.ingested` SSE（任务面板实时），
 * 再进 dispatcher（manual/webhook/log/plugin、会话标题双向）与 watch 引擎
 * （空闲订阅触发，消息域与规则域平行），插件注入产出写 outbox 顺延给下一次 hook 事件。
 */

/** live 滚动带消费的事件型（web summarizeEvent 摘要非空的那批；Stop 的收尾
 *  总结走对话气泡、滚动带不认，不带——帧体积只为滚动带这一处买单）。 */
export const LIVE_EVENT_TYPES = [
  'UserPromptSubmit',
  'PreToolUse',
  'PostToolUse',
  'PostToolUseFailure',
  'Notification',
  'SubagentStop',
  'ErrorMessage',
] as const;
const LIVE_EVENT_TYPE_SET = new Set<string>(LIVE_EVENT_TYPES);
export function handleIngestedRecords(deps: IngestedHandlerDeps, records: InboxRecord[]): void {
  for (const record of records) {
    // 兜底闸（口径同 server.ts 请求体闸）：单条后段异常（如 bindSession 的主线程
    // 写撞上 worker 入库事务的瞬时 SQLITE_BUSY）只弃这一条、绝不炸 daemon——
    // 这里是 message 端口回调，抛出即 uncaughtException。丢一拍无害：实例绑定、
    // 回执认领这些挂点随下一条同类事件自然重试。
    try {
      handleIngestedRecord(deps, record);
    } catch (e) {
      console.error(
        `[weave] inbox record handling failed (${record.input.eventType}, session ${record.input.sessionId ?? '-'}):`,
        e,
      );
    }
  }
}

function handleIngestedRecord(deps: IngestedHandlerDeps, record: InboxRecord): void {
  const project = deps.projects.getById(record.projectId);
  if (!project) return;
  deps.dashboardRate?.record();
    let payload: NormalizedHookPayload | null = null;
    try {
      payload = JSON.parse(record.input.payload) as NormalizedHookPayload;
    } catch {
      payload = null;
    }
    const editedFile = editedFilePathOf(payload);
    const toolPreview = toolPreviewFor(record.input.source, payload);
    deps.bus?.emit({
      kind: 'event.ingested',
      eventId: record.eventId,
      projectId: project.id,
      sessionId: record.input.sessionId ?? null,
      eventType: record.input.eventType,
      ...(editedFile ? { editedFile } : {}),
      ...(toolPreview ? { toolPreview } : {}),
      ...frameFacts(payload),
      ...(LIVE_EVENT_TYPE_SET.has(record.input.eventType) ? { livePayload: record.input.payload } : {}),
      at: record.input.createdAt ?? new Date().toISOString(),
    });
    if (record.input.sessionId) {
      // 阻塞式问答状态机：Pre/PostToolUse 与 Notification 带 toolName/raw，
      // 帧域没有这些——跟踪必须挂在解析后的 payload 上（与 watch 引擎平行）。
      deps.questionTracker?.onEvent({
        sessionId: record.input.sessionId,
        source: record.input.source,
        payload,
      });
      // 会话活动账：同挂点口径（解析后的 payload + frameFacts 已提的 agent/shell/cron 事实）。
      {
        const facts = frameFacts(payload);
        deps.activityTracker?.onEvent({
          sessionId: record.input.sessionId,
          payload,
          ...(facts.backgroundTasks ? { backgroundTasks: facts.backgroundTasks } : {}),
          ...(facts.bgShell ? { bgShell: facts.bgShell } : {}),
          ...(facts.bgMonitor ? { bgMonitor: facts.bgMonitor } : {}),
          ...(facts.sessionCrons ? { sessionCrons: facts.sessionCrons } : {}),
        });
      }
      // 旁路会话（/btw）：宿主不给这类 fork 留转录，判据归 harness 能力面；
      // 只有 weave 自己发过问、且还在窗口里时才认领（人工在宿主面板里发的侧问
      // 不该被挂到我们这条历史上）。
      deps.sideQuestions?.onEvent({
        sessionId: record.input.sessionId,
        source: record.input.source,
        eventType: record.input.eventType,
        payload,
        eventId: record.eventId,
      });
      deps.watchEngine?.onEvent({
        sessionId: record.input.sessionId,
        eventType: record.input.eventType,
        source: record.input.source,
      });
      // goal 驱动循环（G6 批4b）：回合落账与事件判读与 watch 同挂点、同形态。
      if (isHarness(record.input.source)) {
        deps.goalEngine?.onEvent({
          sessionId: record.input.sessionId,
          eventType: record.input.eventType,
          source: record.input.source,
        });
      }
      deps.orchestrationEngine?.onEvent({
        sessionId: record.input.sessionId,
        eventType: record.input.eventType,
        source: record.input.source,
      });
      // 会话扩展点（第五消费者，与 watch/orchestration 平行）：onEvent 带 payload
      // （工具错误摘要只在 payload 里），fire-and-forget、内部全吞。
      if (isHarness(record.input.source)) {
        deps.extensionEngine?.onEvent({
          sessionId: record.input.sessionId,
          source: record.input.source,
          eventType: record.input.eventType,
          eventId: record.eventId,
          projectId: record.projectId,
          payload,
          ...(record.input.createdAt ? { at: record.input.createdAt } : {}),
        });
      }
      if (record.messaging) deps.messagePipe?.noteInboxSocket?.(record.input.sessionId, record.messaging);
      // 转录路径（中断态探测）：与 pane env 同口径——每次事件覆盖刷新、只留内存。
      deps.sessionProbe?.noteTranscript(record.input.sessionId, payload?.transcriptPath ?? null);
      // 换模型落定（`PostModelSwitch` 的 to_model）：转录只在 assistant 消息上照会
      // 模型，切完不跑一轮就读不到——由事件先说，标签才跟着立刻变。
      const switched = switchedModelOf(record.input.eventType, payload?.raw);
      if (switched) deps.sessionProbe?.noteModel?.(record.input.sessionId, switched.to);
      // 开/恢复会话：模型由宿主重新决定（`--resume` 落回默认），旧的「最后已知」作废；
      // startup / compact 带了真名就直接用，resume 不带就答全局配置里的默认模型
      // （startedModelOf 内取）——不答的话转录里上一轮的旧照会会顶到新条目落地。
      const started = startedModelOf(record.input.eventType, payload?.raw);
      if (started) deps.sessionProbe?.sessionStarted?.(record.input.sessionId, started.model);
      // 推理档位（`effort.level`）：工具/回合类事件每条都带，逐条覆盖——状态栏
      // `thinking` 块的事实在 hook 里，不必去读宿主 stdin 或转录。带上事件时刻：
      // probe 两路事实（事件/转录 stdout）按时刻比新旧，旧档位才压不过新切换。
      const effort = effortLevelOf(payload?.raw);
      if (effort) {
        const ts = (payload?.raw as { timestamp?: unknown } | null)?.timestamp;
        deps.sessionProbe?.noteEffort?.(
          record.input.sessionId,
          effort,
          typeof ts === 'string' && ts ? ts : null,
        );
      }
      // 执行模式（`permission_mode`）：每条事件都带、答的是「此刻」——Shift+Tab 切模式
      // 既不落转录也没有专门事件，只读转录会一直停在切之前那个模式上。
      const permissionMode = permissionModeOf(payload?.raw);
      if (permissionMode) deps.sessionProbe?.noteMode?.(record.input.sessionId, permissionMode);
      // pane 定位 env：信源闸（能力面声明）。'hook'（缺省）= 旁路上报可信，照采；
      // 'launch'（codex：hook 由共享 daemon 代跑、env 冻结在 daemon 启动地）=
      // 上报不可信，改认领 weave 起会话的起点候选（没有候选 = 手动开的会话，不分组）。
      // headless 实例身份（spawn 注入、hook 旁路上报）同乘这班车：首个事件到达
      // 即把该会话绑到 agent_instances 行——会话行 → Web 终端 的入口全靠这条链。
      // 与 pane env 同一道信源闸：paneEnvSource='launch'（hook 由共享进程代跑、
      // env 冻结在代跑进程，如 codex 的共享 app-server）时上报不可信——非空也
      // 可能是别的实例的旧值，不采（防串绑；绑定走 spawn 前预建/resume 起手绑）。
      const runtimeInstance = record.terminalEnv?.[RUNTIME_INSTANCE_ENV];
      if (deps.sessionContexts) {
        deps.sessionContexts.bindPendingSession({
          sessionId: record.input.sessionId,
          harness: isHarness(record.input.source) ? record.input.source : null,
          instanceId: runtimeInstance ?? null,
          terminalKey: terminalLocatorKeyOf(record.terminalEnv),
          eventType: record.input.eventType,
        });
      }
      // 同一 TUI 里 `/resume` 换会话：接班会话的 SessionStart 要改绑（force），
      // 否则实例永远挂在被切走的旧会话名下。
      const handoff = sessionHandoffOf(record.input.eventType, payload?.raw);
      const hookEnvTrusted = !(
        isHarness(record.input.source) &&
        deps.paneEnvSource?.(record.input.source) === 'launch'
      );
      if (runtimeInstance && hookEnvTrusted) {
        deps.agentInstances?.bindSession(runtimeInstance, record.input.sessionId, handoff === 'successor');
      }
      if (record.terminalEnv || isHarness(record.input.source)) {
        const src = record.input.source;
        if (isHarness(src) && deps.paneEnvSource?.(src) === 'launch') {
          deps.messagePipe?.claimPendingOrigin?.(record.input.sessionId, src, record.projectId);
        } else if (record.terminalEnv) {
          // 新会话的定位 env 刚记上：立刻对账终端拓扑，分组首帧不等 30s 周期。
          const known = deps.messagePipe?.paneEnvKnown?.(record.input.sessionId) ?? true;
          deps.messagePipe?.notePaneEnv?.(
            record.input.sessionId,
            record.terminalEnv,
            isHarness(record.input.source) ? record.input.source : null,
          );
          if (!known) deps.terminalTopologyKick?.();
        }
      }
      // UPS = 投递回执判据：会话真收到消息时必然打一条（payload.raw.prompt 即投递原文）。
      // 纯图发送的 prompt 是空的也要进（空串即认领信号），回执命中把随附图挂到本条事件。
      if (record.input.eventType === 'UserPromptSubmit') {
        const ids =
          deps.messagePipe?.onSessionPrompt?.(
            record.input.sessionId,
            promptTextOf(payload) ?? '',
            record.eventId,
          ) ?? [];
        if (ids.length > 0) deps.uploads?.linkToEvent(record.eventId, ids);
      } else {
        // 活动旁证：内建命令没有 UPS，宿主受理命令后的任何事件（PreCompact…）
        // 都是「命令已执行」的证据——及时翻牌该会话「已发出未回执」的命令行。
        deps.messagePipe?.noteActivity?.(record.input.sessionId);
      }
      // 会话退出（谁是退出事件归 harness 生命周期表）：旁路事实随进程作废——
      // inbox 凭据出盘、pane 定位清，压队的行也已成死信（sessionExited 内一并落定）。
      const exitEvent = isHarness(record.input.source)
        ? HARNESS_LIFECYCLE[record.input.source].sessionExit
        : null;
      if (exitEvent !== null && record.input.eventType === exitEvent) {
        // 换会话（`SessionEnd{reason:'resume'}`）= 这条会话被切走，**进程没死**：
        // pane、实例都归接班会话，照着退出收尾会把它一并打死。
        const handoffExit = handoff === 'exit';
        deps.messagePipe?.sessionExited?.(record.input.sessionId, { handoff: handoffExit });
        // 会话关了，绑定它的 headless 实例（Runtime Host 里的 TUI）一并退出——
        // 宿主进程没了，壳里跑着的 agent 不该继续占资源。
        if (!handoffExit) {
          try {
            deps.killInstancesOfSession?.(record.input.sessionId);
          } catch {
            /* 杀失败不拦 ingest（对账周期会兜底） */
          }
        }
        // 退出即对账终端拓扑：撤销的定位要趁热报出去（显式 null 摘出分组），
        // 等 30s 周期的话会话行会一直挂在已关的终端块下。
        deps.terminalTopologyKick?.();
      }
      if (deps.messagePipe?.hasQueued(record.input.sessionId)) {
        void deps.messagePipe.flushSession(record.input.sessionId);
      }
    }
    // 渲染块续投：本轮最终回复带了引用行 → 重写该项目镜像。没有引用行的轮次
    // 不写（上一次学到的保留，粘性由 handler 每轮续投维持）。
    if (record.input.eventType === 'Stop' && record.input.sessionId) {
      const raw = (payload as { raw?: Record<string, unknown> } | null)?.raw;
      const text = typeof raw?.last_assistant_message === 'string' ? raw.last_assistant_message : '';
      if (text && visualizeRefsIn(text).length > 0) deps.onVisualization?.(project.id);
    }
    if (deps.hookContext && record.input.sessionId && isHarness(record.input.source)) {
      const allowed = INJECTABLE_EVENTS[record.input.source] as readonly string[];
      if (allowed.includes(record.input.eventType)) {
        try {
          void Promise.resolve(
            deps.hookContext({
              projectId: project.id,
              sessionId: record.input.sessionId,
              eventType: record.input.eventType,
              source: record.input.source,
            }),
          )
            .then((text) => {
              if (text) {
                appendOutbox(deps.hooksDir, project.token, [
                  { sessionId: record.input.sessionId!, text },
                ]);
              }
            })
            .catch(() => {});
        } catch {
          /* hook context failure must never block ingest */
        }
      }
    }
    if (!deps.dispatcher) return;
    void deps.dispatcher
      .onIngest({
        eventId: record.eventId,
        project,
        sessionId: record.input.sessionId ?? null,
        payload: payload ?? {
          eventType: record.input.eventType,
          toolName: null,
          toolInput: null,
          toolResponse: null,
          cwd: null,
          transcriptPath: null,
          raw: null,
        },
        source: record.input.source,
        deliveredTitle: record.deliveredTitle ?? null,
      })
      .then((outcome) => {
        if (outcome.deferred && record.input.sessionId) {
          appendOutbox(deps.hooksDir, project.token, [
            { sessionId: record.input.sessionId, text: outcome.deferred },
          ]);
        }
      })
      .catch(() => {}); // 分发失败永不影响采集
}

/** UPS 的 prompt 原文（raw.prompt）；非 UPS/缺字段 = null。 */
function promptTextOf(payload: NormalizedHookPayload | null): string | null {
  const raw = payload?.raw as { prompt?: unknown } | null | undefined;
  return typeof raw?.prompt === 'string' && raw.prompt ? raw.prompt : null;
}
