import type { CommandsSurface, MessagingSurface, RewindSurface } from '@weavecode/harness';
import { isHarness, type Harness } from '@weavecode/core';
import { readJsonLedger } from '../../db/json-ledger.js';
import type { HookEventRepository } from '../../repositories/hook-events.js';
import type { ProjectRepository } from '../../repositories/projects.js';
import type { SessionRepository } from '../../repositories/sessions.js';
import type { SessionTerminal } from '../../daemon/opener.js';
import type { HookEventBus } from '../bus.js';
import type { HeadlessRunner, SpawnLike } from '../headless-runner.js';
import type { PeerRequestLike } from './peer.js';

export type MessageMode = 'prompt' | 'inject' | 'headless' | 'auto';

/** 发起方（仅信封渲染用，管道不记录来源）。 */
export type MessageFromKind = 'dashboard' | 'session';

/**
 * 投递来源（与 fromKind 正交的第二个维度；fromKind 只答信封抬头，答不出
 * 「编排投的」和「人投的」）。manual（缺省）= 人投（自然回合）；其余三源
 * 投出的消息会**诱导目标会话的下一回合**——登记见 `takeInduction`。
 */
export type MessageOrigin = 'manual' | 'orchestration' | 'extension' | 'plugin' | 'goal';

/** 管道消息状态：pending 只活在 promptbox 文件，其余在内存注册表。 */
export type PipeStatus =
  | 'pending' // promptbox 文件里（仅 prompt 通道）
  | 'delivering' // prompt 中继/终端注入在途
  | 'running' // headless 回合在途
  | 'injected' // inject 已写 outbox（fire-and-forget 完成）
  | 'delivered' // prompt 已送达
  | 'succeeded'
  | 'failed'
  | 'timeout'; // headless 终态（内存驻留）

/** 随 prompt 投递的图（上传件引用；路径 = 落盘件的绝对路径，harness 合成引用形态）。 */
export interface MessageAttachment {
  id: string;
  name: string;
  mediaType: string;
  path: string;
}

/** 管道消息（内存态；发号 = uuid，全生命周期稳定）。 */
export interface PipeMessage {
  id: string;
  sessionId: string;
  /** **用户原文**（回执比对、气泡文案都用它）；投递出去的文本是它经 harness
   *  `attach.composePrompt` 合成的形态（带附件时追加引用），见 `wireTextOf`。 */
  text: string;
  /** 随附文件（空/缺省 = 纯文本消息）。 */
  attachments?: MessageAttachment[];
  mode: MessageMode;
  /** 单向注入（手动面：无接收方会话，中继载荷带「无需回复」注记）；编排域不置。 */
  oneWay?: boolean;
  /** 发送人强制层② 终端（层序收窄成只剩它，且重发沿用）。 */
  forceTerminal?: boolean;
  /** prompt 通道的实际落法（socket 直投 / 宿主队列 / 中继 / 终端 send-text）。 */
  via?: 'socket' | 'queue' | 'relay' | 'terminal';
  /** 投递回执：会话自己的 UserPromptSubmit 与本文匹配上了（真到达，非「已交给」）。 */
  acked?: boolean;
  /** 回执命中的那条开轮事件 id：对话面据此把投递行精确挂到它的气泡上（比比对
   *  原文可靠——重发只补的那记回车提交的是整个输入框，投递行记的原文与实际提交
   *  的文本可以不一样）。 */
  ackedEventId?: number | null;
  /** 终态落定时刻（在途视图驻留窗口的起点；在途态无值）。 */
  settledAt?: string | null;
  /** 「已执行」时刻（observer 字段，投递器自己不写）：消息触发的回合被宿主收尾
   *  的正面确认——编排/扩展引擎在 idle 消费 pending 的那一拍回写（`markCompleted`）。
   *  与 `acked`（已受理）是两个粒度：acked = 宿主收到 prompt，completed = 回合跑完。
   *  非编排投递（手动面 / MCP 直发）没有消费者回写它——只能等 2h 陈滞否证。 */
  completedAt?: string;
  /** 本条 = 该会话暂停闸的成因（未回执 / 投递失败）；重发或回执清除。 */
  stalled?: boolean;
  /** 闸自动清除本行的时刻（只给「已发出却没回执」那种成因行）：到点行消失、队列续排。
   *  web 拿它走倒计时。 */
  releaseAt?: string | null;
  /** 超窗未回执（闸到点）：行保留、呈「疑似未送达、可重发」——不清除，回执迟到时
   *  照常认领退场（2026-11-29 实测：层② CR 被吞回执迟到数分钟，删行导致气泡孤悬）。 */
  stale?: boolean;
  /** 判死而没投出去（会话进程不在、三层全无通路）：`failed` 的成因，web 据此出中文说明。 */
  reason?: 'offline';
  /** 实际投递通道（auto 落定后回填；pending = 尚未裁决成通道）。 */
  channel: 'prompt' | 'inject' | 'headless' | null;
  status: PipeStatus;
  output?: string | null;
  error?: string | null;
  at: string;
}

/** 终端 send-text 兜底通道（层②）：TerminalBackend 能力面的消费侧形状。 */
export interface PromptTerminal {
  /** 通道可用性（同步声明；装配侧随 settings 终端后端能力变化，能力矩阵取用）。 */
  available(): boolean;
  /** 可注入 pane（id / 标题 / 工作目录；取不到的字段为 null）。 */
  listPanes(): Promise<Array<{ id: string; title: string | null; cwd: string | null }>>;
  /**
   * 终端定位（hook 旁路上报的 pane env → pane id，**含存在性校验**：解析不出、
   * mux 或 pane 已不在 = null）。可缺省（老装配/无定位能力的终端 = 恒回落标题+cwd）。
   */
  locatePane?(env: Record<string, string>): Promise<string | null>;
  /**
   * 会话自己名下的 Runtime Host pane（web 实例绑定）：pane env 缺席时的定位兜底
   * ——daemon 刚重启（env 表空）或 env 被旧冲突清掉的 web 会话仍能关闭/击键。
   * 可缺省（无 headless 宿主的装配 = 恒 null）。多开取后到者（与挤掉闸同一裁决）。
   */
  paneOfSession?(sessionId: string): string | null;
  /**
   * 会话 → 所在可见屏幕（会话列表分块的数据面）。可缺省（无枚举能力的终端 =
   * 恒空表，那些会话不分组）；env 表批量进出（后端一次枚举摊平全部会话）。
   */
  locateScreens?(
    envs: Record<string, Record<string, string>>,
  ): Promise<Record<string, SessionTerminal | null>>;
  /** 往 pane 注入一段 prompt（原文 + 提交键）。 */
  sendText(paneId: string, text: string): Promise<void>;
  /**
   * 带图投递的剪贴板通道（可缺省；`attach.terminalImagePaste` 声明了键序的
   * harness 才有实现方）：逐张「剪贴板=图片路径 → 粘贴键」让宿主把图吃进
   * 临时 images 目录（输入框变 `[Image #N]` 占位），正文走 text（不含路径行），
   * 收尾提交。缺席 = 回落 sendText 的路径行粘贴（外部终端通道，宿主同样认）。
   */
  pasteImages?(
    paneId: string,
    images: readonly { path: string; mediaType: string; name: string }[],
    text: string,
  ): Promise<void>;
  /** 裸键序注入（作答的选项键 / 中断的 ESC：模态框只吃键盘，不吃粘贴文本）。 */
  sendKeys(paneId: string, keys: string): Promise<void>;
  /**
   * 读 pane 可视屏文本（旁路会话读屏通道用）；可缺省（无读屏能力的装配 = 恒
   * null，侧问入口对读屏 harness 置灰）。
   */
  getPaneText?(paneId: string): Promise<string | null>;
  /** 关掉这个 pane（会话生命周期收尾）；无通道的后端明确拒绝。 */
  closePane(paneId: string): Promise<void>;
}

export interface MessageDelivererDeps {
  sessions: SessionRepository;
  projects: ProjectRepository;
  /** harness 归属判定用：目标会话最新事件的 source（与 open-terminal 同口径）。 */
  hookEvents: HookEventRepository;
  bus?: HookEventBus;
  /** 共享无头执行核（与 ResumeRunner 同实例 = 跨域同会话并发闸；中继经合成键不占目标会话闸）。 */
  headless?: HeadlessRunner;
  /** 测试注入的 spawn 实现；缺省经 HeadlessRunner 用 node:child_process.spawn。 */
  spawnImpl?: SpawnLike;
  /** 测试注入的强杀实现。 */
  killImpl?: (pid: number) => void;
  /** harness 可执行覆盖（测试用）；缺省环境变量，再缺省 spec.bin。 */
  bin?: string;
  /** 无头回合超时（毫秒）；缺省 HeadlessRunner 默认 300s。 */
  timeoutMs?: number;
  /** prompt 中继超时（毫秒）；**缺省 0 = 不设超时**——投递的等待发生在目标
   *  会话内（忙则等它下一拍 tool round 取走），设上限会把正常投递误判 timeout。 */
  relayTimeoutMs?: number;
  /** hooks 根目录（测试注入）；缺省 hooksRoot()。 */
  hooksDir?: string;
  /** 能力面访问器（测试注入）；缺省 surfaces.ts 模块级 registry。 */
  surfaceFor?: (harness: Harness) => MessagingSurface;
  /** 回退面访问器（测试注入）；缺省 surfaces.ts 模块级 registry。 */
  rewindSurfaceFor?: (harness: Harness) => RewindSurface | null;
  /** 命令面访问器（测试注入）；缺省 surfaces.ts 模块级 registry——命令形态的
   *  触发符表由它答（`/` 斜杠命令、`!` bash 模式），投递闸按它分流回执窗口。 */
  commandsFor?: (harness: Harness) => CommandsSurface | null;
  /** 层② 终端 send-text 通道（装配侧按 TerminalBackend 能力注入；缺省无兜底）。 */
  terminal?: PromptTerminal;
  /** 冲洗节流：同一会话两次投递之间的最小间隔（毫秒）；缺省 1000。Claude Code 对
   *  同一会话的快速突发会在**发送侧**拒收（见 docs/plan/session-orchestration.md）。 */
  flushGapMs?: number;
  /** 终态驻留窗口（毫秒）；缺省 60s——delivered/injected/succeeded 短时留在在途
   *  视图展示 via/acked，过后消失（failed/timeout/暂停闸成因常驻）。 */
  visibleTtlMs?: number;
  /** 未回执闸窗口（毫秒）；缺省 30s——prompt 送达后没等到 UPS 回执即暂停该会话
   *  的队列冲洗（防继续向 Held/Refused 的会话灌消息），手动重发或回执解除。 */
  ackStallMs?: number;
  /** 闸自动解除窗口（毫秒）；缺省 90s——闸挂着而回执永远不来（消息其实丢了）时，
   *  队列不能就此停到天荒地老：到点把成因行落成 failed（`unacked`）并续排。 */
  ackStallReleaseMs?: number;
  /** 斜杠命令等回执的短窗口（毫秒）；缺省 5s——过了仍无 UPS 即按内建命令收。 */
  commandAckGraceMs?: number;
  /** 重发补回车后等会话记录的窗口（毫秒）；缺省 5s——等满仍无记录才整条重投。 */
  resendAckWaitMs?: number;
  /** 中断后读屏确认的等待（毫秒）；缺省 1.2s——没看到「已中断」就补一记 Ctrl+C。 */
  interruptVerifyMs?: number;
  /** 最后一条 assistant 输出（时刻 + output tokens；effort 确认框判据用，缺省 = 判不出不摆面）。 */
  lastAssistantOutput?: (sessionId: string) => { at: string; outputTokens: number } | null;
  /** 会话当前档位（effort 确认框判据：档位没变不弹框）。 */
  currentEffort?: (sessionId: string) => string | null;
  /** 该会话此刻是否挂着阻塞式模态框（questions 槽；QuestionTracker 是唯一实现）。
   *  模态框在场时层② 的文本与回车会被它吃掉：投出去只换来一条「已发出却没回执」
   *  的假送达，回车还可能替用户按下某个选项。缺省 = 不判（测试与无 tracker 装配）。 */
  blockedByQuestion?: (sessionId: string) => boolean;
  /** 会话存活图（测试注入）；缺省合并图（claude 注册表 + codex 锁探针缓存）——
   *  同两个引擎（watch/sequence）的取法：判不动的会话一律「查不到」，不猜。 */
  livenessOf?: () => Map<string, boolean>;
  /** 读屏通道的回答落库（codex 侧问）：按 (sessionId, question) 找到待答行直更。
   *  缺省 = 无落库（读屏取到的回答只发帧不存档）。 */
  sideAnswerStore?: { answerById(sessionId: string, question: string, answer: string): void };
  /** 会话转录路径（`SessionProbe` 答）；回退点列表从转录生成，缺省 = 只能读屏。 */
  transcriptPathOf?: (sessionId: string) => string | null;
  /**
   * 联邦跨机分流（F1）：`peer:<name>/<sessionId>` 目标的路由表——按 peer 名解析
   * 出对端端点与 per-peer token；返回 null = 没这台 peer（404）。缺省 = 无联邦
   * 装配（peer 目标一律 404）。
   */
  peerRoute?: (peerName: string) => {
    peerId: string;
    host: string;
    port: number;
    fingerprint: string | null;
    token: string;
  } | null;
  /** 联邦出站实现（测试注入）；缺省 daemon/federation-client 的 https+TOFU 通道。 */
  peerRequestImpl?: PeerRequestLike;
  /**
   * 未建档实例解析（懒建档宿主，agy 先例）：sessionId 是 instanceId 的占位会话
   * 尚无库行与 hook 事件，send() 的三道闸（行 / harness 面 / pane）按库行查全会
   * 落空 → 404「Session not found」。解析到活实例（running/starting、未绑
   * harnessSessionId）= 会话存在，harness 归属与 pane 定位从实例账取事实。
   * 返回 projectId + harness；缺省 = 不解析（会话只存在于库行）。
   */
  unboundInstanceOf?: (sessionId: string) => { projectId: number; harness: Harness } | null;
}

/** send() 入参（路由层已做 zod 形状校验）。 */
export interface SendInput {
  toSessionId: string;
  text: string;
  mode: MessageMode;
  fromKind: MessageFromKind;
  /** 投递来源（诱导回合登记的依据；缺省 manual = 人投）。 */
  origin?: MessageOrigin;
  fromSessionId?: string | null;
  /** 单向注入（手动面置 true：无接收方会话）；编排域省略 = 双向对话保留。 */
  oneWay?: boolean;
  /** 强制层② 终端 send-text（手动面下拉选的通道）：跳过直投与中继——宿主把
   *  终端击键当用户输入，另外两层都是「另一个会话发的」。 */
  forceTerminal?: boolean;
  /** 随附文件（已落盘的上传件）；目标 harness 的 `attach` 面不收该类型即 409。 */
  attachments?: readonly MessageAttachment[];
  /** 请求到达时刻（路由层在拉起会话之前记下）：排队/展示/回执复核统一用它，
   *  不让自动拉起耗时把发送时间推后。 */
  at?: string;
}

/** send() 返回：ok 由路由映射 200，否则 status 即 HTTP 码（502/503 = 跨机分支
 *  的对端不可达 / 本机无传输层；本地分支不出这两档）。 */
export type SendResult =
  | { ok: true; messageId: string; status: PipeStatus; message: PipeMessage }
  | { ok: false; status: 400 | 404 | 409 | 502 | 503; error: string };

/** answer() 返回（作答不建消息条目，无 messageId）。 */
export type AnswerResult = { ok: true } | { ok: false; status: 400 | 404 | 409; error: string };

/** 通道现况：ready = 现在就能投；unknown = 判不动（终端只剩标题/cwd 回落，被动面看不出来）。 */
export interface ChannelState<R extends string> {
  status: 'ready' | 'unavailable' | 'unknown';
  reason: R | null;
}

/** 会话级投递诊断（`diagnose` 返回值；只含布尔与枚举，无凭据值）。 */
export interface SessionDeliveryDiagnosis {
  /** 存活三态（同 `pidAliveOf` 口径：判不动 = null）。 */
  alive: boolean | null;
  inbox: ChannelState<'no-mechanism' | 'no-credentials' | 'auth-token-required'>;
  queue: ChannelState<'no-mechanism'>;
  relay: ChannelState<'no-mechanism' | 'no-peer-name'>;
  terminal: ChannelState<'no-backend' | 'no-pane-env' | 'pane-env-conflict'>;
  /** 该会话有没有上报过 pane 定位 env。 */
  paneEnvReported: boolean;
  /** 队列里压着的行数。 */
  pending: number;
  /** 暂停闸是否已置（未回执超窗 / 投递失败）。 */
  stalled: boolean;
}

/** 通道裁决结果：mode=auto 落到实际通道后才存在。 */
export type ResolvedChannel = 'prompt' | 'inject' | 'headless';

/** 自续冲洗的最小间隔（回执到达后接下一拍不该是同步连发）。 */
export const FLUSH_GAP_MS = 1_000;

/** 终态驻留窗口与未回执闸的缺省时长（见 deps 同名注入位）。 */
export const VISIBLE_TTL_MS = 60_000;
/** UPS 回执是宿主提交后即时产生的：半分钟等不到就不是「慢」而是「没进去」。 */
export const ACK_STALL_MS = 30_000;
/** 斜杠命令等回执的短窗口：内建命令永远不发 UPS，skill/插件命令 ~0.6s 就报。
 *  过了这个窗口还没回执 = 内建命令，按已送达收（不布防未回执闸）。 */
export const COMMAND_ACK_GRACE_MS = 5_000;

/** 回执比对的最短文本（防「ok」这类短消息误配到别的在途条目）。 */
export const ACK_MIN_TEXT = 8;

/** 重发补回车后等会话记录的窗口与轮询间隔（回执通常 1–2s 内到）。 */
export const RESEND_ACK_WAIT_MS = 5_000;
export const RESEND_ACK_POLL_MS = 250;

/** 同一 pane 定位的让位窗口：前持有者静默超过这个时长，后到者才接管（fork 继承同一
 *  env 时，旧会话还在跑就不让位——照投只会打进别人的终端）。 */
export const PANE_CLAIM_HANDOVER_MS = 120_000;

/** 中断后读屏确认的等待（宿主把「已中断」摆上屏通常 <0.3s，留一拍余量）。 */
export const INTERRUPT_VERIFY_MS = 1_200;
/** 屏上「已中断」的判据（宿主文案 `Interrupted · What should Claude do instead?`）。 */
export const INTERRUPTED_SCREEN = /interrupted/i;
/** 屏上「回合已收尾」的判据：宿主状态行的 `· done`（回合跑着的时候这里是
 *  spinner）。输入框（❯）当不了判据——跑着的时候它也常驻（可以边跑边排队输入）。 */
export const DONE_SCREEN = /· done/;
/** 证据只认屏**尾部**这几行：`get-text` 会把回滚一起带出来，历史轮次的
 *  `Interrupted` 挂在上面——整屏匹配会让梯子第一记就被旧文案骗停。 */
export const SCREEN_TAIL_LINES = 12;
/** 兜底那几记的读屏等待（首记用 `interruptVerifyMs`）：它们只是补刀，快一点试。 */
export const INTERRUPT_FALLBACK_VERIFY_MS = 600;
/** 等 inbox 凭据就位的轮询间隔（编排域「到达前启动 + socket 就绪」）。 */
export const INBOX_READY_POLL_MS = 250;
/** 取「最近一条最终输出」往前回看几条事件：空回合（没有最终输出）要能跳过。 */
export const TURN_OUTPUT_LOOKBACK = 5;

/** 刚删掉的队列行 id 保留多少条（冲洗的「先读盘 → 逐条投递」竞态闸，见 dismissedIds）。 */
export const DISMISS_GUARD_MAX = 200;

/** pane 定位 env 落盘文件名（放 `<dataDir>/hooks/` 下，与 inbox 凭据同目录同口径）。 */
export const PANE_ENVS_FILE = 'pane-envs.json';
export const PENDING_ORIGINS_FILE = 'pending-origins.json';
export const INDUCTIONS_FILE = 'inductions.json';
export const PIPE_MEMORY_FILE = 'pipe-memory.json';

/** socket 比较键：统一斜杠、win 压大小写（同 mux 两形分隔符的既有口径）。 */
export function normalizeSocketKey(raw: string | undefined): string | null {
  if (!raw) return null;
  const s = raw.replace(/\\/g, '/');
  return process.platform === 'win32' ? s.toLowerCase() : s;
}
/** 起点等到被认领的窗口：起完会话没人发消息 / rollout 采集失效就过期释放，不常驻。 */
export const PENDING_ORIGIN_TTL_MS = 15 * 60_000;

/** 起点候选（weave 起会话的 spawn 回执）：sessionId 事后才知道（宿主自己生成），
 *  先按 (harness, projectId) 排队，ingest 侧认领。 */
export interface PendingOrigin {
  harness: Harness;
  projectId: number;
  env: Record<string, string>;
  at: string;
}

/** 读盘上的起点候选：缺失 / 坏文件 / 值形不对一律视同没有；顺手剪过期。 */
export function readPendingOrigins(file: string): PendingOrigin[] {
  try {
    const parsed: unknown = readJsonLedger(file);
    if (!Array.isArray(parsed)) return [];
    const out: PendingOrigin[] = [];
    for (const item of parsed) {
      if (typeof item !== 'object' || item === null) continue;
      const o = item as Partial<PendingOrigin>;
      if (
        !isHarness(o.harness) ||
        typeof o.projectId !== 'number' ||
        typeof o.env !== 'object' ||
        o.env === null ||
        typeof o.at !== 'string'
      ) {
        continue;
      }
      const env: Record<string, string> = {};
      for (const [k, v] of Object.entries(o.env)) if (typeof v === 'string' && v) env[k] = v;
      if (Object.keys(env).length === 0) continue;
      out.push({ harness: o.harness, projectId: o.projectId, env, at: o.at });
    }
    return out.filter((o) => Date.now() - Date.parse(o.at) < PENDING_ORIGIN_TTL_MS);
  } catch {
    return [];
  }
}

/** 读盘上的 pane 定位 env：缺失 / 坏文件 / 值不是字符串表一律视同没有（靠 hook 事件补回来）。 */
export function readPaneEnvs(file: string): Record<string, Record<string, string>> {
  const parsed: unknown = readJsonLedger(file);
  if (typeof parsed !== 'object' || parsed === null) return {};
  const out: Record<string, Record<string, string>> = {};
  for (const [sessionId, value] of Object.entries(parsed)) {
    if (typeof value !== 'object' || value === null) continue;
    const env: Record<string, string> = {};
    for (const [key, v] of Object.entries(value)) if (typeof v === 'string' && v) env[key] = v;
    if (Object.keys(env).length > 0) out[sessionId] = env;
  }
  return out;
}

/** 读盘上的诱导登记：缺失 / 坏文件 / 值不是有限数一律视同没有。 */
export function readInductions(file: string): Record<string, number> {
  const parsed: unknown = readJsonLedger(file);
  if (typeof parsed !== 'object' || parsed === null) return {};
  const out: Record<string, number> = {};
  for (const [sessionId, v] of Object.entries(parsed as Record<string, unknown>)) {
    if (typeof v === 'number' && Number.isFinite(v)) out[sessionId] = v;
  }
  return out;
}

/** 读盘上的管道内存账（memory 行 + stalled + awaitingAck 一档）；坏形状整档丢弃。 */
export function readPipeMemory(file: string): {
  memory: PipeMessage[];
  stalled: Record<string, { messageId: string; reason: 'unacked' | 'failed' }>;
  awaitingAck: Record<string, string>;
} {
  const o = readJsonLedger<Record<string, unknown>>(file);
  if (!o || typeof o !== 'object') return { memory: [], stalled: {}, awaitingAck: {} };
  const memory = Array.isArray(o.memory) ? (o.memory as PipeMessage[]) : [];
    const stalled: Record<string, { messageId: string; reason: 'unacked' | 'failed' }> = {};
    if (o.stalled && typeof o.stalled === 'object') {
      for (const [k, v] of Object.entries(o.stalled as Record<string, unknown>)) {
        const e = v as { messageId?: unknown; reason?: unknown } | null;
        if (
          e &&
          typeof e.messageId === 'string' &&
          (e.reason === 'unacked' || e.reason === 'failed')
        ) {
          stalled[k] = { messageId: e.messageId, reason: e.reason };
        }
      }
    }
    const awaitingAck: Record<string, string> = {};
    if (o.awaitingAck && typeof o.awaitingAck === 'object') {
      for (const [k, v] of Object.entries(o.awaitingAck as Record<string, unknown>)) {
        if (typeof v === 'string') awaitingAck[k] = v;
      }
    }
    return { memory, stalled, awaitingAck };
}
