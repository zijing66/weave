import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { readJsonLedger, writeJsonLedger } from '../db/json-ledger.js';
import { isHarness, type Harness, RUNTIME_INSTANCE_ENV } from '@weavecode/core';
import {
  commandModeAt,
  turnOutputOf,
  type CommandInputMode,
  type CommandsSurface,
  type MessagingSurface,
  type MessageMeta,
  type PromptRelaySpec,
  type RewindPoint,
  type RewindSurface,
  type SideQuestionSpec,
} from '@weavecode/harness';
import type { HookEventRepository } from '../repositories/hook-events.js';
import type { ProjectRepository } from '../repositories/projects.js';
import type { SessionRepository } from '../repositories/sessions.js';
import { isImageMediaType } from '../repositories/uploads.js';
import { commandsSurfaceFor, messagingSurfaceFor, rewindSurfaceFor } from '../surfaces.js';
import { pidAliveOf } from '../daemon/claude-liveness.js';
import { combinedLivenessOf } from '../daemon/liveness.js';
import type { SessionTerminal } from '../daemon/opener.js';
import type { HookEventBus } from './bus.js';
import { HeadlessRunner, type SpawnLike } from './headless-runner.js';
import { hooksRoot } from './mirror.js';
import { INBOX_TARGETS_FILE, InboxSocketRegistry, deliverViaInboxSocket } from './inbox-socket.js';
import {
  AckGate,
  promptHashOf,
  promptMatchesMessage,
  stripSpace,
} from './delivery/ack-gate.js';
import {
  ANSWER_ATOM,
  ANSWER_ATOM_GAP_MS,
  ANSWER_TEXT,
  CTRL_B,
  CTRL_C_KITTY,
  ENTER,
  ESC,
  ESC_KITTY,
  MODEL_NAME,
  SHIFT_TAB,
  effortCommand,
  effortLevelsOf,
  locateTerminalPane,
  modelCommand,
  sessionKeysTarget,
} from './delivery/keys.js';
import { hasImages, isLongPrompt, settleDelivered, spawnOnce, terminalImagePasteOf, wireTextOf } from './delivery/channels.js';
import {
  deliverHeadless as deliverHeadlessIn,
  deliverInject as deliverInjectIn,
  resolveChannel as resolveChannelIn,
} from './delivery/send.js';
import {
  appendQueueEntry,
  failOffline as failOfflineIn,
  failQueuedOffline as failQueuedOfflineIn,
  sessionJudgedDead as sessionJudgedDeadIn,
} from './delivery/queue.js';
import { runRelay as runRelayIn, type RelayDeps } from './delivery/relay.js';
import type { PeerRequestLike } from './delivery/peer.js';
import { parsePeerTarget } from './delivery/peer.js';
import {
  RewindPanels,
  type RewindCommitResult,
  type RewindOpenResult,
  type RewindPrepareResult,
} from './delivery/rewind.js';
import {
  listFailedCounts as listFailedCountsIn,
  listInflightCounts as listInflightCountsIn,
  listVisible as listVisibleIn,
  sessionTerminals as sessionTerminalsIn,
} from './delivery/views.js';
import {
  readPromptbox,
  removePromptboxBySession,
  removePromptboxEntries,
  scanQueuedSessionIds,
  type PromptboxEntry,
} from './promptbox.js';

/**
 * 消息域投递器（消息域重塑：纯递送管道，非记录系统）——消息不落任何 DB 行，
 * 唯一归宿是目标会话自己的转录；weave 仅投递前短暂持有：
 *
 *   prompt  → 层①-a 会话本地 inbox socket 直投（harness 声明才可用；手动面排除）
 *             层① 原生 peer 消息中继（claude SendMessage，经受限 headless 进程）
 *             层② 终端 send-text 兜底（无原生机制的 harness；TerminalBackend 通道）
 *             层③ promptbox 队列（`<dataDir>/hooks/promptbox/<shard>.jsonl`，送达即删行）
 *   inject  → outbox 顺延注入（fire-and-forget，随目标会话下一拍 hook 事件送达）
 *   headless → 无头强制回合（running → 终态）
 *   auto    → turnOpen 忙 → inject（绝不无头抢占）；闲 → headless
 *
 * 内存态注册表只放「pending 之后」的消息（投递中 / headless 在途 / 终态结果）；
 * pending 只存在于 promptbox 文件。重启即丢 headless 终态 = 显式高级选项的
 * 已文档代价。通道规格全部来自 MessagingSurface 能力面，本类不含 harness 硬编码。
 *
 * 层③ 只收「还有可能送达」的行：三层全无通路且目标已判死（claude 注册表
 * `pidAlive === false`）时**不入队**，落 failed + `reason: 'offline'`（web 出中文
 * 说明）——死会话的队列行永远不会被取走，排在那里只是骗人。判不动（null）不猜，
 * 照旧入队。
 *
 * **同一会话严格按发送顺序投递**（顺序即真相：到达顺序错乱比慢一拍更糟）：
 * 队头还压着（上一条终端投递没回执 / 队列有积压 / 泵在推进）时新消息只入队尾，
 * 由冲洗泵一条条推进；终端层把一条贴进输入框后必须等它的 UPS 回执才发下一条
 * ——再贴一份会在同一个框里叠成一段，两条消息并成一条提交（直投/中继不压：
 * 交出去即进入会话自己的队列，会话按序处理）。
 *
 * send() 校验失败同步返回错误码；成功立即返回（inject 已落 outbox，headless
 * 「已启动」，prompt 视层可用性返回 delivering/pending），终态经回调后台落定，
 * 绝不 throw 出 send()。
 */

/** 投递模式（路由入参；auto = 裁决后落 inject/headless）。 */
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
}

/** send() 返回：ok 由路由映射 200，否则 status 即 HTTP 码（502/503 = 跨机分支
 *  的对端不可达 / 本机无传输层；本地分支不出这两档）。 */
export type SendResult =
  | { ok: true; messageId: string; status: PipeStatus; message: PipeMessage }
  | { ok: false; status: 400 | 404 | 409 | 502 | 503; error: string };

/** answer() 返回（作答不建消息条目，无 messageId）。 */
export type AnswerResult = { ok: true } | { ok: false; status: 400 | 404 | 409; error: string };

/** 通道现况：ready = 现在就能投；unknown = 判不动（终端只剩标题/cwd 回落，被动面看不出来）。 */
interface ChannelState<R extends string> {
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
type ResolvedChannel = 'prompt' | 'inject' | 'headless';

/** 中继进程的工作目录：中性 cwd，避开项目 hooks（spike 实测防幽灵事件）。 */

/** 自续冲洗的最小间隔（回执到达后接下一拍不该是同步连发）。 */
const FLUSH_GAP_MS = 1_000;

/** 终态驻留窗口与未回执闸的缺省时长（见 deps 同名注入位）。 */
const VISIBLE_TTL_MS = 60_000;
/** UPS 回执是宿主提交后即时产生的：半分钟等不到就不是「慢」而是「没进去」。 */
const ACK_STALL_MS = 30_000;
/** 闸到点自动解除——排队的消息等不起十分钟；用户也随时能手动清掉成因行。 */
const ACK_STALL_RELEASE_MS = 90_000;
/** 斜杠命令等回执的短窗口：内建命令永远不发 UPS，skill/插件命令 ~0.6s 就报。
 *  过了这个窗口还没回执 = 内建命令，按已送达收（不布防未回执闸）。 */
const COMMAND_ACK_GRACE_MS = 5_000;

/** 回执比对的最短文本（防「ok」这类短消息误配到别的在途条目）。 */
const ACK_MIN_TEXT = 8;

/** 重发补回车后等会话记录的窗口与轮询间隔（回执通常 1–2s 内到）。 */
const RESEND_ACK_WAIT_MS = 5_000;
const RESEND_ACK_POLL_MS = 250;

/** 同一 pane 定位的让位窗口：前持有者静默超过这个时长，后到者才接管（fork 继承同一
 *  env 时，旧会话还在跑就不让位——照投只会打进别人的终端）。 */
const PANE_CLAIM_HANDOVER_MS = 120_000;

/** 中断后读屏确认的等待（宿主把「已中断」摆上屏通常 <0.3s，留一拍余量）。 */
const INTERRUPT_VERIFY_MS = 1_200;
/** 屏上「已中断」的判据（宿主文案 `Interrupted · What should Claude do instead?`）。 */
const INTERRUPTED_SCREEN = /interrupted/i;
/** 屏上「回合已收尾」的判据：宿主状态行的 `· done`（回合跑着的时候这里是
 *  spinner）。输入框（❯）当不了判据——跑着的时候它也常驻（可以边跑边排队输入）。 */
const DONE_SCREEN = /· done/;
/** 证据只认屏**尾部**这几行：`get-text` 会把回滚一起带出来，历史轮次的
 *  `Interrupted` 挂在上面——整屏匹配会让梯子第一记就被旧文案骗停。 */
const SCREEN_TAIL_LINES = 12;
/** 中断键梯子缺省档（claude 口径，`interruptKeys` 未声明的 harness 用它）：
 *  Kitty 协议的 Esc（真实按键形态）→ 裸 ESC（没开该协议的宿主）→ Ctrl+B
 *  （工具执行窗口里也能直接落 Interrupted，纯控制字节、任何协议下无歧义）。
 *  详见 `interrupt` 的注释；声明了 `interruptKeys` 的 harness 以面为准。 */
const INTERRUPT_KEYS: readonly string[] = [ESC_KITTY, ESC, CTRL_B];
/** 兜底那几记的读屏等待（首记用 `interruptVerifyMs`）：它们只是补刀，快一点试。 */
const INTERRUPT_FALLBACK_VERIFY_MS = 600;
/** 提交确认探针：层② 贴完正文等这么久再读屏（宿主消化 paste/附件要一两拍），
 *  CR 被吞时正文尾片段还挂在输入行。 */
const SUBMIT_PROBE_DELAY_MS = 2_000;
/** 重试循环的补键间隔（首拍仍等 DELAY；此后每拍都重验状态与读屏再补）。 */
const SUBMIT_PROBE_RETRY_MS = 2_500;
/** 补键后的复读确认等待（宿主消化 CR、把正文挪出输入行要一两拍）。 */
const SUBMIT_PROBE_VERIFY_MS = 1_200;
/** 探针判据用正文尾的多少个字符（屏宽折行会让长正文对不上全量，尾部片段足够认）。 */
const SUBMIT_PROBE_TAIL_CHARS = 40;
/** 输入行前缀（宿主 TUI 的 prompt 符）：探针只认挂在这行上的正文。 */
const SUBMIT_PROMPT_PREFIX = '❯';
/** 旁路面板关闭验证：打 ESC 后等宿主消化一拍再复读屏（比照 SUBMIT_PROBE_VERIFY）。 */
const SIDE_CLOSE_VERIFY_MS = 600;
/** effort 确认框的缓存热窗（宿主 prompt cache TTL 5m；超出即视为冷、不弹框）。 */
const EFFORT_CONFIRM_CACHE_TTL_MS = 5 * 60_000;

/** 探针判据用尾片段：归一空白后取尾部（屏上折行/装饰只差空白，比对不受影响）。 */
export function promptTailOf(text: string): string {
  return text.replace(/\s+/g, ' ').trim().slice(-SUBMIT_PROBE_TAIL_CHARS);
}

/** 输入行判据：`❯` 行起、剥尽全部空白后认包含——`endsWith` 会被输入行下方的
 *  分隔线/状态栏顶掉（2026-11-29 实测：正文明明挂着、结尾永远轮不到它，探针
 *  永不补 CR）；折行断口归一后也无差。已提交态（正文在 ❯ 上方、❯ 行为空）
 *  依旧不含片段、不误命中。 */
export function screenTailMatches(screen: string, tail: string): boolean {
  if (!tail) return false;
  const lines = screen.split('\n');
  const start = lines.findIndex((l) => l.includes(SUBMIT_PROMPT_PREFIX));
  if (start < 0) return false;
  const squashed = stripSpace(lines.slice(start).join(' '));
  return squashed.includes(stripSpace(tail));
}

/** 宿主把超长粘贴折叠成摘要块的屏上特征（折叠后全文尾巴不在屏上，
 *  `screenTailMatches` 必然对不上——但「正文在框、待提交」仍是事实）。 */
const PASTE_FOLD_RE = /\+\s*\d+\s+lines?|\[Pasted text/i;

/**
 * 折叠态判据：屏上找不到正文尾、但 `❯` 行起挂着一枚 paste 折叠摘要 = 超长正文
 * 在输入框里等着提交。此刻补 CR 与人手那一下等价；正文不在框（真已提交）时
 * ❯ 行是空的、不会带摘要——两个状态可分，绝不盲打。
 */
export function screenPasteFolded(screen: string): boolean {
  const lines = screen.split('\n');
  const start = lines.findIndex((l) => l.includes(SUBMIT_PROMPT_PREFIX));
  if (start < 0) return false;
  return PASTE_FOLD_RE.test(lines.slice(start).join('\n'));
}

/** 等 inbox 凭据就位的轮询间隔（编排域「到达前启动 + socket 就绪」）。 */
const INBOX_READY_POLL_MS = 250;

/** 补一记提交 CR（带图 paste 后用；通道没了就放弃，交给未回执闸）。 */
async function terminalSendCr(terminal: PromptTerminal | null, paneId: string): Promise<void> {
  try {
    await terminal?.sendKeys(paneId, '\r');
  } catch {
    // 补打失败不落 failed：文本已在框里，未回执闸会接手
  }
}

/** 取「最近一条最终输出」往前回看几条事件：空回合（没有最终输出）要能跳过。 */
const TURN_OUTPUT_LOOKBACK = 5;

/** 判死落定时的技术性成因（用户可见的中文说明在 web，经 `reason` 标记译出）。 */

/** 刚删掉的队列行 id 保留多少条（冲洗的「先读盘 → 逐条投递」竞态闸，见 dismissedIds）。 */
const DISMISS_GUARD_MAX = 200;

/**
 * 作答键序白名单（安全闸）：逐个**原子**验形态——作答面不能变成任意键序注入
 * 通道（键序若打进已关的模态框会漏进输入框执行）。原子要么是宿主的键（选项
 * 序号 / Tab / 回车 / 下移 / 预览面的 `n` 备注键），要么是自定义输入行的文本
 * （无控制字符——CR/LF/ESC 混进来就成了任意键序注入，不只是打字）。原子表本身
 * 由 harness 规格拼装（选项 keys / textFocus / textTail），这里只验形态。
 */

/**
 * 命令形态的回执语义（触发符表归能力面，见 `CommandsSurface.inputModes`）：
 * 宿主内建命令（`/compact`、`/model`…）与 bash 模式由宿主自己执行、**不发
 * UserPromptSubmit**，而 skill/插件命令会把敲的那行原样报一条 UPS（实测 0.6s）。
 * 故不能一律当「无回执」收——统一走 `armCommandAck` 的短窗口：UPS 先到就正常
 * 核销，窗口过期还没来就按已执行收。
 */

/** pane 定位 env 落盘文件名（放 `<dataDir>/hooks/` 下，与 inbox 凭据同目录同口径）。 */
const PANE_ENVS_FILE = 'pane-envs.json';
const PENDING_ORIGINS_FILE = 'pending-origins.json';
const INDUCTIONS_FILE = 'inductions.json';
const PIPE_MEMORY_FILE = 'pipe-memory.json';

/** socket 比较键：统一斜杠、win 压大小写（同 mux 两形分隔符的既有口径）。 */
function normalizeSocketKey(raw: string | undefined): string | null {
  if (!raw) return null;
  const s = raw.replace(/\\/g, '/');
  return process.platform === 'win32' ? s.toLowerCase() : s;
}
/** 起点等到被认领的窗口：起完会话没人发消息 / rollout 采集失效就过期释放，不常驻。 */
const PENDING_ORIGIN_TTL_MS = 15 * 60_000;

/** 起点候选（weave 起会话的 spawn 回执）：sessionId 事后才知道（宿主自己生成），
 *  先按 (harness, projectId) 排队，ingest 侧认领。 */
interface PendingOrigin {
  harness: Harness;
  projectId: number;
  env: Record<string, string>;
  at: string;
}

/** 读盘上的起点候选：缺失 / 坏文件 / 值形不对一律视同没有；顺手剪过期。 */
function readPendingOrigins(file: string): PendingOrigin[] {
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
function readPaneEnvs(file: string): Record<string, Record<string, string>> {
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
function readInductions(file: string): Record<string, number> {
  const parsed: unknown = readJsonLedger(file);
  if (typeof parsed !== 'object' || parsed === null) return {};
  const out: Record<string, number> = {};
  for (const [sessionId, v] of Object.entries(parsed as Record<string, unknown>)) {
    if (typeof v === 'number' && Number.isFinite(v)) out[sessionId] = v;
  }
  return out;
}

/** 读盘上的管道内存账（memory 行 + stalled + awaitingAck 一档）；坏形状整档丢弃。 */
function readPipeMemory(file: string): {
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

/** 写入即记账的 Map（本文件管道账落盘用；AckGate 经引用改写同样触发）。 */
class PersistedMap<K, V> extends Map<K, V> {
  constructor(
    private readonly onChanged: () => void,
    entries?: readonly (readonly [K, V])[],
  ) {
    super(entries);
  }
  override set(key: K, value: V): this {
    super.set(key, value);
    this.onChanged();
    return this;
  }
  override delete(key: K): boolean {
    const had = super.delete(key);
    if (had) this.onChanged();
    return had;
  }
  override clear(): void {
    super.clear();
    this.onChanged();
  }
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** 读屏通道的节拍（实测标定）：键序间隔、面板切换稳定窗、轮询间隔与预算。 */
const SIDE_STEP_GAP_MS = 300;
const SIDE_PANEL_SETTLE_MS = 1_500;
const SIDE_POLL_INTERVAL_MS = 1_000;
const SIDE_POLL_BUDGET_MS = 120_000;

export class MessageDeliverer {
  private readonly headless: HeadlessRunner;
  private readonly hooksDir: string;
  /** 读屏通道的回答落库（codex = /side；缺省无——回答只发帧不存档）。 */
  private readonly sideAnswerStore?: { answerById(sessionId: string, question: string, answer: string): void };
  /** 内存态注册表（pending 之后的生命周期）。落盘见 persistPipeMemory。 */
  private readonly memory = new PersistedMap<string, PipeMessage>(() => this.persistPipeMemory());
  /** memory 落盘比较基线（值没变不重写）。 */
  private persistedPipeMemory = '';
  /** 有队列行的会话（ingest 冲洗守卫 + 刷新器探活索引；构造时从磁盘重建）。 */
  private readonly queuedSessions: Set<string>;
  /** 会话 inbox 直投目标（hook 旁路上报，落 `<dataDir>/hooks/inbox-targets.json` 0600）。 */
  private readonly inboxSockets: InboxSocketRegistry;
  /**
   * 会话所在终端 pane 的定位 env（hook 旁路上报）。落
   * `<dataDir>/hooks/pane-envs.json` 0600——**只解 daemon 自己的重启**：pane 活在
   * 会话终端里，重启不动它；不落盘的话重启后要等下一次 hook 事件才认回 pane，而
   * 长时间没动静的会话根本等不到，于是从终端分组里掉出去。
   */
  private readonly paneEnvs: Map<string, Record<string, string>>;
  /**
   * 定位已撤销的会话（会话退出）：pane env 已删、这轮扫描也探不到它，而拓扑
   * 合并契约是「缺席 = 保留上次分块」——不显式报 null，旧分块会永远留在快照里。
   * sessionTerminals() 报完即焚；会话再发事件（resume）会重新 notePaneEnv。
   */
  private readonly revokedPaneEnvs = new Set<string>();
  /**
   * sessionId → 占着同一 pane 定位的另一个会话（fork 继承同一份 env）：有值 =
   * 这个会话的终端定位不可信，投递/击键一律如实拒绝，绝不打进别人的终端。
   * 只在内存：重启后由下一个事件重新裁决（窗口内可能漏一次，可接受）。
   */
  private readonly paneEnvConflicts = new Map<string, string>();
  /**
   * 实例 id → 它名下 claude 进程的 pid（hook env 的 `CLAUDE_PID`，与宿主注册表
   * 同源）。双开挤掉闸认「哪个活 pid 是自己的」只有这一个信源：实例的 osPid 是
   * PTY 子进程，与注册表 pid 永远不等。env 翻到外部终端后仍按实例记住。
   */
  private readonly instanceClaudePids = new Map<string, number>();
  /** 上次落盘的 pane env（hook 每次事件都上报，值没变就不重写盘）。 */
  private persistedPaneEnvs: string;
  /**
   * 起点候选（weave 起会话的 spawn 回执）。paneEnvSource='launch' 的 harness
   * （codex）hook env 系统性失真，pane 定位改信这里——sessionId 事后才知道
   * （宿主自己生成），先按 (harness, projectId) 排队，ingest 侧认领（FIFO）。
   * 落盘同 pane-envs：只解 daemon 自己的重启。
   */
  private pendingOrigins: PendingOrigin[];
  private persistedPendingOrigins: string;
  /** 已排自续冲洗的会话（防重复排拍）。 */
  private readonly flushScheduled = new Set<string>();
  /**
   * 诱导回合登记（sessionId → 登记时刻）：非 manual 来源的投递经 `send` 的
   * **outbox 写入单点**登记——这是全仓唯一的登记咽喉（四源穷举：编排投递 /
   * 编排拉起 / 扩展端点 / 插件 outbox；后两源批 2b 接入，本批只留位）。
   * **一次性核销**：被诱导会话首次 Stop（`consumeInduction`）即摘除，不依赖
   * 时间窗——超窗（编排陈滞 2h 那类）首轮也不再误判自然回合。
   */
  private readonly inductions: Map<string, number>;
  /**
   * 正在冲洗的会话（重入闸：异步冲洗 + 多条触发源，防同批行被投两次）。值是这一拍
   * 的令牌——强制移除卡住的那一行要就地解除泵闸，旧拍醒来时不能顺手把新拍的闸也
   * 删掉（两拍并行 = 同一行被投两次）。
   */
  private readonly flushing = new Map<string, symbol>();
  /** 队列暂停闸（sessionId → 成因消息）：未回执超窗 / 投递失败即置；重发或回执解除。 */
  private readonly stalled = new PersistedMap<string, { messageId: string; reason: 'unacked' | 'failed' }>(
    () => this.persistPipeMemory(),
  );
  /**
   * 队头在等回执（sessionId → 消息 id）：层② 终端把一条贴进输入框后，下一条必须
   * 等它的 UPS 才发——再贴一份会在同一个框里叠成一段，两条消息并成一条提交。
   * 直投/中投不压（交出去即入会话自己的队列，会话按序处理）。
   */
  private readonly awaitingAck = new PersistedMap<string, string>(() => this.persistPipeMemory());
  /**
   * 刚删掉的队列行 id：冲洗「先把队列读进内存、再逐条投递」——这中间被删的行
   * 仍在手里那一批里，靠它跳过（否则删掉的消息照样发出去）。只兜这一个窗口，
   * 故只留最近 `DISMISS_GUARD_MAX` 条。
   */
  private readonly dismissedIds = new Set<string>();
  /** 回执闸 + 暂停闸（判定与计时逻辑在 delivery/ack-gate.ts，状态仍在本类）。 */
  private readonly gate: AckGate;
  /** `/rewind` 面板驱动（宿主模态界面的读屏 + 打键状态机）。 */
  private readonly rewindPanels = new RewindPanels({
    target: (sessionId, action) => this.sessionKeysTarget(sessionId, action),
    pickerOf: (sessionId) => this.rewindSurfaceOf(sessionId)?.picker ?? null,
    pointsOf: (sessionId) => this.rewindPointsOf(sessionId),
  });

  /** 未建档实例解析面（读端点会话归属闸与 send() 共用同一工厂——start.ts 装配
   *  经它把闸挂到 WeaveServerDeps，不再复制第二份实例账查法）。 */
  get unboundInstanceOf(): MessageDelivererDeps['unboundInstanceOf'] {
    return this.deps.unboundInstanceOf;
  }

  constructor(private readonly deps: MessageDelivererDeps) {
    this.headless =
      deps.headless ?? new HeadlessRunner({ spawnImpl: deps.spawnImpl, killImpl: deps.killImpl });

    this.hooksDir = deps.hooksDir ?? hooksRoot();
    this.sideAnswerStore = deps.sideAnswerStore;
    // 直投凭据落盘：**只解 daemon 自己的重启**（凭据活在会话进程里，重启不动它），
    // 会话自己重启/resume 换了 socket 靠下一次 hook 事件覆盖（连不上即回落）。
    this.inboxSockets = new InboxSocketRegistry(join(this.hooksDir, INBOX_TARGETS_FILE));
    const loadedPaneEnvs = readPaneEnvs(join(this.hooksDir, PANE_ENVS_FILE));
    this.paneEnvs = new Map(Object.entries(loadedPaneEnvs));
    this.persistedPaneEnvs = JSON.stringify(loadedPaneEnvs);
    this.pendingOrigins = readPendingOrigins(join(this.hooksDir, PENDING_ORIGINS_FILE));
    this.persistedPendingOrigins = JSON.stringify(this.pendingOrigins);
    this.inductions = new Map(Object.entries(readInductions(join(this.hooksDir, INDUCTIONS_FILE))));
    // 管道内存账恢复（memory 行 + stalled + awaitingAck）：重启用户新在途视图不丢。
    // 已落定（settledAt 非 null）的行不恢复——驻留窗口只是展示语义，重启即退场。
    const loadedPipe = readPipeMemory(join(this.hooksDir, PIPE_MEMORY_FILE));
    for (const msg of loadedPipe.memory) {
      if (msg?.id && typeof msg === 'object' && !msg.settledAt) this.memory.set(msg.id, msg);
    }
    for (const [sessionId, entry] of Object.entries(loadedPipe.stalled)) {
      this.stalled.set(sessionId, entry);
    }
    for (const [sessionId, messageId] of Object.entries(loadedPipe.awaitingAck)) {
      this.awaitingAck.set(sessionId, messageId);
    }
    this.persistedPipeMemory = this.pipeMemoryJson();
    // 重启前在途的层② prompt：探针协程随旧进程死了——重启即重新布防（ pane 重定位
    // + 同一套正面证据循环），「已发出未回执」不再因重启漏补（2026-11-25 实测）。
    // delivering 也纳入：投递后 2s 内就重启的话行还没落成 delivered（2026-11-26
    // 实测：布防拍撞上重启窗，正文进框后无人补 CR）。探针每拍自验状态，行若
    // 已终态会自然退出。
    const releaseMs = deps.ackStallReleaseMs ?? ACK_STALL_RELEASE_MS;
    for (const msg of this.memory.values()) {
      // 恢复的 delivering 行 = 投递协程随旧进程死了（2026-11-30 实测：投递拍撞上
      // tsx watch 重启窗，行永远停在「投递中」、还占着 awaitingAck 闸把该会话
      // 队列永久冻住）。探针窗口（能认出框中正文并补 CR）过后仍未回执 → 落
      // delivered + stale（疑似未送达、可重发），并释放回执闸。
      if (msg.status === 'delivering' && msg.acked !== true) {
        const timer = setTimeout(() => this.settleRestoredDelivery(msg.id), releaseMs + 5_000);
        timer.unref?.();
      }
      if (msg.via !== 'terminal' || (msg.status !== 'delivered' && msg.status !== 'delivering')) {
        continue;
      }
      // 已 acked 的 delivering 行不补 CR（正文已进会话），但要收尾成 delivered
      //（探针/ack-gate 都够不着它的时序盲区：回执落在重启窗里，协程死了没人落定）。
      if (msg.acked === true) {
        if (msg.status === 'delivering') {
          const done: PipeMessage = { ...msg, status: 'delivered', settledAt: new Date().toISOString() };
          this.memory.set(msg.id, done);
          this.armAckWatch(done);
        }
        continue;
      }
      void this.rearmSubmitProbe(msg);
    }
    this.queuedSessions = scanQueuedSessionIds(this.hooksDir);
    this.gate = new AckGate(
      { awaitingAck: this.awaitingAck, stalled: this.stalled, memory: this.memory },
      {
        ackStallMs: deps.ackStallMs ?? ACK_STALL_MS,
        ackStallReleaseMs: deps.ackStallReleaseMs ?? ACK_STALL_RELEASE_MS,
        commandAckGraceMs: deps.commandAckGraceMs ?? COMMAND_ACK_GRACE_MS,
      },
      { emit: (m) => this.bus(m as Parameters<HookEventBus['emit']>[0]) },
      (sessionId, text) => this.commandModeOf(sessionId, text) !== null,
    );
    this.gate.onAutoRelease = (sessionId, messageId) => {
      // 层② 行到点落 stale（回执没来 = 很可能那记 CR 被吞、正文还压在输入框里）：
      // 探针窗结束时曾认「读不到证据就不补」——这里给最后一记兜底：正文若在框，
      // 一记 CR 直接救活（UPS 核销）；不在框，空框 CR 无副作用。与提交确认探针
      // 同源（等价于人手重发按钮那一下），不是新的自动补打场景。
      const msg = this.memory.get(messageId);
      if (msg && msg.via === 'terminal' && msg.status === 'delivered' && msg.acked !== true && msg.mode === 'prompt') {
        void this.rearmSubmitProbe(msg);
      }
      this.scheduleFlushContinuation(sessionId);
    };
  }

  /**
   * 裁决表（规格顺序）：session 404 → harness 无法判定 400 → 按模式落通道
   * （auto 忙闲 / prompt 层可用性）→ 通道不支持 409+reason → 无项目 400/404 →
   * headless 被占 409。通过后发号、广播 message.created 并立即投递。
   */
  async send(input: SendInput): Promise<SendResult> {
    // 跨机分流（D8 MessageRouter 特例，F1）：目标形如 `peer:<peerName>/<sessionId>`
    // 且不在本地 sessions → 查 peer 表按名解析 → 转发对端 /federation/call inject。
    // 只在明确给出 peer 目标时走远程，不做模糊匹配；对端拒绝/不可达如实报错。
    if (input.toSessionId.startsWith('peer:')) {
      return this.sendToPeer(input);
    }
    // 未建档实例（懒建档宿主占位会话，sessionId = instanceId）：无库行无事件，
    // harness 归属从实例账取；projectId 同源。有实例行就继续走通道裁决。
    const unbound = this.deps.unboundInstanceOf?.(input.toSessionId) ?? null;
    const session = this.deps.sessions.getBySessionId(input.toSessionId);
    if (!session && !unbound) return { ok: false, status: 404, error: 'Session not found' };

    const surface = unbound
      ? this.deps.surfaceFor?.(unbound.harness) ?? messagingSurfaceFor(unbound.harness)
      : this.surfaceOfSession(input.toSessionId);
    if (!surface) {
      return { ok: false, status: 400, error: 'Session has no hook events to determine its harness' };
    }

    // 附件随 prompt 的对齐面归 harness（`attach`）：哪些类型收、怎么引用都由它答
    const attachments: MessageAttachment[] = input.attachments ? [...input.attachments] : [];
    if (attachments.length > 0) {
      if (!surface.attach) return { ok: false, status: 409, error: 'This harness cannot receive attachments' };
      if (attachments.some((a) => isImageMediaType(a.mediaType)) && !surface.attach.kinds.includes('image')) {
        return { ok: false, status: 409, error: 'This harness cannot receive images' };
      }
      if (attachments.some((a) => !isImageMediaType(a.mediaType)) && !surface.attach.kinds.includes('file')) {
        return { ok: false, status: 409, error: 'This harness cannot receive file attachments' };
      }
    }

    const channel = this.resolveChannel(input.mode, input.toSessionId, surface);
    if (typeof channel !== 'string') return { ok: false, status: 409, error: channel.reason };

    // 所有通道都需要项目：inject 用 token 分片 outbox，headless 用 path 做 cwd，
    // prompt 用 token 分片 promptbox + 层② 的 pane cwd 匹配。
    const projectId = session?.projectId ?? unbound?.projectId ?? null;
    if (projectId == null) {
      return { ok: false, status: 400, error: 'Session is not bound to a project' };
    }
    const project = this.deps.projects.getById(projectId);
    if (!project) return { ok: false, status: 404, error: 'Project not found' };

    if (channel === 'headless' && this.headless.isBusy(input.toSessionId)) {
      return { ok: false, status: 409, error: 'Session already has a running run' };
    }

    const meta: MessageMeta = {
      fromLabel: input.fromKind === 'session' ? `session ${input.fromSessionId ?? 'unknown'}` : input.fromKind,
      at: new Date().toISOString(),
      mode: channel,
    };
    const entry: PipeMessage = {
      id: randomUUID(),
      sessionId: input.toSessionId,
      text: input.text,
      ...(attachments.length > 0 ? { attachments } : {}),
      mode: input.mode,
      oneWay: input.oneWay === true,
      ...(input.forceTerminal === true ? { forceTerminal: true } : {}),
      channel,
      status: 'pending',
      at: meta.at,
    };
    // 队头还压着（等回执 / 有积压 / 泵在推进）→ 只能排到队尾：越过前面那条先投，
    // 到达顺序就和发送顺序不一致了（带图走终端、纯文本走直投在同一秒里就撞上）。
    const queuedAhead = channel === 'prompt' && this.blockedAhead(entry.sessionId);
    if (queuedAhead) {
      this.queueEntry(entry, project.token);
      this.scheduleFlushContinuation(entry.sessionId);
    }
    const result = queuedAhead
      ? { ok: true as const, messageId: entry.id, status: 'pending' as const, message: entry }
      : channel === 'inject'
        ? this.deliverInject(entry, project.token, meta, surface)
        : channel === 'headless'
          ? this.deliverHeadless(entry, project.path, meta, surface)
          : await this.deliverPrompt(
              entry,
              // 占位会话无库行：pane 定位只用到 id/title 两字段，合成之
              //（title null = 跳过标题启发式，直接走 paneOfSession 实例锚）。
              session ?? { sessionId: input.toSessionId, title: null },
              project,
              surface,
            );
    // 诱导登记（outbox 写入单点，唯一咽喉）：非 manual 来源的成功投递都会让
    // 目标会话出一个回合——登记它，天然回合判定据此豁免（一次性核销）。
    if (result.ok && (input.origin ?? 'manual') !== 'manual') {
      this.registerInduction(input.toSessionId);
    }
    // created 广播放在**在途状态建立之后**：它同时是派生面（在途角标推送）的重算
    // 依据，早发会让刚进在途的消息漏一拍（投递中的消息不上角标）。
    this.bus({
      kind: 'message.created',
      messageId: entry.id,
      sessionId: entry.sessionId,
      mode: entry.mode,
      at: entry.at,
    });
    return result;
  }

  /** 管道消息现查（内存态；sequence 引擎 / 路由回显用）。 */
  getMessage(id: string): PipeMessage | null {
    return this.memory.get(id) ?? null;
  }

  /**
   * 「已执行」回写（observer；编排/扩展引擎在 idle 消费 pending 的那一拍调用）：
   * 记下 completedAt 并把 settledAt 刷到当下——在途视图的驻留窗口从这一拍重新起算，
   * 「已执行」这一落定值得多留一拍给人看。幂等（已回写不重写）、行不在内存即
   * no-op（defer 占位等非管道发号查不到；行已被 dismiss/TTL 清掉也就无处可写）。
   */
  markCompleted(messageId: string): boolean {
    const msg = this.memory.get(messageId);
    if (!msg || msg.completedAt) return false;
    this.memory.set(messageId, {
      ...msg,
      completedAt: new Date().toISOString(),
      settledAt: new Date().toISOString(),
    });
    return true;
  }

  /**
   * 状态现查（GET /sessions/:id/messages/:messageId/status 的数据面）：内存态优先，
   * 其次队列行——pending 只活在 promptbox 文件里（内存 map 从未持有它），两处都
   * 没有 = null（404）。历史在转录里，这条只答「投递管道上的事实」。
   */
  statusOf(sessionId: string, messageId: string): PipeMessage | null {
    const msg = this.memory.get(messageId);
    if (msg && msg.sessionId === sessionId) return msg;
    const session = this.deps.sessions.getBySessionId(sessionId);
    if (session?.projectId == null) return null;
    const project = this.deps.projects.getById(session.projectId);
    if (!project) return null;
    const entry = readPromptbox(this.hooksDir, project.token).find(
      (e) => e.id === messageId && e.sessionId === sessionId,
    );
    if (!entry) return null;
    return {
      id: entry.id,
      sessionId,
      text: entry.text,
      ...(entry.attachments && entry.attachments.length > 0
        ? { attachments: [...entry.attachments] }
        : {}),
      mode: 'prompt',
      oneWay: entry.oneWay === true,
      ...(entry.forceTerminal === true ? { forceTerminal: true } : {}),
      channel: 'prompt',
      status: 'pending',
      at: entry.at,
    };
  }

  /**
   * 跨机分支（F1）：peer 目标 → 对端 /federation/call inject（inject-only，D8）。
   * 路由表查不到 = 404；对端拒绝按 HTTP 映射（403→409 拒绝、502 前缺省）。
   * 远程消息不进本地管道（没有本地会话行可挂），同步等对端回执——202 算送达。
   */
  private async sendToPeer(input: SendInput): Promise<SendResult> {
    const parsed = parsePeerTarget(input.toSessionId);
    if (!parsed) return { ok: false, status: 400, error: 'Malformed peer target (expect peer:<name>/<sessionId>)' };
    const route = this.deps.peerRoute?.(parsed.peerName);
    if (!route) return { ok: false, status: 404, error: `Unknown peer: ${parsed.peerName}` };
    const request =
      this.deps.peerRequestImpl ??
      // 缺省 = 真 https+TOFU 通道：动态 import（hooks 层保持无传输依赖，同
      // nodemailer 的旁路载入手法）。测试注入 mock 走显式 peerRequestImpl。
      ((await import('../daemon/federation-client.js')).peerRequest as PeerRequestLike);
    if (!request) return { ok: false, status: 503, error: 'Federation transport unavailable' };
    try {
      const res = await request(
        { host: route.host, port: route.port, fingerprint: route.fingerprint },
        {
          method: 'POST',
          path: '/federation/call',
          token: route.token,
          body: {
            service: 'inject',
            params: {
              sessionId: parsed.sessionId,
              text: input.text,
              fromPeerName: parsed.peerName,
            },
          },
        },
      );
      if (res.status === 404) return { ok: false, status: 404, error: 'Peer rejected the call (unknown service)' };
      if (res.status === 403) return { ok: false, status: 409, error: 'Peer refused the call (token invalid — re-pair)' };
      if (res.status >= 400) return { ok: false, status: 502, error: `Peer call failed: HTTP ${res.status}` };
      return {
        ok: true,
        messageId: randomUUID(),
        status: 'delivered',
        message: {
          id: randomUUID(),
          sessionId: input.toSessionId,
          text: input.text,
          mode: 'inject',
          channel: 'inject',
          status: 'delivered',
          settledAt: new Date().toISOString(),
          at: new Date().toISOString(),
        },
      };
    } catch (err) {
      return { ok: false, status: 502, error: `Peer unreachable: ${err instanceof Error ? err.message : String(err)}` };
    }
  }

  /**
   * 诱导登记（`send` 内部调用；供拉起路径与批 2b 的扩展/插件两源复用）。
   * 幂等：重复登记只刷新时刻（仍是一次核销）。
   */
  registerInduction(sessionId: string): void {
    this.inductions.set(sessionId, Date.now());
    this.persistInductions();
  }

  /**
   * 消费一次诱导登记（一次性核销）：有登记即 true 并当场摘除——被诱导会话的
   * 首个 Stop 不再是自然回合；之后（哪怕超窗很久）的 Stop 照常按自然回合判。
   * 无登记 = false（自然回合）。
   */
  consumeInduction(sessionId: string): boolean {
    const had = this.inductions.has(sessionId);
    this.inductions.delete(sessionId);
    if (had) this.persistInductions();
    return had;
  }

  /**
   * 在途视图（GET /sessions/:id/messages）：promptbox 待递送 ∪ 内存态——
   * 在途（delivering/running）与 failed/timeout/暂停闸成因常驻；delivered/
   * injected/succeeded 在驻留窗口（visibleTtlMs）内展示 via/acked，过后消失
   * （历史在目标会话自己的转录里）。例外 = **已送达还没回执**的：过了窗口也留着，
   * 它就是「还没落进对话」，等回执或未回执闸落定再说。
   */
  listVisible(sessionId: string): PipeMessage[] {
    return listVisibleIn(
      this.deps,
      this.hooksDir,
      this.memory,
      sessionId,
      this.deps.visibleTtlMs ?? VISIBLE_TTL_MS,
      (text) => this.commandModeOf(sessionId, text) !== null,
    );
  }

  /** 该会话是否有队列行（ingest 冲洗守卫，O(1)）。 */
  hasQueued(sessionId: string): boolean {
    return this.queuedSessions.has(sessionId);
  }

  /** 拉起成功那一拍的冲洗踢脚：不等 15s 兜底/下一条事件，队列立即试递。 */
  kickFlush(sessionId: string): void {
    void this.flushSession(sessionId);
  }

  /**
   * 在途计数（sessionId → 条数）：队列 pending（未送达）∪ 内存 delivering/running
   * （在飞）。会话行角标用——终态（injected/delivered/succeeded/…）不计。
   */
  listInflightCounts(): Map<string, number> {
    return listInflightCountsIn(this.hooksDir, this.memory);
  }

  /** 常驻失败行计数（sessionId → 条数）：会话行错误角标用。 */
  listFailedCounts(): Map<string, number> {
    return listFailedCountsIn(this.memory);
  }

  /** 层② 终端 send-text 通道是否装配（能力矩阵 prompt 列合成用）。 */
  hasTerminalChannel(): boolean {
    return this.terminalChannel() != null;
  }

  /**
   * prompt 通道可用性（与投递层序同口径）：宿主队列 || 层① 原生中继 || 层② 终端
   * send-text 兜底——能力矩阵 prompt 列的唯一派生点，调用方不自排。
   */
  static promptChannelOf(surface: MessagingSurface, terminalChannel: boolean): boolean {
    return surface.queuedPrompt !== null || surface.prompt !== null || terminalChannel;
  }

  /**
   * 自续冲洗：本轮投出去过（有进展）但队列仍有行 → 隔一拍继续，直到排空。
   * 只有「有进展」才续（通道不可用时不续，避免热循环）；沿用节流间隔作拍长。
   */
  private scheduleFlushContinuation(sessionId: string): void {
    if (this.flushScheduled.has(sessionId)) return;
    this.flushScheduled.add(sessionId);
    const timer = setTimeout(() => {
      this.flushScheduled.delete(sessionId);
      void this.flushSession(sessionId);
    }, this.deps.flushGapMs ?? FLUSH_GAP_MS);
    timer.unref?.();
  }

  /** 等回执的那条已经落地（回执到 / 失败 / 行没了）→ 撤防，返回 true。 */
  private ackGateOpen(sessionId: string): boolean {
    return this.gate.open(sessionId);
  }

  /**
   * 队头是否还压着：上一条终端投递没回执 / 队列有积压 / 泵正在推进。
   * 是 → 新消息只能排到队尾；不是 → 立刻投（低延迟路径）。
   */
  private blockedAhead(sessionId: string): boolean {
    if (!this.ackGateOpen(sessionId)) return true;
    return this.queuedSessions.has(sessionId) || this.flushing.has(sessionId);
  }

  /**
   * hook 旁路上报的会话 inbox 目标（内存态；socket 空 = 该会话此刻不可直投）。
   * token 只在此存活，不落库、不进 UI、不写日志。
   */
  noteInboxSocket(sessionId: string, target: { socket: string; token: string | null } | null): void {
    this.inboxSockets.set(sessionId, target);
  }

  /**
   * 等会话的 inbox 凭据就位（投递方刚把会话拉起来时用）：凭据由会话自己的 hook
   * 进程随首个事件旁路上报，故按内存态轮询、到点即放弃。**只问有没有、不真连**
   * ——连不连得上由 `tryInboxDeliver` 现试现回落。机制缺席（无 `promptInbox`）或
   * 该平台要求 token 而凭据里没有 → 立刻 false，白等没有意义。
   */
  async awaitInboxReady(sessionId: string, timeoutMs: number): Promise<boolean> {
    const spec = this.surfaceOfSession(sessionId)?.promptInbox ?? null;
    if (!spec) return false;
    const ready = (): boolean => {
      const target = this.inboxSockets.get(sessionId);
      return !!target && (!spec.requiresAuthOn(process.platform) || !!target.token);
    };
    const deadline = Date.now() + timeoutMs;
    while (!ready()) {
      if (Date.now() >= deadline) return false;
      await new Promise((resolve) => setTimeout(resolve, INBOX_READY_POLL_MS));
    }
    return true;
  }

  /**
   * 会话最近一条「说出口的结论」（每轮收尾事件上带的最终输出，跳过空回合）：
   * 编排边「带上游输出」取用。只读既有 `hook_events`，不新落任何东西；读不到 → null。
   */
  lastTurnOutput(sessionId: string): { output: string; at: string } | null {
    const rows = this.deps.hookEvents.listBySession(sessionId, TURN_OUTPUT_LOOKBACK);
    for (let i = rows.length - 1; i >= 0; i--) {
      const row = rows[i]!;
      let payload: { raw?: unknown } | null = null;
      try {
        payload = JSON.parse(row.payload) as { raw?: unknown };
      } catch {
        continue;
      }
      const output = turnOutputOf(payload?.raw);
      if (output) return { output, at: row.createdAt };
    }
    return null;
  }

  /**
   * 该会话**在途未消费**的管道消息正文（扇入并置用，2026-11-12 裁决）：编排
   * fan-in「每到一条执行一次」的每次到达，其出边判断的证据除该边上游输出外，
   * 还应并置目标会话其余未消费投递的正文——多上游结论拼合判断，单边孤证不判。
   * 只读内存态（投递已送达等待回合完成），不扫文件/库。
   */
  pendingTextsOf(sessionId: string): string[] {
    const out: string[] = [];
    for (const msg of this.memory.values()) {
      if (msg.sessionId === sessionId && msg.text) out.push(msg.text);
    }
    return out;
  }

  /**
   * hook 旁路上报的会话 pane 定位 env（**每个 hook 事件覆盖刷新**：会话换 pane /
   * resume 到新窗口后，下一次事件就把定位改过来，与 inbox 凭据同一自愈口径）。
   *
   * **同一份 env 只归一个会话**：claude 的 fork 会让新会话继承旧会话的 pane env
   * （实测 pane 0 同时挂在 256de1f1 与 fork 出的 f59a061a 名下），照着投递就会把
   * 消息打进别人终端、而目标永远收不到。裁决 = 先到先得：前持有者还有活动就
   * 不让位（本会话记成冲突，投递/击键如实 409）；前持有者静默超过
   * `PANE_CLAIM_HANDOVER_MS` 才让位（那才是真的退出了）。
   */
  notePaneEnv(sessionId: string, env: Record<string, string>): void {
    const sig = JSON.stringify(env);
    const instanceId = env[RUNTIME_INSTANCE_ENV];
    const claudePid = Number(env['CLAUDE_PID']);
    if (instanceId && Number.isInteger(claudePid) && claudePid > 0) {
      this.instanceClaudePids.set(instanceId, claudePid);
    }
    for (const [other, otherEnv] of this.paneEnvs) {
      if (other === sessionId || JSON.stringify(otherEnv) !== sig) continue;
      const otherSeen = this.deps.sessions.getBySessionId(other)?.lastSeenAt;
      const quietMs = otherSeen ? Date.now() - Date.parse(otherSeen) : Number.POSITIVE_INFINITY;
      if (quietMs < PANE_CLAIM_HANDOVER_MS) {
        // 前持有者还活着：本会话不让位——env 不入表，避免把键打进别人的终端
        this.paneEnvs.delete(sessionId);
        this.paneEnvConflicts.set(sessionId, other);
        this.persistPaneEnvs();
        return;
      }
      this.paneEnvs.delete(other);
      this.revokedPaneEnvs.add(other);
    }
    this.paneEnvConflicts.delete(sessionId);
    this.paneEnvs.set(sessionId, env);
    this.revokedPaneEnvs.delete(sessionId); // 会话又活了（resume）：撤销作废
    this.persistPaneEnvs();
  }

  /** 该会话的终端定位是否被另一个会话占着（fork 继承同一 pane）；有值 = 不可投递。 */
  paneEnvConflictOf(sessionId: string): string | null {
    return this.paneEnvConflicts.get(sessionId) ?? null;
  }

  /** 该会话是否已有定位 env（false = 新会话，拓扑该即时对账一次）。 */
  paneEnvKnown(sessionId: string): boolean {
    return this.paneEnvs.has(sessionId);
  }

  /**
   * 该会话名下 web 实例自己的 claude 进程 pid（双开挤掉闸认「自己」用）：按实例
   * 记住的 CLAUDE_PID 为准，再用当前 pane env 补一份（重启后由首个事件恢复）。
   * 认不出 = 空表，调用方据此一律不下手。
   */
  claudePidsOfSession(sessionId: string, instanceIds: readonly string[]): number[] {
    const out = new Set<number>();
    for (const id of instanceIds) {
      const remembered = this.instanceClaudePids.get(id);
      if (remembered !== undefined) out.add(remembered);
    }
    const env = this.paneEnvs.get(sessionId);
    const envInstanceId = env?.[RUNTIME_INSTANCE_ENV];
    const pid = Number(env?.['CLAUDE_PID']);
    if (envInstanceId && instanceIds.includes(envInstanceId) && Number.isInteger(pid) && pid > 0) {
      out.add(pid);
    }
    return [...out];
  }

  /**
   * 按 Runtime 实例 id 反查 sessionId（headless new-session 的 title 认领用）：
   * hook 旁路上报的 env 带 WEAVE_INSTANCE_ID（spawn 注入），paneEnvs 里首个匹配
   * 即该实例的会话。找不到 = 还没上报（null，调用方再等）。
   */
  sessionIdOfInstance(instanceId: string): string | null {
    for (const [sessionId, env] of this.paneEnvs) {
      if (env[RUNTIME_INSTANCE_ENV] === instanceId) return sessionId;
    }
    return null;
  }

  /**
   * 按 spawn 回执的起点 env 反查 sessionId（new-session 的 title 认领用）：paneEnvs
   * 里的 env 与起点同源（claude = hook 旁路上报、codex = claimPendingOrigin 认领
   * 同一份 env）。**不整串比对**——同一 socket 两种分隔符形状（mux 实测坑），按
   * pane id 精确 + socket 归一（统一斜杠、win 压大小写）判等。找不到 = 还没上报
   * （null，调用方再等）。
   */
  sessionIdOfPaneEnv(env: Record<string, string>): string | null {
    const paneId = env['WEZTERM_PANE'];
    const socketKey = normalizeSocketKey(env['WEZTERM_UNIX_SOCKET']);
    if (paneId == null && socketKey == null) return null;
    for (const [sessionId, other] of this.paneEnvs) {
      if (paneId != null && other['WEZTERM_PANE'] !== paneId) continue;
      if (
        socketKey != null &&
        normalizeSocketKey(other['WEZTERM_UNIX_SOCKET']) !== socketKey
      ) {
        continue;
      }
      return sessionId;
    }
    return null;
  }

  /**
   * 记一条起点候选（weave 起会话的 spawn 回执）。只为 paneEnvSource='launch'
   * 的 harness 而来（调用侧闸）：'hook' 的 harness env 精确，起点只会引入过期源。
   */
  notePendingOrigin(origin: { harness: Harness; projectId: number; env: Record<string, string> }): void {
    this.pendingOrigins = this.pendingOrigins.filter(
      (o) => Date.now() - Date.parse(o.at) < PENDING_ORIGIN_TTL_MS,
    );
    this.pendingOrigins.push({ ...origin, at: new Date().toISOString() });
    this.persistPendingOrigins();
  }

  /**
   * 认领起点候选：首个 (harness, projectId) 匹配的 FIFO 条目即该会话的 pane 定位
   * （notePaneEnv 全语义——分组、层② 定位同一份数据）。没有匹配 no-op：手动开的
   * 会话没有起点，不分组（与现状持平，不猜）。
   */
  claimPendingOrigin(sessionId: string, harness: Harness, projectId: number): void {
    const i = this.pendingOrigins.findIndex(
      (o) => o.harness === harness && o.projectId === projectId,
    );
    if (i < 0) return;
    const [claimed] = this.pendingOrigins.splice(i, 1);
    this.notePaneEnv(sessionId, claimed!.env);
    this.persistPendingOrigins();
  }

  private persistPaneEnvs(): void {
    const next = JSON.stringify(Object.fromEntries(this.paneEnvs));
    if (next === this.persistedPaneEnvs) return;
    writeJsonLedger(join(this.hooksDir, PANE_ENVS_FILE), JSON.parse(next));
    this.persistedPaneEnvs = next;
  }

  private persistPendingOrigins(): void {
    const next = JSON.stringify(this.pendingOrigins);
    if (next === this.persistedPendingOrigins) return;
    writeJsonLedger(join(this.hooksDir, PENDING_ORIGINS_FILE), this.pendingOrigins);
    this.persistedPendingOrigins = next;
  }

  /** 诱导登记落盘（一次性核销语义保持：核销即从账删 + 落盘）；失败静默。 */
  private persistInductions(): void {
    writeJsonLedger(join(this.hooksDir, INDUCTIONS_FILE), Object.fromEntries(this.inductions));
  }

  private pipeMemoryJson(): string {
    return JSON.stringify({
      memory: [...this.memory.values()],
      stalled: Object.fromEntries(this.stalled),
      awaitingAck: Object.fromEntries(this.awaitingAck),
    });
  }

  /**
   * 已落定行的节流清扫：气泡已认领（ackedEventId 非空）的 delivered 行没有继续
   * 驻留的理由（对话在目标会话自己的转录里），留着只会让 pipe-memory.json 与每次
   * persist 全量重写越来越大。failed/timeout/常驻命令（无认领事件）不碰——那是
   * 在途视图的常驻语义。重发时由会话记录文件认领的行没有事件 id，但同样是
   * 「已回执的普通消息」，照常清扫。挂点 = persist 前（PersistedMap 写穿处顺带），
   * 2 分钟一拍。
   */
  private lastSettledSweep = 0;
  private sweepSettled(): void {
    const now = Date.now();
    if (now - this.lastSettledSweep < 120_000) return;
    this.lastSettledSweep = now;
    for (const [id, msg] of this.memory) {
      const acknowledged =
        msg.ackedEventId != null ||
        (msg.acked === true && this.commandModeOf(msg.sessionId, msg.text) === null);
      if (!msg.settledAt || now - Date.parse(msg.settledAt) < 5 * 60_000 || !acknowledged) continue;
      this.memory.delete(id);
    }
  }

  /**
   * 管道内存账落盘（memory 行 + stalled + awaitingAck → hooks 目录 pipe-memory.json，
   * 0600 原子写；memory/stalled/awaitingAck 是写入即记账的 PersistedMap，闸与直改
   * 都过这里）：daemon 重启后在途视图与暂停闸不丢。失败静默（内存态照常工作）。
   */
  private persistPipeMemory(): void {
    this.sweepSettled();
    const next = this.pipeMemoryJson();
    if (next === this.persistedPipeMemory) return;
    writeJsonLedger(join(this.hooksDir, PIPE_MEMORY_FILE), JSON.parse(next));
    this.persistedPipeMemory = next;
  }

  /**
   * 会话退出（`SessionEnd` 到达）：旁路事实随进程作废——inbox 凭据出盘（旧 socket
   * 已死，留着只会让下一次投递白试一轮）、pane 定位清（窗口随会话关）。**会话行与
   * 它的对话照常保留**（那是历史，不是旁路事实），所以不走 `forgetSession` 的删会话
   * 级联；压队的行此刻也已成死信 → 一并按 offline 落定（同 A 的口径）。
   *
   * `handoff` = 同一 TUI 里 `/resume` 换会话（`SessionEnd{reason:'resume'}`）：
   * 进程没死，pane 归接班会话——不关 pane（关掉就是杀掉刚 resume 出来的会话），
   * 并把此前被旧会话挡住的那个会话认作正主（同一份 env）。
   */
  sessionExited(sessionId: string, opts: { handoff?: boolean } = {}): void {
    this.inboxSockets.forget(sessionId);
    const env = this.paneEnvs.get(sessionId);
    this.paneEnvs.delete(sessionId);
    const blocked = [...this.paneEnvConflicts].filter(([, holder]) => holder === sessionId);
    if (opts.handoff) {
      // 被挡住的最新那个会话就是接班的（同一进程同一份 env）；旧会话退场不关窗。
      for (const [id] of blocked) this.paneEnvConflicts.delete(id);
      const successor = blocked[blocked.length - 1]?.[0];
      if (successor && env) {
        this.paneEnvs.set(successor, env);
        this.revokedPaneEnvs.delete(successor);
      }
    } else {
      // 持有者真退出：指向它的冲突随之失效——冲突只在被挡会话下一次上报 env 时
      // 重判，空闲会话可能永远没有下一次，留着就是永久 409。
      for (const [id] of blocked) this.paneEnvConflicts.delete(id);
      this.closePaneBestEffort(sessionId, env);
    }
    // 定位撤销要显式报给拓扑快照（sessionTerminals 回 null 摘出终端分组）：
    // 只删 env 的话，快照里上次扫到的分块按「缺席 = 保留」契约永远留着。
    this.revokedPaneEnvs.add(sessionId);
    this.persistPaneEnvs();
    this.awaitingAck.delete(sessionId); // 进程没了，这一条的回执再也不会到
    this.inductions.delete(sessionId); // 被诱导的回合不会再来了
    this.persistInductions();
    const session = this.deps.sessions.getBySessionId(sessionId);
    const project = session?.projectId == null ? null : this.deps.projects.getById(session.projectId);
    if (!project) return;
    const entries = readPromptbox(this.hooksDir, project.token).filter((e) => e.sessionId === sessionId);
    this.failQueuedOffline(
      sessionId,
      entries.filter((e) => !this.dismissedIds.has(e.id)),
    );
  }

  /**
   * 退出收尾顺带关 pane：宿主已随会话退出，pane 只剩空 shell——留着它 cwd 仍指
   * 项目根，落点复用把死 pane 计入「tab 总 pane 数」，攒满 6 格后新会话全被挤到
   * 新窗口。尽力而为：定位 env 缺失 / 通道没装 / 关失败（如宿主被用户手动关了）
   * 都静默放过——pane 清理不值得打断退出流程。
   */
  private closePaneBestEffort(
    sessionId: string,
    env: Record<string, string> | undefined,
  ): void {
    // 只按退场会话自己的 env 快照关：没有 env 就是「不知道它原来在哪」，不关。
    // （别借 locator 的实例兜底——绑定实例的收尾走 killInstancesOfSession。）
    if (!env) return;
    void (async () => {
      try {
        const terminal = this.terminalChannel();
        if (!terminal) return;
        const session = this.deps.sessions.getBySessionId(sessionId);
        const project =
          session?.projectId == null ? null : this.deps.projects.getById(session.projectId);
        if (!session || !project) return;
        // env 用快照喂定位（不写回共享 paneEnvs——那是「活着的世界」的账，退出
        // 的会话不能再冒头；sessionTerminals 的撤销报 null 会被重新报到的分块盖掉）
        const pane = await locateTerminalPane(terminal, new Map([[sessionId, env]]), session, project);
        if (pane) await terminal.closePane(pane.id);
      } catch {
        // pane 清理是锦上添花，任何失败静默
      }
    })();
  }

  /**
   * 会话 → 所在可见屏幕（会话列表分块的数据面）。旁路 env 与投递路径共用同一份
   * 缓存，不另采一次；后端没有反查能力 = 空表（那些会话不分组）。顺手摘掉已判死
   * 会话的 env：那是上一次见到它时的快照，它不会再来报一次，留着只会让死会话常占块头。
   */
  async sessionTerminals(): Promise<Record<string, SessionTerminal | null>> {
    const screens = await sessionTerminalsIn(
      this.deps,
      this.terminalChannel(),
      this.paneEnvs,
      () => this.persistPaneEnvs(),
      this.revokedPaneEnvs,
    );
    // 同上口径再加一条：持有者已被判死却没发 SessionEnd（被 kill）时，指向它的
    // 冲突一并失效——冲突只在被挡会话下一次上报 env 时重判，空闲会话可能永远
    // 没有下一次。判不动（查不到）的持有者不动，宁留冲突也不误放。
    const live = this.deps.livenessOf?.();
    if (live) {
      for (const [blocked, holder] of this.paneEnvConflicts) {
        if (live.get(holder) === false) this.paneEnvConflicts.delete(blocked);
      }
    }
    return screens;
  }

  /**
   * 会话级投递诊断（只读内存态 + 既有 repo，纯现算）：三通道各自「现在能不能投」
   * + 队列积压/暂停闸。判定条件集就是投递路径的可用前提，不另立第二份事实源。
   *
   * 只回布尔与枚举——**socket 地址与 token 永不出栈**（与「凭据不进 UI/日志」同口径）。
   */
  diagnose(sessionId: string): SessionDeliveryDiagnosis {
    const surface = this.surfaceOfSession(sessionId);
    const row = this.deps.sessions.livenessRowOf(sessionId);
    const alive = row ? pidAliveOf(row, this.deps.livenessOf?.() ?? combinedLivenessOf()) : null;

    const inboxSpec = surface?.promptInbox ?? null;
    const target = this.inboxSockets.get(sessionId);
    const inbox: SessionDeliveryDiagnosis['inbox'] = !inboxSpec
      ? { status: 'unavailable', reason: 'no-mechanism' }
      : !target
        ? { status: 'unavailable', reason: 'no-credentials' }
        : inboxSpec.requiresAuthOn(process.platform) && !target.token
          ? { status: 'unavailable', reason: 'auth-token-required' }
          : { status: 'ready', reason: null };

    const queue: SessionDeliveryDiagnosis['queue'] = !surface?.queuedPrompt
      ? { status: 'unavailable', reason: 'no-mechanism' }
      : { status: 'ready', reason: null };

    const peer = surface?.prompt?.resolve(sessionId) ?? null;
    const relay: SessionDeliveryDiagnosis['relay'] = !surface?.prompt
      ? { status: 'unavailable', reason: 'no-mechanism' }
      : peer
        ? { status: 'ready', reason: null }
        : { status: 'unavailable', reason: 'no-peer-name' };

    const paneEnvReported = this.paneEnvs.has(sessionId);
    const terminal: SessionDeliveryDiagnosis['terminal'] = !this.terminalChannel()
      ? { status: 'unavailable', reason: 'no-backend' }
      : paneEnvReported
        ? { status: 'ready', reason: null }
        : this.paneEnvConflicts.has(sessionId)
          ? { status: 'unavailable', reason: 'pane-env-conflict' }
          : { status: 'unknown', reason: 'no-pane-env' };

    const session = this.deps.sessions.getBySessionId(sessionId);
    const project = session?.projectId == null ? null : this.deps.projects.getById(session.projectId);
    const pending = project
      ? readPromptbox(this.hooksDir, project.token).filter((e) => e.sessionId === sessionId).length
      : 0;

    return {
      alive,
      inbox,
      queue,
      relay,
      terminal,
      paneEnvReported,
      pending,
      stalled: this.gate.isStalled(sessionId),
    };
  }

  /**
   * 投递回执：会话自己的 UserPromptSubmit 到了 —— 其 prompt 原文与在途条目匹配
   * 即成真（`acked`）。中继/终端/socket 三路通用（中继的原文外面裹着 Claude Code
   * 自己的 `<cross-session-message …>` 壳，比对时归一掉）。返回命中消息的随附图
   * id（调用方挂到开轮事件上做气泡缩略图；空表 = 命中但没图 / 没命中）。
   *
   * 带图的消息比对放宽：claude 的粘贴处理器把图路径从 prompt 剥掉、还会把多行
   * 文本 chunk 用空串连起来，`msg.text` 与 UPS 原文可能对不上——对不上不代表
   * 没送达，按「去空白后相同」再认一次；纯图发送（无用户文本）的 UPS prompt 是
   * 空的 / 只剩 `[Image #N]`，无文本可比，这样一条 UPS 认领最新那条纯图在途。
   *
   * `eventId` = 这条 UPS 自己的事件 id：命中即记下来，对话面据此把投递行精确挂到
   * 对应气泡上（见 `PipeMessage.ackedEventId`）。
   */
  onSessionPrompt(sessionId: string, prompt: string, eventId?: number): string[] {
    const imageIds = this.gate.acknowledge(sessionId, prompt, eventId, { ackMinText: ACK_MIN_TEXT });
    // 还有积压就继续排空（不必等下一次事件）
    if (this.gate.hitLast && this.queuedSessions.has(sessionId)) {
      this.scheduleFlushContinuation(sessionId);
    }
    return imageIds;
  }

  /**
   * 活动旁证：该会话来了任何 hook 事件 = 宿主活着且在干活。内建命令（`/compact`
   * 之类）没有 UPS 回执，命令行「已发出」的翻牌就靠它——宿主受理命令后的第一笔
   * 事件（PreCompact…）及时把行翻成已回执（5s 短窗口只是兜底）。普通文本行有
   * UPS 正路，不掺和。
   */
  noteActivity(sessionId: string): void {
    if (this.gate.noteActivity(sessionId)) {
      // 翻牌即解闸：队头在等的那条已落定，续排排空积压
      if (this.queuedSessions.has(sessionId)) this.scheduleFlushContinuation(sessionId);
      return;
    }
    // 活动解闸：宿主活着就是旁证——unacked 闸挂着（回执比对不上）时只解闸续排，
    // 不翻牌；行保持「已发出未回执」等人重发，队列不陪它冻满 30s+90s。
    if (this.gate.releaseStallOnActivity(sessionId)) {
      if (this.queuedSessions.has(sessionId)) this.scheduleFlushContinuation(sessionId);
    }
  }

  /** 未回执闸布防（判定与计时在 delivery/ack-gate.ts）。 */
  private armAckWatch(msg: PipeMessage): void {
    this.gate.armAckWatch(msg);
  }

  /** 斜杠命令的回执收尾（短窗口；内建命令不发 UPS）。 */
  private armCommandAck(messageId: string): void {
    this.gate.armCommandAck(messageId, (sessionId) => {
      if (this.queuedSessions.has(sessionId)) this.scheduleFlushContinuation(sessionId);
    });
  }

  /** 置闸（成因消息标记 stalled + message.stalled 帧）。 */
  private stall(sessionId: string, msg: PipeMessage, reason: 'unacked' | 'failed'): void {
    this.gate.stall(sessionId, msg, reason);
  }

  /**
   * 打开宿主的回退面板并返回当前一屏（`/rewind` 只能读屏 + 打键，文法归 harness）。
   * 「忙不忙」由驱动看屏判（`esc to interrupt`），不看 `turnOpen`：被打断的回合不发
   * Stop，`turnOpen` 会一直挂着——那样会把明明闲着的会话永久锁在门外。
   */
  async rewindOpen(sessionId: string): Promise<RewindOpenResult> {
    return this.rewindPanels.open(sessionId);
  }

  /** 选中条目进确认屏，读回**宿主真正给的那几项**（档位不自己编）。 */
  async rewindPrepare(sessionId: string, index: number): Promise<RewindPrepareResult> {
    return this.rewindPanels.prepare(sessionId, index);
  }

  /** 按屏上原样的选项文案提交。 */
  async rewindCommit(sessionId: string, option: string): Promise<RewindCommitResult> {
    return this.rewindPanels.commit(sessionId, option);
  }

  /** 关掉回退面板（用户取消）。 */
  async rewindCancel(sessionId: string): Promise<AnswerResult> {
    return this.rewindPanels.cancel(sessionId);
  }

  /**
   * 直接回退（无面板通道）：回退点的执行键原样送回 harness 的 `revert` 面。
   * 服务端不重验键与转录的对应（rollout 是唯一真源）；键形归 harness，这里
   * 只做归属解析与透传。缺该面 = 409（claude 走面板驱动，不认这个键）。
   */
  async rewindRevert(sessionId: string, turnId: string): Promise<AnswerResult> {
    const surface = this.rewindSurfaceOf(sessionId);
    if (!surface?.revert) {
      return { ok: false, status: 409, error: '这个 harness 的回退没有直接执行通道，请在终端里操作' };
    }
    // 判活前置闸（claude --bg 的 copy 是 spawn 副作用、发生在我们解析输出判失败
    // 之前——活会话上每次尝试都留一个孤儿副本，2026-12-10 用户两度实测）：判死才
    // 放行；判不动（null）也拒——claude 的「查无登记」兜底只对超过豁免窗的旧会话
    // 答 false，途中会话判不动 = 很可能活着，赌它会吃 copy 副本。
    const row = this.deps.sessions.livenessRowOf(sessionId);
    const alive = row ? pidAliveOf(row, this.deps.livenessOf?.() ?? combinedLivenessOf()) : null;
    if (alive !== false) {
      return {
        ok: false,
        status: 409,
        error:
          alive === true
            ? '会话正在运行——请先停掉正在跑的实例再回退'
            : '会话状态未知（可能正在运行）——请在终端确认已停止后再回退',
      };
    }
    try {
      await surface.revert({ sessionId, point: { index: 0, text: '', at: '', turnId } });
      return { ok: true };
    } catch (err) {
      return {
        ok: false,
        status: 409,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  /**
   * 远程作答（阻塞式交互）：向目标会话所在 pane 发裸键序——模态框只吃键盘，
   * inbox/中继投递答不了。键序经白名单（`ANSWER_KEYS`）；pane 匹配复用层② 的
   * 标题 + cwd 判定（歧义/找不到 pane = 409，不去别的终端乱打）。成功由调用
   * 方乐观标记已答（PostToolUse 到达照常清除）。
   */
  async answer(sessionId: string, atoms: readonly string[]): Promise<AnswerResult> {
    // 首个原子必须是键：文本原子只能跟在「选中输入行」的键后面（拼装侧的不变量，
    // 这里再验一次——文本原子落在键位就是往会话里打任意文本）。
    if (
      atoms.length === 0 ||
      !ANSWER_ATOM.test(atoms[0]!) ||
      atoms.some((a) => !ANSWER_ATOM.test(a) && !ANSWER_TEXT.test(a))
    ) {
      return { ok: false, status: 400, error: 'Invalid answer keys' };
    }
    const target = await this.sessionKeysTarget(sessionId);
    if (!target.ok) return target;
    try {
      for (const [i, atom] of atoms.entries()) {
        if (i > 0) await sleep(ANSWER_ATOM_GAP_MS);
        await target.terminal.sendKeys(target.paneId, atom);
      }
      return { ok: true };
    } catch (err) {
      return { ok: false, status: 409, error: err instanceof Error ? err.message : String(err) };
    }
  }

  /**
   * 中断目标会话正在跑的回合（dashboard 停止按钮）：按该 harness 的键梯子
   * （`MessagingSurface.interruptKeys`，缺省 claude 口径三档）逐记试，每记之后
   * 读屏，看到「已停」就收手。
   *
   * **为什么梯子第一记是 Kitty 编码的 Esc**（2026-10-30 活体实测定案）：claude 的
   * TUI 开着 Kitty 键盘协议，手按 Esc 送出的其实是 `ESC[27u`，而裸 `0x1b` 会被
   * 当成一个未完成的转义序列丢掉——这就是「TUI 里手按能停、weave 注入不停」的
   * 真因。同一个正在跑的工具上逐键单测：裸 ESC 观察 8 秒无效、裸 Ctrl+C 观察
   * 12 秒无效，`ESC[27u` 与 `ESC[99;5u` 各自 1 秒内落 `Interrupted`。
   *
   * 后续各记是兜底：裸 ESC（没开该协议的宿主）、Ctrl+B（实测在工具执行窗口里
   * 也能直接落 `Interrupted`，纯控制字节，任何协议下都无歧义）。键序归 harness
   * 能力面（agy 的 Ctrl+B 是后台化不是中断，梯子少一档），调用方不自拼。读屏
   * 拿不到（无读屏能力的后端）就不往下打，不凭猜继续注入。键序不当参数收。
   *
   * 结果**只认正面证据**：屏上写着 `Interrupted` 或状态行落到 `· done` 才算停；
   * 否则 `confirmed:false`，UI 把「没停」如实说出来。「没挂 esc to interrupt」
   * 当判停会漏判（工具间隙那一拍屏上本来就没有它），故不作判据。
   */
  async interrupt(
    sessionId: string,
  ): Promise<
    | { ok: true; paneId: string; sent: boolean; confirmed: boolean }
    | Extract<AnswerResult, { ok: false }>
  > {
    const target = await this.sessionKeysTarget(sessionId, '击键');
    if (!target.ok) return target;
    const keys = this.interruptKeysOf(sessionId);
    const readScreen = async (): Promise<string | null> => {
      try {
        return (await target.terminal.getPaneText?.(target.paneId)) ?? null;
      } catch {
        return null;
      }
    };
    const stopped = (screen: string): boolean => {
      const tail = screen.split('\n').slice(-SCREEN_TAIL_LINES).join('\n');
      return INTERRUPTED_SCREEN.test(tail) || DONE_SCREEN.test(tail);
    };
    const verifyMs = this.deps.interruptVerifyMs ?? INTERRUPT_VERIFY_MS;
    let confirmed = false;
    for (const [i, key] of keys.entries()) {
      try {
        await target.terminal.sendKeys(target.paneId, key);
      } catch (err) {
        if (i === 0) {
          return { ok: false, status: 409, error: err instanceof Error ? err.message : String(err) };
        }
        break; // 首记已经送出：补打失败不改变「已送出停止」的答复
      }
      await sleep(i === 0 ? verifyMs : INTERRUPT_FALLBACK_VERIFY_MS);
      const screen = await readScreen();
      if (screen === null) {
        return { ok: true, paneId: target.paneId, sent: true, confirmed: true };
      }
      if (stopped(screen)) {
        confirmed = true;
        break;
      }
    }
    return { ok: true, paneId: target.paneId, sent: true, confirmed };
  }

  /**
   * 关掉旁路会话（/btw）面板：Kitty 编码的 Esc，**打键 + 读屏验证**（2026-11-26
   * 改：盲发一记无法区分「已关」与「被吞」，面板滞留就是这里——用户实测）。判据
   * 与中断同一思路但更宽：面板是 local JSX，关闭前后**屏一定变**（面板框/按钮/
   * 高亮行消失），对比打键前后的屏尾即可认收。屏没变 = ESC 被吞或面板不在——
   * 补一记再验，两枪后仍无变化如实报 `confirmed:false`（用户按 Esc 兜底）。
   *
   * 为什么单开一个方法（2026-11-05 定案）：不走 `interrupt` 的三键梯子——梯子的
   * 裸 ESC 被 Kitty 协议吞掉、Ctrl+B 把跑着的工具转后台（收尾杀掉主回合）。收尾
   * 只要那第一记，补打也只补同一记 Kitty Esc。
   *
   * 残余代价照 2026-10-19 口径：用户已自己关掉面板且回合在跑时，第一记会打断
   * 那一轮；屏变验证对它恒成立（打断本身就让屏变），不会多补第二枪。
   */
  async closeSidePanel(
    sessionId: string,
  ): Promise<AnswerResult & { confirmed?: boolean }> {
    const target = await this.sessionKeysTarget(sessionId, '击键');
    if (!target.ok) return target;
    const readScreen = async (): Promise<string | null> => {
      try {
        return (await target.terminal.getPaneText?.(target.paneId)) ?? null;
      } catch {
        return null;
      }
    };
    try {
      for (let attempt = 0; attempt < 2; attempt++) {
        const before = await readScreen();
        await target.terminal.sendKeys(target.paneId, ESC_KITTY);
        await sleep(SIDE_CLOSE_VERIFY_MS);
        const after = await readScreen();
        // 读屏拿不到（无读屏能力的装配）：与旧口径一致——送出即答 ok，不猜。
        if (before === null || after === null) return { ok: true, confirmed: true };
        if (after !== before) return { ok: true, confirmed: true };
        // 屏纹丝不动：ESC 可能被吞；最后一枪后不再打（用户手动兜底）。
      }
      return { ok: true, confirmed: false };
    } catch (err) {
      return { ok: false, status: 409, error: err instanceof Error ? err.message : String(err) };
    }
  }

  /**
   * 关掉会话所在的 pane（会话生命周期收尾）：宿主随 pane 一起退出——这是「退出
   * 会话」的远程等价（harness 没有「请退出」这种信号）。**会话行与它的对话照常
   * 保留**（那是历史，同 SessionEnd 口径），只把它从「活着」的世界里摘出去。
   */
  async closePane(sessionId: string): Promise<AnswerResult> {
    const target = await this.sessionKeysTarget(sessionId, '关闭');
    if (!target.ok) return target;
    try {
      await target.terminal.closePane(target.paneId);
      return { ok: true };
    } catch (err) {
      return { ok: false, status: 409, error: err instanceof Error ? err.message : String(err) };
    }
  }

  /**
   * 执行模式切换（Shift+Tab 的远程等价）：一记固定键，宿主自己算下一个模式。
   * 答「现在是哪个模式」不由这里管——Shift+Tab 不发任何 hook 事件、不落转录，
   * 实时态只能是 hook 事件里最近一次的 `permission_mode`（「最后已知」）。
   */
  async cycleMode(sessionId: string): Promise<AnswerResult> {
    const target = await this.sessionKeysTarget(sessionId);
    if (!target.ok) return target;
    try {
      await target.terminal.sendKeys(target.paneId, SHIFT_TAB);
      return { ok: true };
    } catch (err) {
      return { ok: false, status: 409, error: err instanceof Error ? err.message : String(err) };
    }
  }

  /**
   * 手动提交（Enter 键帽）：往 pane 打一记回车，提交宿主输入框里现成的内容。
   * 与层② 自动补打同一字节、同一语义——**提交的是整个输入框**，框里若有别的东西
   * 会一起出去，这是盲打回车的固有风险，键帽 tooltip 如实说明。
   */
  async pressEnter(sessionId: string): Promise<AnswerResult> {
    const target = await this.sessionKeysTarget(sessionId);
    if (!target.ok) return target;
    try {
      await target.terminal.sendKeys(target.paneId, ENTER);
      return { ok: true };
    } catch (err) {
      return { ok: false, status: 409, error: err instanceof Error ? err.message : String(err) };
    }
  }

  /**
   * 手动硬中断（Ctrl+C 键帽）：往 pane 打一记 Ctrl+C。与 ESC 同源——宿主开着
   * Kitty 键盘协议，真实按键是 `ESC[99;5u`，裸 `0x03` 不被认（2026-10-30 实测：
   * 手按 Ctrl+C 能停、注入裸 0x03 不能）。不落转录标记，只报送出。
   */
  async pressCtrlC(sessionId: string): Promise<AnswerResult> {
    const target = await this.sessionKeysTarget(sessionId);
    if (!target.ok) return target;
    try {
      await target.terminal.sendKeys(target.paneId, CTRL_C_KITTY);
      return { ok: true };
    } catch (err) {
      return { ok: false, status: 409, error: err instanceof Error ? err.message : String(err) };
    }
  }

  /**
   * 模型切换：往会话的输入行打宿主自己的 `/model <名>` 并提交（会话级、不落盘）。
   * 名字是**用户自填**的（网关模型 ID 会增删，不做静态映射表），故只验形态不验
   * 词表——宿主对未知名自己回 `Unknown model '…'`，那句话进会话转录、用户看得见。
   */
  async setModel(sessionId: string, name: string): Promise<AnswerResult> {
    const trimmed = name.trim();
    if (!MODEL_NAME.test(trimmed)) {
      return { ok: false, status: 400, error: '模型名形态不合法（不含空白与控制字符，≤128 字符）' };
    }
    const target = await this.sessionKeysTarget(sessionId);
    if (!target.ok) return target;
    try {
      await target.terminal.sendText(target.paneId, modelCommand(trimmed));
      return { ok: true };
    } catch (err) {
      return { ok: false, status: 409, error: err instanceof Error ? err.message : String(err) };
    }
  }

  /**
   * 思考强度调整：往会话的输入行打宿主自己的 `/effort <档位>` 并提交。档位过
   * **词表白名单**（core 表该 harness 的 `effortLevels`）——封闭枚举，表外 400
   * 不打键；模型能力差异宿主自己降档并回报（事件自带 `effort.level` 纠正显示）。
   *
   * **不为确认框发作答键**（2026-11-10 修正）：claude 对升档**可能**弹
   * `Change effort level?`（1=Yes / 2=No）——实测弹与不弹不纯由方向决定
   * （high→max 弹过、xhigh→max 没弹，随宿主对会话缓存成本的内部判定），
   * 按方向预测会过发：无框时那记 `1` 落进输入框成字面字符。弹框场景留用户
   * 在 TUI 作答，返显由 5s 快照拍在 stdout 落地后跟上（不猜、不污染输入）。
   *
   * **弹框判据 = 宿主内部条件的确定性复刻**（2026-12-14，反编译
   * `e4d`/`xme`）：宿主对 effort 确认框**不发任何 hook 事件**，也不读屏——弹框
   * 条件全是可判的数据：缓存可能热（最后一条 assistant 输出在 5m TTL 内且有
   * output tokens）、模型支持该档位、档位真的变化。命中返回 `confirmExpected`，
   * 由调用方摆作答面（不按键，仍是用户作答）。唯一近似项是宿主的
   * `ackedAtOutputTokens`（同一缓存段内确认过一次后不再弹），误摆由作答侧按
   * 转录事实短路兜住。
   */
  async setEffort(
    sessionId: string,
    level: string,
  ): Promise<AnswerResult & { confirmExpected?: boolean }> {
    const trimmed = level.trim();
    // 落点判定在前（404/409 优先于 400）：会话都不存在时谈档位没有意义
    const target = await this.sessionKeysTarget(sessionId);
    if (!target.ok) return target;
    const levels = effortLevelsOf(
      this.deps.hookEvents,
      sessionId,
      this.deps.unboundInstanceOf?.(sessionId)?.harness ?? null,
    );
    if (!levels.includes(trimmed)) {
      return { ok: false, status: 400, error: `思考强度档位不合法（可选：${levels.join(' / ') || '无'}）` };
    }
    const confirmExpected = this.effortConfirmExpected(sessionId, trimmed);
    try {
      await target.terminal.sendText(target.paneId, effortCommand(trimmed));
    } catch (err) {
      return { ok: false, status: 409, error: err instanceof Error ? err.message : String(err) };
    }
    return confirmExpected ? { ok: true, confirmExpected } : { ok: true };
  }

  /** 宿主会弹 effort 确认框吗（判据见 {@link setEffort} 注释）。 */
  private effortConfirmExpected(sessionId: string, target: string): boolean {
    const last = this.deps.lastAssistantOutput?.(sessionId);
    if (!last || last.outputTokens <= 0) return false;
    if (Date.now() - Date.parse(last.at) > EFFORT_CONFIRM_CACHE_TTL_MS) return false;
    return (this.deps.currentEffort?.(sessionId) ?? null) !== target;
  }

  /**
   * 旁路会话：问句经层② 终端打进会话 pane。两条通道按能力面分流——
   * - **事件认领**（claude = `/btw`）：宿主的侧问只活在 TUI 里，也不落任何文件，
   *   终端击键是唯一通道；回答是之后的一条采集事件（认领见 `hooks/side-questions.ts`）。
   * - **读屏**（codex = `/side`）：宿主侧边会话 ephemeral（零落盘、零 hook 事件），
   *   开面板 → 发问句 → 轮询读屏 → 关面板，回答同步取回（`pollScreenAnswer`）。
   *
   * 返回归一化后的问句（已过 harness 的形态校验）：调用方据此落历史行。
   */
  async askSideQuestion(
    sessionId: string,
    question: string,
  ): Promise<{ ok: true; question: string } | { ok: false; status: 400 | 404 | 409; error: string }> {
    if (!this.deps.sessions.getBySessionId(sessionId)) {
      return { ok: false, status: 404, error: 'Session not found' };
    }
    const surface = this.surfaceOfSession(sessionId);
    const spec = surface?.sideQuestion ?? null;
    if (!spec) {
      return {
        ok: false,
        status: 409,
        error:
          surface?.unsupportedReasons?.sideQuestion ??
          '这个 harness 没有旁路会话通道',
      };
    }
    const valid = spec.validate(question);
    if (!valid.ok) return { ok: false, status: 400, error: valid.error };
    if (spec.prerequisite && this.deps.sessions.hasRunOf(sessionId) !== true) {
      return { ok: false, status: 409, error: spec.prerequisite };
    }
    const target = await this.sessionKeysTarget(sessionId, '发起旁路会话');
    if (!target.ok) return target;
    try {
      if (spec.screen) {
        this.pollScreenAnswer(sessionId, target.terminal, target.paneId, spec, valid.text);
        return { ok: true, question: valid.text };
      }
      await target.terminal.sendText(target.paneId, spec.command(valid.text));
      return { ok: true, question: valid.text };
    } catch (err) {
      return { ok: false, status: 409, error: err instanceof Error ? err.message : String(err) };
    }
  }

  /**
   * 读屏通道的执行体（fire-and-forget：POST 先回、行先落 pending，回答到了经
   * `sideQuestion.answered` 帧推给前端）。时序全部实测钉死（2026-10-27）：
   * 开面板的 CR 常被吃 → 发完验屏、没开成补一发再验；**收尾前必须确认面板还
   * 开着**——用户中途关掉后，closeKey 落主线程语境（忙 = 中断确认菜单、闲 =
   * 退出 TUI），盲打比不收尾糟得多，面板不在就什么都不发。
   */
  private pollScreenAnswer(
    sessionId: string,
    terminal: PromptTerminal,
    paneId: string,
    spec: SideQuestionSpec,
    question: string,
  ): void {
    const screen = spec.screen!;
    const readScreen = async (): Promise<string | null> =>
      (await terminal.getPaneText?.(paneId).catch(() => null)) ?? null;
    void (async () => {
      const before = (await readScreen()) ?? '';
      // 开面板：CR 常被吃（实测），发完验屏、没开成补一发再验
      await terminal.sendKeys(paneId, screen.openKeys).catch(() => {});
      await sleep(SIDE_STEP_GAP_MS);
      await terminal.sendKeys(paneId, screen.submitKey).catch(() => {});
      await sleep(SIDE_PANEL_SETTLE_MS);
      let now = await readScreen();
      if (!now || !screen.panelOpen(now)) {
        await terminal.sendKeys(paneId, screen.submitKey).catch(() => {});
        await sleep(SIDE_PANEL_SETTLE_MS);
        now = await readScreen();
        if (!now || !screen.panelOpen(now)) return; // 面板开不成：放弃（不发问句，防落主线程）
      }
      // 问句进面板输入框并提交
      await terminal.sendText(paneId, question).catch(() => {});
      await sleep(SIDE_STEP_GAP_MS);
      await terminal.sendKeys(paneId, screen.submitKey).catch(() => {});
      // 轮询读屏取回答
      const deadline = Date.now() + SIDE_POLL_BUDGET_MS;
      let answer: string | null = null;
      while (Date.now() < deadline) {
        await sleep(SIDE_POLL_INTERVAL_MS);
        now = await readScreen();
        if (now == null) return; // pane 没了：静默放弃（行由超窗落 timeout）
        const got = screen.extractAnswer(question, before, now);
        if (!got.done) continue;
        answer = got.answer;
        break;
      }
      if (answer != null) {
        this.sideAnswerStore?.answerById(sessionId, question, answer);
        this.bus({ kind: 'sideQuestion.answered', sessionId, at: new Date().toISOString() } as never);
      }
      // 收尾：面板还开着才关（用户中途关掉后盲打 ctrl+c 会砸菜单/退 TUI）
      const final = await readScreen();
      if (final && screen.panelOpen(final)) {
        await terminal.sendKeys(paneId, screen.closeKey).catch(() => {});
      }
    })();
  }

  private async sessionKeysTarget(
    sessionId: string,
    action = '击键',
  ): Promise<{ ok: true; terminal: PromptTerminal; paneId: string } | Extract<AnswerResult, { ok: false }>> {
    return sessionKeysTarget(this.keysDeps(), sessionId, action);
  }

  /** bus 可选 → 必选形状（delivery 模块的入参）。 */
  private busSafe(): Pick<HookEventBus, 'emit'> {
    return {
      emit: (m) => this.bus(m as Parameters<HookEventBus['emit']>[0]),
    };
  }

  /** 层① 通道尝试的依赖切片（delivery/channels.ts 的入参形状）。 */
  private channelDeps() {
    return {
      setMemory: (msg: PipeMessage) => this.memory.set(msg.id, msg),
      deleteMemory: (messageId: string) => this.memory.delete(messageId),
      awaitAck: (sessionId: string, messageId: string) => this.gate.await(sessionId, messageId),
      commandModeOf: (text: string, sessionId: string) => this.commandModeOf(sessionId, text),
      armAckWatch: (msg: PipeMessage) => this.gate.armAckWatch(msg),
      armCommandAck: (messageId: string) =>
        this.gate.armCommandAck(messageId, (sessionId) => {
          if (this.queuedSessions.has(sessionId)) this.scheduleFlushContinuation(sessionId);
        }),
      emit: (m: { kind: string; [key: string]: unknown }) =>
        this.bus(m as Parameters<HookEventBus['emit']>[0]),
      ...(this.deps.spawnImpl ? { spawnImpl: this.deps.spawnImpl } : {}),
    };
  }

  /** 投递文本合成（delivery/channels.ts 的纯函数，绑本类的面解析）。 */
  private wireTextOfEntry(entry: PipeMessage): string {
    return wireTextOf(entry, (sessionId) => this.surfaceOfSession(sessionId));
  }

  /** 有没有图（delivery/channels.ts 的纯函数）。 */
  private hasImagesEntry(entry: PipeMessage): boolean {
    return hasImages(entry);
  }

  /**
   * 必须先走层② 的两种消息：带图（bracketed paste 才能把路径翻成 image block）
   * 与超长（宿主会把它折叠成 paste 块；socket 直投的宿主端 inbound 上限未知，
   * 不让长文去撞）。
   */
  private pasteFirstEntry(entry: PipeMessage): boolean {
    return this.hasImagesEntry(entry) || isLongPrompt(this.wireTextOfEntry(entry));
  }

  /** 键序域的依赖切片（delivery/keys.ts 的入参形状）。 */
  private keysDeps() {
    return {
      sessions: this.deps.sessions,
      projects: this.deps.projects,
      hookEvents: this.deps.hookEvents,
      terminalChannel: () => this.terminalChannel(),
      terminalPaneFor: (session: { sessionId: string; title: string | null }, project: { path: string }) =>
        this.terminalPaneFor(session, project),
      paneEnvConflictOf: (sessionId: string) => this.paneEnvConflictOf(sessionId),
      unboundInstanceOf: (sessionId: string) => this.deps.unboundInstanceOf?.(sessionId) ?? null,
    };
  }

  /**
   * 手动重发（暂停闸的解除动作）：prompt 通道 failed 或 delivered-未回执 的消息
   * 重走投递（socket → 中继 → 终端 → 队列），重发即解闸并重新布防回执闸。
   *
   * 动手之前先查会话记录，不读屏：记录里有这条 = 它其实已经进了会话、只是回执
   * 没对上，按回执到收，一个键都不发。没有才动终端，且待答提问挂着时不发任何键
   * （回车会替用户按下选项）。终端贴过的行先补一记回车——正文多半还挂在输入框
   * 里，重贴会让用户收到两遍；等满 `resendAckWaitMs` 仍无记录（投递拍到一半被打断、
   * 压根没贴进去）才整条重投。
   */
  async resend(messageId: string): Promise<SendResult> {
    const msg = this.memory.get(messageId);
    if (!msg) return { ok: false, status: 404, error: 'Message not found' };
    const resendable =
      msg.channel === 'prompt' &&
      (msg.status === 'failed' || (msg.status === 'delivered' && !msg.acked));
    if (!resendable) return { ok: false, status: 409, error: 'Message is not resendable' };
    const session = this.deps.sessions.getBySessionId(msg.sessionId);
    const unbound = session ? null : this.deps.unboundInstanceOf?.(msg.sessionId) ?? null;
    if (!session && !unbound) return { ok: false, status: 404, error: 'Session not found' };
    const projectId = session?.projectId ?? unbound?.projectId ?? null;
    if (projectId == null) {
      return { ok: false, status: 400, error: 'Session is not bound to a project' };
    }
    const project = this.deps.projects.getById(projectId);
    if (!project) return { ok: false, status: 404, error: 'Project not found' };
    const surface = unbound
      ? this.deps.surfaceFor?.(unbound.harness) ?? messagingSurfaceFor(unbound.harness)
      : this.surfaceOfSession(msg.sessionId);
    if (!surface) {
      return { ok: false, status: 400, error: 'Session has no hook events to determine its harness' };
    }
    const recorded = await this.recordedPromptOf(msg);
    if (recorded) {
      this.gate.claim(msg.sessionId, messageId, recorded.eventId);
      if (this.queuedSessions.has(msg.sessionId)) this.scheduleFlushContinuation(msg.sessionId);
      return { ok: true, messageId, status: 'delivered', message: this.memory.get(messageId)! };
    }
    if (this.modalBlocked(msg.sessionId)) {
      return {
        ok: false,
        status: 409,
        error: 'Session has a pending question; answer it before resending',
      };
    }
    this.gate.clearStall(msg.sessionId, messageId);
    if (msg.status === 'delivered' && msg.via === 'terminal' && this.terminalChannel()) {
      const pane = await this.terminalPaneFor(
        session ?? { sessionId: msg.sessionId, title: null },
        project,
      );
      // 查记录、找 pane 的这几拍里回执到了 / 行被删：这条已经不用再动。
      const live = this.memory.get(messageId);
      if (!live) return { ok: false, status: 404, error: 'Message not found' };
      if (live.acked === true) return { ok: true, messageId, status: 'delivered', message: live };
      if (pane) {
        this.memory.set(messageId, {
          ...live,
          status: 'delivering',
          stalled: false,
          stale: false,
          settledAt: null,
        });
        // 等记录期间占住队头：别让冲洗泵把下一条贴进来，与随后的整条重投叠在一个框里。
        if (!this.awaitingAck.has(msg.sessionId)) this.awaitingAck.set(msg.sessionId, messageId);
        this.bus({
          kind: 'message.created',
          messageId,
          sessionId: msg.sessionId,
          mode: msg.mode,
          at: new Date().toISOString(),
        });
        await this.runTerminalSubmit(messageId, pane.id);
        if (await this.awaitRecorded(messageId)) {
          return { ok: true, messageId, status: 'delivered', message: this.memory.get(messageId)! };
        }
        if (!this.memory.has(messageId)) return { ok: false, status: 404, error: 'Message not found' };
        // 补回车没换来记录（或补键本身失败置了闸）：正文不在框里，整条重投。
        this.gate.clearStall(msg.sessionId, messageId);
      }
    }
    // 旧内存态先清：deliverPrompt 的活路径会重建；回落入队时同 id 不能双行
    // （内存 failed/delivered 行 + promptbox pending 行）。
    const base = this.memory.get(messageId) ?? msg;
    this.memory.delete(messageId);
    // reason/error 是上一轮判死的落定，重发即作废：留着会让「会话未运行」的说明
    // 跟着一条正在重投的行继续显示。
    const entry: PipeMessage = {
      ...base,
      status: 'pending',
      stalled: false,
      stale: false,
      acked: false,
      settledAt: null,
      reason: undefined,
      error: null,
    };
    const result = await this.deliverPrompt(
      entry,
      session ?? { sessionId: msg.sessionId, title: null },
      project,
      surface,
    );
    // created 放在在途状态建立之后（与 send() 同口径：它是在途角标重算的依据）
    this.bus({
      kind: 'message.created',
      messageId: entry.id,
      sessionId: entry.sessionId,
      mode: entry.mode,
      at: new Date().toISOString(),
    });
    return result;
  }

  /**
   * 这条消息进了会话的记录证据（重发判据，不读屏）：先按正文 hash 查 hook 入库的
   * 开轮事件，没命中再对该会话此后的开轮事件逐条走回执比对规则（hash 只判相等，
   * 归一漏掉一类宿主改写时由它兜住），最后查会话记录文件——事件整组丢失时它还在。
   * 返回对上的开轮事件 id（只有会话记录文件对上时没有）；三处都没有 = null。
   */
  private async recordedPromptOf(msg: PipeMessage): Promise<{ eventId?: number } | null> {
    const sinceMs = Date.parse(msg.at);
    const eventId = this.deps.hookEvents.findPromptHashSince(
      msg.sessionId,
      promptHashOf(this.wireTextOfEntry(msg)),
      msg.at,
    );
    if (eventId != null) return { eventId };
    const hit = this.deps.hookEvents
      .listPromptsSince(msg.sessionId, msg.at)
      .find((row) => promptMatchesMessage(row.prompt, msg, ACK_MIN_TEXT));
    if (hit) return { eventId: hit.id };
    const points = await this.rewindPointsOf(msg.sessionId);
    if (!points?.some((p) => Date.parse(p.at) >= sinceMs && promptMatchesMessage(p.text, msg, ACK_MIN_TEXT))) {
      return null;
    }
    return {};
  }

  /**
   * 补回车后等会话记录：行被回执认领即成；等满窗口再复核一次记录（开轮事件入了库
   * 但回执没认领上、或只落在会话记录文件里）。等待中行被删 = 不再追。
   */
  private async awaitRecorded(messageId: string): Promise<boolean> {
    const deadline = Date.now() + (this.deps.resendAckWaitMs ?? RESEND_ACK_WAIT_MS);
    while (Date.now() < deadline) {
      await sleep(Math.min(RESEND_ACK_POLL_MS, deadline - Date.now()));
      const current = this.memory.get(messageId);
      if (!current) return false;
      if (current.acked === true) return true;
      if (current.status === 'failed') break;
    }
    const current = this.memory.get(messageId);
    if (!current) return false;
    const recorded = await this.recordedPromptOf(current);
    if (!recorded) return false;
    this.gate.claim(current.sessionId, messageId, recorded.eventId);
    if (this.queuedSessions.has(current.sessionId)) this.scheduleFlushContinuation(current.sessionId);
    return true;
  }

  /**
   * 删除一条在途视图里的消息行（dashboard「删除」）：内存行摘掉、队列待递送行
   * （pending 只活在 promptbox 文件里）删行——两种都不再出现在这个会话的对话尾巴上。
   * 内存行**不影响已投递的内容**（真到了会话，转录里的记录仍在）；队列行则是
   * **取消发送**（还没出去）。内存行若正是暂停闸的成因 → 一并解闸（否则闸留着却
   * 没有成因行可看、可操作），并续排空积压（下一条各自重新布防回执闸）。
   *
   * **在飞的投递行（delivering）也能强制移除**：投递卡住（后端不回）时它就是队头，
   * 压着后面每一条都发不出去，闸/行都不给人动手就永远解不开。落定回调按「当前行」
   * 收尾、行没了即返回（见 `runTerminal`），删了不会被写回来；泵闸也一并就地解除
   * （那一拍还挂在这次投递上，不解除的话闸看着开了、泵却永远占着）。running
   * 不在此列：那是编排域的一条真实子进程，删了行只是把活着的进程藏起来。
   */
  dismiss(sessionId: string, messageId: string): AnswerResult {
    const msg = this.memory.get(messageId);
    if (msg) {
      if (msg.status === 'running') {
        return { ok: false, status: 409, error: 'Message is still in flight' };
      }
      if (msg.status === 'delivering' && this.gate.headOf(msg.sessionId) === messageId) {
        this.flushing.delete(msg.sessionId);
      }
      this.memory.delete(messageId);
      this.gate.clearStall(msg.sessionId, messageId);
      this.gate.release(msg.sessionId, messageId);
      if (this.queuedSessions.has(msg.sessionId)) this.scheduleFlushContinuation(msg.sessionId);
    } else if (!this.dropQueued(sessionId, messageId)) {
      return { ok: false, status: 404, error: 'Message not found' };
    }
    this.bus({
      kind: 'message.dismissed',
      messageId,
      sessionId,
      at: new Date().toISOString(),
    });
    return { ok: true };
  }

  /** 删掉队列里的一条待递送行（读到的行自己带 sessionId，配不上即不算命中）。 */
  private dropQueued(sessionId: string, messageId: string): boolean {
    const session = this.deps.sessions.getBySessionId(sessionId);
    if (session?.projectId == null) return false;
    const project = this.deps.projects.getById(session.projectId);
    if (!project) return false;
    const rows = readPromptbox(this.hooksDir, project.token);
    if (!rows.some((e) => e.id === messageId && e.sessionId === sessionId)) return false;
    removePromptboxEntries(this.hooksDir, project.token, new Set([messageId]));
    this.dismissedIds.add(messageId);
    while (this.dismissedIds.size > DISMISS_GUARD_MAX) {
      const oldest = this.dismissedIds.values().next().value;
      if (oldest === undefined) break;
      this.dismissedIds.delete(oldest);
    }
    if (!rows.some((e) => e.sessionId === sessionId && e.id !== messageId)) {
      this.queuedSessions.delete(sessionId);
    }
    return true;
  }

  /**
   * 队列冲洗（幂等）：直投命中即走；否则中继 / 终端按面定序（手动面终端优先）；
   * 都不行留队列。
   * **严格串行**：一轮只送一条，等它的 UPS 回执到了再自续下一拍——同一队列由各模式共用，
   * 顺序与「一条一条」是队列本身的语义，不是各通道各自节流的副产品。
   */
  async flushSession(sessionId: string): Promise<void> {
    // 暂停闸：未回执超窗 / 投递失败——继续灌只会堆更多不可确认的消息，等重发或回执。
    if (this.stalled.has(sessionId)) return;
    // 重入闸：冲洗是异步的（终端通道要 await 枚举 pane），两条触发源（事件 + 自续/刷新器）
    // 并发进来会各自读到同一批队列行 → 同一消息被投两次。
    if (this.flushing.has(sessionId)) return;
    if (!this.queuedSessions.has(sessionId)) return;
    const token = Symbol(sessionId);
    this.flushing.set(sessionId, token);
    try {
      await this.flushSessionInner(sessionId);
    } catch {
      // 冲洗失败永不影响调用方（事件路径是 fire-and-forget；自续拍可能与拆除竞态）
    } finally {
      if (this.flushing.get(sessionId) === token) this.flushing.delete(sessionId);
    }
  }

  private async flushSessionInner(sessionId: string): Promise<void> {
    // 队头等回执：下一条必须等它的 UPS（回执到达时才自续下一拍）。
    if (!this.ackGateOpen(sessionId)) return;
    const session = this.deps.sessions.getBySessionId(sessionId);
    if (session?.projectId == null) return;
    const project = this.deps.projects.getById(session.projectId);
    if (!project) return;
    const entries = readPromptbox(this.hooksDir, project.token).filter((e) => e.sessionId === sessionId);
    if (entries.length === 0) {
      this.queuedSessions.delete(sessionId);
      return;
    }
    // 目标已判死：队列行全是死信（socket 凭据随进程走、pane 随窗口没了、peer 登记
    // 是残留），整批落定 + 清队，不再每轮白探 pane 枚举。
    if (this.sessionJudgedDead(sessionId)) {
      this.failQueuedOffline(sessionId, entries.filter((e) => !this.dismissedIds.has(e.id)));
      return;
    }
    const surface = this.surfaceOfSession(sessionId);
    const relay = surface?.prompt ?? null;
    // 模态框在场：层② 不可盲注（见 modalBlocked），本轮只走非终端通道。
    const blocked = this.modalBlocked(sessionId);
    for (const entry of entries) {
      // 本轮中途置闸（中继即败 / 终端注入失败都是异步落定）：立即停，余下留队列
      if (this.stalled.has(sessionId)) return;
      // 本轮读到之后被删掉的行（dashboard「删除」是取消发送）：跳过
      if (this.dismissedIds.has(entry.id)) continue;
      const msg: PipeMessage = {
        id: entry.id,
        sessionId,
        text: entry.text,
        ...(entry.attachments && entry.attachments.length > 0 ? { attachments: entry.attachments } : {}),
        mode: 'prompt',
        oneWay: entry.oneWay === true,
        ...(entry.forceTerminal === true ? { forceTerminal: true } : {}),
        via: 'socket',
        channel: 'prompt',
        status: 'pending',
        at: entry.at,
      };
      // 带图 / 超长同即时路径：层② 优先（bracketed paste 才能真贴图、才会被宿主
      // 折叠成 paste 块）。pane 定位不到就往下走 = 回落直投，消息不丢。
      if (!blocked && this.pasteFirstEntry(msg) && this.terminalChannel()) {
        const imgPane = await this.terminalPaneFor(session, project);
        if (imgPane) {
          removePromptboxEntries(this.hooksDir, project.token, new Set([entry.id]));
          this.memory.set(msg.id, { ...msg, via: 'terminal', status: 'delivering' });
          this.awaitingAck.set(sessionId, msg.id);
          await this.runTerminalPrompt(msg.id, imgPane.id, this.wireTextOfEntry(msg));
          // 终端层贴进框了：余下留队列，等这条的回执再发（同框叠字 = 两条并一条）
          this.settleQueueIndex(sessionId, project.token);
          return;
        }
      }
      // 层①-q 宿主队列（codex）：比终端击键更接近「用户本人发送」，手动面也先走它。
      if (surface && (await this.tryQueuedDeliver(msg, surface))) {
        removePromptboxEntries(this.hooksDir, project.token, new Set([entry.id]));
        this.settleQueueIndex(sessionId, project.token);
        return;
      }
      // 层①-a 直投优先：冲洗正是被「刚上报凭据的那条 hook 事件」触发的（本机毫秒级、
      // 零进程零 LLM），队列里的手动面行不该绕过它直奔中继。
      if (surface && (await this.tryInboxDeliver(msg, surface))) {
        removePromptboxEntries(this.hooksDir, project.token, new Set([entry.id]));
        // 一条在手：余下等这条的回执到了再发（回执命中时自续下一拍）
        this.settleQueueIndex(sessionId, project.token);
        return;
      }
      const peer = relay?.resolve(sessionId) ?? null;
      // 层序同即时路径（手动面中继退最后、强制终端只剩它）；本轮中继起不来就停轮，余行留队列。
      const layers: Array<'relay' | 'terminal'> =
        msg.forceTerminal === true
          ? ['terminal']
          : msg.oneWay === true
            ? ['terminal', 'relay']
            : ['relay', 'terminal'];
      for (const layer of layers) {
        if (layer === 'relay' && relay && peer) {
          this.memory.set(msg.id, { ...msg, status: 'delivering', via: 'relay' });
          if (!this.runRelay(msg, relay, peer.name)) {
            // 同会话中继在途：本轮到此为止，剩余行留队列
            this.memory.delete(msg.id);
            return;
          }
          this.awaitingAck.set(sessionId, msg.id);
          removePromptboxEntries(this.hooksDir, project.token, new Set([entry.id]));
          break;
        }
        if (layer === 'terminal' && !blocked && this.terminalChannel()) {
          const pane = await this.terminalPaneFor(session, project);
          if (pane) {
            removePromptboxEntries(this.hooksDir, project.token, new Set([entry.id]));
            this.memory.set(msg.id, { ...msg, via: 'terminal', status: 'delivering' });
            this.awaitingAck.set(sessionId, msg.id);
            await this.runTerminalPrompt(msg.id, pane.id, this.wireTextOfEntry(msg));
            break;
          }
        }
      }
      // 这条已经出手（直投 / 中继 / 终端任一）→ 本轮到此为止，等它的回执再自续下一拍。
      if (this.awaitingAck.get(sessionId) === msg.id) {
        this.settleQueueIndex(sessionId, project.token);
        return;
      }
      // 层均不可用（会话没开 / pane 找不到）：判不动的会话留队列等下一次事件或
      // 刷新器（判死的在本轮开头已整批落定，走不到这里）。
      return;
    }
    this.settleQueueIndex(sessionId, project.token);
  }

  /** 队列空了就把冲洗索引摘掉（本轮提前返回的路径都得过它，否则刷新器永远白探）。 */
  private settleQueueIndex(sessionId: string, token: string): void {
    if (readPromptbox(this.hooksDir, token).every((e) => e.sessionId !== sessionId)) {
      this.queuedSessions.delete(sessionId);
    }
  }

  /** 刷新器入口：扫全部队列会话（只在队列非空时被调用才有意义）。 */
  async flushAll(): Promise<void> {
    for (const sessionId of [...this.queuedSessions]) {
      await this.flushSession(sessionId);
    }
  }

  /** 会话删除级联：内存态 + 队列行。返回清理行数（口径与旧 DB 计数一致）。 */
  forgetSession(sessionId: string): number {
    let removed = 0;
    for (const [id, msg] of this.memory) {
      if (msg.sessionId === sessionId) {
        this.memory.delete(id);
        removed++;
      }
    }
    removed += removePromptboxBySession(this.hooksDir, sessionId);
    this.queuedSessions.delete(sessionId);
    this.gate.clearStall(sessionId);
    this.gate.release(sessionId);
    this.inboxSockets.forget(sessionId); // 凭据随会话走（旧 socket 早已无效）
    this.paneEnvs.delete(sessionId); // pane 定位同样是会话生命周期内的旁路事实
    this.paneEnvConflicts.delete(sessionId);
    this.inductions.delete(sessionId);
    this.persistInductions();
    this.revokedPaneEnvs.add(sessionId); // 同退出：显式报 null 摘出终端分组
    this.persistPaneEnvs();
    return removed;
  }

  /** 项目归档级联（内存态按会话→项目归属判定；队列行按会话逐个清）。 */
  forgetProject(projectId: number): number {
    // 该项目的起点候选一并出队（项目没了，起点没意义）
    const before = this.pendingOrigins.length;
    this.pendingOrigins = this.pendingOrigins.filter((o) => o.projectId !== projectId);
    if (this.pendingOrigins.length !== before) this.persistPendingOrigins();
    let removed = 0;
    for (const [id, msg] of this.memory) {
      const session = this.deps.sessions.getBySessionId(msg.sessionId);
      if (session?.projectId === projectId) {
        this.memory.delete(id);
        this.inboxSockets.forget(msg.sessionId);
        this.paneEnvs.delete(msg.sessionId);
        this.gate.clearStall(msg.sessionId);
        this.gate.release(msg.sessionId);
        removed++;
      }
    }
    for (const sessionId of [...this.queuedSessions]) {
      const session = this.deps.sessions.getBySessionId(sessionId);
      if (session?.projectId === projectId) removed += this.forgetSession(sessionId);
    }
    this.persistPaneEnvs();
    return removed;
  }

  /** harness 归属 = 最新事件 source（open-terminal 同口径）。 */
  private surfaceOfSession(sessionId: string): MessagingSurface | null {
    const latest = this.deps.hookEvents.listBySession(sessionId, 1);
    const src = latest[latest.length - 1]?.source;
    if (!isHarness(src)) return null;
    return this.deps.surfaceFor?.(src) ?? messagingSurfaceFor(src);
  }

  /** 该会话 harness 的中断键梯子（面声明了就用它的；判不出 harness = 缺省档）。 */
  private interruptKeysOf(sessionId: string): readonly string[] {
    const latest = this.deps.hookEvents.listBySession(sessionId, 1);
    const src = latest[latest.length - 1]?.source;
    if (!isHarness(src)) return INTERRUPT_KEYS;
    return this.deps.surfaceFor?.(src)?.interruptKeys ?? messagingSurfaceFor(src)?.interruptKeys ?? INTERRUPT_KEYS;
  }

  /** 该会话的回退面（与 surfaceOfSession 同一条 harness 归属解析；测试注入缝与
   *  surfaceFor 同款——放行用例不真 spawn claude，2026-12-10 测试孤儿泄漏案）。 */
  private rewindSurfaceOf(sessionId: string) {
    const latest = this.deps.hookEvents.listBySession(sessionId, 1);
    const src = latest[latest.length - 1]?.source;
    if (!isHarness(src)) return null;
    return this.deps.rewindSurfaceFor?.(src) ?? rewindSurfaceFor(src);
  }

  /** 会话记录文件里的用户消息（回退面的只读口；宿主没有这个面或读不到 = null）。 */
  private rewindPointsOf(sessionId: string): Promise<RewindPoint[] | null> {
    const surface = this.rewindSurfaceOf(sessionId);
    if (!surface?.sessionRewindPoints) return Promise.resolve(null);
    return surface.sessionRewindPoints({
      sessionId,
      transcriptPath: this.deps.transcriptPathOf?.(sessionId) ?? null,
    });
  }

  /** 这段输入命中哪种命令形态（触发符表归能力面）；null = 普通 prompt。 */
  private commandModeOf(sessionId: string, text: string): CommandInputMode | null {
    const latest = this.deps.hookEvents.listBySession(sessionId, 1);
    const src = latest[latest.length - 1]?.source;
    if (!isHarness(src)) return null;
    const surface = this.deps.commandsFor?.(src) ?? commandsSurfaceFor(src);
    return surface ? commandModeAt(text, surface.inputModes) : null;
  }

  /**
   * mode → 实际通道。prompt = 层① 原生 || 层② 终端通道（都没有才 409）；
   * auto 的忙/闲基准 = turnOpenOf，忙 → inject（无通道才拒绝，绝不无头抢占），
   * 闲 → headless。对象 = 拒绝（409 reason）；字符串 = 选中的通道。
   */
  private resolveChannel(
    mode: MessageMode,
    sessionId: string,
    surface: MessagingSurface,
  ): ResolvedChannel | { reason: string } {
    return resolveChannelIn(this.deps.sessions, () => this.terminalChannel() != null, mode, sessionId, surface);
  }

  /**
   * 目标会话的 pane：① **hook 旁路上报的终端定位**（精确——会话自己所在的 pane，
   * 与标题是否漂移无关，也覆盖从没上报过标题的会话；后端已做存在性校验）→
   * ② 回落「标题（剥 spinner 前缀，字符集含 ◐ 等输入等待态）+ 项目 cwd」启发式
   * （无定位能力的终端 / 老 hook），歧义拒绝不打。
   */
  private async terminalPaneFor(
    session: { sessionId: string; title: string | null },
    project: { path: string },
  ): Promise<{ id: string } | null> {
    // 定位被另一个会话占着（fork 继承同一 pane）：不猜、不回落标题启发式
    // ——那同样会命中别人的终端。投递如实落「找不到终端」。
    if (this.paneEnvConflicts.has(session.sessionId)) return null;
    return locateTerminalPane(this.terminalChannel(), this.paneEnvs, session, project);
  }

  /** 层② 通道现取（装配期注入；与 settings 的 preset 无关，只有「没装」才是 null）。 */
  private terminalChannel(): PromptTerminal | null {
    const terminal = this.deps.terminal;
    return terminal && terminal.available() ? terminal : null;
  }

  /** 模态框在场时层② 不可盲注（见 deps.blockedByQuestion）。 */
  private modalBlocked(sessionId: string): boolean {
    return this.deps.blockedByQuestion?.(sessionId) === true;
  }

  /** prompt 通道入口（send 的即时路径）：层① 命中即时中继，层② 异步找 pane，都不行入队。 */
  private async deliverPrompt(
    entry: PipeMessage,
    session: { sessionId: string; title: string | null },
    project: { token: string; path: string },
    surface: MessagingSurface,
  ): Promise<SendResult> {
    // 目标已判死：三层全是假象——socket 凭据活在会话进程里、pane 随窗口没了、
    // peer 登记是残留，投出去只会换来一条「送进虚空」的假 delivered（60s 后从
    // 待发送消失、120s 后才以 stalled 冒头）。直接落 offline：当场可见、可重发。
    if (this.sessionJudgedDead(entry.sessionId)) {
      return { ok: true, messageId: entry.id, status: 'failed', message: this.failOffline(entry) };
    }
    // 层①-a 会话本地收件箱直投（毫秒级、零进程零 LLM）：**机制由 harness 声明**
    // （`surface.promptInbox`；claude = inbox socket，其他 harness = null 即完全不尝试），
    // 目标地址由 hook 旁路上报。两域都排第一；手动面由 `forceTerminal` 排除在外
    // （直投在宿主眼里是「另一个会话发的」，人工对话要的是用户权威）。
    // 拿不到目标（会话没装 weave hooks / messaging 关闭）或投递失败 → 原路回落。
    // 带图 / 超长层② 优先。带图：只有 bracketed paste 能把绝对路径转成 `[Image #N]`
    // + 真 image block（socket / 中继拿到的是裸文本路径，图不进上下文，只能模型自己
    // Read）。超长：宿主会折叠成 paste 块，socket 的宿主端 inbound 上限未知不去撞。
    // pane 定位不到就往下走 = 回落原层序，消息不丢。
    // 模态框挂着时层② 整段让位（见 modalBlocked）：图只能走终端，就留队列等作答。
    const blocked = this.modalBlocked(entry.sessionId);
    if (!blocked && this.pasteFirstEntry(entry) && this.terminalChannel()) {
      const imgPane = await this.terminalPaneFor(session, project);
      if (imgPane) {
        this.memory.set(entry.id, { ...entry, status: 'delivering', via: 'terminal' });
        this.awaitingAck.set(entry.sessionId, entry.id);
        void this.runTerminalPrompt(entry.id, imgPane.id, this.wireTextOfEntry(entry));
        return { ok: true, messageId: entry.id, status: 'delivering', message: this.memory.get(entry.id)! };
      }
    }
    // 层①-q 宿主自带队列（codex queue）：消息进目标会话自己的队列，活会话 <1s 注入。
    // 它在宿主眼里**就是用户输入**，故强制终端（手动面）也先走它——终端击键只在
    // 队列拒绝时回落（会话不在 / CLI 起不来）。带图不走它（CLI 硬拒 `--images`）。
    const queued = await this.tryQueuedDeliver(entry, surface);
    if (queued) {
      return { ok: true, messageId: entry.id, status: 'delivered', message: queued };
    }

    const socketDelivered = await this.tryInboxDeliver(entry, surface);
    if (socketDelivered) {
      return { ok: true, messageId: entry.id, status: 'delivered', message: socketDelivered };
    }

    const relay = surface.prompt;
    const peer = relay?.resolve(entry.sessionId) ?? null;
    // 层序随面变：**手动面（oneWay）中继退到最后**——跨会话包裹与「无需回复」注记
    // 只是同义外壳，却要多起一个 headless 子进程；层② 终端注入才是裸 user 文本的
    // 同形态替代。编排域反之：那里的 @weave 身份正是要投递的东西。
    // 发送人强制终端 = 只剩层②（另两层在宿主眼里都是「另一个会话发的」）。
    const layers: Array<'relay' | 'terminal'> =
      entry.forceTerminal === true
        ? ['terminal']
        : entry.oneWay === true
          ? ['terminal', 'relay']
          : ['relay', 'terminal'];
    for (const layer of layers) {
      if (layer === 'relay' && relay && peer) {
        this.memory.set(entry.id, { ...entry, status: 'delivering', via: 'relay' });
        if (this.runRelay(entry, relay, peer.name)) {
          this.awaitingAck.set(entry.sessionId, entry.id);
          return { ok: true, messageId: entry.id, status: 'delivering', message: this.memory.get(entry.id)! };
        }
        // 同会话中继在途：落队列，下轮冲洗
        this.memory.delete(entry.id);
      }
      if (layer === 'terminal' && !blocked && this.terminalChannel()) {
        const pane = await this.terminalPaneFor(session, project);
        if (pane) {
          this.memory.set(entry.id, { ...entry, status: 'delivering', via: 'terminal' });
          this.awaitingAck.set(entry.sessionId, entry.id);
          void this.runTerminalPrompt(entry.id, pane.id, this.wireTextOfEntry(entry));
          return { ok: true, messageId: entry.id, status: 'delivering', message: this.memory.get(entry.id)! };
        }
      }
    }
    // 三层全无通路（没凭据 / 没 peer / 没 pane / 模态框占着终端）：只有目标真的不在跑了才判死，
    // 判不出来（null）照旧入队等下一次事件或刷新器。
    if (this.sessionJudgedDead(entry.sessionId)) {
      return { ok: true, messageId: entry.id, status: 'failed', message: this.failOffline(entry) };
    }
    this.queueEntry(entry, project.token);
    const pending: PipeMessage = { ...entry, status: 'pending' };
    return { ok: true, messageId: entry.id, status: 'pending', message: pending };
  }

  /**
   * 层①-q 宿主自带队列（codex queue）：成功返回落定后的内存行；回落（无面 / 带图 /
   * CLI 失败）返回 null，调用方照旧走下一层。**队列冲洗也走它**。exit 0 只说明
   * 「已交给宿主队列」——真正的到达由 UPS 回执核销（codex 的队列投递在宿主眼里
   * 就是用户输入，UPS 原文与投递正文逐字相同，回执比对天然成立）。
   */
  private async tryQueuedDeliver(
    entry: PipeMessage,
    surface: MessagingSurface,
  ): Promise<PipeMessage | null> {
    const spec = surface.queuedPrompt;
    if (!spec || this.hasImagesEntry(entry)) return null;
    const { bin, args } = spec.command(entry.sessionId, this.wireTextOfEntry(entry));
    this.memory.set(entry.id, { ...entry, status: 'delivering', via: 'queue' });
    try {
      await spawnOnce(bin, args, spec.timeoutMs ?? 30_000, this.deps.spawnImpl);
    } catch {
      // 队列拒绝（会话不在 / CLI 起不来）：回落下一层，不留痕
      this.memory.delete(entry.id);
      return null;
    }
    return settleDelivered(this.channelDeps(), { ...entry, via: 'queue' } as PipeMessage, 'queue');
  }

  /**
   * 层①-a 直投尝试：成功返回落定后的内存行；回落（无面 / 无目标 / 强制终端 / 写失败）
   * 返回 null。**队列冲洗也走它**——冲洗恰好由「刚上报凭据的那条 hook 事件」触发，
   * 命中率最高；队列绕过它直奔中继，手动面就会凭空多出跨会话包裹与英文注记。
   */
  private async tryInboxDeliver(entry: PipeMessage, surface: MessagingSurface): Promise<PipeMessage | null> {
    const spec = surface.promptInbox;
    const target = this.inboxSockets.get(entry.sessionId);
    if (!spec || !target || entry.forceTerminal === true) return null;
    this.memory.set(entry.id, { ...entry, status: 'delivering', via: 'socket' });
    try {
      await deliverViaInboxSocket(spec, target, this.wireTextOfEntry(entry));
    } catch {
      // 凭据失效（resume 后 socket 名重生成等）：回落，不留痕
      this.memory.delete(entry.id);
      return null;
    }
    // 一条在手（任何层）：下一条先等它的 UPS 回执——同会话的队列必须是「1 送 1 回」。
    return settleDelivered(this.channelDeps(), entry, 'socket');
  }

  /** 入队（promptbox 追加 + 会话索引登记）。 */
  private queueEntry(entry: PipeMessage, token: string): void {
    appendQueueEntry(this.hooksDir, token, entry);
    this.queuedSessions.add(entry.sessionId);
  }

  private sessionJudgedDead(
    sessionId: string,
    liveness: Map<string, boolean> = this.deps.livenessOf?.() ?? combinedLivenessOf(),
  ): boolean {
    return sessionJudgedDeadIn(this.deps.sessions, sessionId, liveness);
  }

  private failOffline(entry: PipeMessage): PipeMessage {
    return failOfflineIn(this.memory, (m) => this.bus(m as Parameters<HookEventBus['emit']>[0]), entry);
  }

  private failQueuedOffline(sessionId: string, entries: readonly PromptboxEntry[]): void {
    failQueuedOfflineIn(this.deps, this.hooksDir, this.memory, (m) => this.bus(m as Parameters<HookEventBus['emit']>[0]), sessionId, entries);
    this.queuedSessions.delete(sessionId);
  }

  private relayDeps(): RelayDeps {
    return {
      headless: this.headless,
      getMemory: (id) => this.memory.get(id) ?? null,
      setMemory: (msg) => this.memory.set(msg.id, msg),
      awaitAck: (sessionId, messageId) => this.gate.await(sessionId, messageId),
      stall: (sessionId, msg, reason) => this.gate.stall(sessionId, msg, reason),
      commandModeOf: (text: string, sessionId: string) => this.commandModeOf(sessionId, text),
      armAckWatch: (msg) => this.gate.armAckWatch(msg),
      armCommandAck: (messageId, onRelease) =>
        this.gate.armCommandAck(messageId, (sessionId) => {
          onRelease(sessionId);
          if (this.queuedSessions.has(sessionId)) this.scheduleFlushContinuation(sessionId);
        }),
      onReleased: (sessionId) => {
        if (this.queuedSessions.has(sessionId)) this.scheduleFlushContinuation(sessionId);
      },
      emit: (m) => this.bus(m as Parameters<HookEventBus['emit']>[0]),
      ...(this.deps.bin ? { bin: this.deps.bin } : {}),
      ...(this.deps.relayTimeoutMs === undefined ? {} : { relayTimeoutMs: this.deps.relayTimeoutMs }),
    };
  }

  /** 层① 中继（判定与终态在 delivery/relay.ts）。 */
  private runRelay(entry: PipeMessage, relay: PromptRelaySpec, peerName: string): boolean {
    return runRelayIn(this.relayDeps(), entry, relay, peerName, this.wireTextOfEntry(entry));
  }

  /** 层② 终端注入终态（语义同中继：成功 delivered / 失败 failed 可见）。 */
  private async runTerminalPrompt(messageId: string, paneId: string, text: string): Promise<void> {
    const entry = this.memory.get(messageId);
    const surface = entry ? this.surfaceOfSession(entry.sessionId) : null;
    const images = entry?.attachments?.filter((a) => isImageMediaType(a.mediaType)) ?? [];
    // 剪贴板通道：面声明了键序（claude）且终端有实现（headless）才走——宿主只认
    // 「剪贴板 + 粘贴键」进图片，路径文本粘贴转换管线不跑（2026-12-04 实测定案）。
    // 正文用原文（不带图片路径行），文件附件照旧走 composePrompt 的路径行。
    const clipboardPaste =
      entry && images.length > 0 && terminalImagePasteOf(surface) !== null;
    await this.runTerminal(messageId, (terminal) => {
      if (clipboardPaste && terminal.pasteImages && entry) {
        const files = (entry.attachments ?? []).filter((a) => !isImageMediaType(a.mediaType));
        const body =
          files.length > 0 && surface?.attach
            ? surface.attach.composePrompt(entry.text, files)
            : entry.text;
        return terminal.pasteImages(paneId, images, body);
      }
      return terminal.sendText(paneId, text);
    }, paneId);
    // 带图补一记提交：paste 与末尾 CR 同拍写入时，claude 宿主消化附件块常把 CR 吞掉
    // （2026-11-11 实测：贴图消息全数要人工 enter；读屏探针认不出附件占位形态、
    // 永远失明）。隔一拍补打对已提交的空框是无操作、对被吞的那记是提交——两侧都安全。
    if (entry && hasImages(entry)) {
      await sleep(SUBMIT_PROBE_DELAY_MS);
      const current = this.memory.get(messageId);
      if (current && current.acked !== true && current.status === 'delivered')
        await terminalSendCr(this.terminalChannel(), paneId);
    }
  }

  /**
   * 层② 只补一记回车（重发「已贴进框、没回执」的行 / 队列行 Enter 按钮共用）：
   * 文本在上一次投递里已经落到会话的输入框，缺的只是那记提交键——重贴一次会在
   * 框里叠一份，用户收到两遍正文与两遍图。
   */
  private async runTerminalSubmit(messageId: string, paneId: string): Promise<void> {
    await this.runTerminal(messageId, (terminal) => terminal.sendKeys(paneId, '\r'));
  }

  private async runTerminal(
    messageId: string,
    write: (terminal: PromptTerminal) => Promise<void>,
    /** prompt 落点（层② 正文投递才有）：提交确认探针读屏用。 */
    promptPaneId?: string,
  ): Promise<void> {
    const msg = this.memory.get(messageId);
    if (!msg) return;
    const terminal = this.terminalChannel();
    if (!terminal) return;
    try {
      await write(terminal);
      // write 期间回执可能已到：按**当前行**收尾，别用写之前的快照把 acked 抹回去。
      // 行没了 = 期间被强制移除（投递卡死时人工清队头）：不写回，删了就是删了。
      const current = this.memory.get(messageId);
      if (!current) return;
      // 提交确认探针（全部层② prompt 布防）：paste 与末尾 CR 同拍写入时，宿主
      // 消化附件/长文常把那记 CR 吞掉——正文留在输入框、气泡却已「已发出」
      // （2026-11-09 实测；2026-11-24 放宽到全部 prompt + 周期重试，普通文本被吞
      // 也不再只靠人工）。探针等 2s 读屏，正文尾片段仍挂在输入行 = CR 没生效，
      // 补一记并周期重试直到片段消失/窗口结束；屏上没有 = 已提交，照常收尾。
      const text = this.wireTextOfEntry(current);
      if (promptPaneId && terminal.getPaneText && current.acked !== true) {
        void this.confirmPromptSubmit(messageId, promptPaneId, text);
      }
      const done: PipeMessage = { ...current, status: 'delivered', settledAt: new Date().toISOString() };
      this.memory.set(messageId, done);
      if (this.commandModeOf(current.sessionId, current.text)) this.armCommandAck(messageId);
      else this.armAckWatch(done);
      this.bus({
        kind: 'message.delivered',
        messageId,
        sessionId: msg.sessionId,
        at: new Date().toISOString(),
      });
    } catch (err) {
      const current = this.memory.get(messageId);
      if (!current) return; // 同上：被强制移除的行不写回、也不再置闸
      // 回执到了 = 文本确实进了会话（这次 write 报错也改不了这个事实）：按已送达收，不置闸
      if (current.acked === true) {
        const at = new Date().toISOString();
        this.memory.set(messageId, { ...current, status: 'delivered', settledAt: at });
        this.bus({ kind: 'message.delivered', messageId, sessionId: current.sessionId, at });
        return;
      }
      const failed: PipeMessage = {
        ...current,
        status: 'failed',
        error: err instanceof Error ? err.message : String(err),
        settledAt: new Date().toISOString(),
      };
      this.memory.set(messageId, failed);
      this.stall(msg.sessionId, failed, 'failed');
      this.bus({
        kind: 'message.finished',
        messageId,
        sessionId: msg.sessionId,
        status: 'failed',
        at: new Date().toISOString(),
      });
    }
  }

  /**
   * 提交确认探针：层② 贴完正文 2s 后读屏，该消息的**正文尾片段**仍挂在输入行
   * （屏上末尾紧跟提示框的 `❯ <正文尾…>`）= 末尾那记 CR 被吞——补一记（等价于
   * 人手那一下 enter；2026-11-09 实测带图消息 paste 与 CR 同拍写入时常被宿主
   * 消化附件吞掉，正文滞留输入框、只能人工提交）。判据只认正面证据、且要求
   * **片段贴着输入行前缀**：正文出现在对话流里（已提交成功的回显）不算；`❯` 行
   * 起至屏底拼接后认**结尾**（长正文被终端折成多行时不漏判）。
   *
   * **重试循环**（2026-11-24 用户裁决：一记不够就周期补，直到窗口结束）：补一记
   * 后复读，片段还在 = 没补上，隔一拍再来——宿主消化慢 / 连续吞键都能接住，
   * 不再留给人工。**每一拍都以当下读屏为前提**：片段从输入行消失（已提交 /
   * 已被回执认领 / 行被重发置 delivering）立即收手；pane 读不到也收手——
   * 「消息还在 TUI 输入框里」这个状态守不住就绝不盲打。总窗与未回执闸的自动
   * 清除窗（ackStallReleaseMs）对齐：行都没了还补什么。
   */
  /** 重启恢复的 delivering 行兜底落定（见构造函数布防）：探针窗过后仍未回执 =
   *  投递协程确已死透，落 delivered + stale 并解除该会话的回执闸（否则永久冻队）。 */
  private settleRestoredDelivery(messageId: string): void {
    const current = this.memory.get(messageId);
    if (!current || current.acked === true || current.status !== 'delivering') return;
    this.memory.set(messageId, {
      ...current,
      status: 'delivered',
      settledAt: new Date().toISOString(),
      stale: true,
      stalled: false,
    });
    this.gate.clearStall(current.sessionId, messageId);
    this.gate.release(current.sessionId, messageId);
    this.bus({ kind: 'message.stale', messageId, sessionId: current.sessionId, at: new Date().toISOString() });
    if (this.queuedSessions.has(current.sessionId)) this.scheduleFlushContinuation(current.sessionId);
  }

  /** 重启后对恢复的「已发出未回执」层② 行重新布防探针：pane 重定位（env 账已
   *  恢复，同投递口径）；定位不到就放弃——未回执闸照常接手，绝不盲打。 */
  private async rearmSubmitProbe(msg: PipeMessage): Promise<void> {
    const session = this.deps.sessions.getBySessionId(msg.sessionId);
    const project =
      session?.projectId == null ? null : this.deps.projects.getById(session.projectId);
    if (!session || !project) return;
    const pane = await this.terminalPaneFor(session, project);
    if (!pane) return;
    void this.confirmPromptSubmit(msg.id, pane.id, this.wireTextOfEntry(msg));
  }

  private async confirmPromptSubmit(messageId: string, paneId: string, text: string): Promise<void> {
    const terminal = this.terminalChannel();
    if (!terminal?.getPaneText) return;
    const tail = promptTailOf(text);
    if (!tail) return;
    const deadline = Date.now() + ACK_STALL_RELEASE_MS;
    let first = true;
    while (true) {
      await sleep(first ? SUBMIT_PROBE_DELAY_MS : SUBMIT_PROBE_RETRY_MS);
      first = false;
      // 每拍重验：回执到了（正常送达）/ 行被人工移除 / 已超窗——都停。delivering
      // 也认：重启恢复布防的行可能停在投递中态（runTerminal 协程死了没人落
      // delivered），正文已在框、探针就是它唯一的补 CR 与收尾出口。
      const current = this.memory.get(messageId);
      if (!current || current.acked === true) return;
      if (current.status !== 'delivered' && current.status !== 'delivering') return;
      if (Date.now() >= deadline) return;
      const screen = await terminal.getPaneText(paneId).catch(() => null);
      // 读不到不放弃：ring 空（daemon 重启后）是瞬态，下一拍再验；补键只认
      // 正面证据，读不到时这一拍本来就不会打。
      if (screen === null) continue;
      // 片段不在输入行 ≠ 已提交：分块投递下贴正文要数秒，首拍常撞上「贴了一半」
      // （尾片段还没上屏、折叠摘要也没出）——2026-11-26 实测长正文气泡不出全靠
      // 人手补 Enter 就是这里提前收手。改为对不上就等下一拍，只有「补键后复读
      // 确认消失」与「回执命中」两种正面证据才停；90s 窗内空转每拍只是读一次
      // ring 尾，不碰 pane、不发键。
      if (!screenTailMatches(screen, tail) && !screenPasteFolded(screen)) continue;
      try {
        await terminal.sendKeys(paneId, '\r');
      } catch {
        return; // 补打失败不落 failed：文本已在框里，未回执闸会接手（人工重发只补回车）
      }
      // 复读确认：正文/摘要都从输入行消失 = 补键生效（折叠态下成功的证据就是
      // 摘要消失）；还在 = 下一拍再来。
      await sleep(SUBMIT_PROBE_VERIFY_MS);
      const after = await terminal.getPaneText(paneId).catch(() => null);
      if (after !== null && !screenTailMatches(after, tail) && !screenPasteFolded(after)) {
        // 停在 delivering 的行（重启恢复布防的）由探针收尾成 delivered：runTerminal
        // 协程已死，这里不落它就永远「投递中」。armAckWatch 照常布（回执闸要看它）。
        const settled = this.memory.get(messageId);
        if (settled && settled.status === 'delivering') {
          const done: PipeMessage = { ...settled, status: 'delivered', settledAt: new Date().toISOString() };
          this.memory.set(messageId, done);
          this.armAckWatch(done);
          this.bus({ kind: 'message.delivered', messageId, sessionId: done.sessionId, at: new Date().toISOString() });
        } else {
          this.memory.set(messageId, { ...this.memory.get(messageId)!, settledAt: new Date().toISOString() });
        }
        return;
      }
    }
  }

  /** inject 通道：信封写 outbox → injected（fire-and-forget 语义）。 */
  private deliverInject(
    entry: PipeMessage,
    token: string,
    meta: MessageMeta,
    surface: MessagingSurface,
  ): SendResult {
    return deliverInjectIn(
      { hooksDir: this.hooksDir, memory: this.memory, bus: this.busSafe() },
      entry,
      token,
      meta,
      surface,
      this.wireTextOfEntry(entry),
    );
  }

  /** headless 通道：置 running → 无头 spawn；终态经 onSettle 后台回写。 */
  private deliverHeadless(
    entry: PipeMessage,
    cwd: string,
    meta: MessageMeta,
    surface: MessagingSurface,
  ): SendResult {
    return deliverHeadlessIn(
      {
        memory: this.memory,
        headless: this.headless,
        bus: this.busSafe(),
        ...(this.deps.bin ? { bin: this.deps.bin } : {}),
        ...(this.deps.timeoutMs === undefined ? {} : { timeoutMs: this.deps.timeoutMs }),
      },
      entry,
      cwd,
      meta,
      surface,
      this.wireTextOfEntry(entry),
    );
  }

  private bus(message: Parameters<HookEventBus['emit']>[0]): void {
    try {
      this.deps.bus?.emit(message);
    } catch {
      // 广播失败不影响投递
    }
  }
}
