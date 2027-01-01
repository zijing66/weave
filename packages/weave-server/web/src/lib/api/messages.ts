/** 消息域：投递管道视图、能力矩阵、阻塞问答、空闲订阅与 Web Push。 */

import type { Harness } from '@weavecode/core/harness';
import { API_BASE, apiFetch, errorText } from './client';
import type { UploadFile } from './uploads';
import type { NarrationSeg } from '@/components/tasks/conv-model';

/** mirror of `PipeMessage` in packages/weave-server/src/hooks/message-deliverer.ts——
 *  在途视图（GET /sessions/:id/messages = listVisible：promptbox 队列行 ∪ 内存态）。
 *  终态短时驻留：delivered/injected/succeeded 在 settledAt+60s 内可见（展示
 *  via/acked），过后消失；failed/timeout/暂停闸成因（stalled）常驻。
 *  历史在会话自己的转录里，管道不记录发起方。 */
export interface NarrationPageResponse {
  supported: boolean;
  narration: NarrationSeg[] | null;
  hasMore: boolean;
  nextBeforeSeq: number | null;
  generation: number | null;
  reset: boolean;
}

export interface SessionMessageRow {
  /** 管道发号（uuid，全生命周期稳定；序列步 messageId 反查此值）。 */
  id: string;
  /** 目标会话（本视图每行都是投给它的）。 */
  sessionId: string;
  text: string;
  /** 随附文件（上传件引用）；气泡缩略图的兜底源（历史在事件行的 `images` 上）。 */
  attachments?: UploadFile[];
  mode: 'prompt' | 'inject' | 'headless' | 'auto';
  /** 实际投递通道（auto 落定后回填；pending = 尚未裁决）。 */
  channel: 'prompt' | 'inject' | 'headless' | null;
  /** prompt 通道的实际落法（socket 直投 / 中继 / 终端 send-text）。 */
  via?: 'socket' | 'relay' | 'terminal' | null;
  /** 发送人强制走层② 终端（下拉选的通道）；重发沿用。 */
  forceTerminal?: boolean | null;
  status:
    | 'pending'
    /** 投递前置：正文 `#` 标注的目标会话判死，正在拉起（服务端 `message.opening`
     *  帧推到本地乐观行；POST 返回后由真实行覆盖）。 */
    | 'opening'
    | 'delivering'
    | 'running'
    | 'injected'
    | 'delivered'
    | 'succeeded'
    | 'failed'
    | 'timeout';
  /** 投递回执：目标会话自己的 UserPromptSubmit 与本文匹配上了（真到达）。 */
  acked?: boolean | null;
  /** 回执命中的那条开轮事件：对话面按它把投递行挂到对应气泡上（文案对不上也认得出）。 */
  ackedEventId?: number | null;
  /** 终态落定时刻（驻留窗口起点；在途态无值）。 */
  settledAt?: string | null;
  /** 「已执行」时刻（observer 字段）：编排消费 idle 那拍回写——该消息驱动的回合
   *  已收尾。手动/MCP 直发的消息没有回写方，恒缺省。 */
  completedAt?: string;
  /** 本条 = 该会话队列暂停闸的成因（未回执超窗/投递失败）；重发或回执清除。 */
  stalled?: boolean | null;
  /** 判死而没投出去（会话进程不在、三层全无通路）= `failed` 的成因；web 据此出中文说明。 */
  reason?: 'offline' | null;
  /** 闸自动清除本行的时刻（只给「已发出却没回执」那种成因行）；web 拿它走倒计时。 */
  releaseAt?: string | null;
  /** 超窗未回执（闸到点）：行保留呈「疑似未送达、可重发」——回执迟到时照常认领退场。 */
  stale?: boolean | null;
  output: string | null;
  error: string | null;
  at: string;
}

/** mirror of MessagingSurface 派生能力矩阵（GET /messaging/capabilities 行）——
 *  web 只渲染不判定：按钮门控、编排域模式选项都从这张表来。 */
export interface MessagingCapability {
  harness: Harness;
  discovery: boolean;
  /** 人工投递唯一通道（层① 原生中继 || 层② 终端 send-text，随 settings 变）。 */
  prompt: boolean;
  inject: boolean;
  headless: boolean;
  watch: boolean;
  /** 附件随 prompt 的对齐面收哪些类型（空 = 该 harness 不收附件，附件钮置灰）。 */
  attachKinds: ('image' | 'file')[];
  /** 项目内路径的引用文法（false = 该 harness 没有这种文法，文件钮置灰）。 */
  pathRefs: boolean;
  /** 该文法认不认行区间（false = 选择器只给整文件引用）。 */
  pathRefLines: boolean;
  /** 该文法认不认绝对路径引用（false = 跨项目/绝对路径入口置灰）。 */
  pathRefAbsolute: boolean;
  /** 该文法能引用什么（无 `dir` = 目录行不摆「引用此文件夹」）。 */
  pathRefKinds: ('file' | 'dir')[];
  /** 旁路会话（侧问）通道（false = 该 harness 没有这种机制，入口不渲染）。 */
  sideQuestion: boolean;
  unsupportedReasons: Partial<
    Record<'discovery' | 'prompt' | 'inject' | 'headless' | 'watch' | 'sideQuestion' | 'pathRefs', string>
  > | null;
}

/** prompt 长度策略（core 常量的服务端投影）：≤ pasteThreshold 走直投层序，超过
 *  一律层② 整块粘贴；超过 maxChars 本就发不出去。web 只照这里给的数判定。 */
export interface PromptLimits {
  maxChars: number;
  pasteThreshold: number;
}

/** mirror of `WatchOn` in packages/weave-server/src/repositories/session-watches.ts。 */
export type WatchOn = 'idle' | 'turnEnd' | 'messageFailed';

/** mirror of `SessionWatchRow` in packages/weave-server/src/repositories/session-watches.ts。 */
export interface SessionWatchRow {
  id: number;
  /** null = dashboard 订阅（本面板创建的都是 null）。 */
  watcherSessionId: string | null;
  targetSessionId: string;
  /** 触发类型集（订阅时选；缺省 ['idle']）。 */
  onEvents: WatchOn[];
  /** 剩余提醒次数（所有已选类型共用）；null = 持久化。 */
  remaining: number | null;
  notify: string | null;
  /** null = pending；fire 后行不再出现在列表（one-shot）。 */
  firedAt: string | null;
  createdAt: string;
}

/** mirror of `BlockingQuestionOption`（harness 规格拼装：web 只传下标，键序不下发）。
 *  `keys` 是**原子序列**——宿主 TUI 把一次写入的连续字符当粘贴，故每元素独立成键。 */
export interface PendingQuestionOption {
  keys: string[];
  label: string;
  description?: string | null;
  /** 宿主自有尾行「自定义输入」：作答时须带文本（终端会进文本框）。 */
  input?: boolean;
  /** 该行选中后到文本框的走位键（多选要在选项列表里按 ↓ 挪到文本框）。 */
  textFocus?: string[];
  /** 文本框内送文本后的收尾键（回车 / 内联 Submit）。 */
  textTail?: string[];
  /** 宿主自有尾行「结束整个提问去聊天」：无文本，按下即结束提问。 */
  chat?: boolean;
  /** 预览形态右栏原文（该选项被高亮时宿主显示的东西；不含预览的选项 = 宿主占位原文）。 */
  preview?: string | null;
  /** 预览形态：`keys` 只挪高亮，提交另需这一串（没选输入行时由服务端补在键序尾）。 */
  commit?: string[];
}

/** mirror of `BlockingQuestion`：待答问题面——问题文案/选项保留原文（终端模态框
 *  里就是这个英文面），UI chrome（角标/标题/按钮）走 i18n。 */
export interface PendingQuestion {
  /** 稳定键（作答路由定位）。 */
  key: string;
  header?: string | null;
  question: string;
  options: PendingQuestionOption[];
  multiSelect: boolean;
  /** 收尾屏（宿主模态框尾部的「提交 / 取消」tab）：不是宿主的第 n 个问题，
   *  是整 call 的落定动作——`questions ≥ 2 || 任一问多选` 才有，恒在面末尾。 */
  submit?: boolean;
  /** 宿主预览形态（单选且任一选项带预览）：左右分栏（选项 | 预览）、自定义文本走
   *  `input` 备注行（宿主 `n` 那行）、**没有** Other 行；选项描述在这一形态里不渲染。 */
  previewMode?: boolean;
}

/** 一问的作答（web 只送下标与文本，键序由服务端按面拼）。 */
export interface AnswerPick {
  questionKey: string;
  /** 选中的选项下标（空 = 未作答）。 */
  options: number[];
  /** 自定义输入行的文本（仅当选中了 `input` 行）。 */
  text?: string;
}

/** 会话最近一条 recap（宿主自动生成的回顾；无 / 读不到 = null）。 */
export interface SessionRecap {
  at: string | null;
  text: string;
  uuid?: string;
}

/** mirror of `PendingQuestionEntry`（GET /messaging/questions 行）。 */
export interface PendingQuestionEntry {
  sessionId: string;
  harness: Harness;
  /** question = AskUserQuestion/计划确认；permission = 权限确认；switch = 模型切换确认。 */
  kind: 'question' | 'permission' | 'switch';
  questions: PendingQuestion[];
  at: string;
}

export const messageApi = {
  /** 会话消息线程（双向：发到该会话的 + 该会话发出的，升序最新 300 条）。 */
  listSessionMessages: (sessionId: string): Promise<SessionMessageRow[]> =>
    apiFetch<{ messages: SessionMessageRow[] }>(
      `/sessions/${encodeURIComponent(sessionId)}/messages`,
    ).then((r) => r.messages),
  /** 投递消息到会话：恒 prompt 通道、无模式入参（直投 → 终端 send-text → 中继
   *  降级 → 未开会话积压队列）；`forceTerminal` 收窄成只剩层② 终端击键——dashboard
   *  的手动对话恒带它（直投/中继不带发送方，宿主也不当用户输入）。层①② 皆无才
   *  409，由 apiFetch 抛 Error（error 字段原文）。 */
  sendSessionMessage: (
    sessionId: string,
    body: {
      text: string;
      attachments?: string[];
      forceTerminal?: boolean;
      /** 用户点发送的时刻；排队串行时保住原点击时间。 */
      sentAt?: string;
      /** 来自 MCP App 卡片提交时的实例 id（服务端据此拒绝已封口的旧实例重复提交）。 */
      widgetCallId?: string;
    },
  ): Promise<{ ok: boolean; messageId: string; status: string; message?: SessionMessageRow }> =>
    apiFetch(`/sessions/${encodeURIComponent(sessionId)}/messages`, {
      method: 'POST',
      body: JSON.stringify(body),
      // 层② 投递正常 1–3s、分块长文也就十来秒；30s 不返回 = 请求被打断/挂起
      //（页面刷新、代理断连）——明确失败走重发/restore，行不再无限「投递中」。
      signal: AbortSignal.timeout(30_000),
    }),
  /** 单条状态现查（投递管道全事实）：acked = 目标宿主已受理（自己回了 UPS）；
   *  executed = 该消息驱动的回合已收尾（编排消费 idle 那拍回写，手动发送恒 null）。
   *  行被删除 / 过驻留窗 = 404（历史在转录）。 */
  messageStatus: (
    sessionId: string,
    messageId: string,
  ): Promise<SessionMessageRow & { executed: boolean }> =>
    apiFetch<{ message: SessionMessageRow & { executed: boolean } }>(
      `/sessions/${encodeURIComponent(sessionId)}/messages/${encodeURIComponent(messageId)}/status`,
    ).then((r) => r.message),
  /** 手动重发（队列暂停闸的解除动作）：只对 prompt 通道 failed / delivered-未回执
   *  开放（其余 409、未知 404 由 apiFetch 抛 Error 原文）。 */
  resendSessionMessage: (
    sessionId: string,
    messageId: string,
  ): Promise<{ ok: boolean; messageId: string; status: string; message?: SessionMessageRow }> =>
    apiFetch(
      `/sessions/${encodeURIComponent(sessionId)}/messages/${encodeURIComponent(messageId)}/resend`,
      { method: 'POST' },
    ),
  /** 删除一条在途/终态消息行：该行不再出现在会话对话尾巴上（是暂停闸成因时
   *  删即解闸并续排空积压）；在飞（delivering/running）409、未知 404。 */
  dismissSessionMessage: (sessionId: string, messageId: string): Promise<{ ok: boolean }> =>
    apiFetch(`/sessions/${encodeURIComponent(sessionId)}/messages/${encodeURIComponent(messageId)}/dismiss`, {
      method: 'POST',
    }),
  /** 消息能力矩阵（服务端 MessagingSurface 纯派生，无第二事实源）+ prompt 长度策略。 */
  messagingCapabilities: (): Promise<{
    capabilities: MessagingCapability[];
    promptLimits: PromptLimits;
  }> => apiFetch<{ capabilities: MessagingCapability[]; promptLimits: PromptLimits }>(
    '/messaging/capabilities',
  ),
  /** 阻塞问答待答面（AskUserQuestion / 计划确认 / 权限确认的实时状态）。 */
  listQuestions: (): Promise<PendingQuestionEntry[]> =>
    apiFetch<{ questions: PendingQuestionEntry[] }>('/messaging/questions').then(
      (r) => r.questions,
    ),
  /** 阻塞提问前模型写下的说明（转录里认的；没在提问 / 没写字 = null）。 */
  sessionPreQuestion: (
    sessionId: string,
    signal?: AbortSignal,
  ): Promise<{ at: string; text: string } | null> =>
    apiFetch<{ preQuestion: { at: string; text: string } | null }>(
      `/sessions/${encodeURIComponent(sessionId)}/pre-question`,
      signal ? { signal } : undefined,
    ).then((r) => r.preQuestion),
  /** 用户的作答回显（阻塞问答落定笔里解析的；无该面 = 空表）。 */
  sessionAnswers: (
    sessionId: string,
    signal?: AbortSignal,
  ): Promise<Array<{ at: string; question: string; answer: string }>> =>
    apiFetch<{ answers: Array<{ at: string; question: string; answer: string }> }>(
      `/sessions/${encodeURIComponent(sessionId)}/answers`,
      signal ? { signal } : undefined,
    ).then((r) => r.answers ?? []),
  /** 路径解析（气泡里识别出的路径，点击时验证 + 定基）：相对路径按会话 cwd 解析，
   *  stat 后回绝对路径与形态；不存在 404。 */
  resolveSessionPath: (
    sessionId: string,
    rel: string,
  ): Promise<{ path: string; kind: 'file' | 'dir' }> =>
    apiFetch<{ path: string; kind: 'file' | 'dir' }>(
      `/sessions/${encodeURIComponent(sessionId)}/resolve-path?rel=${encodeURIComponent(rel)}`,
    ),
  /** 打开气泡里识别出的路径（先按会话 cwd 解析验证，再资源管理器选中/进入）。 */
  openSessionPath: (sessionId: string, rel: string): Promise<{ ok: true }> =>
    apiFetch<{ ok: true }>(`/sessions/${encodeURIComponent(sessionId)}/open-path`, {
      method: 'POST',
      body: JSON.stringify({ path: rel }),
    }),
  /** 复制文件进系统剪贴板（本机访问时 daemon 代笔写 OS 文件格式，粘贴即文件
   *  本体）；异机访问 409 {local:false}——浏览器剪贴板协议写不进文件格式。 */
  copySessionFile: async (sessionId: string, path: string): Promise<{ ok: true; local: true } | { local: false }> => {
    const res = await fetch(`${API_BASE}/sessions/${encodeURIComponent(sessionId)}/file/copy`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ path }),
    });
    if (res.status === 409) return { local: false };
    if (!res.ok) throw new Error(await errorText(res));
    return { ok: true, local: true };
  },
  /** 会话最近一条 recap（宿主自动生成的回顾；无该面 / 无内容 = null）。 */
  sessionRecap: (sessionId: string, signal?: AbortSignal): Promise<SessionRecap | null> =>
    apiFetch<{ supported: boolean; recap: SessionRecap | null }>(
      `/sessions/${encodeURIComponent(sessionId)}/recap`,
      signal ? { signal } : undefined,
    ).then((r) => r.recap),
  /** 旁白：模型在一轮里的全部 assistant 正文（转录里认的；无该面 / 读不到 = null）。 */
  sessionNarration: (sessionId: string, signal?: AbortSignal): Promise<NarrationSeg[] | null> =>
    apiFetch<{ supported: boolean; narration: NarrationSeg[] | null }>(
      `/sessions/${encodeURIComponent(sessionId)}/narration`,
      signal ? { signal } : undefined,
    ).then((r) => r.narration),
  /** 旁白窗口页：按 seq 游标向更早取，带 generation 校验与 reset。 */
  sessionNarrationPage: (
    sessionId: string,
    opts: { limit: number; beforeSeq?: number; generation?: number },
    signal?: AbortSignal,
  ): Promise<NarrationPageResponse> => {
    const q = new URLSearchParams({ limit: String(opts.limit) });
    if (opts.beforeSeq !== undefined) q.set('beforeSeq', String(opts.beforeSeq));
    if (opts.generation !== undefined) q.set('generation', String(opts.generation));
    return apiFetch<NarrationPageResponse>(
      `/sessions/${encodeURIComponent(sessionId)}/narration?${q.toString()}`,
      signal ? { signal } : undefined,
    );
  },
  /** 对话回退锚点（宿主 rewind 在转录里留的；无该面 / 读不到 = null）。 */
  sessionRewinds: (
    sessionId: string,
    signal?: AbortSignal,
  ): Promise<Array<{ at: string; boundaryAt: string | null }> | null> =>
    apiFetch<{ supported: boolean; rewinds: Array<{ at: string; boundaryAt: string | null }> | null }>(
      `/sessions/${encodeURIComponent(sessionId)}/rewinds`,
      signal ? { signal } : undefined,
    ).then((r) => r.rewinds),
  /** 远程作答：整 call 一次提交（只传问题键 + 选项下标，键序由服务端 harness
   *  规格拼装并白名单校验）。 */
  answerQuestion: (
    sessionId: string,
    answers: AnswerPick[],
  ): Promise<{ ok: boolean }> =>
    apiFetch(`/sessions/${encodeURIComponent(sessionId)}/answer`, {
      method: 'POST',
      body: JSON.stringify({ answers }),
    }),
  /** 空闲订阅面（全部 pending——面板按 watcherSessionId===null 过滤本 dashboard 的）。 */
  listSessionWatches: (): Promise<SessionWatchRow[]> =>
    apiFetch<{ watches: SessionWatchRow[] }>('/messaging/watches').then((r) => r.watches),
  /** 订阅会话提醒；`on` = 触发类型集，`times` = 提醒次数（null = 持久化）。非 2xx 抛 Error。 */
  createSessionWatch: (
    sessionId: string,
    body: {
      watcherSessionId?: string | null;
      notify?: string | null;
      on?: WatchOn[];
      times?: number | null;
    } = {},
  ): Promise<{ ok: boolean; watchId: number; watch: SessionWatchRow }> =>
    apiFetch(`/sessions/${encodeURIComponent(sessionId)}/watch`, {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  /** 取消订阅。 */
  deleteSessionWatch: (sessionId: string, watchId: number): Promise<{ ok: boolean }> =>
    apiFetch(`/sessions/${encodeURIComponent(sessionId)}/watch`, {
      method: 'DELETE',
      body: JSON.stringify({ watchId }),
    }),
  /** Web Push：服务端 VAPID 公钥（pushManager.subscribe 的 applicationServerKey）。 */
  pushPublicKey: (): Promise<{ publicKey: string }> =>
    apiFetch<{ publicKey: string }>('/messaging/push/key'),
  /** 注册本浏览器的推送订阅（endpoint 由推送服务分配；同 endpoint 覆写）。 */
  pushSubscribe: (body: {
    endpoint: string;
    keys: { p256dh: string; auth: string };
  }): Promise<{ ok: boolean }> =>
    apiFetch('/messaging/push/subscribe', { method: 'POST', body: JSON.stringify(body) }),
  /** 撤销推送订阅（设置页开关关向）。 */
  pushUnsubscribe: (endpoint: string): Promise<{ ok: boolean }> =>
    apiFetch('/messaging/push/unsubscribe', {
      method: 'POST',
      body: JSON.stringify({ endpoint }),
    }),
};
