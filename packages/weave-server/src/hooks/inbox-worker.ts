import { existsSync, readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { isMainThread, parentPort, Worker, workerData } from 'node:worker_threads';
import {
  createRuntimeRegistry,
  effortLevelOf,
  frameFacts,
  permissionModeOf,
  sessionHandoffOf,
  startedModelOf,
  switchedModelOf,
  type EventSource,
  type LogRecord,
  type LogSource,
} from '@weavecode/harness';
import { HARNESS_LIFECYCLE, RUNTIME_INSTANCE_ENV, isHarness, type Harness } from '@weavecode/core';
import type { PaneEnvSource } from '@weavecode/harness';
import { getLogsDir } from '../db/paths.js';
import { projectHarnessIds } from '../daemon/project-harnesses.js';
import { openDatabase } from '../db/db.js';
import { HookEventRepository, type HookEventInput } from '../repositories/hook-events.js';
import { ProjectRepository, type ProjectRow } from '../repositories/projects.js';
import { SessionRepository } from '../repositories/sessions.js';
import type { HookEventBus } from './bus.js';
import type { HookDispatcher } from './dispatcher.js';
import { appendOutbox } from './mirror.js';
import type { HookReport, NormalizedHookPayload } from './types.js';
import type { WatchEngine } from './watch-engine.js';
import type { OrchestrationEngine } from './orchestration-engine.js';
import type { MessageDeliverer } from './message-deliverer.js';
import type { QuestionTracker } from './question-tracker.js';
import type { ActivityTracker } from './activity-tracker.js';
import type { SideQuestionEvent } from './side-questions.js';
import { isSyntheticSession, replaceSyntheticSessions } from './synthetic-sessions.js';
import { visualizeRefsIn } from './visualizations.js';

/**
 * inbox 消费线程（hook 文件化管道的 daemon 侧）：hook-handler.cjs 把事件追加到
 * `<dataDir>/hooks/inbox/<shard>.jsonl`（行形 `{v, token, report}`，纯传输缓冲、
 * 入库即删）；本模块在 worker_threads 里认领→入库，主线程收 postMessage 后补
 * SSE/dispatcher/outbox。
 *
 * 竞争协议（复用 spool 的 rename-claim）：rename 原子先到先得，输家 ENOENT 空手；
 * 崩在半途留下 `.claim.jsonl` 下轮先清。入库失败的行留盘重试，连续失败 parked
 * 为 `.failed.jsonl` 防毒丸热循环。行内 token 解析项目（项目已删 → 丢行，同
 * 旧 /hooks 401 语义；归档项目同样丢行——server 不消费，行即焚）；不可归因
 * 的坏行直接丢（重试无意义）。
 *
 * **shard 按项目 token 分片**（hook-handler 认 token 不认会话）⇒ 同一 claim 里
 * 常混着**同项目多个会话**的行。故凡会话级事实（inbox 凭据、pane env、改名回执）
 * 一律**逐行**取，不得按组聚合——取整组最后一个会把 A 会话的 socket 记到 B 头上，
 * 而直投照这个映射送，消息就落进别的会话（实事故，见 docs/DECISIONS.md）。
 */

export const INBOX_TICK_MS = 200;
export const INBOX_CLAIM_SUFFIX = '.claim.jsonl';
export const INBOX_FAILED_SUFFIX = '.failed.jsonl';
/** 同一 claim 连续入库失败上限：到达即 parked（防坏文件每 tick 热循环）。 */
const MAX_CLAIM_ATTEMPTS = 5;

/** worker → 主线程的入库记录（结构化克隆友好，全是 plain JSON）。 */
export interface InboxRecord {
  eventId: number;
  projectId: number;
  input: HookEventInput;
  /** hook-handler 的改名交付回执（未下发 = null）——透传 dispatcher 落定 pending。 */
  deliveredTitle?: string | null;
  /**
   * 该会话的 inbox 直投凭据（hook 进程是会话自己的 child，继承这两个 env）。
   * **逐行字段**（同 claim 里各会话的 socket 不同）；**旁路字段：不进 payload、
   * 不落库**——主线程只放内存供 layer① 直投用。
   */
  messaging?: { socket: string; token: string | null } | null;
  /**
   * 该会话所在终端 pane 的定位 env（hook 进程生在会话自己的 pane 里）。
   * **逐行字段**（同一 claim 里不同会话的 pane 不同——错配会把键序打进别的会话
   * 的模态框）；同样不进 payload、不落库。
   */
  terminalEnv?: Record<string, string> | null;
}

export interface InboxDrainDeps {
  hooksDir: string;
  projects: Pick<ProjectRepository, 'getByToken'>;
  hookEvents: HookEventRepository;
  hookSessions: SessionRepository;
  adapters: readonly EventSource[];
}

interface InboxLine {
  token: string;
  report: HookReport;
  messaging: { socket: string; token: string | null } | null;
  terminalEnv: Record<string, string> | null;
}

/**
 * 一轮消费，两阶段（顺序是安全前提）：
 * ① 先清所有残留 claim（上轮崩在半途的）；② 再把活文件 rename 认领、逐个消费。
 * 先 ① 后 ② 保证 rename 不会覆盖尚未消费的 claim（rename 在 POSIX 下静默覆盖
 * ＝丢数据）；认领失败的（另一进程先到 / 文件被删）本轮跳过。
 */
export function drainInboxOnce(deps: InboxDrainDeps, attempts: Map<string, number> = new Map()): InboxRecord[] {
  const inbox = join(deps.hooksDir, 'inbox');
  let names: string[];
  try {
    names = readdirSync(inbox);
  } catch {
    return [];
  }
  const live: string[] = [];
  for (const name of names) {
    if (name.endsWith(INBOX_FAILED_SUFFIX) || name.endsWith('.tmp')) continue;
    if (name.endsWith(INBOX_CLAIM_SUFFIX)) continue; // 阶段 ①
    if (name.endsWith('.jsonl')) live.push(name);
  }
  const records: InboxRecord[] = [];
  for (const name of names) {
    if (!name.endsWith(INBOX_CLAIM_SUFFIX)) continue;
    records.push(...drainClaim(deps, join(inbox, name), attempts));
  }
  for (const name of live) {
    const target = join(inbox, `${name.slice(0, -'.jsonl'.length)}${INBOX_CLAIM_SUFFIX}`);
    if (existsSync(target)) continue; // claim 未消费完（上一步失败）→ 活文件等下轮
    try {
      renameSync(join(inbox, name), target);
    } catch {
      continue; // 竞争输家
    }
    records.push(...drainClaim(deps, target, attempts));
  }
  return records;
}

/** 消费一个 claim 文件：全组入库成功才删文件；失败组留在盘上重试。 */
function drainClaim(deps: InboxDrainDeps, claimPath: string, attempts: Map<string, number>): InboxRecord[] {
  let lines: string[];
  try {
    lines = readFileSync(claimPath, 'utf8').split('\n');
  } catch {
    return [];
  }
  const groups = new Map<
    string,
    {
      project?: ProjectRow;
      lines: string[];
      inputs: HookEventInput[];
      delivered: (string | null)[];
      /** 与 inputs 逐行对齐（pane 定位是会话级事实，不能取组内最后一个）。 */
      terminals: (Record<string, string> | null)[];
      /** 同上：inbox 凭据也是会话级事实——组内最后一个的 socket 不是别人的。 */
      messaging: (InboxLine['messaging'])[];
    }
  >();
  for (const text of lines) {
    const line = text.trim();
    if (!line) continue;
    const parsed = parseLine(line);
    if (!parsed) continue; // 坏行直接丢（重试无意义）
    const group = groups.get(parsed.token) ?? {
      lines: [],
      inputs: [],
      delivered: [],
      terminals: [],
      messaging: [],
    };
    group.lines.push(line);
    if (!group.project) {
      group.project = deps.projects.getByToken(parsed.token); // 项目已删 → 整组丢
      groups.set(parsed.token, group);
    }
    // 归档项目不消费：行即焚（不进 failedLines → 文件全组焚毁后删除），
    // 与活跃项目同一轮 drain 里完成——「消费其他项目时立即销毁归档日志」。
    if (!group.project || group.project.archivedAt) continue;
    const adapter = parsed.report && typeof parsed.report === 'object'
      ? deps.adapters.find((a) => a.source === parsed.report.source)
      : undefined;
    if (!adapter || !parsed.report.eventType) continue; // 不可归一化 → 丢此行
    try {
      const input = adapter.normalize(parsed.report, group.project.id) as HookEventInput;
      // 采集时刻优先（hook 进程被宿主同步调用的那一拍 = 事件真实时刻）；
      // 旧脚本没盖 ts = 入库时刻兜底（insert 自会盖章）。落库要排队（inbox
      // tick/批量），入库时刻可比真实时刻晚几十秒——气泡按它排序会乱序。
      if (typeof parsed.report.ts === 'string' && parsed.report.ts) {
        input.createdAt = parsed.report.ts;
      }
      // 合成会话（编排 fork 提取）不落库：行即焚，同归档口径。
      if (isSyntheticSession(input.sessionId)) continue;
      group.inputs.push(input);
      group.delivered.push(parsed.report.deliveredTitle ?? null);
      group.terminals.push(parsed.terminalEnv);
      group.messaging.push(parsed.messaging);
    } catch {
      // 单条坏报告不拖垮整批
    }
  }

  const records: InboxRecord[] = [];
  const failedLines: string[] = [];
  for (const group of groups.values()) {
    if (!group.project || group.inputs.length === 0) continue;
    try {
      // worker 无 bus：SSE 由主线程按返回记录补发
      const ids = insertBatch(deps, group.project, group.inputs);
      for (let i = 0; i < group.inputs.length; i++) {
        records.push({
          eventId: ids[i]!,
          projectId: group.project.id,
          input: group.inputs[i]!,
          deliveredTitle: group.delivered[i] ?? null,
          messaging: group.messaging[i] ?? null,
          terminalEnv: group.terminals[i] ?? null,
        });
      }
    } catch {
      failedLines.push(...group.lines);
    }
  }

  if (failedLines.length === 0) {
    attempts.delete(claimPath);
    try {
      unlinkSync(claimPath);
    } catch {
      // Windows 上句柄还开着的极端场景：下一轮会再删
    }
    return records;
  }
  const count = (attempts.get(claimPath) ?? 0) + 1;
  attempts.set(claimPath, count);
  if (count >= MAX_CLAIM_ATTEMPTS) {
    // 毒丸停放：保数据不丢、不再热循环
    attempts.delete(claimPath);
    try {
      renameSync(claimPath, claimPath.replace(INBOX_CLAIM_SUFFIX, INBOX_FAILED_SUFFIX));
    } catch {}
    return records;
  }
  try {
    writeFileSync(claimPath, failedLines.join('\n') + '\n', { mode: 0o600 });
  } catch {}
  return records;
}

/**
 * 一组事件的批量落库：单事务 insertMany + 会话 touch 按 sessionId 去重。
 * 返回与 inputs 对齐的新行 id 列表（主线程按记录补 SSE / 规则分发）。
 *
 * **会话行随首个事件即建**（含仅一条 SessionStart 的新会话）：新建会话要**马上**
 * 出现在会话列表，「只带 SessionStart 就不建档」那条旧判据已推翻（它让刚起的
 * 会话要等到第一条 prompt 或闲置 Notification 才现身）。移除线两档（`listWithCounts`
 * 的 autoDeleteAt）：无 prompt 的新会话 1 小时快过期、收到过 prompt 的走 settings
 * `sessions.idleDays` 闲置窗，SessionSweeper 过期即清（复用手动删会话级联）。
 */
function insertBatch(deps: IngestSink, project: ProjectRow, inputs: HookEventInput[]): number[] {
  const ids = deps.hookEvents.insertMany(inputs);
  // 每会话只 touch 一次，取该批里最晚的时刻（回填的旧事件不能把 last_seen 往回拨）
  const seen = new Map<string, string | undefined>();
  for (const input of inputs) {
    if (!input.sessionId) continue;
    const prev = seen.get(input.sessionId);
    const at = input.createdAt;
    if (!seen.has(input.sessionId) || (at && (!prev || at > prev))) seen.set(input.sessionId, at);
  }
  for (const [sessionId, at] of seen) deps.hookSessions.touch(sessionId, project.id, at);
  return ids;
}

/** 入库只需要这两张表（hook 文件管道与日志轮询共用的最小依赖）。 */
interface IngestSink {
  hookEvents: Pick<HookEventRepository, 'insertMany'>;
  hookSessions: Pick<SessionRepository, 'touch'>;
}

// ---- 拉取式采集（`logs` 槽）：codex rollout 这类没有 push 面的 harness ----

/** 日志源扫描间隔：durable 文件尾读，秒级够用，不与 200ms 的 inbox 热循环同频。 */
export const LOGS_TICK_MS = 1000;

export interface LogPollDeps extends IngestSink {
  /** 活跃项目（归档不采：归档即焚，与 inbox 同口径）。 */
  projects: Pick<ProjectRepository, 'list'>;
  /** 归一化面（规范事件名）——与 hook 侧同一份 adapter，不另造一条链。 */
  adapters: readonly EventSource[];
  /** 游标根：`<dataDir>/logs`（每个 harness 一个子目录，路径归 harness 自己）。 */
  logsDir: string;
  sources: readonly LogSource[];
}

/**
 * 一轮日志轮询 → 与 inbox **同形**的入库记录（主线程照旧补 SSE / 规则分发）。
 *
 * 白名单 = 「项目路径 × 该项目 init 时选的 harness」：只有真接入了这个 harness 的
 * 项目才采（未 weave 化的项目回落默认 harness，不算），否则本机别的项目里跑的
 * 会话会串进 dashboard。cwd 的路径归一归日志源，这里按原文等值匹配。
 */
export async function pollLogsOnce(deps: LogPollDeps): Promise<InboxRecord[]> {
  if (deps.sources.length === 0) return [];
  const byCwd = new Map<string, ProjectRow>();
  for (const project of deps.projects.list()) {
    const ids = await projectHarnessIds(project.path);
    if (deps.sources.some((s) => ids.includes(s.harness))) byCwd.set(project.path, project);
  }
  if (byCwd.size === 0) return [];

  const records: InboxRecord[] = [];
  for (const source of deps.sources) {
    const adapter = deps.adapters.find((a) => a.source === source.harness);
    if (!adapter) continue;
    let polled: LogRecord[];
    try {
      polled = await source.poll({
        stateDir: join(deps.logsDir, source.harness),
        cwdWhitelist: [...byCwd.keys()],
      });
    } catch {
      continue; // 日志源读不动不该拖垮 inbox（下一拍再试）
    }
    const groups = new Map<ProjectRow, HookEventInput[]>();
    for (const record of polled) {
      const project = record.report.cwd ? byCwd.get(record.report.cwd) : undefined;
      if (!project) continue;
      try {
        const input = adapter.normalize(record.report, project.id) as HookEventInput;
        input.createdAt = record.at; // 历史回填不印成插入时刻
        const group = groups.get(project);
        if (group) group.push(input);
        else groups.set(project, [input]);
      } catch {
        // 单条坏报告不拖垮整批
      }
    }
    for (const [project, inputs] of groups) {
      try {
        const ids = insertBatch(deps, project, inputs);
        for (let i = 0; i < inputs.length; i++) {
          records.push({ eventId: ids[i]!, projectId: project.id, input: inputs[i]! });
        }
      } catch (e) {
        // 游标已推进：这批读过就不重读（宁可漏这几条，也不热循环刷同一段日志）
        console.error('[weave] log ingest failed:', e);
      }
    }
  }
  return records;
}

/** 行形 `{v, token, report, messaging?, terminal?}`；require 三样齐全（缺 token 无从归因，直接丢）。 */
function parseLine(line: string): InboxLine | null {
  try {
    const obj = JSON.parse(line) as {
      token?: unknown;
      report?: HookReport;
      messaging?: { socket?: unknown; token?: unknown } | null;
      terminal?: unknown;
    } | null;
    if (!obj || typeof obj.token !== 'string' || !obj.token) return null;
    if (!obj.report || typeof obj.report !== 'object') return null;
    const sock = obj.messaging?.socket;
    const messaging =
      typeof sock === 'string' && sock
        ? {
            socket: sock,
            token: typeof obj.messaging?.token === 'string' ? obj.messaging.token : null,
          }
        : null;
    return { token: obj.token, report: obj.report, messaging, terminalEnv: parseTerminalEnv(obj.terminal) };
  } catch {
    return null;
  }
}

/** 终端定位 env：非空字符串值的键才收（值不是字符串/空串 = 该键不可用）。 */
function parseTerminalEnv(raw: unknown): Record<string, string> | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof value === 'string' && value) env[key] = value;
  }
  return Object.keys(env).length > 0 ? env : null;
}

/**
 * 停放文件复活（启动时一次）：`.failed.jsonl` 是「连续失败达上限」的保护区，
 * 停在盘上等人工处理。但多数失败是瞬时争用（多写者/重建 WAL）——进程重启后
 * 给它新一轮机会：rename 成 claim，消费线程第一阶段就会先消费它；再失败会重新
 * 停放，不会热循环。
 */
export function unparkFailedInbox(hooksDir: string): number {
  const inbox = join(hooksDir, 'inbox');
  let names: string[];
  try {
    names = readdirSync(inbox);
  } catch {
    return 0;
  }
  let revived = 0;
  for (const name of names) {
    if (!name.endsWith(INBOX_FAILED_SUFFIX)) continue;
    const target = join(inbox, `${name.slice(0, -INBOX_FAILED_SUFFIX.length)}${INBOX_CLAIM_SUFFIX}`);
    if (existsSync(target)) continue; // 已有待消费 claim → 留给下一轮
    try {
      renameSync(join(inbox, name), target);
      revived++;
    } catch {
      // 竞争输家/文件已不在
    }
  }
  return revived;
}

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
}

/**
 * worker 入库记录的主线程消费：每条补发 `event.ingested` SSE（任务面板实时），
 * 再进 dispatcher（manual/webhook/log/plugin、会话标题双向）与 watch 引擎
 * （空闲订阅触发，消息域与规则域平行），插件注入产出写 outbox 顺延给下一次 hook 事件。
 */

/** live 滚动带消费的事件型（web summarizeEvent 摘要非空的那批；Stop 的收尾
 *  总结走对话气泡、滚动带不认，不带——帧体积只为滚动带这一处买单）。 */
const LIVE_EVENT_TYPES = new Set([
  'UserPromptSubmit',
  'PreToolUse',
  'PostToolUse',
  'Notification',
  'SubagentStop',
  'ErrorMessage',
]);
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
    deps.bus?.emit({
      kind: 'event.ingested',
      eventId: record.eventId,
      projectId: project.id,
      sessionId: record.input.sessionId ?? null,
      eventType: record.input.eventType,
      ...frameFacts(payload),
      ...(LIVE_EVENT_TYPES.has(record.input.eventType) ? { livePayload: record.input.payload } : {}),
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

// ---- worker 自举（daemon 侧唯一实例） ----

export interface InboxWorkerOptions {
  dbPath: string;
  hooksDir: string;
  tickMs?: number;
}

/**
 * 起 inbox 消费线程。自举 URL 即本文件（tsx 直跑 .ts、tsc 产物跑 .js 都成立；
 * daemon 由 `node --import tsx` 起，worker 继承 execArgv 获得同样的 TS 能力）。
 */
export function startInboxWorker(opts: InboxWorkerOptions): Worker {
  return new Worker(new URL(import.meta.url), {
    workerData: { inboxWorker: true, ...opts },
  });
}

interface InboxWorkerData extends InboxWorkerOptions {
  inboxWorker?: boolean;
}

if (!isMainThread && (workerData as InboxWorkerData | undefined)?.inboxWorker === true) {
  const data = workerData as InboxWorkerData;
  const db = openDatabase(data.dbPath);
  const registry = createRuntimeRegistry();
  const projects = new ProjectRepository(db);
  const deps: InboxDrainDeps = {
    hooksDir: data.hooksDir,
    projects,
    hookEvents: new HookEventRepository(db),
    hookSessions: new SessionRepository(db),
    adapters: registry.byCapability('events').flatMap((d) => d.events ?? []),
  };
  // 合成会话名单（编排 fork 提取）：主线程登记后全量推过来，drain 侧即焚。
  parentPort?.on('message', (msg: { type?: string; ids?: string[] }) => {
    if (msg?.type === 'synthetic-sessions' && Array.isArray(msg.ids)) {
      replaceSyntheticSessions(msg.ids);
    }
  });
  const attempts = new Map<string, number>();
  const tick = (): void => {
    try {
      const records = drainInboxOnce(deps, attempts);
      if (records.length > 0) parentPort?.postMessage(records);
    } catch (e) {
      console.error('[weave] inbox drain failed:', e);
    }
  };
  tick(); // 覆盖「server 恢复但用户没触发任何 hook」的场景
  // 不可 unref：worker 线程里没有别的 ref 句柄，unref 的定时器不阻止事件循环
  // 退出——worker 会在第一 tick 后静默死掉（表现为「积压只被爆冲一遍，之后
  // inbox 只涨不消、dashboard 再无事件」）。生命周期由主线程 terminate 掌控。
  setInterval(tick, data.tickMs ?? INBOX_TICK_MS);

  // 拉取式采集与 inbox 同线程：入库仍是这一条连接、一串同步事务——
  // 两个 tick 不会在 BEGIN/中间插进来（insertMany 是单次同步调用）。
  const logDeps: LogPollDeps = {
    projects,
    hookEvents: deps.hookEvents,
    hookSessions: deps.hookSessions,
    adapters: deps.adapters,
    logsDir: getLogsDir(),
    sources: registry.byCapability('logs').flatMap((d) => d.logs ?? []),
  };
  let polling = false;
  const tickLogs = (): void => {
    if (polling) return;
    polling = true;
    void pollLogsOnce(logDeps)
      .then((records) => {
        if (records.length > 0) parentPort?.postMessage(records);
      })
      .catch((e) => console.error('[weave] log poll failed:', e))
      .finally(() => {
        polling = false;
      });
  };
  if (logDeps.sources.length > 0) {
    tickLogs();
    setInterval(tickLogs, LOGS_TICK_MS);
  }
}
