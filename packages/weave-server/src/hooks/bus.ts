import { EventEmitter } from 'node:events';

/**
 * Hook 分发事件总线（WatchService 的 EventEmitter + subscribe 形态）。
 * 供 SSE /events 订阅推给 dashboard——与文件资产变更（watch）语义分离，
 * 各自独立 emitter，handleSse 双订阅。
 */
export type HookBusMessage =
  | {
      kind: 'event.ingested';
      eventId: number;
      projectId: number;
      sessionId: string | null;
      eventType: string;
      /** 事件源子 agent（raw.agent_id；SubagentStop 时 = 刚结束的那个子 agent）。 */
      agentId?: string;
      /** 出生信号：PostToolUse(Agent, isAsync) 的 tool_response.agentId（后台子 agent）。 */
      spawnAgentId?: string;
      /** Stop/SubagentStop 携带的后台任务快照（status 全为 running）——存活集权威对账源。 */
      backgroundTasks?: Array<{ id: string; status: string }>;
      /** Stop/SubagentStop 的 session_crons 快照（定时任务声明性全集）。 */
      sessionCrons?: Array<{ id: string; schedule: string; recurring: boolean; prompt: string }>;
      /** PostToolUse(SendMessage) 出生标记（跨会话消息流水的补拉触发位）。 */
      sentMessage?: boolean;
      /** 收到向跨会话消息标记（UserPromptSubmit 包裹的补拉触发位）。 */
      crossSessionMessage?: boolean;
      /** 任务清单工具触发位（文件面账的补拉触发）。 */
      taskTools?: boolean;
      /** 本次工具调用写入/编辑的文件（架构图实时活动高亮用，归一为 posix 路径）。 */
      editedFile?: string;
      /** raw.source（SessionStart 的 startup/resume/compact/clear——压缩收尾笔靠它认）。 */
      rawSource?: string;
      /** live 滚动带素材：入库的归一化 payload 原文（capFields 已裁，非明文/raw 大字段
       *  已折叠）——前端据此免回查 GET 直出「生成中」滚动带。只随摘要非空的事件型走
       *  （Stop 的收尾总结滚动带不消费，不带）。 */
      livePayload?: string;
      at: string;
    }
  | { kind: 'rule.matched'; ruleId: string; eventId: number; sessionId: string | null; at: string }
  | {
      kind: 'dispatch.created';
      ruleId: string;
      dispatchId: number;
      status: string;
      mode: string;
      sessionId: string | null;
      at: string;
    }
  | { kind: 'dispatch.started'; ruleId: string; dispatchId: number; sessionId: string | null; at: string }
  | {
      kind: 'dispatch.finished';
      ruleId: string;
      dispatchId: number;
      status: 'succeeded' | 'failed' | 'timeout';
      sessionId: string | null;
      at: string;
    }
  | {
      kind: 'plugin.reloaded';
      pluginId: string;
      status: 'active' | 'rejected' | 'disabled';
      ruleCount: number;
      /** true = 插件目录被移除/不再发现，规则已级联删除。 */
      removed?: boolean;
      at: string;
    }
  | { kind: 'plugin.toggled'; pluginId: string; enabled: boolean; at: string }
  /** 更名生效确认：reported title 落库（pending 清除）后广播，dashboard 据此
   *  把「改名待生效」徽标切换为已生效的新名字。 */
  | { kind: 'session.renamed'; sessionId: string; title: string; at: string }
  // ---- 消息域（消息域重塑：纯管道）：与 dispatch.* 分域，幂等键 = messageId（管道发号）----
  | { kind: 'message.created'; messageId: string; sessionId: string; mode: string; at: string }
  /** 会话拉起广播：判死会话正在 `ensureOpen`（投递前置或自动拉起，最长 15s）。
   *  targets = 正在拉起的会话（目标自身 / 正文 # 引用）；发送方乐观行与终端按钮据此 loading。 */
  | { kind: 'message.opening'; sessionId: string; targets: string[]; at: string }
  | { kind: 'message.delivered'; messageId: string; sessionId: string; at: string }
  /** 投递回执：目标会话自己的 UserPromptSubmit 与在途条目匹配上了（真到达）。
   *  eventId = 命中的那条开轮事件（精确配对键；内建命令没有这一轮，不带）。 */
  | {
      kind: 'message.acknowledged';
      messageId: string;
      sessionId: string;
      eventId?: number;
      at: string;
    }
  /** 队列暂停闸置位：未回执超窗（unacked）或投递失败（failed）——该会话后续队列
   *  暂停冲洗，手动重发或回执解除；成因消息带 stalled 标记常驻在途视图。 */
  | {
      kind: 'message.stalled';
      messageId: string;
      sessionId: string;
      reason: 'unacked' | 'failed';
      at: string;
    }
  /** 活动解闸：目标会话来了 hook 事件（宿主活着）→ unacked 暂停闸提前解除、
   *  队列续排；行保持「已发出未回执」等人重发（不发此帧则 web 倒计时挂到行消失）。 */
  | { kind: 'message.stallReleased'; messageId: string; sessionId: string; at: string }
  /** 超窗未回执 / 投递中断：行保留标 stale（疑似未送达、可重发），不再清除。 */
  | { kind: 'message.stale'; messageId: string; sessionId: string; at: string }
  | {
      kind: 'message.finished';
      messageId: string;
      sessionId: string;
      status: 'succeeded' | 'failed' | 'timeout';
      at: string;
    }
  /** 在途/终态消息行被删除（dashboard 在途视图的「删除」）：该行不再出现在
   * 会话的对话尾巴上（历史仍在目标会话自己的转录里）。 */
  | { kind: 'message.dismissed'; messageId: string; sessionId: string; at: string }
  // ---- 会话订阅域（session-orchestration 批 2 + 提醒类型）：one-shot fire 广播 ----
  // watcher null = dashboard 订阅（web toast + 浏览器通知）；有值 = 会话订阅
  // （通知已走消息域注入，该会话的线程会另收 message.* 帧）。reason = 命中的
  // 触发类型（web 据此措辞通知正文）。
  | {
      kind: 'watch.fired';
      watchId: number;
      targetSessionId: string;
      watcherSessionId: string | null;
      reason: 'idle' | 'turnEnd' | 'messageFailed';
      at: string;
    }
  // ---- 阻塞问答域：会话新挂起一个待答（无 → 有）广播 ----
  // 只作提醒（默认开启三腿：web toast + 浏览器通知 + Web Push，不自动弹作答框——
  // 作答入口恒为手动点会话行提问图标）；不塞进 watch 触发类型集（那是订阅方主动
  // 订阅的模型，阻塞提醒该是默认的）。问题面本身不走帧，仍由 GET /messaging/questions 拉。
  | {
      kind: 'question.pending';
      sessionId: string;
      harness: string;
      count: number;
      at: string;
    }
  // ---- 旁路会话域：一条侧问认领到回答（旁路弹窗据此重拉历史） ----
  | { kind: 'sideQuestion.answered'; sessionId: string; sideQuestionId: number; at: string }
  // ---- 旁白域：增量监视从转录新字节里认出的段（web 增量 append，不重拉） ----
  | { kind: 'narration.updated'; sessionId: string; segs: Array<{ at: string | null; text: string }>; at: string }
  | { kind: 'recap.updated'; sessionId: string; recap: { at: string | null; text: string; uuid?: string }; at: string }
  // ---- 首页仪表盘：连接时流式下发历史（分块），此后只在有事件时推增量 ----
  | {
      kind: 'dashboard.totals';
      at: string;
      totals: { projects: number; sessions: number; events: number; today: number };
    }
  | { kind: 'dashboard.series'; at: string; series: Array<{ at: string; n: number }> }
  | {
      kind: 'dashboard.delta';
      at: string;
      series: Array<{ at: string; n: number }>;
      totals: { projects: number; sessions: number; events: number; today: number };
    }
  // ---- Runtime Host 生命周期：连接真值 + 转换态（资源卡状态机的唯一真源） ----
  | {
      kind: 'runtime.host';
      connected: boolean;
      phase: 'idle' | 'starting' | 'stopping' | 'restarting';
      at: string;
    }
  // ---- 资源监控域（§13.3）：daemon/Host/Agent 进程指标快照（metrics-sampler）----
  | {
      kind: 'metrics.snapshot';
      at: string;
      snapshot: import('../daemon/metrics-sampler.js').MetricsSnapshot;
    }
  // ---- 编排域：run 状态与单次投递（画布实时动效的唯一数据源，不做轮询） ----
  // 两条都带全量轻量态（deliveries / 每会话待回计数），web 就地更新、不重拉。
  | {
      kind: 'orchestration.run';
      orchestrationId: number;
      runId: number;
      status: 'running' | 'done' | 'failed' | 'cancelled' | 'interrupted';
      trigger: 'manual' | 'webhook' | 'cron' | 'blocked';
      deliveries: number;
      pendingCounts: Record<string, number>;
      at: string;
    }
  | {
      kind: 'orchestration.delivery';
      orchestrationId: number;
      runId: number;
      /** 边 id（起点投递为空串）；画布按它点亮那一条边。 */
      edgeId: string;
      from: string;
      to: string;
      ok: boolean;
      error?: string;
      deliveries: number;
      pendingCounts: Record<string, number>;
      at: string;
    }
  // ---- 会话扩展点域（L1 绑定域）：一拍一行的执行落定（会话详情日志页就地刷新） ----
  | {
      kind: 'extension.execution';
      bindingId: number;
      sessionId: string | null;
      stage: string;
      ok: boolean;
      error?: string;
      at: string;
    }
  /** 同绑定连续 N 次执行失败：提醒三腿（toast / 浏览器通知 / Web Push）共用的帧。 */
  | {
      kind: 'extension.failed';
      bindingId: number;
      bindingName: string;
      sessionId: string | null;
      at: string;
    }
  /** 系统关键日志（24h 保留）：新事件或同 code+对象 60s 合并后的更新帧。 */
  | {
      kind: 'system.log';
      at: string;
      entry: import('../daemon/system-log.js').SystemLogEntry;
    };

export class HookEventBus {
  private readonly emitter = new EventEmitter();

  constructor() {
    // 事件高频但订阅者少（每 SSE 连接一个），默认 10 足够；抬高防极端泄漏告警。
    this.emitter.setMaxListeners(100);
  }

  emit(message: HookBusMessage): void {
    this.emitter.emit('change', message);
  }

  /** 返回退订函数（与 WatchService.subscribe 一致）。 */
  subscribe(listener: (message: HookBusMessage) => void): () => void {
    this.emitter.on('change', listener);
    return () => this.emitter.off('change', listener);
  }
}
