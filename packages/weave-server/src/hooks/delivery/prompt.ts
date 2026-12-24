

import type { CommandInputMode, MessagingSurface, MessageMeta, PromptRelaySpec } from '@weavecode/harness';
import type { HookEventBus } from '../bus.js';
import type { HeadlessRunner } from '../headless-runner.js';
import type { InboxSocketRegistry } from '../inbox-socket.js';
import { isImageMediaType } from '../../repositories/uploads.js';
import { combinedLivenessOf } from '../../daemon/liveness.js';
import { deliverViaInboxSocket } from '../inbox-socket.js';
import { ACK_STALL_RELEASE_MS, dropInlineImagePaths, type AckGate } from './ack-gate.js';
import { hasImages, settleDelivered, spawnOnce, terminalImagePasteOf, type ChannelAttemptDeps } from './channels.js';
import { sleep } from './keys.js';
import type { MessageDelivererDeps, PipeMessage, PromptTerminal, SendResult } from './types.js';
import {
  SUBMIT_PROBE_DELAY_MS,
  SUBMIT_PROBE_RETRY_MS,
  SUBMIT_PROBE_VERIFY_MS,
  promptTailOf,
  screenPasteFolded,
  screenTailMatches,
} from './probe.js';
import {
  appendQueueEntry,
  failOffline as failOfflineMessage,
  failQueuedOffline as failQueuedOfflineMessages,
  sessionJudgedDead as isSessionDead,
} from './queue.js';
import type { PromptboxEntry } from '../promptbox.js';
import { runRelay as runRelayProcess, type RelayDeps } from './relay.js';
import { deliverHeadless as deliverHeadlessRun, deliverInject as deliverInjectOutbox } from './send.js';

export interface PromptHost {
  readonly deps: MessageDelivererDeps;
  readonly hooksDir: string;
  readonly memory: Map<string, PipeMessage>;
  readonly awaitingAck: Map<string, string>;
  readonly gate: AckGate;
  readonly queuedSessions: Set<string>;
  readonly headless: HeadlessRunner;
  readonly inboxSockets: InboxSocketRegistry;
  modalBlocked(sessionId: string): boolean;
  pasteFirstEntry(entry: PipeMessage): boolean;
  terminalChannel(): PromptTerminal | null;
  terminalPaneFor(
    session: { sessionId: string; title: string | null },
    project: { path: string },
  ): Promise<{ id: string } | null>;
  wireTextOfEntry(entry: PipeMessage): string;
  hasImagesEntry(entry: PipeMessage): boolean;
  surfaceOfSession(sessionId: string): MessagingSurface | null;
  commandModeOf(sessionId: string, text: string): CommandInputMode | null;
  bus(message: Parameters<HookEventBus['emit']>[0]): void;
  busSafe(): Pick<HookEventBus, 'emit'>;
  channelDeps(): ChannelAttemptDeps;
  armAckWatch(msg: PipeMessage): void;
  armCommandAck(messageId: string): void;
  stall(sessionId: string, msg: PipeMessage, reason: 'unacked' | 'failed'): void;
  scheduleFlushContinuation(sessionId: string): void;
}

/** 补一记提交 CR（带图 paste 后用；通道没了就放弃，交给未回执闸）。 */
async function terminalSendCr(terminal: PromptTerminal | null, paneId: string): Promise<void> {
  try {
    await terminal?.sendKeys(paneId, '\r');
  } catch {
    // 补打失败不落 failed：文本已在框里，未回执闸会接手
  }
}


/** prompt 通道入口（send 的即时路径）：层① 命中即时中继，层② 异步找 pane，都不行入队。 */
export async function deliverPrompt(host: PromptHost,
  entry: PipeMessage,
  session: { sessionId: string; title: string | null },
  project: { token: string; path: string },
  surface: MessagingSurface,
): Promise<SendResult> {
  // 目标已判死：三层全是假象——socket 凭据活在会话进程里、pane 随窗口没了、
  // peer 登记是残留，投出去只会换来一条「送进虚空」的假 delivered（60s 后从
  // 待发送消失、120s 后才以 stalled 冒头）。直接落 offline：当场可见、可重发。
  if (sessionJudgedDead(host, entry.sessionId)) {
    return { ok: true, messageId: entry.id, status: 'failed', message: failOffline(host, entry) };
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
  const blocked = host.modalBlocked(entry.sessionId);
  if (!blocked && host.pasteFirstEntry(entry) && host.terminalChannel()) {
    const imgPane = await host.terminalPaneFor(session, project);
    if (imgPane) {
      host.memory.set(entry.id, { ...entry, status: 'delivering', via: 'terminal' });
      host.awaitingAck.set(entry.sessionId, entry.id);
      void runTerminalPrompt(host, entry.id, imgPane.id, host.wireTextOfEntry(entry));
      return { ok: true, messageId: entry.id, status: 'delivering', message: host.memory.get(entry.id)! };
    }
  }
  // 层①-q 宿主自带队列（codex queue）：消息进目标会话自己的队列，活会话 <1s 注入。
  // 它在宿主眼里**就是用户输入**，故强制终端（手动面）也先走它——终端击键只在
  // 队列拒绝时回落（会话不在 / CLI 起不来）。带图不走它（CLI 硬拒 `--images`）。
  const queued = await tryQueuedDeliver(host, entry, surface);
  if (queued) {
    return { ok: true, messageId: entry.id, status: 'delivered', message: queued };
  }

  const socketDelivered = await tryInboxDeliver(host, entry, surface);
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
      host.memory.set(entry.id, { ...entry, status: 'delivering', via: 'relay' });
      if (runRelay(host, entry, relay, peer.name)) {
        host.awaitingAck.set(entry.sessionId, entry.id);
        return { ok: true, messageId: entry.id, status: 'delivering', message: host.memory.get(entry.id)! };
      }
      // 同会话中继在途：落队列，下轮冲洗
      host.memory.delete(entry.id);
    }
    if (layer === 'terminal' && !blocked && host.terminalChannel()) {
      const pane = await host.terminalPaneFor(session, project);
      if (pane) {
        host.memory.set(entry.id, { ...entry, status: 'delivering', via: 'terminal' });
        host.awaitingAck.set(entry.sessionId, entry.id);
        void runTerminalPrompt(host, entry.id, pane.id, host.wireTextOfEntry(entry));
        return { ok: true, messageId: entry.id, status: 'delivering', message: host.memory.get(entry.id)! };
      }
    }
  }
  // 三层全无通路（没凭据 / 没 peer / 没 pane / 模态框占着终端）：只有目标真的不在跑了才判死，
  // 判不出来（null）照旧入队等下一次事件或刷新器。
  if (sessionJudgedDead(host, entry.sessionId)) {
    return { ok: true, messageId: entry.id, status: 'failed', message: failOffline(host, entry) };
  }
  queueEntry(host, entry, project.token);
  const pending: PipeMessage = { ...entry, status: 'pending' };
  return { ok: true, messageId: entry.id, status: 'pending', message: pending };
}

/**
 * 层①-q 宿主自带队列（codex queue）：成功返回落定后的内存行；回落（无面 / 带图 /
 * CLI 失败）返回 null，调用方照旧走下一层。**队列冲洗也走它**。exit 0 只说明
 * 「已交给宿主队列」——真正的到达由 UPS 回执核销（codex 的队列投递在宿主眼里
 * 就是用户输入，UPS 原文与投递正文逐字相同，回执比对天然成立）。
 */
export async function tryQueuedDeliver(host: PromptHost,
  entry: PipeMessage,
  surface: MessagingSurface,
): Promise<PipeMessage | null> {
  const spec = surface.queuedPrompt;
  if (!spec || host.hasImagesEntry(entry)) return null;
  const { bin, args } = spec.command(entry.sessionId, host.wireTextOfEntry(entry));
  host.memory.set(entry.id, { ...entry, status: 'delivering', via: 'queue' });
  try {
    await spawnOnce(bin, args, spec.timeoutMs ?? 30_000, host.deps.spawnImpl);
  } catch {
    // 队列拒绝（会话不在 / CLI 起不来）：回落下一层，不留痕
    host.memory.delete(entry.id);
    return null;
  }
  return settleDelivered(host.channelDeps(), { ...entry, via: 'queue' } as PipeMessage, 'queue');
}

/**
 * 层①-a 直投尝试：成功返回落定后的内存行；回落（无面 / 无目标 / 强制终端 / 写失败）
 * 返回 null。**队列冲洗也走它**——冲洗恰好由「刚上报凭据的那条 hook 事件」触发，
 * 命中率最高；队列绕过它直奔中继，手动面就会凭空多出跨会话包裹与英文注记。
 */
export async function tryInboxDeliver(host: PromptHost, entry: PipeMessage, surface: MessagingSurface): Promise<PipeMessage | null> {
  const spec = surface.promptInbox;
  const target = host.inboxSockets.get(entry.sessionId);
  if (!spec || !target || entry.forceTerminal === true) return null;
  host.memory.set(entry.id, { ...entry, status: 'delivering', via: 'socket' });
  try {
    await deliverViaInboxSocket(spec, target, host.wireTextOfEntry(entry));
  } catch {
    // 凭据失效（resume 后 socket 名重生成等）：回落，不留痕
    host.memory.delete(entry.id);
    return null;
  }
  // 一条在手（任何层）：下一条先等它的 UPS 回执——同会话的队列必须是「1 送 1 回」。
  return settleDelivered(host.channelDeps(), entry, 'socket');
}

/** 入队（promptbox 追加 + 会话索引登记）。 */
export function queueEntry(host: PromptHost, entry: PipeMessage, token: string): void {
  appendQueueEntry(host.hooksDir, token, entry);
  host.queuedSessions.add(entry.sessionId);
}

export function sessionJudgedDead(host: PromptHost,
  sessionId: string,
  liveness: Map<string, boolean> = host.deps.livenessOf?.() ?? combinedLivenessOf(),
): boolean {
  return isSessionDead(host.deps.sessions, sessionId, liveness);
}

export function failOffline(host: PromptHost, entry: PipeMessage): PipeMessage {
  return failOfflineMessage(host.memory, (m) => host.bus(m as Parameters<HookEventBus['emit']>[0]), entry);
}

export function failQueuedOffline(host: PromptHost, sessionId: string, entries: readonly PromptboxEntry[]): void {
  failQueuedOfflineMessages(host.deps, host.hooksDir, host.memory, (m) => host.bus(m as Parameters<HookEventBus['emit']>[0]), sessionId, entries);
  host.queuedSessions.delete(sessionId);
}

export function relayDeps(host: PromptHost): RelayDeps {
  return {
    headless: host.headless,
    getMemory: (id) => host.memory.get(id) ?? null,
    setMemory: (msg) => host.memory.set(msg.id, msg),
    awaitAck: (sessionId, messageId) => host.gate.await(sessionId, messageId),
    stall: (sessionId, msg, reason) => host.gate.stall(sessionId, msg, reason),
    commandModeOf: (text: string, sessionId: string) => host.commandModeOf(sessionId, text),
    armAckWatch: (msg) => host.gate.armAckWatch(msg),
    armCommandAck: (messageId, onRelease) =>
      host.gate.armCommandAck(messageId, (sessionId) => {
        onRelease(sessionId);
        if (host.queuedSessions.has(sessionId)) host.scheduleFlushContinuation(sessionId);
      }),
    onReleased: (sessionId) => {
      if (host.queuedSessions.has(sessionId)) host.scheduleFlushContinuation(sessionId);
    },
    emit: (m) => host.bus(m as Parameters<HookEventBus['emit']>[0]),
    ...(host.deps.bin ? { bin: host.deps.bin } : {}),
    ...(host.deps.relayTimeoutMs === undefined ? {} : { relayTimeoutMs: host.deps.relayTimeoutMs }),
  };
}

/** 层① 中继（判定与终态在 delivery/relay.ts）。 */
export function runRelay(host: PromptHost, entry: PipeMessage, relay: PromptRelaySpec, peerName: string): boolean {
  return runRelayProcess(relayDeps(host), entry, relay, peerName, host.wireTextOfEntry(entry));
}

/** 层② 终端注入终态（语义同中继：成功 delivered / 失败 failed 可见）。 */
export async function runTerminalPrompt(host: PromptHost, messageId: string, paneId: string, text: string): Promise<void> {
  const entry = host.memory.get(messageId);
  const surface = entry ? host.surfaceOfSession(entry.sessionId) : null;
  const images = entry?.attachments?.filter((a) => isImageMediaType(a.mediaType)) ?? [];
  // 剪贴板通道：面声明了键序（claude）且终端有实现（headless）才走。宿主把
  // bracketed paste 里的图片路径行也转成 image block（2026-12-24 实测 2.1.337），
  // 正文须先剥掉图片路径行，否则和粘贴键进的图叠成两张；文件附件照旧走 composePrompt。
  const clipboardPaste =
    entry && images.length > 0 && terminalImagePasteOf(surface) !== null;
  await runTerminal(host, messageId, (terminal) => {
    if (clipboardPaste && terminal.pasteImages && entry) {
      const files = (entry.attachments ?? []).filter((a) => !isImageMediaType(a.mediaType));
      const text = dropInlineImagePaths(entry.text, entry.attachments).trim();
      const body =
        files.length > 0 && surface?.attach
          ? surface.attach.composePrompt(text, files)
          : text;
      return terminal.pasteImages(paneId, images, body);
    }
    return terminal.sendText(paneId, text);
  }, paneId);
  // 带图补一记提交：paste 与末尾 CR 同拍写入时，claude 宿主消化附件块常把 CR 吞掉
  // （2026-11-11 实测：贴图消息全数要人工 enter；读屏探针认不出附件占位形态、
  // 永远失明）。隔一拍补打对已提交的空框是无操作、对被吞的那记是提交——两侧都安全。
  if (entry && hasImages(entry)) {
    await sleep(SUBMIT_PROBE_DELAY_MS);
    const current = host.memory.get(messageId);
    if (current && current.acked !== true && current.status === 'delivered')
      await terminalSendCr(host.terminalChannel(), paneId);
  }
}

/**
 * 层② 只补一记回车（重发「已贴进框、没回执」的行 / 队列行 Enter 按钮共用）：
 * 文本在上一次投递里已经落到会话的输入框，缺的只是那记提交键——重贴一次会在
 * 框里叠一份，用户收到两遍正文与两遍图。
 */
export async function runTerminalSubmit(host: PromptHost, messageId: string, paneId: string): Promise<void> {
  await runTerminal(host, messageId, (terminal) => terminal.sendKeys(paneId, '\r'));
}

export async function runTerminal(host: PromptHost,
  messageId: string,
  write: (terminal: PromptTerminal) => Promise<void>,
  /** prompt 落点（层② 正文投递才有）：提交确认探针读屏用。 */
  promptPaneId?: string,
): Promise<void> {
  const msg = host.memory.get(messageId);
  if (!msg) return;
  const terminal = host.terminalChannel();
  if (!terminal) return;
  try {
    await write(terminal);
    // write 期间回执可能已到：按**当前行**收尾，别用写之前的快照把 acked 抹回去。
    // 行没了 = 期间被强制移除（投递卡死时人工清队头）：不写回，删了就是删了。
    const current = host.memory.get(messageId);
    if (!current) return;
    // 提交确认探针（全部层② prompt 布防）：paste 与末尾 CR 同拍写入时，宿主
    // 消化附件/长文常把那记 CR 吞掉——正文留在输入框、气泡却已「已发出」
    // （2026-11-09 实测；2026-11-24 放宽到全部 prompt + 周期重试，普通文本被吞
    // 也不再只靠人工）。探针等 2s 读屏，正文尾片段仍挂在输入行 = CR 没生效，
    // 补一记并周期重试直到片段消失/窗口结束；屏上没有 = 已提交，照常收尾。
    const text = host.wireTextOfEntry(current);
    if (promptPaneId && terminal.getPaneText && current.acked !== true) {
      void confirmPromptSubmit(host, messageId, promptPaneId, text);
    }
    const done: PipeMessage = { ...current, status: 'delivered', settledAt: new Date().toISOString() };
    host.memory.set(messageId, done);
    if (host.commandModeOf(current.sessionId, current.text)) host.armCommandAck(messageId);
    else host.armAckWatch(done);
    host.bus({
      kind: 'message.delivered',
      messageId,
      sessionId: msg.sessionId,
      at: new Date().toISOString(),
    });
  } catch (err) {
    const current = host.memory.get(messageId);
    if (!current) return; // 同上：被强制移除的行不写回、也不再置闸
    // 回执到了 = 文本确实进了会话（这次 write 报错也改不了这个事实）：按已送达收，不置闸
    if (current.acked === true) {
      const at = new Date().toISOString();
      host.memory.set(messageId, { ...current, status: 'delivered', settledAt: at });
      host.bus({ kind: 'message.delivered', messageId, sessionId: current.sessionId, at });
      return;
    }
    const failed: PipeMessage = {
      ...current,
      status: 'failed',
      error: err instanceof Error ? err.message : String(err),
      settledAt: new Date().toISOString(),
    };
    host.memory.set(messageId, failed);
    host.stall(msg.sessionId, failed, 'failed');
    host.bus({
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
export function settleRestoredDelivery(host: PromptHost, messageId: string): void {
  const current = host.memory.get(messageId);
  if (!current || current.acked === true || current.status !== 'delivering') return;
  host.memory.set(messageId, {
    ...current,
    status: 'delivered',
    settledAt: new Date().toISOString(),
    stale: true,
    stalled: false,
  });
  host.gate.clearStall(current.sessionId, messageId);
  host.gate.release(current.sessionId, messageId);
  host.bus({ kind: 'message.stale', messageId, sessionId: current.sessionId, at: new Date().toISOString() });
  if (host.queuedSessions.has(current.sessionId)) host.scheduleFlushContinuation(current.sessionId);
}

/** 重启后对恢复的「已发出未回执」层② 行重新布防探针：pane 重定位（env 账已
 *  恢复，同投递口径）；定位不到就放弃——未回执闸照常接手，绝不盲打。 */
export async function rearmSubmitProbe(host: PromptHost, msg: PipeMessage): Promise<void> {
  const session = host.deps.sessions.getBySessionId(msg.sessionId);
  const project =
    session?.projectId == null ? null : host.deps.projects.getById(session.projectId);
  if (!session || !project) return;
  const pane = await host.terminalPaneFor(session, project);
  if (!pane) return;
  void confirmPromptSubmit(host, msg.id, pane.id, host.wireTextOfEntry(msg));
}

export async function confirmPromptSubmit(host: PromptHost, messageId: string, paneId: string, text: string): Promise<void> {
  const terminal = host.terminalChannel();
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
    const current = host.memory.get(messageId);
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
      const settled = host.memory.get(messageId);
      if (settled && settled.status === 'delivering') {
        const done: PipeMessage = { ...settled, status: 'delivered', settledAt: new Date().toISOString() };
        host.memory.set(messageId, done);
        host.armAckWatch(done);
        host.bus({ kind: 'message.delivered', messageId, sessionId: done.sessionId, at: new Date().toISOString() });
      } else {
        host.memory.set(messageId, { ...host.memory.get(messageId)!, settledAt: new Date().toISOString() });
      }
      return;
    }
  }
}

/** inject 通道：信封写 outbox → injected（fire-and-forget 语义）。 */
export function deliverInject(host: PromptHost,
  entry: PipeMessage,
  token: string,
  meta: MessageMeta,
  surface: MessagingSurface,
): SendResult {
  return deliverInjectOutbox(
    { hooksDir: host.hooksDir, memory: host.memory, bus: host.busSafe() },
    entry,
    token,
    meta,
    surface,
    host.wireTextOfEntry(entry),
  );
}

/** headless 通道：置 running → 无头 spawn；终态经 onSettle 后台回写。 */
export function deliverHeadless(host: PromptHost,
  entry: PipeMessage,
  cwd: string,
  meta: MessageMeta,
  surface: MessagingSurface,
): SendResult {
  return deliverHeadlessRun(
    {
      memory: host.memory,
      headless: host.headless,
      bus: host.busSafe(),
      ...(host.deps.bin ? { bin: host.deps.bin } : {}),
      ...(host.deps.timeoutMs === undefined ? {} : { timeoutMs: host.deps.timeoutMs }),
    },
    entry,
    cwd,
    meta,
    surface,
    host.wireTextOfEntry(entry),
  );
}
