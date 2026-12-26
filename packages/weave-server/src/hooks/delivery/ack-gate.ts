import { createHash } from 'node:crypto';
import type { PipeMessage } from './types.js';
import { isImageMediaType } from '../../repositories/uploads.js';

/**
 * 回执闸与暂停闸（消息域投递的「1 送 1 回」秩序）：
 *
 * - **回执闸**（`awaitingAck`）：同会话队头在等它的 UPS 回执——终端层把一条贴进
 *   输入框后必须等回执才发下一条，再贴一份会在同一个框里叠成一段（两条并一条提交）。
 * - **暂停闸**（`stalled`）：未回执超窗 / 投递失败 → 该会话队列冲洗暂停；解除 =
 *   回执命中 / 手动重发 / 到点自动清除（「已发出却没回执」的行到点直接从队列清除）。
 *
 * 两个闸的状态都活在宿主（MessageDeliverer）的 Map 里，本模块只承载**判定与计时
 * 逻辑**；宿主以回调形式提供状态读写（`store`），闸自己不持有数据——测试可以直接
 * 注入假 store。
 */

/** 暂停闸成因：`unacked` = 已发出却没等到回执；`failed` = 投递失败。 */
export type StallReason = 'unacked' | 'failed';

export interface AckGateTimes {
  /** 未回执判 stall 的等待窗（ms）。 */
  ackStallMs: number;
  /** stall 自动解除窗（ms）；「已发出却没回执」的行到点从队列清除。 */
  ackStallReleaseMs: number;
  /** 斜杠命令的回执宽限（ms）：内建命令不发 UPS，宽限过即按已送达收。 */
  commandAckGraceMs: number;
}

export interface AckGateStore {
  /** 队头在等的消息 id（sessionId → messageId）。 */
  awaitingAck: Map<string, string>;
  /** 暂停闸（sessionId → 成因）。 */
  stalled: Map<string, { messageId: string; reason: StallReason }>;
  /** 内存消息行（闸读写它的 acked/status/stalled/releaseAt）。 */
  memory: Map<string, PipeMessage>;
}

export interface AckGateEvents {
  /** 消息域帧（message.stalled 等）；失败静默由宿主的 bus 包装保证。 */
  emit(message: { kind: string; [key: string]: unknown }): void;
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export const ACK_STALL_RELEASE_MS = 90_000;

export class AckGate {
  constructor(
    private readonly store: AckGateStore,
    private readonly times: AckGateTimes,
    private readonly events: AckGateEvents,
    /** 这段输入是不是宿主的命令形态（触发符表归能力面：`/` 命令、`!` bash 模式）。
     *  命令形态的输入多半不发 prompt 提交事件，回执走短窗口。 */
    private readonly isCommandInput: (sessionId: string, text: string) => boolean = () => false,
  ) {}

  /** 等回执的那条已经落地（回执到 / 失败 / 行没了）→ 撤防，返回 true。 */
  open(sessionId: string): boolean {
    const id = this.store.awaitingAck.get(sessionId);
    if (id === undefined) return true;
    const msg = this.store.memory.get(id);
    if (msg && msg.acked !== true && msg.status !== 'failed' && msg.status !== 'timeout') return false;
    this.store.awaitingAck.delete(sessionId);
    return true;
  }

  /** 队头在等回执？（send 的低延迟路径用：压着就只能排队。） */
  awaiting(sessionId: string): boolean {
    return !this.open(sessionId);
  }

  /** 队头在等的那条消息 id（重发「只补回车」判定用）。 */
  headOf(sessionId: string): string | undefined {
    return this.store.awaitingAck.get(sessionId);
  }

  /** 占住队头（投递出手即登记：下一条必须等它的回执）。 */
  await(sessionId: string, messageId: string): void {
    this.store.awaitingAck.set(sessionId, messageId);
  }

  /** 撤防（回执命中 / 行被删 / 会话退出时）。 */
  release(sessionId: string, messageId?: string): void {
    if (messageId === undefined) {
      this.store.awaitingAck.delete(sessionId);
      return;
    }
    if (this.store.awaitingAck.get(sessionId) === messageId) {
      this.store.awaitingAck.delete(sessionId);
    }
  }

  /** 该会话是否处于暂停闸（冲洗入口的第一道检查）。 */
  isStalled(sessionId: string): boolean {
    return this.store.stalled.has(sessionId);
  }

  /** 暂停闸成因行（重发判定 / 诊断面用）。 */
  stallCause(sessionId: string): { messageId: string; reason: StallReason } | undefined {
    return this.store.stalled.get(sessionId);
  }

  /** 解除暂停闸（回执命中 / 手动重发 / 行删除时）。 */
  clearStall(sessionId: string, messageId?: string): void {
    const cause = this.store.stalled.get(sessionId);
    if (!cause) return;
    if (messageId === undefined || cause.messageId === messageId) {
      this.store.stalled.delete(sessionId);
    }
  }

  /**
   * 未回执闸布防：prompt 送达后 `ackStallMs` 内没等到 UPS 回执 → 暂停该会话队列。
   * 斜杠命令走 `armCommandAck`（内建命令压根不发 UPS）。
   */
  armAckWatch(msg: PipeMessage): void {
    const timer = setTimeout(() => {
      const current = this.store.memory.get(msg.id);
      if (!current || current.acked || current.status !== 'delivered') return;
      this.stall(msg.sessionId, current, 'unacked');
    }, this.times.ackStallMs);
    timer.unref?.();
  }

  /**
   * 斜杠命令的回执收尾：给一个短窗口等 UPS——skill/插件命令会报，届时正常核销；
   * 窗口过期还没回执 = 宿主内建命令（`/compact` 之类压根不发 UPS），按已送达收、
   * 解闸续排，**不布防未回执闸**（否则压缩几分钟里整段显示「发送中」）。
   * 翻牌要发帧：web 只靠 message.* 帧刷新投递行，静默翻牌 = 「已发出」挂到行消失。
   */
  armCommandAck(messageId: string, onRelease: (sessionId: string) => void): void {
    const timer = setTimeout(() => {
      const current = this.store.memory.get(messageId);
      if (!current || current.acked || current.status !== 'delivered') return;
      this.claim(current.sessionId, messageId);
      onRelease(current.sessionId);
    }, this.times.commandAckGraceMs);
    timer.unref?.();
  }

  /**
   * 活动旁证翻牌：内建命令与 bash 模式都没有 UPS 回执，宿主受理后的任何 hook
   * 事件（`/compact` → PreCompact…、`!cmd` → 转录里的 `<bash-stdout>`）都是
   * 「命令已执行」的证据——该会话还挂着「已发出未回执」的命令行就及时翻牌
   * （5s 短窗口只是兜底）。普通文本行有 UPS 正路，不掺和（会话重启清空输入框
   * 那类「发了没进」要靠未回执闸说话）。返回是否翻了牌（测试用）。
   */
  noteActivity(sessionId: string): boolean {
    let flipped = false;
    for (const msg of this.store.memory.values()) {
      if (msg.sessionId !== sessionId || msg.acked || msg.status !== 'delivered') continue;
      if (msg.mode !== 'prompt' || !this.isCommandInput(sessionId, msg.text)) continue;
      this.claim(sessionId, msg.id);
      flipped = true;
    }
    return flipped;
  }

  /**
   * 活动解闸（不翻牌）：会话来了任何 hook 事件 = 宿主活着且在消费。unacked 闸
   * 挂着时队列冻结最长 30s+90s——回执比对不上（宿主把正文变形）的行没必要陪冻，
   * 旁证一到就**只解闸续排**：行保持「已发出未回执」挂着等人重发，不翻 acked
   * （「发了没进」的判断权仍归未回执闸，闸自己照常 30s 落定该行）。
   */
  releaseStallOnActivity(sessionId: string): boolean {
    const cause = this.store.stalled.get(sessionId);
    if (cause?.reason !== 'unacked') return false;
    this.store.stalled.delete(sessionId);
    this.release(sessionId, cause.messageId);
    const current = this.store.memory.get(cause.messageId);
    if (current) this.store.memory.set(cause.messageId, { ...current, stalled: false });
    this.events.emit({
      kind: 'message.stallReleased',
      messageId: cause.messageId,
      sessionId,
      at: new Date().toISOString(),
    });
    return true;
  }

  /**
   * 回执落地（UPS 命中 / 重发前的记录复核命中 / 命令收尾共用）：标 acked、摘掉
   * 暂停态与「疑似未送达」、清暂停闸、撤防、发 acknowledged 帧。`eventId` = 对上的
   * 开轮事件（对话面据此把投递行挂到气泡上）；命令收尾与会话记录文件复核到的没有。
   */
  claim(sessionId: string, messageId: string, eventId?: number): void {
    const current = this.store.memory.get(messageId);
    if (!current || current.acked) return;
    this.store.memory.set(messageId, {
      ...current,
      acked: true,
      stalled: false,
      // 迟到的回执同样证明已送达：「疑似未送达」一并摘掉，否则认领它的气泡会一直
      // 顶着「可重发」直到行被清扫。
      stale: false,
      // 回执命中即送达已成事实：行还停在 delivering（runTerminal 协程死于重启窗
      // 等）或 failed（写完后才报错）就在这一拍收尾成 delivered——delivering+acked
      // 的行 listVisible 无 TTL 常驻、探针又只管未 acked 的，没人收尾就永远
      // 「投递中」；failed+acked 则会一直顶着「可重发」。
      ...(current.status === 'delivering' || current.status === 'failed'
        ? {
            status: 'delivered',
            settledAt: new Date().toISOString(),
            error: null,
            reason: undefined,
          }
        : {}),
      ...(eventId === undefined ? {} : { ackedEventId: eventId }),
    });
    // 回执命中暂停闸成因 → 闸解除；队头在等它 → 撤防（下一条可以发了）。
    if (this.store.stalled.get(sessionId)?.messageId === messageId) {
      this.store.stalled.delete(sessionId);
    }
    this.release(sessionId, messageId);
    this.events.emit({
      kind: 'message.acknowledged',
      messageId,
      sessionId,
      // 命中的那条开轮事件：对话面据此把「队列行退场」与「气泡出现」放进同一拍
      // （精确配对键；文案比对只是它的兜底）。内建命令没有这一轮，帧照发不带它。
      ...(eventId === undefined ? {} : { eventId }),
      at: new Date().toISOString(),
    });
  }

  /** 置闸：成因消息标记 stalled（常驻在途视图）+ message.stalled 帧（web 重拉）。 */
  stall(sessionId: string, msg: PipeMessage, reason: StallReason): void {
    this.store.stalled.set(sessionId, { messageId: msg.id, reason });
    const current = this.store.memory.get(msg.id);
    // 「已发出却没回执」那条闸到点会被清出队列（见 release）：把时刻一并下发，
    // web 拿它走倒计时。投递失败的行没有这回事——它本来就是失败态，留在队列里等人重发。
    const clearAt =
      current && current.status === 'delivered' && current.acked !== true
        ? new Date(Date.now() + this.times.ackStallReleaseMs).toISOString()
        : null;
    if (current) this.store.memory.set(msg.id, { ...current, stalled: true, releaseAt: clearAt });
    this.events.emit({
      kind: 'message.stalled',
      messageId: msg.id,
      sessionId,
      reason,
      at: new Date().toISOString(),
    });
    const release = setTimeout(
      () => this.autoRelease(sessionId, msg.id),
      this.times.ackStallReleaseMs,
    );
    release.unref?.();
  }

  /**
   * 闸到点自动解除：回执一直不来 = 那条很可能压根没进对话（贴着文本按下去的时候
   * 会话正在重启，输入框被清掉就是这样），闸不能因此把该会话的队列永久停住。
   * 「已发出却没回执」的行到点**保留**（不再清除——2026-11-29 实测：层② CR 被
   * 吐时回执迟到数分钟，行被清后气泡孤悬、对话里查无此信），标记 `stale` 让
   * web 呈「疑似未送达、可重发」；投递失败的行本来就一直留着。两者都只解闸续排。
   */
  autoRelease(sessionId: string, messageId: string): void {
    // 期间已被回执 / 重发 / 删除处理过：闸不在了或换了成因，这一拍作废。
    if (this.store.stalled.get(sessionId)?.messageId !== messageId) return;
    const current = this.store.memory.get(messageId);
    if (current && current.status === 'delivered' && current.acked !== true) {
      this.store.memory.set(messageId, { ...current, stale: true, stalled: false });
      this.events.emit({
        kind: 'message.stale',
        messageId,
        sessionId,
        at: new Date().toISOString(),
      });
    }
    this.store.stalled.delete(sessionId);
    this.release(sessionId, messageId);
    this.onAutoRelease?.(sessionId, messageId);
  }

  /** 手动删除的收尾：摘行 + 解闸 + 撤防 + dismissed 帧 + 续排回调。 */
  dropAndRelease(sessionId: string, messageId: string): void {
    this.store.memory.delete(messageId);
    this.store.stalled.delete(sessionId);
    this.release(sessionId, messageId);
    this.events.emit({
      kind: 'message.dismissed',
      messageId,
      sessionId,
      at: new Date().toISOString(),
    });
    this.onAutoRelease?.(sessionId, messageId);
  }

  /** 闸解除后的续排钩子（宿主接 `scheduleFlushContinuation`）。 */
  onAutoRelease?: (sessionId: string, messageId: string) => void;

  /** 最近一次 `acknowledge` 是否命中（宿主据此决定要不要续排排空）。 */
  hitLast = false;

  /**
   * 投递回执核销（UPS 到达）：prompt 原文与在途条目匹配即成真。一条 UPS 可以
   * 核销多条在途（宿主把连发的几条合成一次提交）；返回命中消息的随附图 id。
   */
  acknowledge(
    sessionId: string,
    prompt: string,
    eventId: number | undefined,
    opts: { ackMinText: number },
  ): string[] {
    const imageIds: string[] = [];
    let hit = false;
    this.hitLast = false;
    for (const msg of [...this.store.memory.values()].reverse()) {
      if (msg.sessionId !== sessionId || msg.acked || msg.mode !== 'prompt') continue;
      if (!promptMatchesMessage(prompt, msg, opts.ackMinText)) continue;
      hit = true;
      this.claim(sessionId, msg.id, eventId);
      imageIds.push(...(msg.attachments?.map((i) => i.id) ?? []));
    }
    this.hitLast = hit;
    return hit ? imageIds : [];
  }

  /** 会话退出：进程没了，这一条的回执再也不会到——撤防即可（死信落定归宿主）。 */
  sessionExited(sessionId: string): void {
    this.release(sessionId);
  }

  /** 测试/等待辅助：到点再解析（原实现内联在 awaitInboxReady 的轮询里）。 */
  static sleep = sleep;
}

/** 回执比对归一：剥掉 Claude Code 给会话间消息裹的外壳再折叠空白。宿主还会把
 *  超 long paste 段折成 `<pasted_content id="…">…</pasted_content>`（折叠标记
 *  两侧各塞一个换行，原属性值全保留），并把终端粘贴残留的 ANSI 颜色/控制序列
 *  剥掉（`\x1b[36;1m` 等；用户粘贴日志实测，不剥长文本包含比对永远对不上）——
 *  不剥它，长粘贴消息的回执永远比不中、气泡与「已发出」行并排滞留。 */
export function normalizePromptText(text: string): string {
  return text
    .replace(/<\/?cross-session-message[^>]*>/g, '')
    .replace(/<\/?pasted_content[^>]*>/g, '')
    .replace(/\u001b(?:\[[0-?]*[ -/]*[@-~]|\][^\u0007]*(?:\u0007|\u001b\\))/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/** 带图消息的二次归一（粘贴处理器会把多行 chunk 用空串连起来）：去尽空白再比。 */
export function stripSpace(text: string): string {
  return text.replace(/\s+/g, '');
}

/** 占位内联的图片路径从 want 里剥掉。实测宿主把图片占位符加在正文开头、内联的
 *  路径文本原样保留（2026-12-15，14 条）；这里留作「路径被换成 `[Image #N]`」
 *  那一形态的兜底。只剥**图片**附件的路径：文件路径宿主不转记号、原样留在
 *  UPS 里，剥了反而制造假命中。 */
export function dropInlineImagePaths(
  text: string,
  attachments: readonly { path: string; mediaType: string }[] | undefined,
): string {
  const paths = (attachments ?? [])
    .filter((a) => a.path && isImageMediaType(a.mediaType))
    .map((a) => a.path.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  if (paths.length === 0) return text;
  return text.replace(new RegExp(paths.join('|'), 'g'), '');
}

/**
 * 回执比对（唯一实现：回执闸 `acknowledge` 与重发前的记录复核共用）——宿主记下的
 * 一条用户消息 `prompt` 是不是这条在途消息 `msg`。
 * 比对规则：剥跨会话壳折叠空白后「包含」；短文本（< `ackMinText`）认**尾部相等**
 * （层② 往框里追加，框里先在的内容只会垫在前面）；带图消息再去尽空白比一次，
 * 并把 want 里的图片附件路径剥掉再比（与 web 对话面的 claims 同一条规则）。
 */
export function promptMatchesMessage(
  prompt: string,
  msg: Pick<PipeMessage, 'text' | 'attachments'>,
  ackMinText: number,
): boolean {
  const seenRaw = normalizePromptText(prompt);
  const seen = seenRaw.replace(/\[Image #\d+\]/gi, '').trim();
  const want = normalizePromptText(msg.text);
  const wantNoPaths = dropInlineImagePaths(want, msg.attachments);
  // 长文本认「包含」：用户在框里前后补字都还命中；宿主把多行 chunk 用空串
  // 拼接（不只见于带图消息）时，去尽空白再比一次——否则这条永远等不到回执，
  // 行落 failed 而气泡已经在了（同一条显示两遍）。
  const textHit =
    !!want &&
    (want.length >= ackMinText
      ? seenRaw.includes(want) || stripSpace(seenRaw).includes(stripSpace(want))
      : seenRaw.endsWith(want));
  const imageHit =
    (msg.attachments?.length ?? 0) > 0 &&
    (wantNoPaths
      ? stripSpace(seen).includes(stripSpace(wantNoPaths)) ||
        stripSpace(seenRaw).includes(stripSpace(want))
      : seen.length === 0);
  return textHit || imageHit;
}

/**
 * 剔除宿主生成文本后的正文——落库 hash（`hook_events.prompt_hash`）与重发快路径
 * 共用的归一口径，两侧必须同形。宿主加在用户正文外的只有三类：会话间消息外壳、
 * 超长粘贴折叠标记、图片占位符（2026-12-15 全库清点）。空白全部去掉：折叠标记
 * 嵌在正文中间时，宿主在标记两侧塞的换行原处未必有空白，留着两侧就对不上。
 */
export function canonicalPromptText(text: string): string {
  return stripSpace(normalizePromptText(text).replace(/\[Image #\d+\]/gi, ''));
}

/** `canonicalPromptText` 的 SHA-256（十六进制）。 */
export function promptHashOf(text: string): string {
  return createHash('sha256').update(canonicalPromptText(text)).digest('hex');
}
