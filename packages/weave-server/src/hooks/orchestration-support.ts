import type { Harness } from '@weavecode/core';
import type { MessagingSurface } from '@weavecode/harness';
import type {
  OrchestrationEdge,
  OrchestrationNode,
  OrchestrationRepository,
  OrchestrationRunRepository,
  OrchestrationRunState,
  OrchestrationTrigger,
} from '../repositories/orchestrations.js';
import type { SessionRepository } from '../repositories/sessions.js';
import type { NotifyChannelRow } from '../repositories/notify-channels.js';
import type { HookEventBus } from './bus.js';
import type { MessageDeliverer } from './message-deliverer.js';
import type { postJson } from './handlers/webhook.js';
import type { sendToChannel } from './notify-channels.js';
import { matchWhen, type DecisionModelTier } from './decision-kernel.js';
import { renderTemplate } from './match.js';

/** 运行中的一份编排（定义在 start 时快照：跑的是触发那一刻的图）。 */
export interface Runtime {
  id: number;
  orchestrationId: number;
  /** 所属项目（记忆出口写盘要把它映射回项目根——判定文本不变、只多这一枚键）。 */
  projectId: number;
  trigger: OrchestrationTrigger;
  name: string;
  nodes: OrchestrationNode[];
  edges: OrchestrationEdge[];
  state: OrchestrationRunState;
  deliveries: number;
  /** 本 run 已烧的 fork 次数（condition/extract 的无头回合，token 成本闸）。 */
  forks: number;
  inflight: number;
  running: boolean;
  /** 收尾只走一次（并发路径都能触发 maybeDone）。 */
  finishing: boolean;
}

/**
 * 「到达前启动」后等 inbox 凭据的上限：会话起来到首个 hook 事件之间就几百毫秒
 * （冷启动 resume 慢些），等不到照旧回落中继/终端。
 */
export const INBOX_READY_WAIT_MS = 5_000;

/** 边正文 + 附带的触发载荷（webhook 入口：正文可空 = 只转发载荷）。 */
export function joined(text: string, carried: string): string {
  const head = text.trim();
  return head ? `${head}\n\n${carried}` : carried;
}

/**
 * 判断证据的上限（when 预筛 + condition 判断共用；与边正文的 4000 分开账——
 * 决策模型的 state 是它唯一的证据，fork 之外看不见更多）。超限取头尾各半
 * （开头是背景、结尾是结论），截断量写进标记、RunEvent 的 detail 落注记，
 * 误判可诊断。实测本机 1217 条回合总结仅 1 条超此限。
 */
export const JUDGE_UPSTREAM_MAX_CHARS = 32_000;

export function judgeUpstreamOf(raw: string): { text: string; truncated: boolean } {
  if (raw.length <= JUDGE_UPSTREAM_MAX_CHARS) return { text: raw, truncated: false };
  const half = JUDGE_UPSTREAM_MAX_CHARS / 2;
  return {
    text: `${raw.slice(0, half)}\n…[weave: ${
      raw.length - JUDGE_UPSTREAM_MAX_CHARS
    } chars truncated]…\n${raw.slice(-half)}`,
    truncated: true,
  };
}

/** 边正文的模板变量（缺值占位原样保留 → 渲染后判残留，残留即失败）。 */
export function renderEdgeText(
  template: string,
  vars: { upstream: string | null; summary: string | null; session: string },
): string {
  return renderTemplate(template, {
    upstream: vars.upstream,
    summary: vars.summary,
    session: vars.session,
  });
}

export const UNRESOLVED_VAR = /\{(upstream|summary|session)\}/;

/**
 * 边是否免于判断（when 快捷出口，2026-11-12 降权裁决）：仅当**配置了 when 且
 * 关键词命中**才免——证据已足，省一次模型/fork。不命中没有拦截权——条件边照
 * 常进判断链（模型主裁）；纯 when 边（无 condition）不命中维持旧拦截（用户
 * 配了 when 就是明示过滤意图）。无 when 的边走判断或直投，与本函数无关。
 */
export function whenFastPathOf(edge: OrchestrationEdge, text: string | null): boolean {
  return !!edge.when?.trim() && matchWhen(edge.when, text);
}

/** 自然回合自动触发的冷却：Stop 与 SessionEnd 连拍（同轮收尾两条 idle）不重复触发。 */
export const AUTO_FIRE_COOLDOWN_MS = 5_000;
/** 入口 → 编排索引的缓存窗：定义变更最多这么久才被自然回合触发看到。 */
export const ENTRY_INDEX_TTL_MS = 10_000;

/**
 * 待回陈滞时限：目标活着但最老一条 pending 超过它仍无回合 → run 落 failed
 * （释放「同编排单 run」闸——不然一个挂死的会话让编排永久静默失能）。
 * 2 小时：正常 coding 回合（含长任务）远短于此；挂死/忘答的会话到此即弃。
 */
export const PENDING_STALE_MS = 2 * 3_600_000;

/** 投递失败的一次退避重试间隔（只重试投递动作失败，确定性失败不重试）。 */
export const DELIVERY_RETRY_DELAY_MS = 1_500;

/**
 * 记忆出口的「值不值得留」判词（决策模型 noul 与组合 fork 都吃这一句）：拦下
 * 的意义是防流水账——常规进度、一次性回答不入记忆文件。
 */
export const MEMORY_WORTH_CONDITION =
  'Does the delivery below contain a durable conclusion, decision, or constraint that future sessions working in this project must know? Answer yes only for lasting guidance - routine progress, transient status, or one-off replies are no';

/** 判决文本的兜底裁剪：站立规则不该长过这个量级（fork 提炼理应远短于此）。 */
export const VERDICT_MAX_CHARS = 2_000;

/**
 * 人在场窗：目标闲着且最近这么久有过事件 = 用户在场 → 编排投递 defer（搭用户
 * 下一轮的车），防止层② 击键突袭手输中的输入框。超过窗口 = 无人值守，直投。
 */
export const USER_PRESENT_WINDOW_MS = 90_000;


/** 边投递输入（from/to/edgeId/text）。 */
export interface DeliverInput {
  from: string;
  to: string;
  edgeId: string;
  text: string;
}

/** 运行事件落痕输入（`record` 消费形状）。 */
export interface RecordInput {
  from: string;
  to: string;
  edgeId: string;
  ok: boolean;
  error?: string;
  stage?: 'ensure' | 'condition' | 'defer' | 'memory';
  ms?: number;
  source?: string;
  detail?: string;
}

export interface OrchestrationEngineDeps {
  orchestrations: Pick<OrchestrationRepository, 'getById' | 'list' | 'setCronFired'>;
  runs: Pick<
  OrchestrationRunRepository,
  'insert' | 'listRunning' | 'updateState' | 'finish' | 'prune'
  >;
  deliverer: Pick<
  MessageDeliverer,
  'send' | 'registerInduction' | 'consumeInduction' | 'markCompleted'
  > &
  Partial<Pick<MessageDeliverer, 'awaitInboxReady' | 'lastTurnOutput' | 'pendingTextsOf'>>;
  sessions: Pick<SessionRepository, 'listWithCounts' | 'getBySessionId' | 'turnOpenOf'>;
  bus: HookEventBus;
  /** 上游会话是否支持 fork 提取（harness 无 extractArgs = false，边回落 {upstream}）。 */
  supportsExtract?: (sessionId: string) => boolean;
  /** 边级提取（装配侧 fork 无头回合实现）；null/拒绝 = 回落 {upstream}。 */
  extract?: (input: { sessionId: string; prompt: string }) => Promise<string | null>;
  /**
  * 判断三级链第一档（决策模型裸通道）：判提合一批量档的快裁层——配了它，
  * 强 yes/no 的条件不在 fork 烧 token；判不准/失败降级组合 fork。没配 = 全
  * 走 fork。单问语义的判断链（MCP / RPG）不经引擎，仍走 decision-judge。
  */
  decisionModel?: DecisionModelTier;
  /** 目标会话判死时拉起终端（装配侧 = openSessionTerminal + 等回执）。
  *  `ack` 说明回执来源（`session-start` = 宿主真进了会话，`registry` = 只见到进程）。 */
  ensureOpen?: (
  sessionId: string,
  ) => Promise<{ ok: true; ack?: 'session-start' | 'registry' } | { ok: false; error: string }>;
  /** 能力面访问器（测试注入）；缺省 surfaces.ts 模块级 registry。 */
  surfaceFor?: (harness: Harness) => MessagingSurface;
  /** liveness 探测（测试注入）；缺省 claude 注册表全量扫描。 */
  livenessOf?: () => Map<string, boolean>;
  /** 投递预算（测试注入）；缺省 ORCH_MAX_DELIVERIES。 */
  maxDeliveries?: number;
  /** 投递失败的重试间隔（测试注入）；缺省 DELIVERY_RETRY_DELAY_MS。 */
  retryDelayMs?: number;
  /**
  * 人在场闸（默认关）：开 = 目标闲着且用户近期在场时 defer 投递（搭用户
  * 下一轮的车），防层② 击键突袭手输中的输入框；关 = 恒直投（原语义）。
  */
  deferWhenUserPresent?: boolean;
  /** 出站 POST（测试注入）；缺省 handlers/webhook 的 postJson。 */
  postJsonImpl?: typeof postJson;
  /** 已登记提醒通道查询（webhook 出口选了 channelId 时用）；缺省 = 查无此通道。 */
  channelById?: (id: string) => Pick<NotifyChannelRow, 'kind' | 'config' | 'enabled'> | undefined;
  /** 通道发送（测试注入）；缺省 hooks/notify-channels 的 sendToChannel。 */
  sendToChannelImpl?: typeof sendToChannel;
  /**
  * 记忆出口的写盘面（装配侧 = memory-exit 的 deliverVerdict；缺省/缺线 =
  * 如实记失败）。判决落进该编排项目自己的记忆文件，逐 harness 接入面分发。
  */
  deliverVerdict?: (input: { projectId: number; text: string }) => Promise<{
  ok: boolean;
  files: string[];
  error?: string;
  }>;
}
