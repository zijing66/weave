import { HARNESS_EVENTS, type Harness } from '@weavecode/core';
import type { EventSource } from '../driver.js';
import { capFields } from '../shared/json-cap.js';
import { CLAUDE_PLAN } from './plan.js';

/**
 * 批 4b 迁入：Claude 事件接入——原 server `hooks/adapter.ts` 的 ClaudeCodeAdapter
 * 实现逐字节平移（行为等价；字段名保持 `source`，结构兼容 server 的 HookAdapter，
 * 不引入双字段）。
 */

/** 上报体（结构对齐 server `hooks/types.ts` 的 HookReport；本包仅依赖 core，按结构自持）。 */
export interface ClaudeHookReport {
  source: Harness;
  eventType: string;
  sessionId?: string | null;
  cwd?: string;
  /** Agent hook stdin 捕获的原始 JSON。 */
  payload: string;
  /** 改名交付回执（随响应实际下发的 sessionTitle；未下发 = null）。 */
  deliveredTitle?: string | null;
}

/** 归一化后的入库行（结构对齐 server `repositories/hook-events.ts` 的 HookEventInput）。 */
export interface ClaudeHookEventInput {
  projectId: number;
  source: Harness;
  eventType: string;
  sessionId?: string;
  payload: string;
}

/** Parse the raw payload JSON, tolerating malformed/non-object input. */
function parseRaw(payload: string): Record<string, unknown> {
  try {
    const v = JSON.parse(payload);
    return v && typeof v === 'object' && !Array.isArray(v)
      ? (v as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

/** Return the first non-null value found under any of the given keys. */
function pick<T = unknown>(raw: Record<string, unknown>, ...keys: string[]): T | null {
  for (const k of keys) {
    if (raw[k] != null) return raw[k] as T;
  }
  return null;
}

/**
 * 与顶层派生字段同源同值的 raw 键（键形是 agent 协议知识，只在此声明）。
 * 两份存的是同一份数据——实测 39.5k 历史事件里 tool_response 重复 138MB、
 * tool_input 18.9MB，占 payload 45%——所以 raw 里命中的键改写成指回外层的
 * JSONPath 引用，键形保留；要原文时用 {@link expandPayloadRefs} 按路径取回。
 */
const REF_FIELDS: ReadonlyArray<readonly [outer: string, keys: readonly string[]]> = [
  ['toolName', ['tool_name', 'toolName']],
  ['toolInput', ['tool_input', 'toolInput']],
  ['toolResponse', ['tool_response', 'toolResponse']],
  ['cwd', ['cwd']],
  ['transcriptPath', ['transcript_path', 'transcriptPath']],
];

/** 引用值形：`<$.toolResponse>`（尖括号标记，不会与真实路径串混淆）。 */
const REF_RE = /^<\$\.([A-Za-z0-9_]+(?:\.[A-Za-z0-9_]+)*)>$/;

/**
 * tool_input / tool_response 的叶子裁剪（各 harness 共用，见 `shared/json-cap.ts`
 * 的实测依据）。
 */
/**
 * 计划正文整份保真：命中计划形状就原样返回 `tool_input` / `tool_response` 一对，
 * 一个叶子都不裁。
 *
 * 2.1.296 起 `ExitPlanMode` 的 `tool_input` 恒空，正文随宿主版本在两处出现：早期
 * 在 `tool_input.plan`，后来挪到 `tool_response.plan`（input 只剩 planFilePath）。
 * 对话面板摆出来给人批阅的正是这一份——按 {@link capFields} 裁到 4KB 就是把计划
 * 砍掉大半、气泡尾巴上挂一个「…」（实测 10.4k 字符的计划只剩 4001）。计划事件
 * 一次一对、每次计划模式只写一两回，体积可忽略。
 */
function planBodyOf(toolName: unknown, input: unknown, response: unknown): { input: unknown; response: unknown } | null {
  if (typeof toolName !== 'string') return null;
  return CLAUDE_PLAN.draftOf(toolName, input, response)?.text ? { input, response } : null;
}

/** raw 的浅拷贝：命中的重复键 → 指向顶层同名字段的引用，其余键原样。 */
function compactRaw(raw: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...raw };
  for (const [outer, keys] of REF_FIELDS) {
    for (const k of keys) {
      if (k in out) out[k] = `<$.${outer}>`;
    }
  }
  return out;
}

/**
 * 还原 {@link compactRaw} 折叠掉的字段（按 JSONPath 从外层取回），其余原样。
 * 只有真的要读原始 tool_response / tool_input 时才需要——两者都被提升到顶层，
 * 现有消费方全部读顶层，故读侧默认不必调用。
 */
export function expandPayloadRefs(payload: Record<string, unknown>): Record<string, unknown> {
  const raw = payload.raw;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return payload;
  const out: Record<string, unknown> = { ...(raw as Record<string, unknown>) };
  for (const [k, v] of Object.entries(out)) {
    const m = typeof v === 'string' ? REF_RE.exec(v) : null;
    if (m) out[k] = readPath(payload, m[1]!);
  }
  return { ...payload, raw: out };
}

/** 按点分路径取值（缺段/非对象 → null）。 */
function readPath(obj: Record<string, unknown>, dotted: string): unknown {
  let cur: unknown = obj;
  for (const seg of dotted.split('.')) {
    if (!cur || typeof cur !== 'object') return null;
    cur = (cur as Record<string, unknown>)[seg];
  }
  return cur ?? null;
}

/**
 * Normalizes Claude Code hook events. Claude Code sends snake_case fields via
 * stdin (session_id, hook_event_name, tool_name, tool_input, tool_response,
 * transcript_path, cwd); camelCase variants are tolerated for safety.
 */
export class ClaudeEventSource implements EventSource {
  readonly source = 'claude' as const;
  /** 采集面事件表（批 1 下沉 core 的 HARNESS_EVENTS.claude；旧 HookAdapter 无此字段）。 */
  readonly events = HARNESS_EVENTS.claude;

  normalize(report: ClaudeHookReport, projectId: number): ClaudeHookEventInput {
    const raw = parseRaw(report.payload);
    const eventType = report.eventType || String(raw.hook_event_name ?? 'unknown');
    const sessionId = report.sessionId ?? pick(raw, 'session_id', 'sessionId');
    const toolName = pick(raw, 'tool_name', 'toolName');
    const input = pick(raw, 'tool_input', 'toolInput');
    const response = pick(raw, 'tool_response', 'toolResponse');

    const planPair = planBodyOf(toolName, input, response);
    const normalized = {
      eventType,
      toolName,
      toolInput: planPair?.input ?? capFields(input),
      toolResponse: planPair?.response ?? capFields(response),
      cwd: report.cwd ?? pick(raw, 'cwd'),
      transcriptPath: pick(raw, 'transcript_path', 'transcriptPath'),
      raw: compactRaw(raw),
    };

    return {
      projectId,
      source: 'claude',
      eventType,
      sessionId: sessionId ?? undefined,
      payload: JSON.stringify(normalized),
    };
  }
}

/** 事件接入实例（driver events 槽消费；normalize 无状态，单例安全）。 */
export const CLAUDE_EVENT_SOURCE = new ClaudeEventSource();

/** background_tasks 快照条目（活动面元数据版：id/status 之外有则带）。 */
export interface BackgroundTaskFact {
  id: string;
  status: string;
  type?: string;
  description?: string;
  /** Workflow 名（仅 type:'workflow' 条目携带）。 */
  name?: string;
  agentType?: string;
  command?: string;
}

/** session_crons 快照条目（宿主 2.1.319 schema 实测恒 4 键，无其他键）。 */
export interface SessionCronFact {
  id: string;
  schedule: string;
  recurring: boolean;
  prompt: string;
}

/** SSE event.ingested 帧的 Claude 协议扩展字段（web 任务面板子 agent 对账消费）。 */
export interface ClaudeFrameFacts {
  agentId?: string;
  spawnAgentId?: string;
  backgroundTasks?: BackgroundTaskFact[];
  /** 后台 shell 出生信号：PostToolUse(Bash) 异步返回的 backgroundTaskId。 */
  bgShell?: { taskId: string };
  /** Monitor 出生信号：PostToolUse(Monitor) 返回的 taskId（+ 本次输入的描述/命令）。 */
  bgMonitor?: { taskId: string; description?: string; command?: string };
  /** Stop/SubagentStop 的 session_crons 快照（声明性全集，crons 账整账替换的输入）。 */
  sessionCrons?: SessionCronFact[];
  /** PostToolUse(SendMessage) 出生标记（messages 流水的补拉触发位）。 */
  sentMessage?: boolean;
  /** 收到向跨会话消息标记（UserPromptSubmit 包裹——收件向流水的补拉触发位）。 */
  crossSessionMessage?: boolean;
  /** 任务清单工具（TaskCreate/TaskUpdate/TaskGet/TaskList/TodoWrite）触发位。 */
  taskTools?: boolean;
  /** 工具名（Pre/PostToolUse）：前端据它认 computer-use 类工具自动开预览。 */
  tool?: string;
  /** raw.source（SessionStart 的 startup/resume/compact/clear——压缩收尾笔靠它认）。 */
  rawSource?: string;
}

/** frameFacts 所需的归一化 payload 形状（server NormalizedHookPayload 结构兼容）。 */
export interface FramePayloadLike {
  eventType: string;
  toolName: string | null;
  toolInput?: unknown;
  toolResponse: unknown;
  raw: unknown;
}

/**
 * 从归一化 payload 提取 SSE 帧的 Claude 协议字段（协议知识留在 harness 侧，
 * server 路由只透传）：
 * - agentId：子 agent 自身工具事件的 raw.agent_id（归属父会话，活性续期）；
 * - spawnAgentId：Agent 工具异步返回 isAsync+agentId（后台子 agent 出生信号）；
 * - backgroundTasks：Stop/SubagentStop 的 background_tasks 快照（仅 id/status）。
 * 缺失字段不入返回对象——server 直接展开进帧，与旧 `...(x ? {x} : {})` 等价。
 */
export function frameFacts(payload: FramePayloadLike | null): ClaudeFrameFacts {
  const raw = payload?.raw;
  const agentId =
    raw && typeof raw === 'object' && typeof (raw as Record<string, unknown>).agent_id === 'string'
      ? ((raw as Record<string, unknown>).agent_id as string)
      : undefined;
  // 后台子 agent 出生信号：Agent 工具的异步返回带子 agent id。
  let spawnAgentId: string | undefined;
  if (payload?.eventType === 'PostToolUse' && payload.toolName === 'Agent') {
    const resp = payload.toolResponse as { isAsync?: unknown; agentId?: unknown } | null;
    if (resp?.isAsync && typeof resp.agentId === 'string') spawnAgentId = resp.agentId;
  }
  // Stop/SubagentStop 帧透出 background_tasks 快照（id/status 恒取，活动面
  // 元数据 type/description/agent_type/command 有则带——shell 行与子 agent 行
  // 的展示文案全靠它，别处没有）。
  let backgroundTasks: BackgroundTaskFact[] | undefined;
  if (Array.isArray(raw && typeof raw === 'object' ? (raw as Record<string, unknown>).background_tasks : undefined)) {
    backgroundTasks = ((raw as Record<string, unknown>).background_tasks as Array<Record<string, unknown>>)
      .filter((x) => x && typeof x.id === 'string' && typeof x.status === 'string')
      .map((x) => {
        const fact: BackgroundTaskFact = { id: x.id as string, status: x.status as string };
        if (typeof x.type === 'string') fact.type = x.type;
        if (typeof x.description === 'string' && x.description) fact.description = x.description;
        if (typeof x.agent_type === 'string' && x.agent_type) fact.agentType = x.agent_type;
        if (typeof x.command === 'string' && x.command) fact.command = x.command;
        if (typeof x.name === 'string' && x.name) fact.name = x.name;
        return fact;
      });
  }
  // Stop/SubagentStop 帧透出 session_crons 快照（会话内定时任务声明性全集；
  // 字段缺席 = 老版本宿主不发，不动账）。
  let sessionCrons: SessionCronFact[] | undefined;
  const cronsRaw = raw && typeof raw === 'object' ? (raw as Record<string, unknown>).session_crons : undefined;
  if (Array.isArray(cronsRaw)) {
    sessionCrons = (cronsRaw as Array<Record<string, unknown>>)
      .filter(
        (x) =>
          x &&
          typeof x === 'object' &&
          typeof x.id === 'string' &&
          typeof x.schedule === 'string' &&
          typeof x.prompt === 'string',
      )
      .map((x) => ({
        id: x.id as string,
        schedule: x.schedule as string,
        recurring: x.recurring === true,
        prompt: x.prompt as string,
      }));
  }
  // SendMessage 出生标记：messages 流水的记账靠 tracker 读 toolInput/toolResponse，
  // 帧上只要一个触发位（前端据此补拉）。
  const sentMessage = payload?.eventType === 'PostToolUse' && payload.toolName === 'SendMessage';
  // 收到向跨会话消息：宿主注入的 user turn 以 <cross-session-message 开头（tracker
  // 同判据），帧上只要一个触发位。
  const crossSessionMessage =
    payload?.eventType === 'UserPromptSubmit' &&
    typeof (payload.raw as { prompt?: unknown } | null)?.prompt === 'string' &&
    ((payload.raw as { prompt: string }).prompt as string).startsWith('<cross-session-message');
  // 任务清单是纯文件面（事件账不跟踪），TaskCreate/TaskUpdate 落盘后前端靠这条
  // 触发位补拉——否则要等 15s refresher。
  const taskTools =
    payload?.eventType === 'PostToolUse' &&
    typeof payload.toolName === 'string' &&
    ['TaskCreate', 'TaskUpdate', 'TaskGet', 'TaskList', 'TodoWrite'].includes(payload.toolName);
  // 后台 shell 出生信号：Bash 异步返回的 backgroundTaskId（command 就在本次
  // toolInput 侧的 tool_response 同帧拿不到——tracker 从 PostToolUse 的
  // toolInput.command 取，这里只报 id）。
  let bgShell: ClaudeFrameFacts['bgShell'];
  if (payload?.eventType === 'PostToolUse' && payload.toolName === 'Bash') {
    const resp = payload.toolResponse as { backgroundTaskId?: unknown } | null;
    if (resp && typeof resp.backgroundTaskId === 'string' && resp.backgroundTaskId) {
      bgShell = { taskId: resp.backgroundTaskId };
    }
  }
  let bgMonitor: ClaudeFrameFacts['bgMonitor'];
  if (payload?.eventType === 'PostToolUse' && payload.toolName === 'Monitor') {
    const resp = payload.toolResponse as { taskId?: unknown } | null;
    if (resp && typeof resp.taskId === 'string' && resp.taskId) {
      const input =
        payload.toolInput && typeof payload.toolInput === 'object'
          ? (payload.toolInput as { description?: unknown; command?: unknown })
          : null;
      bgMonitor = {
        taskId: resp.taskId,
        ...(typeof input?.description === 'string' && input.description ? { description: input.description } : {}),
        ...(typeof input?.command === 'string' && input.command ? { command: input.command } : {}),
      };
    }
  }
  const facts: ClaudeFrameFacts = {};
  if (agentId) facts.agentId = agentId;
  if (spawnAgentId) facts.spawnAgentId = spawnAgentId;
  if (backgroundTasks) facts.backgroundTasks = backgroundTasks;
  if (bgShell) facts.bgShell = bgShell;
  if (bgMonitor) facts.bgMonitor = bgMonitor;
  if (sessionCrons) facts.sessionCrons = sessionCrons;
  if (sentMessage) facts.sentMessage = true;
  if (crossSessionMessage) facts.crossSessionMessage = true;
  if (taskTools) facts.taskTools = true;
  if (payload?.toolName) facts.tool = payload.toolName;
  const rawSource =
    raw && typeof raw === 'object' && typeof (raw as Record<string, unknown>).source === 'string'
      ? ((raw as Record<string, unknown>).source as string)
      : undefined;
  if (rawSource) facts.rawSource = rawSource;
  return facts;
}
