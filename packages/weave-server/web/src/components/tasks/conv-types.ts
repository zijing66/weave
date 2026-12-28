import type { SessionMessageRow, SessionWidgets, UploadFile } from '@/lib/api';
import type { ActionState } from '@/lib/action-feedback';
import type { ToolPreview } from '@weavecode/harness';

/** 消息状态徽标（在途 = 冷色，终态 = 绿/红）。 */
export const STATUS_BADGE: Record<SessionMessageRow['status'], string> = {
  pending: 'bg-amber-900/40 text-amber-300',
  opening: 'bg-violet-900/40 text-violet-300',
  delivering: 'bg-sky-900/40 text-sky-300',
  running: 'bg-sky-900/40 text-sky-300',
  injected: 'bg-sky-900/40 text-sky-300',
  delivered: 'bg-emerald-900/40 text-emerald-300',
  succeeded: 'bg-emerald-900/40 text-emerald-300',
  failed: 'bg-red-900/40 text-red-300',
  timeout: 'bg-red-900/40 text-red-300',
};
export const STATUS_KEY: Record<
  SessionMessageRow['status'],
  | 'tasks.msgStatusQueued'
  | 'tasks.msgStatusOpening'
  | 'tasks.msgStatusDelivering'
  | 'tasks.msgStatusRunning'
  | 'tasks.msgStatusInjected'
  | 'tasks.msgStatusDelivered'
  | 'tasks.msgStatusSucceeded'
  | 'tasks.msgStatusFailed'
  | 'tasks.msgStatusTimeout'
> = {
  pending: 'tasks.msgStatusQueued',
  opening: 'tasks.msgStatusOpening',
  delivering: 'tasks.msgStatusDelivering',
  running: 'tasks.msgStatusRunning',
  injected: 'tasks.msgStatusInjected',
  delivered: 'tasks.msgStatusDelivered',
  succeeded: 'tasks.msgStatusSucceeded',
  failed: 'tasks.msgStatusFailed',
  timeout: 'tasks.msgStatusTimeout',
};

/** 队列里的状态文案：已送达的行**还没落进对话**（气泡随会话自己的 UPS 事件来），
 *  在队列里标「已送达」自相矛盾——那是对话气泡上的事，这里它叫「已发出」。
 *  已回执的命令行（`/compact` 之类）更进一步：内建命令没有气泡，宿主后续事件
 *  即「已执行」的旁证——标「已执行」，别让它顶着「已发出」挂到行消失。 */
export const queueStatusKey = (
  m: Pick<SessionMessageRow, 'status' | 'acked'>,
): (typeof STATUS_KEY)[SessionMessageRow['status']] | 'tasks.msgStatusSent' | 'tasks.msgStatusExecuted' => {
  if (m.status === 'delivered') return m.acked === true ? 'tasks.msgStatusExecuted' : 'tasks.msgStatusSent';
  return STATUS_KEY[m.status];
};

/** 自动清除的倒计时读数：mm:ss（窗口以分钟计，看秒才像在走）。 */
export function countdownLabel(releaseAt: string, now: number): string {
  const total = Math.ceil(Math.max(0, Date.parse(releaseAt) - now) / 1000);
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`;
}

/** 对话条目：用户投递的 prompt、每轮 Stop 的最终总结，或一枚压缩分隔（不是
 *  对话内容，只标「上下文在这里断过一次」——正文恒空）。 */
export interface ConvEntry {
  key: string;
  /** 事件 id（hook 事件来源的标识；统一时间线条目的主游标是 offset）。 */
  eventId?: number;
  /** 服务端统一对话时间线的游标（可字典序比较）；转录补采的旁白/live 没有。 */
  offset?: string;
  role: 'user' | 'assistant' | 'compaction';
  at: string;
  text: string;
  /** weave 投递的（直投或中继）：正文里的运输装饰已摘掉，改在气泡上呈现 tag。 */
  fromWeave?: boolean;
  /** 中继壳里的发送方名（非 weave = 别的会话自己发的 CC 会话间消息）。 */
  fromName?: string | null;
  /** 开轮来源（转录 turnOrigin）：scheduled = 定时任务触发——气泡换色 + tag
   *  （与跨会话消息气泡同文法）；human/缺席 = 用户手敲（缺省形态）。 */
  origin?: string;
  /** 认领到的投递行：状态/回执/重发挂在气泡上，不另起一条。 */
  pipe?: SessionMessageRow;
  /** 随附文件（挂在开轮事件上；图出缩略图，其余出文件行）。 */
  attachments?: UploadFile[];
  /** 这一轮以失败收尾（`lifecycle.closeFailed`）：正文是宿主报的错，不是回答。 */
  failed?: boolean;
  /** 计划模式交出的计划正文（不是某轮的收尾总结，单独标出来给人批阅）。 */
  plan?: boolean;
  /** 阻塞提问前模型写下的说明（转录里认的，没有自己的事件）。 */
  preQuestion?: boolean;
  /** 旁白：转录补采的中间 assistant 输出（Stop.lam 之外的段落，没有自己的事件）。 */
  narration?: boolean;
  /** 工具调用（live 事件里的工具类事件）：tag 用「工具调用」，其余旁白仍是「过程输出」。 */
  toolCall?: boolean;
  /** 工具调用失败（PostToolUseFailure）：tag 用「工具调用失败」。 */
  toolFailed?: boolean;
  /** 子 agent 最终回复（SubagentStop）：过程输出气泡，tag 用「子代理回复」。 */
  agentReply?: boolean;
  /** 子 agent 身份（raw.agent_id / raw.agent_type）；主 agent 条目缺省。 */
  agentId?: string;
  agentType?: string;
  /** live 事件条目（hook 事件直出，不是转录补采的旁白）：进过程输出叠层，不进升格与对账。 */
  live?: boolean;
  /** 工具调用的改动对（Edit/MultiEdit/Write）：气泡里摆 diff。 */
  diff?: { before: string; after: string };
  /** 工具调用的结构化关键信息（skill/命令/路径/查询/结果等）：气泡按类型展示。 */
  tool?: ToolPreview;
  /** 曾是旁白段、被升格为回答气泡（显式轮次末段）：收尾 Stop 还没落时它仍是
   *  「过程输出」——「生成中…」判据认它，别当已回话。 */
  narrated?: boolean;
  /** 转录行标识（claude = 行 uuid）：key/去重用；宿主没带 → 缺省（key 按时刻生成）。 */
  uuid?: string;
  /** 显式轮次（claude 转录 turnPosition 透传）：旁白轮归属与「回答段」判定用。 */
  promptIndex?: number;
  turnIndex?: number;
  /** 该段 API usage（转录行 message.usage；in 含 cache）：气泡时间旁的 token 读数。 */
  tokens?: { in: number; out: number };
  /** 已被回退（宿主 rewind 把这段对话退掉了）：置灰保留展示，不参与「最新回复」。 */
  rewound?: boolean;
  /** 命令执行回显（内建命令没有 hook 事件，正文来自转录）：气泡里摆成胶囊 + 输出。 */
  commandOutput?: string;
  /** MCP App widget 附着（该轮 MCP 工具调用带 App 界面的；withWidgets 按时刻落轮）。 */
  widgets?: WidgetAttach[];
  /** 命令回显的触发符（缺省 `/`）：bash 模式（`!`）的气泡染品红——与输入框的
   *  bash 形态同色，一眼看出这条是宿主本地执行的命令、不是发给模型的 prompt。 */
  commandSigil?: '/' | '!';
  /** 用户的作答回显（阻塞问答落定笔里解析的；hook 域没有 UPS，这段没有事件）。 */
  answer?: boolean;
  /** 到达本地缓存的时刻（ms）：24h 清理窗口按它计——翻页加载的历史也记到达，
   *  不按消息自身时刻（旧会话的历史一到就续 24h，不会一刷新就丢翻过的数据）。 */
  cachedAt?: number;
}

/** 历史过滤：全部 / 我 / 宿主回复 / 其他会话投递（角色 + 来源即过滤键）。 */
export type ConvFilter = 'all' | 'user' | 'assistant' | 'remote';

export const CONV_FILTERS = ['all', 'user', 'assistant', 'remote'] as const;

/** 旁白段的线形（镜像 harness 的 NarrationText）：SSE 帧、全量拉、缓存三路同形。 */
export interface NarrationSeg {
  /** 该条 assistant 消息的时刻（ISO UTC，转录 timestamp）；宿主没带 → null。 */
  at: string | null;
  text: string;
  /** 转录行标识（claude = 行 uuid）；宿主没带 → 缺省，按时刻兜底。 */
  uuid?: string;
  promptIndex?: number;
  turnIndex?: number;
  tokens?: { in: number; out: number };
  key?: string;
  seq?: number;
  generation?: number;
}

/** 一枚内嵌 widget 的渲染绑定（server 派生；widget=null = 工具本无 App 界面，不摆）。 */
export interface WidgetAttach {
  callId: string;
  server: string;
  tool: string;
  widget: SessionWidgets['bindings'] extends infer B
    ? B extends ReadonlyArray<infer R>
      ? R extends { widget: infer W }
        ? W
        : never
      : never
    : never;
  input?: unknown;
  status?: 'ok' | 'error' | null;
  output?: unknown;
  /** 调用时刻（ms；无时间戳 = 0）与实例只读态（历史/已完成实例不允许再交互）。 */
  at?: number;
  readOnly?: boolean;
  consumedSummary?: string | null;
}

/** 会话卡「有更新」判据：服务端已读位置早于最新一条助手侧消息（缺任一侧不亮）。
 *  已读位置可以落在用户开轮事件上（比上一条助手消息新），故用大小比较而非不等。 */
export function hasUpdateOf(
  lastReadEventId: number | null | undefined,
  lastMessageEventId: number | null | undefined,
): boolean {
  return (
    lastReadEventId != null &&
    lastMessageEventId != null &&
    lastMessageEventId > lastReadEventId
  );
}

/** Web 终端可用性：有活实例 = live；没在跑、转录还在 = resume（点了就地恢复）；
 *  正跑在外部终端里 = busy（PTY 接不过来）；转录没了/不支持 resume = gone。 */
export type WebTerminalAvailability = 'live' | 'resume' | 'busy' | 'gone';

export function webTerminalAvailabilityOf(row: {
  webInstanceId?: string | null;
  pidAlive?: boolean | null;
  canOpenTerminal?: boolean;
  transcriptPresent?: boolean | null;
}): WebTerminalAvailability {
  if (row.webInstanceId) return 'live';
  if (row.pidAlive) return 'busy';
  if (row.canOpenTerminal === false || row.transcriptPresent === false) return 'gone';
  return 'resume';
}

export function openTerminalStateOf(fbState: ActionState, opening: boolean): ActionState {
  if (fbState !== 'idle') return fbState;
  return opening ? 'loading' : 'idle';
}
