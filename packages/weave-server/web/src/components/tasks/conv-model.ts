import type { HarnessCompaction, HarnessLifecycle } from '@weavecode/core/harness';
import type {
  CommandExecutionRow,
  HookEventRow,
  SessionPlan,
  SessionRecap,
  SessionWidgets,
  WidgetBinding,
} from '@/lib/api';
import {
  agentOf,
  detailOf,
  diffPairOf,
  promptOf,
  rawOf,
  stripPromptDecor,
  summarizeEvent,
  taskNotificationOf,
  turnSummaryOf,
} from '@/lib/hook-payload';
import { isCompactionEnd } from '@/lib/harness-catalog-core';
import type { SessionStatus } from './session-status';
import type { ConvEntry, ConvFilter, WidgetAttach } from './conv-types';

export * from './conv-types';
export * from './conv-cache';
export * from './conv-viz';
export * from './conv-attachments';
export * from './conv-deliveries';
export * from './conv-narration';
import { chronologicalEntries, mergeTimedEntries } from './conv-narration';

/**
 * 事件 → 对话条目：只认开轮（用户 prompt 原文）与闭轮（Stop 携带的最终
 * assistant 消息）两类事件，外加**压缩分隔**（该 harness 的压缩收尾笔，见
 * descriptor 的 compaction 表——历史上哪里断过上下文，是读长会话时最想知道的一件事）。
 * 工具调用、通知、会话标记都不是对话，中间的 assistant 输出也不进——转录在
 * 会话自己那边，这里只要每轮的收尾总结。
 * prompt 原文先剥运输装饰（直投标记 / 中继壳 / 壳内单向注记）：装饰不是内容，
 * 留着既在气泡里露馅，也和投递行的原文对不上（同一条消息会显示两遍）。
 */
export function conversationOf(
  events: readonly HookEventRow[],
  lifecycle: HarnessLifecycle,
  compaction?: HarnessCompaction | null,
): ConvEntry[] {
  const out: ConvEntry[] = [];
  for (const e of events) {
    if (isCompactionEnd(compaction, e.eventType, rawOf(e).source)) {
      out.push({ key: `e${e.id}`, eventId: e.id, role: 'compaction', at: e.createdAt, text: '' });
    } else if (e.eventType === lifecycle.open) {
      // 子代理返回通知不是人发的 prompt（分组同口径丢弃）
      if (taskNotificationOf(e)) continue;
      const raw = promptOf(e);
      if (!raw) continue;
      const { text, fromWeave, fromName } = stripPromptDecor(raw);
      out.push({
        key: `e${e.id}`,
        eventId: e.id,
        role: 'user',
        at: e.createdAt,
        // `[Image #N]` 占位记号**保留在正文里**：气泡按它把图内联回原位置
        // （渲染层把记号换成缩略图），大预览行照旧挂在气泡上。
        text,
        fromWeave,
        fromName,
        // 定时任务/跨会话注入等非人类来源（转录 turnOrigin 对齐）：气泡换色 + tag。
        ...(e.turnOrigin && e.turnOrigin !== 'human' ? { origin: e.turnOrigin } : {}),
        ...(e.images?.length ? { attachments: e.images } : {}),
      });
    } else if (lifecycle.close.includes(e.eventType)) {
      const text = turnSummaryOf(e);
      if (text)
        out.push({
          key: `e${e.id}`,
          eventId: e.id,
          role: 'assistant',
          at: e.createdAt,
          text,
          // 失败收尾（claude = StopFailure）的正文是宿主报的 API 错误：它长得像
          // 回答、位置也在回答那儿，不标出来就只能当普通回复读。
          ...(lifecycle.closeFailed.includes(e.eventType) ? { failed: true } : {}),
        });
    }
  }
  return out;
}

/** live 事件 → 过程输出同款气泡（复用 narration 叠层与气泡壳，独立成叠）：
 *  工具调用（PreToolUse/PostToolUse/PostToolUseFailure）标 toolCall，失败标
 *  toolFailed；SubagentStop 的最终回复标 agentReply；子 agent 事件带 agentId/
 *  agentType（raw.agent_id/raw.agent_type）供分组与配色。普通 UserPromptSubmit
 *  不进（prompt 全文已是气泡内容；task-notification 与 SubagentStop 重复也不进）。 */
export function liveEntriesOf(events: readonly HookEventRow[]): ConvEntry[] {
  const typeByAgent = new Map<string, string>();
  for (const e of events) {
    const a = agentOf(e);
    if (a?.agentType && !typeByAgent.has(a.agentId)) typeByAgent.set(a.agentId, a.agentType);
  }
  const out: ConvEntry[] = [];
  for (const e of events) {
    const agent = agentOf(e);
    const agentType = agent ? (agent.agentType ?? typeByAgent.get(agent.agentId)) : undefined;
    const agentFields = agent
      ? { agentId: agent.agentId, ...(agentType ? { agentType } : {}) }
      : {};
    if (e.eventType === 'SubagentStop') {
      const raw = rawOf(e);
      // claude 内部摘要子代理（away summary / 上下文压缩）的 agent_type 恒为空串，
      // 不是用户可见的子代理返回；recap 另有顶部回顾条，别再当气泡重复展示。
      if (raw.agent_type === '') continue;
      const msg = raw.last_assistant_message;
      const text = typeof msg === 'string' ? msg.trim() : '';
      if (!agent || !text) continue;
      out.push({
        key: `live:${e.id}`,
        role: 'assistant',
        at: e.createdAt,
        text,
        narration: true,
        live: true,
        agentReply: true,
        ...agentFields,
      });
      continue;
    }
    if (
      e.eventType !== 'PreToolUse' &&
      e.eventType !== 'PostToolUse' &&
      e.eventType !== 'PostToolUseFailure'
    ) {
      continue;
    }
    if (detailOf(e).toolName == null) continue;
    const text = summarizeEvent(e, { fullResult: true }).trim();
    if (!text) continue;
    const tool = e.toolPreview;
    const diff = e.eventType === 'PostToolUseFailure' ? null : (tool?.diff ?? diffPairOf(e));
    out.push({
      key: `live:${e.id}`,
      role: 'assistant',
      at: e.createdAt,
      text,
      narration: true,
      live: true,
      toolCall: true,
      ...(e.eventType === 'PostToolUseFailure' ? { toolFailed: true } : {}),
      ...(diff ? { diff } : {}),
      ...(tool ? { tool } : {}),
      ...agentFields,
    });
  }
  return out;
}

/** live 条目并进 entries（按 key 幂等、按时刻插入；同刻 user/compaction 算更晚）。 */
export function insertLiveEntries(
  entries: readonly ConvEntry[],
  live: readonly ConvEntry[],
): ConvEntry[] {
  if (live.length === 0) return [...entries];
  const out = [...entries];
  const indexByKey = new Map<string, number>();
  out.forEach((entry, index) => {
    if (!indexByKey.has(entry.key)) indexByKey.set(entry.key, index);
  });
  const agentTypes = new Map<string, string>();
  for (const entry of out) {
    if (entry.agentId && entry.agentType && !agentTypes.has(entry.agentId)) {
      agentTypes.set(entry.agentId, entry.agentType);
    }
  }
  const additions: ConvEntry[] = [];
  const addIndexByKey = new Map<string, number>();
  for (const raw of live) {
    let entry = raw;
    if (entry.agentId && !entry.agentType) {
      const known = agentTypes.get(entry.agentId);
      if (known) entry = { ...entry, agentType: known };
    }
    if (entry.agentId && entry.agentType && !agentTypes.has(entry.agentId)) {
      agentTypes.set(entry.agentId, entry.agentType);
    }
    const i = indexByKey.get(entry.key);
    if (i !== undefined) {
      out[i] = { ...out[i]!, ...entry };
      continue;
    }
    const a = addIndexByKey.get(entry.key);
    if (a !== undefined) {
      additions[a] = { ...additions[a]!, ...entry };
      continue;
    }
    addIndexByKey.set(entry.key, additions.length);
    additions.push(entry);
  }
  return mergeTimedEntries(out, additions);
}

/** 手上最旧的 live 条目对应的 hook 事件 id（翻页游标；没有 live 条目 → undefined）。 */
export function oldestLiveEventId(entries: readonly ConvEntry[]): number | undefined {
  let min: number | undefined;
  for (const e of entries) {
    if (e.live !== true) continue;
    const id = Number(e.key.slice(5));
    if (Number.isFinite(id) && (min === undefined || id < min)) min = id;
  }
  return min;
}

/** 只展示仍是会话最新状态的 recap：away_summary 是「离开后回来」那一刻的回顾，
 *  其后只要出现过对话/过程活动即过时（与 TUI 一致）；无时间戳无法判新 → 不展示。 */
export function currentRecapOf(
  recap: SessionRecap | null,
  entries: readonly ConvEntry[],
): SessionRecap | null {
  if (!recap) return null;
  const recapAt = Date.parse(recap.at ?? '');
  if (!Number.isFinite(recapAt)) return null;
  let latest = -Infinity;
  for (const e of entries) {
    const at = Date.parse(e.at);
    if (Number.isFinite(at) && at > latest) latest = at;
  }
  return recapAt > latest ? recap : null;
}

/** 手上最旧的对话事件 id（非 live 条目）：live 事件窗口按它对齐，不按固定条数。 */
export function oldestConversationEventId(entries: readonly ConvEntry[]): number | undefined {
  let min: number | undefined;
  for (const e of entries) {
    if (e.live === true || e.eventId === undefined) continue;
    if (min === undefined || e.eventId < min) min = e.eventId;
  }
  return min;
}

/** 手上最旧的非 live 条目时刻：转录旁白横跨全会话、没有 eventId，live 事件窗口
 *  也要按它对齐，否则历史旁白在而配套的工具调用 / 子 agent 事件不在。 */
export function oldestConversationAt(entries: readonly ConvEntry[]): string | undefined {
  let min: string | undefined;
  let minMs = Infinity;
  for (const e of entries) {
    if (e.live === true) continue;
    const ms = Date.parse(e.at);
    if (!Number.isFinite(ms)) continue;
    if (ms < minMs) {
      minMs = ms;
      min = e.at;
    }
  }
  return min;
}

/** 按轮取数的窗口（改动汇总的取数范围）：锚及其后第一条回复的 `at` 为上界、
 *  锚之前最近一条回复的 `at` 为下界——同一轮里的气泡算出同一个窗口。全程没有
 *  回复条目 → 双 null = 退化为「全部」。轮界只认**带事件的**回复（Stop 收尾，
 *  有 eventId）：旁白/计划/提问前说明这些转录补采的 assistant 气泡没有事件、
 *  时刻插在轮次中间——把它们当轮界，本轮的 since 会被拉近到几秒前的旁白段上，
 *  窗口整个错位（2026-11-04 实测）。 */
export function editsWindowOf(
  entries: readonly ConvEntry[],
  key: string,
): { since: string | null; until: string | null } {
  const idx = entries.findIndex((e) => e.key === key);
  if (idx < 0) return { since: null, until: null };
  let until: string | null = null;
  for (let i = idx; i < entries.length; i++) {
    const e = entries[i]!;
    if (e.role === 'assistant' && e.eventId !== undefined && !e.preQuestion && !e.plan) {
      until = e.at;
      break;
    }
  }
  let since: string | null = null;
  for (let i = idx - 1; i >= 0; i--) {
    const e = entries[i]!;
    if (e.role === 'assistant' && e.eventId !== undefined && !e.preQuestion && !e.plan) {
      since = e.at;
      break;
    }
  }
  return { since, until };
}

/** 别的会话投递进来的 prompt：中继壳带 `from-name`，且不是 weave 自己发的
 *  （weave 投递=用户经 dashboard 发话，仍算「我」）。它照样是 user 角色，
 *  但发话的不是用户——不单列就会被算进「我」。 */
export function isRemotePrompt(e: ConvEntry): boolean {
  return e.role === 'user' && e.fromName != null && e.fromWeave !== true;
}

/** 尾上的「回复还在路上」= 压缩中（与尾条是谁无关），或这一轮开着而尾条还是
 *  「我刚说的那句」/ 压缩收尾分隔——自动压缩常打断在一轮中间，收尾笔一落尾条
 *  就从 user 变成 compaction，不认它这一轮会一直不显「生成中…」。 */
export function isGenerating(
  status: SessionStatus | undefined,
  tailRole: ConvEntry['role'] | undefined,
): boolean {
  return (
    status === 'compacting' ||
    (status === 'running' && (tailRole === 'user' || tailRole === 'compaction'))
  );
}

/** 尾条是过程输出（narrated 升格段 / 仍折叠的 narration 段）=「转录里已见、闭轮
 *  事件还没落」的输出：running 下压尾不算回话——否则流式期间（尤其轮次继承断链、
 *  段走降级路径留在叠层里时）尾条一变成旁白，状态条就消失（用户以为卡住了）。 */
export function isNarrating(
  entry: ConvEntry | undefined,
): boolean {
  return entry?.role === 'assistant' && (entry.narrated === true || entry.narration === true);
}

/** 尾条是一次失败收尾（宿主把 API 报错当闭轮事件送来）→ 尾巴上那行要换成它报的
 *  错：这一轮已经结束了，不是还在生成，也不是什么都没发生。队列里还有没送出去的
 *  行时不算——那行才是「最新的一件事」，把上一条的错摆在它下面会读成它失败了。 */
export function failedTail(
  thread: readonly ConvEntry[],
  hasQueued: boolean,
): ConvEntry | null {
  const tail = thread[thread.length - 1];
  return !hasQueued && tail?.failed === true ? tail : null;
}

/** 命令执行记录插进对话流（按时刻定位；与事件条目同一条时间线）。
 *  weave 代发的引导命令（`/tui fullscreen`，headless spawn 的防闪烁注入）不是
 *  用户说的话——不插气泡（历史转录里已落的也不补显）。 */
export function withCommands(
  entries: readonly ConvEntry[],
  executions: readonly CommandExecutionRow[] | null,
): ConvEntry[] {
  if (!executions || executions.length === 0) return [...entries];
  const out = [...entries];
  for (const x of executions) {
    if ((x.sigil ?? '/') === '/' && x.name === 'tui' && x.args?.trim() === 'fullscreen') continue;
    const sigil = x.sigil ?? '/';
    const entry: ConvEntry = {
      key: `x${x.at}:${x.name}`,
      role: 'user',
      at: x.at,
      text: `${sigil}${x.name}${x.args ? ` ${x.args}` : ''}`,
      ...(x.output ? { commandOutput: x.output } : {}),
      ...(sigil === '!' ? { commandSigil: '!' as const } : {}),
    };
    const at = out.findIndex((e) => e.at > x.at);
    if (at < 0) out.push(entry);
    else out.splice(at, 0, entry);
  }
  return out;
}

/** 文字筛选：只看对话正文（用户/助手/narration/agentReply/命令回显等），
 *  工具调用/失败过程卡（live toolCall/toolFailed）不算聊天内容；大小写不敏感。 */
export function filterThread(
  thread: readonly ConvEntry[],
  filter: ConvFilter,
  textQuery = '',
): ConvEntry[] {
  let out: ConvEntry[];
  if (filter === 'all') out = [...thread];
  else if (filter === 'remote') out = thread.filter(isRemotePrompt);
  else if (filter === 'user') out = thread.filter((e) => e.role === 'user' && !isRemotePrompt(e));
  else out = thread.filter((e) => e.role === filter);
  const q = textQuery.trim().toLowerCase();
  if (!q) return out;
  return out.filter((e) => {
    if (e.toolCall === true || e.toolFailed === true) return false;
    const attachments = (e.attachments ?? []).map((a) => a.name).join('\n');
    const hay = `${e.text}\n${e.commandOutput ?? ''}\n${attachments}`.toLowerCase();
    return hay.includes(q);
  });
}

/** 已加载统一时间线条目的最早时刻（ms）：窗口下界；没有时线条目时不裁剪。 */
export function timelineWindowStart(entries: readonly ConvEntry[]): number | null {
  let min = Number.POSITIVE_INFINITY;
  for (const e of entries) {
    if (e.live === true || (e.offset === undefined && e.eventId === undefined)) continue;
    const at = Date.parse(e.at);
    if (Number.isFinite(at) && at < min) min = at;
  }
  return Number.isFinite(min) ? min : null;
}

/** 一条带时刻的辅助产物是否落在窗口内（窗口未定或时刻不可解析 = 保留）。 */
export function inTimelineWindow(at: string | null | undefined, fromMs: number | null): boolean {
  if (fromMs === null || !at) return true;
  const ms = Date.parse(at);
  return !Number.isFinite(ms) || ms >= fromMs;
}

/** 裁掉窗口外的旁白/live 条目；时间线主条目（统一 offset / hook eventId）恒保留。 */
export function clipEntriesToWindow(entries: readonly ConvEntry[], fromMs: number | null): ConvEntry[] {
  if (fromMs === null) return [...entries];
  return entries.filter(
    (e) =>
      (e.live !== true && (e.offset !== undefined || e.eventId !== undefined)) ||
      inTimelineWindow(e.at, fromMs),
  );
}

/** 已加载时间线条目里最新 / 最旧的统一游标（offset 定宽可字典序比较）。 */
export function latestTimelineOffset(entries: readonly ConvEntry[]): string | undefined {
  let max: string | undefined;
  for (const e of entries) {
    if (e.offset !== undefined && (max === undefined || e.offset > max)) max = e.offset;
  }
  return max;
}

export function oldestTimelineOffset(entries: readonly ConvEntry[]): string | undefined {
  let min: string | undefined;
  for (const e of entries) {
    if (e.offset !== undefined && (min === undefined || e.offset < min)) min = e.offset;
  }
  return min;
}

/** 统一时间线分页合并：按 key 去重（page 权威覆盖旧条目），按时刻归位。 */
export function mergeTimelineEntries(
  prev: readonly ConvEntry[],
  page: readonly ConvEntry[],
): ConvEntry[] {
  if (page.length === 0) return [...prev];
  const byKey = new Map<string, ConvEntry>();
  for (const e of prev) byKey.set(e.key, e);
  for (const e of page) byKey.set(e.key, e);
  return chronologicalEntries([...byKey.values()]);
}

/** 计划本体插进对话流（位置 = 提交那次工具调用的事件 id）：它不是某一轮的收尾
 *  总结、也永远不是用户说的，但正是这一轮要人拍板的东西，摆在尾巴上就错位了。 */
export function withPlan(entries: readonly ConvEntry[], plan: SessionPlan | null): ConvEntry[] {
  if (!plan || !plan.text.trim()) return [...entries];
  const entry: ConvEntry = {
    key: `p${plan.eventId}`,
    eventId: plan.eventId,
    role: 'assistant',
    at: plan.at,
    text: plan.text,
    plan: true,
  };
  // 插入锚按**时刻**（与 withPreQuestion 同一条时间线）：plan.eventId 是
  // ExitPlanMode 工具调用的事件 id，它不在对话条目里（对话只收开轮/闭轮），而
  // 旁白段（withNarration 先跑）没有 eventId——按 eventId 比较会跳过所有时刻
  // 更晚的旁白，计划被插到后来的消息下方（2026-11-27 用户实测）。
  const at = entries.findIndex((e) => Date.parse(e.at) > Date.parse(plan.at));
  return at < 0 ? [...entries, entry] : [...entries.slice(0, at), entry, ...entries.slice(at)];
}

/** 提问前说明插进对话流（位置 = 按时刻，与命令回显同一条时间线）：阻塞提问不发
 *  Stop，这段话没有自己的事件，只有转录时刻——摆在提问气泡（若有）之前才对味。 */
export function withPreQuestion(
  entries: readonly ConvEntry[],
  pre: { at: string; text: string } | null,
): ConvEntry[] {
  if (!pre || !pre.text.trim()) return [...entries];
  const entry: ConvEntry = {
    key: `q${pre.at}`,
    role: 'assistant',
    at: pre.at,
    text: pre.text,
    preQuestion: true,
  };
  const at = entries.findIndex((e) => e.at > pre.at);
  return at < 0 ? [...entries, entry] : [...entries.slice(0, at), entry, ...entries.slice(at)];
}

/** 作答回显插进对话流（位置 = 按时刻，与提问前说明同一条时间线）：作答不发 UPS、
 *  也没有 Stop 前自己的事件——不补这块，用户在面板里看不到自己答了什么（TUI 有
 *  「User answered …」回显）。正文 = 「问句 → 作答」，摆用户侧。 */
export function withAnswers(
  entries: readonly ConvEntry[],
  answers: ReadonlyArray<{ at: string; question: string; answer: string }> | null,
): ConvEntry[] {
  if (!answers?.length) return [...entries];
  const out = [...entries];
  let n = 0;
  for (const a of answers) {
    if (!a.answer.trim()) continue;
    const entry: ConvEntry = {
      key: `a${a.at}:${n++}`,
      role: 'user',
      at: a.at,
      text: `${a.question}\n→ ${a.answer}`,
      answer: true,
    };
    const idx = out.findIndex((e) => e.at > a.at);
    if (idx < 0) out.push(entry);
    else out.splice(idx, 0, entry);
  }
  return out;
}

export interface WidgetHistoryEntry {
  callId: string;
  server: string;
  tool: string;
  resourceUri: string;
  binding: WidgetBinding;
  /** 调用时刻（ms；未知 = 0）与原始 ISO。 */
  at: number;
  atIso: string | null;
  /** 该实例是否只读（旧的/未处于最新的调用，或已提交封口的调用）。 */
  readOnly: boolean;
  consumedSummary: string | null;
}

/** 一个卡片工具的全部调用实例（一次调用 = 一个独立 MCP Apps View instance）。 */
export interface WidgetToolTab {
  key: string;
  server: string;
  tool: string;
  latestAt: number;
  /** 最新一次调用；右栏默认选中它。 */
  latest: WidgetHistoryEntry;
  /** 全部实例，时间倒序（历史下拉列表顺序）。 */
  history: WidgetHistoryEntry[];
}

export function widgetToolKey(server: string, tool: string): string {
  return `${server}\u0000${tool}`;
}

function widgetResourceKey(server: string, resourceUri: string): string {
  return `${server}\u0000${resourceUri}`;
}

/** 会话级右栏历史页签：按 (server, tool) 聚合归档实例（旧调用 / 已提交），
 *  页签内按时间倒序。当前活跃实例只留在气泡内联（可交互），不进右栏。 */
export function sessionWidgetToolTabsOf(widgets: SessionWidgets | null): WidgetToolTab[] {
  if (!widgets?.supported) return [];
  const calls = new Map((widgets.calls ?? []).map((c) => [c.callId, c]));
  const latestByResource = new Map<string, { at: number; order: number; callId: string }>();
  let order = 0;
  const all: Array<{
    binding: WidgetBinding;
    entry: WidgetHistoryEntry;
    order: number;
    archived: boolean;
  }> = [];
  for (const b of widgets.bindings ?? []) {
    if (!b.widget) continue;
    const call = calls.get(b.callId);
    const status = call?.status ?? b.status ?? null;
    const input = call?.input ?? b.input;
    const output = call?.output ?? b.output;
    const atIso = call?.at ?? null;
    const at = atIso ? Date.parse(atIso) : 0;
    const entry: WidgetHistoryEntry = {
      callId: b.callId,
      server: b.server,
      tool: b.tool,
      resourceUri: b.widget.resourceUri,
      binding: { ...b, input, status, output },
      at: Number.isFinite(at) ? at : 0,
      atIso,
      readOnly: true,
      consumedSummary: b.consumedSummary ?? null,
    };
    const key = widgetResourceKey(b.server, b.widget.resourceUri);
    const prev = latestByResource.get(key);
    if (!prev || entry.at > prev.at || (entry.at === prev.at && order > prev.order)) {
      latestByResource.set(key, { at: entry.at, order, callId: b.callId });
    }
    all.push({ binding: b, entry, order: order++, archived: false });
  }
  for (const item of all) {
    item.archived =
      item.binding.consumed === true ||
      latestByResource.get(widgetResourceKey(item.entry.server, item.entry.resourceUri))?.callId !==
        item.entry.callId;
  }
  const grouped = new Map<
    string,
    {
      server: string;
      tool: string;
      entries: Array<{ entry: WidgetHistoryEntry; order: number }>;
    }
  >();
  for (const item of all) {
    if (!item.archived) continue;
    const key = widgetToolKey(item.entry.server, item.entry.tool);
    let group = grouped.get(key);
    if (!group) {
      group = { server: item.entry.server, tool: item.entry.tool, entries: [] };
      grouped.set(key, group);
    }
    group.entries.push({ entry: item.entry, order: item.order });
  }
  const tabs: WidgetToolTab[] = [];
  for (const [key, group] of grouped) {
    group.entries.sort((a, b) => a.entry.at - b.entry.at || a.order - b.order);
    const history = group.entries
      .slice()
      .reverse()
      .map(({ entry }) => ({ ...entry, readOnly: true }));
    const latest = history[0]!;
    tabs.push({
      key,
      server: group.server,
      tool: group.tool,
      latestAt: latest.at,
      latest,
      history,
    });
  }
  return tabs.sort((a, b) => a.latestAt - b.latestAt);
}

/**
 * widget 附着按时刻落轮（withCommands 同一条时间线）：MCP 工具调用发生在某一轮
 * 中途，挂到**该轮的收尾气泡**（时刻 ≤ 收尾时刻的最后一枚 assistant 条目）——
 * 调用轮还没有收尾（生成中）时暂挂它前面最近的一枚，收尾落地后随重并归位。
 */
export function withWidgets(
  entries: readonly ConvEntry[],
  widgets: SessionWidgets | null,
): ConvEntry[] {
  const bindings = widgets?.supported ? (widgets.bindings ?? []) : [];
  const usable = bindings.filter((b) => b.widget != null);
  if (usable.length === 0) return [...entries];
  const callById = new Map((widgets?.calls ?? []).map((c) => [c.callId, c]));
  const latestByResource = new Map<string, { callId: string; at: number; order: number }>();
  usable.forEach((b, index) => {
    const call = callById.get(b.callId);
    const at = call?.at ? Date.parse(call.at) : 0;
    const key = widgetResourceKey(b.server, b.widget!.resourceUri);
    const prev = latestByResource.get(key);
    if (!prev || at > prev.at || (at === prev.at && index > prev.order)) {
      latestByResource.set(key, { callId: b.callId, at, order: index });
    }
  });
  const out = [...entries];
  const chosen = new Map<
    string,
    { index: number; atMs: number; attach: WidgetAttach }
  >();
  for (const b of usable) {
    const call = callById.get(b.callId);
    const callAt = call?.at ?? null;
    const callAtMs = callAt ? Date.parse(callAt) : Number.NaN;
    // 落点 = 时刻晚于调用时刻的**第一枚 assistant 收尾气泡**（即所属轮的收尾）；
    // 找不到（调用轮还在跑）挂到流尾。若中间隔着更晚的 user prompt，说明调用
    // 所属的旧轮不在当前已加载窗口里，别误挂到当前窗口第一枚助手气泡上。
    const at = Number.isFinite(callAtMs)
      ? out.findIndex((e) => e.role === 'assistant' && !e.narration && Date.parse(e.at) >= callAtMs)
      : -1;
    if (at < 0) continue; // 生成中：等收尾落地后的下一拍重并
    let lastUserBefore: number | null = null;
    for (let i = at - 1; i >= 0; i -= 1) {
      if (out[i]!.role !== 'user') continue;
      lastUserBefore = Date.parse(out[i]!.at);
      break;
    }
    if (lastUserBefore !== null && Number.isFinite(lastUserBefore) && lastUserBefore > callAtMs) continue;
    const latestOfResource = latestByResource.get(widgetResourceKey(b.server, b.widget!.resourceUri))?.callId;
    const attach: WidgetAttach = {
      callId: b.callId,
      server: b.server,
      tool: b.tool,
      widget: b.widget,
      input: call?.input ?? b.input,
      status: call?.status ?? b.status ?? null,
      output: call?.output ?? b.output,
      at: callAt ? Date.parse(callAt) : 0,
      readOnly: b.consumed === true || latestOfResource !== b.callId,
      consumedSummary: b.consumedSummary ?? null,
    };
    const key = `${at}\u0000${b.callId}`;
    const atMs = callAt ? Date.parse(callAt) : 0;
    chosen.set(key, { index: at, atMs, attach });
  }
  const ordered = [...chosen.values()].sort((a, b) => a.atMs - b.atMs);
  const sig = JSON.stringify(ordered.map((item) => [item.index, item.attach]));
  for (const item of ordered) {
    const target = out[item.index]!;
    const hit = widgetCache.get(target);
    if (hit && hit.sig === sig) {
      out[item.index] = hit.out;
      continue;
    }
    const next = { ...target, widgets: [...(target.widgets ?? []), item.attach] };
    widgetCache.set(target, { sig, out: next });
    out[item.index] = next;
  }
  return out;
}

const widgetCache = new WeakMap<ConvEntry, { sig: string; out: ConvEntry }>();
