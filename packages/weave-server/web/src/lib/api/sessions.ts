/** 会话域：会话行、命令返显、计划、改动汇总、文件选择器与旁路会话。 */

import type { ModelAliasTarget, RewindPickerOption, RewindPickerView, RewindPoint } from '@weavecode/harness';
import type { Harness } from '@weavecode/core/harness';
import { apiFetch } from './client';
import type { SessionTerminal } from './projects';
import type { HookEventRow } from './hooks';

export interface GitStatusCounts {
  total: number;
  staged: number;
  modified: number;
  added: number;
  deleted: number;
  renamed: number;
  untracked: number;
  conflicted: number;
}

export interface SessionGitSummary {
  repoKey?: string;
  branch: string | null;
  detached: boolean;
  clean: boolean;
  counts: GitStatusCounts;
  checkedAt: string;
  pending?: boolean;
}

export interface SessionGitStatus extends SessionGitSummary {
  available: boolean;
  reason?: string;
}

/** mirror of `SessionRow` in packages/weave-server/src/repositories/sessions.ts。 */
export interface SessionRow {
  sessionId: string;
  projectId: number | null;
  /** 已生效的自定义标题。 */
  title: string | null;
  /** dashboard 改名待生效：下次 SessionStart/UserPromptSubmit 时经 hook 下发。 */
  pendingTitle: string | null;
  /** 宿主侧当前生效名（titles 面；`#` 引用序列化用它——宿主 SendMessage 按
   *  名字寻址，pending 改名宿主还没消费）。null = 读不到。 */
  effectiveTitle?: string | null;
  lastSeenAt: string;
  createdAt: string;
  /** 该会话 hook 事件数（GET /sessions 的 listWithCounts 填充）。 */
  eventCount?: number;
  /** 会话归属 harness（最新事件 source；listWithCounts 填充，其余查询 undefined）。 */
  harness?: Harness | null;
  /** 回合开合服务端基线：最后 UPS 晚于最后 Stop/SessionEnd（listWithCounts 填充）。 */
  turnOpen?: boolean;
  /** 后台 shell 有 running 项（服务端活动账派生）：状态机据此保持运行中。 */
  hasRunningShell?: boolean;
  /** 最新一条 hook 事件类型（listWithCounts 填充）——状态总线判「关闭」用。 */
  lastEventType?: string | null;
  /** 最新回合以失败收尾且其后无实质活动（listWithCounts 填充）——状态机判 failed
   *  （卡片/项目卡红框提示）；StopFailure 后的 Notification 哑事件不顶掉它。 */
  lastTurnFailed?: boolean;
  /** 最新一条助手侧对话消息（闭轮/压缩收尾）的事件 id（listWithCounts 填充）：
   *  会话卡「有更新」标识拿它跟服务端已读位置比对（用户开轮气泡不计入）。 */
  lastMessageEventId?: number | null;
  /** 上次打开该会话时看到的最新对话消息事件 id（跨终端共享的已读位置；
   *  NULL = 从未在任何终端打开过 → 不提醒）。 */
  lastReadEventId?: number | null;
  /** claude 注册表判活：false=进程确死（判 terminated）；null=查不到登记（codex 等）不猜。 */
  pidAlive?: boolean | null;
  /** 该会话所在的**可见屏幕**（终端里的一块屏）；null = 反查不到（没分组信息）。 */
  terminal?: SessionTerminal | null;
  /** 已中断时刻（ms）：转录最后一条「请求被用户中断」标记晚于最后一条 hook 事件
   *  ——ESC 打断后多数连 Stop 都不发，这是该状态的唯一来源；null = 没中断。 */
  interruptedAt?: number | null;
  /** 外发通知通道选择：null = 继承项目，[] = 不发，[id…] = 只发这些。 */
  notifyChannelIds?: string[] | null;
  /** 当前模型（转录最后一条真跑过的 `message.model`）：换模型不发 hook 事件，只有
   *  转录照会；null = 不知道（不猜）。 */
  model?: string | null;
  /** 同一个模型的**别名**（`/model` 收的那个）：网关把别名换成自家 ID，转录里只见
   *  真名；null = 认不出（回落显示真名）。 */
  modelAlias?: string | null;
  /** 执行模式（转录最后一条 `permissionMode`）：Shift+Tab 不留痕，故是「最后已知」。 */
  mode?: string | null;
  /** 推理档位（hook 事件自带的 `effort.level`）：状态栏 `thinking` 块，最后已知。 */
  effort?: string | null;
  /** 上下文窗口占用（token 数，转录最后一条 assistant 的 usage 四项之和）：
   *  「上一轮完成时」的最后已知；没跑过一轮 / 没转录 = null。 */
  contextTokens?: number | null;
  /** 宿主报的上下文窗口大小（token 数）；null/old daemon 不带 = 按模型名档位推。 */
  contextWindow?: number | null;
  /** 自动移除时刻（= lastSeenAt + 无操作保留窗；服务端 listWithCounts 派生，全会话
   *  统一）。服务端 SessionSweeper 过期即清，行内渲染剩余存活倒计时 tag。 */
  autoDeleteAt?: string | null;
  /** 转录还在不在（服务端 SessionProbe 判，与 `--resume` 认的那份文件对齐）：
   *  false = 接不回来了（行内提示、「打开」禁用），null/undefined = 判不动。 */
  transcriptPresent?: boolean | null;
  /** 「在终端打开」是否可用（服务端按 harness 的 resume 槽派生，web 不自带白名单）。 */
  canOpenTerminal?: boolean;
  /** Web 终端锚点：活着的 headless 实例 id（服务端派生）；null = 没有可 attach 的实例。 */
  webInstanceId?: string | null;
  /** 该会话当前的活实例数（注册表口径，服务端派生）：>1 = 双开（Web PTY + 外部
   *  终端 resume），两份进程写同一份转录。缺省 = 旧 daemon 不带。 */
  liveInstances?: number;
  /** 会话 worktree（B5 最小切片；服务端登记派生）：undefined/null = 不隔离。 */
  worktree?:
    | { path: string; branch: string; status: 'active' | 'merged' | 'conflict' | 'error'; message?: string }
    | null;
  /** 该会话所在仓库的稳定键（服务端按项目/worktree cwd 派生；与 git 快照推送匹配）。 */
  gitKey?: string | null;
  /** 会话工作区的 git 分支/改动摘要（服务端按项目/worktree cwd 派生并缓存）。 */
  git?: SessionGitSummary | null;
  /** 还没等到用户 prompt（1 小时快速过期档）：编排的会话选择器按它排除。 */
  promptless?: boolean;
  /** 启动实例条目（客户端从 agentInstances 快照派生，sessionId = instanceId；服务端
   *  /sessions 不再合成占位行——2026-12-08 用户裁决「会话列表只放真实会话」）：
   *  仅渲染用，真行出现（webInstanceId === instanceId）后退场。 */
  placeholder?: boolean;
  /** 只读分享数（未吊销；服务端派生）：>0 会话卡亮分享图标。 */
  shareCount?: number;
  /** 正被观看的访客数（服务端派生）：>0 亮观看角标。 */
  shareViewers?: number;
}

/** GET /sessions 载荷：会话行 + 各 harness 的模型别名表（别名 → 真名）。 */
export interface SessionListResult {
  sessions: SessionRow[];
  /** projectId（'' = 无项目）→ 已收纳条数（列表折叠头计数）；`?ids=` 增量补丁
   *  不算分区，不下发该字段。 */
  archivedByProject?: Record<string, number>;
  modelCatalog: Record<string, ModelAliasTarget[]>;
}

/** 已收纳分区（「已收纳」折叠区）：`omit` = 不含收纳区（默认列表查询）、
 *  `only` = 只要收纳区（点开展开时才拉）。缺省 = 全部（兼容旧调用方）。 */
export type SessionArchiveMode = 'omit' | 'only';

/** `/` 提示里的一条命令（mirror of harness `HarnessCommand`）。 */
export interface HarnessCommandRow {
  /** 不含前导 `/`；插件/skill 带 `<plugin>:<skill>` 形态。 */
  name: string;
  description: string;
  argsHint?: string;
  source: 'builtin' | 'command' | 'skill' | 'plugin';
  /** 触发符（缺省 `/`）：codex 的 skill 是 `$name`。 */
  sigil?: '/' | '$';
  /** 宿主能在句子中间（前后空白）认出这条命令；缺省 = 只在整条输入开头可用。 */
  inline?: boolean;
}

/**
 * 输入框的命令形态（触发符表归 harness 能力面）：`/` 命令、claude 的 `!` bash
 * 模式。web 只按 `kind` 上色与换提示语，不自带任何 harness 的触发符知识。
 */
export interface CommandInputModeRow {
  kind: 'slash' | 'bash';
  sigil: string;
  named: boolean;
}

/** 转录里的一条命令执行（返显；内建命令没有 hook 事件）。 */
export interface CommandExecutionRow {
  name: string;
  args: string;
  at: string;
  output?: string;
  /** 触发符（缺省 `/`）：bash 模式是 `!`——气泡按它拼展示原文并染品红。 */
  sigil?: '/' | '!';
}

/** 服务端统一对话时间线条目：所有来源共用同一 `at` 时间戳与 `offset` 游标。 */
export type ConversationTimelineItem =
  | { kind: 'hook'; at: string; offset: string; event: HookEventRow }
  | { kind: 'command'; at: string; offset: string; execution: CommandExecutionRow }
  | {
      kind: 'answer';
      at: string;
      offset: string;
      key: string;
      question: string;
      answer: string;
    };

export interface SessionConversationPage {
  items: ConversationTimelineItem[];
  hasMore: boolean;
  hasMoreAfter: boolean;
}

/** 计划模式交出的计划正文（最近一次 ExitPlanMode）：对话面当一条气泡摆出来批阅。 */
export interface SessionPlan {
  /** 提交那次工具调用的事件 id（气泡按它插进对话流）。 */
  eventId: number;
  at: string;
  text: string;
}

/** 一处改动（`before` → `after`）：宿主只给片段（Edit 的 old/new）就只摆片段。 */
export interface SessionEditHunk {
  before: string;
  after: string;
  at: string | null;
  /** 单处超长被服务端裁了尾巴 → 标「已截断」，不假装是全份。 */
  clamped?: true;
}

/** 按文件汇总的会话改动（GET /sessions/:id/edits）。`files` 为 null = 没有这份面 /
 *  读不到转录，`reason` 说明是哪一种（前端据此出「为什么这里什么都没有」）。 */
export interface SessionEdits {
  files: Array<{ path: string; hunks: SessionEditHunk[] }> | null;
  hunks: number;
  truncated: boolean;
  reason?: 'unsupported' | 'unreadable';
}

/** 一轮的 token 用量（GET /sessions/:id/usage）。纯只读，成本折算不做。 */
export interface SessionUsageTurn {
  at: string | null;
  inputTokens: number;
  outputTokens: number;
  cacheReadInputTokens: number;
  cacheCreationInputTokens: number;
  reasoningTokens: number;
  /** 该轮完成后模型上下文窗口的占用；无据 → null。 */
  contextTokens: number | null;
}

/** 会话各轮用量。`usage` 为 null = 该 harness 转录里没有可认的计量条目 / 读不到
 *  转录（supported:false），前端据此置灰、不摆空壳。 */
export interface SessionUsage {
  supported: boolean;
  usage: SessionUsageTurn[] | null;
}

/** mirror of `RecognizedRef` in packages/weave-harness/src/driver.ts：一段现成文本里
 *  的一段引用。`start`/`end` 是它在原文里的字符区间，`ref` 是服务端归一后的表达式。 */
export interface RecognizedRef {
  start: number;
  end: number;
  ref: string;
  path: string;
  kind: 'file' | 'dir';
  lines?: { start: number; end: number };
  /** 绝对路径引用（跨项目）：映射到的项目与相对路径。 */
  base?: 'absolute';
  targetProjectId?: number;
  projectId?: number;
  relativePath?: string;
}

/** 每会话跨项目元信息（GET/PUT /sessions/:id/project-context 的只读视图）。 */
export interface SessionContextProjectView {
  id: number;
  name: string | null;
  root: string | null;
  available: boolean;
  unavailableReason?: 'project_missing' | 'project_forbidden' | 'project_archived';
}

export interface SessionProjectContextView {
  state: 'unconfigured' | 'empty' | 'configured' | 'unsupported_version';
  /** true = 普通项目会话的只读派生视图（当前项目即主项目，无关联项目）。 */
  derived?: boolean;
  revision: number;
  updatedAt: string | null;
  effectiveAt: string | null;
  primary: SessionContextProjectView | null;
  projects: SessionContextProjectView[];
  mirrorError: string | null;
  lifecycle: string | null;
}

/** 旁路会话（claude = /btw）的一条历史：问句由 weave 发出去时记下，回答由采集
 *  事件认领。`status` pending = 已打进会话等回答、answered = 认领到、timeout = 超窗。 */
export interface SideQuestionRow {
  id: number;
  sessionId: string;
  projectId: number | null;
  question: string;
  answer: string | null;
  answerEventId: number | null;
  status: 'pending' | 'answered' | 'timeout';
  askedAt: string;
  answeredAt: string | null;
}

/** mirror of `ActivityAgentRow` in packages/weave-harness/src/driver.ts。 */
export interface ActivityAgentRow {
  agentId: string;
  agentType?: string;
  description?: string;
  /** 子 agent 实际使用的模型（转录/元数据可读时给出）。 */
  model?: string | null;
  status: 'running' | 'completed';
  transcriptPath: string | null;
  startedAt: string | null;
  /** 子转录最后写入时刻（时间的展示与倒序都按它，缺省退回 startedAt）。 */
  updatedAt?: string | null;
}

/** mirror of `ActivityTaskRow` in packages/weave-harness/src/driver.ts。 */
export interface ActivityTaskRow {
  id: string;
  subject: string;
  activeForm?: string;
  status: string;
  blocks: string[];
  blockedBy: string[];
}

/** mirror of `ActivityShellRow`（server 合账后带 lastSeenAt）。 */
export interface ActivityShellRow {
  taskId: string;
  command?: string;
  description?: string;
  status: string;
  lastSeenAt: string;
}

/** mirror of `ActivityMonitorRow`（Monitor 监视任务，与 shell 同形）。 */
export interface ActivityMonitorRow {
  taskId: string;
  command?: string;
  description?: string;
  status: string;
  lastSeenAt: string;
}

/** mirror of `ActivityCronRow` in packages/weave-harness/src/driver.ts。 */
export interface ActivityCronRow {
  id: string;
  schedule: string;
  recurring: boolean;
  prompt: string;
  source: 'session' | 'durable';
}

/** mirror of `ActivityBackgroundSessionRow`。 */
export interface ActivityBackgroundSessionRow {
  jobId: string;
  name: string | null;
  state: string;
  detail: string | null;
  tempo: string | null;
  pending: { tasks: number; queued: number };
  sessionId: string | null;
  cwd: string | null;
  startedAt: string | null;
  updatedAt: string | null;
}

/** mirror of `ActivityWorkflowPhase`。 */
export interface ActivityWorkflowPhase {
  name: string;
  agents: Array<{ agentId: string; label: string; status: 'running' | 'completed' }>;
}

/** mirror of `ActivityWorkflowRow`。 */
export interface ActivityWorkflowRow {
  runId: string;
  name?: string;
  status: string;
  description?: string;
  phases?: ActivityWorkflowPhase[];
  startedAt?: string;
  updatedAt?: string;
}

/** mirror of `ActivityMessageRow`。 */
export interface ActivityMessageRow {
  direction: 'out' | 'in';
  peer: string;
  peerSessionId?: string | null;
  peerProjectId?: number | null;
  summary?: string;
  preview?: string;
  body?: string;
  ok: boolean | null;
  at: string;
}

/** mirror of `TrackedMessageThread`（服务端分轮并判定归档/待回应）。 */
export interface ActivityMessageThread {
  rows: ActivityMessageRow[];
  peer: string;
  peerSessionId?: string | null;
  peerProjectId?: number | null;
  state: 'replied' | 'sent' | 'failed' | 'received';
  startedAt: string;
  lastAt: string;
  retired: boolean;
  awaiting: boolean;
}

/** 会话活动快照（GET /sessions/:id/activity）。三类基础只含**当前还在的**
 *  （子 agent 转录、tasks 目录、host 后台任务快照），已移除的不下发；
 *  四类扩展全部可空：null = 该 harness 不报/本会话没有（不摆空壳）。
 *  `kinds` = 本 harness 声明支持的活动类（harness 面的声明属性随行下发）——
 *  web 只渲染这些分组，未声明的类不摆（无对应概念，不是「空」）。 */
export interface SessionActivity {
  supported: boolean;
  kinds: string[];
  agents: ActivityAgentRow[] | null;
  tasks: ActivityTaskRow[] | null;
  shells: ActivityShellRow[] | null;
  monitors: ActivityMonitorRow[] | null;
  crons: ActivityCronRow[] | null;
  backgroundSessions: ActivityBackgroundSessionRow[] | null;
  workflows: ActivityWorkflowRow[] | null;
  messageThreads: ActivityMessageThread[] | null;
}

/** 子 agent 转录的一段 assistant 正文（narration 文法）。 */
export interface ActivityTranscriptSeg {
  at: string | null;
  text: string;
}

export const sessionApi = {
  /** 不带 projectId 返回全部会话（最近活跃在前，最多 200 条）。`ids` = 只取这几行
   *  （事件增量补丁：一条事件只改它自己那条会话，不必把整张表重算一遍）。
   *  `archive` 的分区见 `SessionArchiveMode`。`light` = 重字段（模型/模式/档位/上下文）
   *  不下发，打开会话时再按需单行补拉。 */
  listSessions: (
    projectId?: number,
    ids?: readonly string[],
    archive?: SessionArchiveMode,
    light?: boolean,
  ): Promise<SessionListResult> => {
    const q = new URLSearchParams();
    if (projectId !== undefined) q.set('projectId', String(projectId));
    if (ids && ids.length > 0) q.set('ids', ids.join(','));
    if (archive) q.set('archive', archive);
    if (light) q.set('light', '1');
    const qs = q.toString();
    return apiFetch<SessionListResult>(`/sessions${qs ? `?${qs}` : ''}`);
  },
  /** 各会话按服务端已读位置之后的未读对话消息数（只算给定 id）。 */
  unreadCounts: (sessionIds: readonly string[]): Promise<Record<string, number>> =>
    apiFetch<{ counts: Record<string, number> }>('/sessions/unread-counts', {
      method: 'POST',
      body: JSON.stringify({ sessionIds }),
    }).then((r) => r.counts ?? {}),
  /** 标记已读到 `eventId`（缺省 = 当前最新对话消息）：跨终端共享的已读位置。 */
  markSessionRead: (sessionId: string, eventId?: number): Promise<{ lastReadEventId: number | null }> =>
    apiFetch<{ lastReadEventId: number | null }>(
      `/sessions/${encodeURIComponent(sessionId)}/read`,
      { method: 'POST', body: JSON.stringify(eventId != null ? { eventId } : {}) },
    ),
  /** 会话页面在场心跳（打开的对话持续上报，内存压力回收跳过）。 */
  touchSessionActive: (sessionId: string): Promise<{ ok: boolean }> =>
    apiFetch<{ ok: boolean }>(`/sessions/${encodeURIComponent(sessionId)}/active`, {
      method: 'POST',
      body: '{}',
    }),
  /** dashboard 改名：写 pendingTitle，下次 hook 下发时生效。 */
  renameSession: (sessionId: string, title: string): Promise<SessionRow> =>
    apiFetch<{ session: SessionRow }>(
      `/sessions/${encodeURIComponent(sessionId)}`,
      { method: 'PATCH', body: JSON.stringify({ title }) },
    ).then((r) => r.session),
  /** 开会话（唯一入口）：宿主形态由终端后端决定——外部终端 spawn（不随 daemon 退出）
   *  或 Runtime Host 里的 headless 实例（`instanceId` 回给 Web 终端 attach）。
   *  `target` = 多终端弹窗选定的附加目标（`listProjectTerminals` 的 id）；缺省自动选落点。 */
  openSessionTerminal: (
    sessionId: string,
    target?: string,
  ): Promise<{ ok: boolean; command: string; instanceId?: string }> =>
    apiFetch<{ ok: boolean; command: string; instanceId?: string }>(
      `/sessions/${encodeURIComponent(sessionId)}/open-terminal`,
      { method: 'POST', body: JSON.stringify(target ? { target } : {}) },
    ),
  /** 关掉会话所在的 pane（退出会话：宿主随 pane 一起退出，会话行与对话照常保留，
   *  之后仍可用 --resume 接回）。找不到 pane / 终端没这个通道 → 409 中文修法。 */
  closeSessionPane: (sessionId: string): Promise<{ ok: boolean; sessionId: string }> =>
    apiFetch<{ ok: boolean; sessionId: string }>(
      `/sessions/${encodeURIComponent(sessionId)}/close-pane`,
      { method: 'POST' },
    ),
  /** 删除会话：连带其采集事件与指令池派发（不可撤销）。 */
  deleteSession: (
    sessionId: string,
  ): Promise<{ ok: boolean; events: number; dispatches: number }> =>
    apiFetch<{ ok: boolean; events: number; dispatches: number }>(
      `/sessions/${encodeURIComponent(sessionId)}`,
      { method: 'DELETE' },
    ),
  /** B5 并回冲突卡 · AI 通道①重试：放回 active 再扫一轮合并梯（rerere / AI 修补
   *  接着消化）。`merged:false` = 跑完仍冲突/失败，`status`/`message` 如实带因。 */
  retrySessionWorktreeMerge: (
    sessionId: string,
  ): Promise<{ ok: boolean; merged: boolean; status?: string; message?: string | null }> =>
    apiFetch<{ ok: boolean; merged: boolean; status?: string; message?: string | null }>(
      `/sessions/${encodeURIComponent(sessionId)}/worktree/merge-retry`,
      { method: 'POST' },
    ),
  /** B5 并回冲突卡 · AI 通道②改派修补：在 worktree 原地 resume 该会话，投递带
   *  冲突现场的修补 prompt（它对自己改过什么最清楚，解完提交 sweeper 自动接续）。 */
  repairSessionWorktree: (sessionId: string): Promise<{ ok: boolean; repaired: boolean }> =>
    apiFetch<{ ok: boolean; repaired: boolean }>(
      `/sessions/${encodeURIComponent(sessionId)}/worktree/repair`,
      { method: 'POST' },
    ),
  /** 会话 git 快照（按仓库缓存；同仓库会话共享同一份）。 */
  getSessionGitStatus: (sessionId: string, signal?: AbortSignal): Promise<SessionGitStatus> =>
    apiFetch<SessionGitStatus>(`/sessions/${encodeURIComponent(sessionId)}/git-status`, {
      signal,
    }),
  /** 手动刷新仓库 git 状态；新快照经 SSE sessionGit 推送同步所有相关卡片。 */
  refreshSessionGitStatus: (sessionId: string): Promise<SessionGitStatus> =>
    apiFetch<SessionGitStatus>(`/sessions/${encodeURIComponent(sessionId)}/git-status/refresh`, {
      method: 'POST',
    }),
  /** 上报当前前台会话/项目：服务端只刷新这些会话对应仓库的 git 快照并推送。 */
  reportSessionGitForeground: (body: {
    projectId?: number;
    sessionIds?: string[];
  }): Promise<{ ok: boolean; repos?: number }> =>
    apiFetch('/session-git/foreground', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  /** 聊天窗口 `/` 的命令候选（发现规则归 harness；supported=false = 没有命令面）。 */
  listSessionCommands: (
    sessionId: string,
  ): Promise<{
    supported: boolean;
    commands: HarnessCommandRow[];
    inputModes: CommandInputModeRow[];
  }> => apiFetch(`/sessions/${encodeURIComponent(sessionId)}/commands`),
  /** 统一对话时间线（hook 对话事件 + 命令回显 + 作答回显，统一时间戳/游标分页）。 */
  sessionConversation: (
    sessionId: string,
    opts?: { limit?: number; before?: string; after?: string },
    signal?: AbortSignal,
  ): Promise<SessionConversationPage> => {
    const q = new URLSearchParams();
    if (opts?.limit !== undefined) q.set('limit', String(opts.limit));
    if (opts?.before) q.set('before', opts.before);
    if (opts?.after) q.set('after', opts.after);
    const qs = q.toString();
    return apiFetch<SessionConversationPage>(
      `/sessions/${encodeURIComponent(sessionId)}/conversation${qs ? `?${qs}` : ''}`,
      signal ? { signal } : undefined,
    );
  },
  /** 命令执行的返显（内建命令不发 hook 事件，只有转录记着）。`executions: null` =
   *  该 harness 不记命令执行（前端如实说明）。 */
  listCommandExecutions: (
    sessionId: string,
    signal?: AbortSignal,
  ): Promise<{ supported: boolean; executions: CommandExecutionRow[] | null }> =>
    apiFetch(
      `/sessions/${encodeURIComponent(sessionId)}/command-executions`,
      signal ? { signal } : undefined,
    ),
  /** 会话活动（子 agent/任务/后台 shell 合账快照；supported=false = 该 harness 无此面）。 */
  sessionActivity: (sessionId: string): Promise<SessionActivity> =>
    apiFetch<SessionActivity>(`/sessions/${encodeURIComponent(sessionId)}/activity`),
  /** 子 agent 转录增量段（offset 传上次返回的 nextOffset；null = 已到文件尾）。 */
  agentTranscript: (
    sessionId: string,
    agentId: string,
    offset?: number,
  ): Promise<{ segs: ActivityTranscriptSeg[]; nextOffset: number | null }> => {
    const qs = offset !== undefined ? `?offset=${offset}` : '';
    return apiFetch(
      `/sessions/${encodeURIComponent(sessionId)}/agents/${encodeURIComponent(agentId)}/transcript${qs}`,
    );
  },
  /** 后台 shell 输出 tail（32KB；truncated = 还有更早的被裁了）。 */
  shellOutput: (sessionId: string, taskId: string): Promise<{ text: string; truncated: boolean }> =>
    apiFetch(
      `/sessions/${encodeURIComponent(sessionId)}/shells/${encodeURIComponent(taskId)}/output`,
    ),
  /** 最近一次计划模式交出的计划正文（无计划 / 正文已不可得 = null）。 */
  sessionPlan: (sessionId: string, signal?: AbortSignal): Promise<SessionPlan | null> =>
    apiFetch<{ plan: SessionPlan | null }>(
      `/sessions/${encodeURIComponent(sessionId)}/plan`,
      signal ? { signal } : undefined,
    ).then((r) => r.plan),
  /** 会话的改动汇总（按文件聚合；diff 由前端算）。没有该 harness 的提取面 / 读不到
   *  转录时 `files` 为 null。`range` = 按轮取数的窗口（语义 (since, until]，服务端
   *  判）；缺省 = 整段会话。 */
  sessionEdits: (sessionId: string, range?: { since?: string | null; until?: string | null }): Promise<SessionEdits> => {
    const qs = [
      range?.since ? `since=${encodeURIComponent(range.since)}` : '',
      range?.until ? `until=${encodeURIComponent(range.until)}` : '',
    ]
      .filter(Boolean)
      .join('&');
    return apiFetch<SessionEdits>(`/sessions/${encodeURIComponent(sessionId)}/edits${qs ? `?${qs}` : ''}`);
  },
  /** 会话各轮 token 用量（转录里现成的数字，纯只读）。supported:false / usage:null
   *  = 该 harness 没有可认的计量条目，前端置灰。 */
  sessionUsage: (sessionId: string): Promise<SessionUsage> =>
    apiFetch<SessionUsage>(`/sessions/${encodeURIComponent(sessionId)}/usage`),
  /** 反向认引用：一段现成文本（粘贴 / 取回队列）里哪些片段是引用、换成什么胶囊。
   *  文法归 harness、存在性归索引，前端拿到的已经是「区间 + 表达式」。 */
  recognizeRefs: (sessionId: string, text: string): Promise<RecognizedRef[]> =>
    apiFetch<{ refs: RecognizedRef[] }>(
      `/sessions/${encodeURIComponent(sessionId)}/refs/recognize`,
      { method: 'POST', body: JSON.stringify({ text }) },
    ).then((r) => r.refs),
  /** 引用表达式：带行区间时由服务端按 harness 文法现算（`#L` 这类记号前端不拼）。 */
  /** 跨项目绝对路径引用：按目标项目根解析并生成表达式（targetProjectId 缺省 = 会话所属项目）。 */
  sessionPathRef: (
    sessionId: string,
    opts: {
      targetProjectId?: number;
      relativePath: string;
      kind?: 'file' | 'dir';
      lines?: { start: number; end: number };
      rootId?: string;
    },
  ): Promise<{ ref: string; targetProjectId: number; relativePath: string; path: string; kind: 'file' | 'dir' }> =>
    apiFetch(`/sessions/${encodeURIComponent(sessionId)}/path-ref`, {
      method: 'POST',
      body: JSON.stringify({
        ...(opts.targetProjectId != null ? { targetProjectId: opts.targetProjectId } : {}),
        relativePath: opts.relativePath,
        ...(opts.kind ? { kind: opts.kind } : {}),
        ...(opts.lines ? { lines: opts.lines } : {}),
        ...(opts.rootId ? { rootId: opts.rootId } : {}),
      }),
    }),
  sessionProjectContext: (sessionId: string): Promise<SessionProjectContextView> =>
    apiFetch<SessionProjectContextView>(
      `/sessions/${encodeURIComponent(sessionId)}/project-context`,
    ),
  saveSessionProjectContext: (
    sessionId: string,
    body: { revision: number; projectIds: number[] },
  ): Promise<SessionProjectContextView> =>
    apiFetch<SessionProjectContextView>(
      `/sessions/${encodeURIComponent(sessionId)}/project-context`,
      { method: 'PUT', body: JSON.stringify(body) },
    ),
  sessionFileRef: (
    sessionId: string,
    opts: { path: string; kind?: 'file' | 'dir'; start?: number; end?: number },
  ): Promise<{ ref: string }> => {
    const params = new URLSearchParams({ path: opts.path });
    if (opts.kind) params.set('kind', opts.kind);
    if (opts.start != null) params.set('start', String(opts.start));
    if (opts.end != null) params.set('end', String(opts.end));
    return apiFetch<{ ref: string }>(`/sessions/${encodeURIComponent(sessionId)}/ref?${params.toString()}`);
  },
  /** 停止会话：ESC + 读屏 + 必要的一记 Ctrl+C。「已中断」的呈现走 sessionInterrupt
   *  推送；`confirmed === false` = 键打进去了但宿主没停（工具执行窗口会吞键）。 */
  interruptSession: (sessionId: string): Promise<{ ok: boolean; confirmed?: boolean }> =>
    apiFetch(`/sessions/${encodeURIComponent(sessionId)}/interrupt`, { method: 'POST' }),
  /** 执行模式切换：一记 Shift+Tab，宿主自己算下一个模式（键序固定死在服务端）。 */
  cycleSessionMode: (sessionId: string): Promise<{ ok: boolean }> =>
    apiFetch(`/sessions/${encodeURIComponent(sessionId)}/mode`, { method: 'POST' }),
  /** 手动提交：一记回车，提交宿主输入框里现成的内容（键序固定死在服务端）。 */
  pressSessionEnter: (sessionId: string): Promise<{ ok: boolean }> =>
    apiFetch(`/sessions/${encodeURIComponent(sessionId)}/enter`, { method: 'POST' }),
  /** 手动硬中断：一记 Ctrl+C（不落转录标记，只报送出；键序固定死在服务端）。 */
  pressSessionCtrlC: (sessionId: string): Promise<{ ok: boolean }> =>
    apiFetch(`/sessions/${encodeURIComponent(sessionId)}/ctrl-c`, { method: 'POST' }),
  /** 模型切换：宿主自己的 `/model <名>`（会话级、不落盘）。名字用户自填，服务端只验形态。 */
  setSessionModel: (sessionId: string, model: string): Promise<{ ok: boolean }> =>
    apiFetch(`/sessions/${encodeURIComponent(sessionId)}/model`, {
      method: 'POST',
      body: JSON.stringify({ model }),
    }),
  /** 思考强度调整：宿主自己的 `/effort <档位>`；档位过 core 表词表白名单（服务端判）。 */
  setSessionEffort: (sessionId: string, level: string): Promise<{ ok: boolean }> =>
    apiFetch(`/sessions/${encodeURIComponent(sessionId)}/effort`, {
      method: 'POST',
      body: JSON.stringify({ level }),
    }),
  /** 回退面板：请宿主弹出 `/rewind` 并读回当前一屏（条目带列表绝对索引）。 */
  rewindOpen: (sessionId: string): Promise<RewindPickerView> =>
    apiFetch(`/sessions/${encodeURIComponent(sessionId)}/rewind/open`, { method: 'POST' }),
  /** 回退选条目：进确认屏并读回宿主真正给的那几项（档位不自己编）。 */
  rewindPrepare: (
    sessionId: string,
    index: number,
  ): Promise<{ prompt: string; options: RewindPickerOption[] }> =>
    apiFetch(`/sessions/${encodeURIComponent(sessionId)}/rewind/prepare`, {
      method: 'POST',
      body: JSON.stringify({ index }),
    }),
  /** 回退提交：确认屏上原样的选项文案。`cleared` = 宿主回填进输入框的原消息
   *  已被 weave 清掉（Ctrl+U；拿不准就不清，如实回 false）。 */
  rewindCommit: (
    sessionId: string,
    option: string,
  ): Promise<{ ok: boolean; prompt: string; cleared: boolean }> =>
    apiFetch(`/sessions/${encodeURIComponent(sessionId)}/rewind/commit`, {
      method: 'POST',
      body: JSON.stringify({ option }),
    }),
  /** 关掉宿主里的回退面板（Esc）。 */
  rewindCancel: (sessionId: string): Promise<{ ok: boolean }> =>
    apiFetch(`/sessions/${encodeURIComponent(sessionId)}/rewind/cancel`, { method: 'POST' }),
  /** 回退点清单：当前分支上的用户 prompt（转录驱动；无面板 harness 的列表源）。 */
  rewindPoints: (
    sessionId: string,
  ): Promise<{ supported: boolean; points: RewindPoint[] | null }> =>
    apiFetch(`/sessions/${encodeURIComponent(sessionId)}/rewind/points`),
  /** 直接回退（无面板通道）：执行键原样送回 harness 的 revert 面。 */
  rewindRevert: (sessionId: string, turnId: string): Promise<{ ok: boolean }> =>
    apiFetch(`/sessions/${encodeURIComponent(sessionId)}/rewind/revert`, {
      method: 'POST',
      body: JSON.stringify({ turnId }),
    }),
  /** 旁路会话（claude = /btw）：问句经层② 终端打进会话 pane，服务端落一条历史行。 */
  askSideQuestion: (
    sessionId: string,
    question: string,
  ): Promise<{ ok: boolean; sideQuestion: SideQuestionRow }> =>
    apiFetch(`/sessions/${encodeURIComponent(sessionId)}/side-question`, {
      method: 'POST',
      body: JSON.stringify({ question }),
    }),
  /** 关闭旁路会话（web 弹窗退场时调）：发 Esc 关掉 TUI 里的 /btw 面板；confirmed=false
   *  = 两枪后屏没变（面板可能还开着，前端提示手动 Esc）。 */
  closeSideQuestion: (sessionId: string): Promise<{ ok: boolean; confirmed: boolean }> =>
    apiFetch(`/sessions/${encodeURIComponent(sessionId)}/side-question/close`, { method: 'POST' }),
  /** 旁路历史（倒序游标翻页；`beforeId` = 上一页最早那条的 id）。 */
  listSideQuestions: (
    sessionId: string,
    opts: { beforeId?: number; limit?: number } = {},
  ): Promise<SideQuestionRow[]> => {
    const params = new URLSearchParams();
    if (opts.beforeId != null) params.set('beforeId', String(opts.beforeId));
    if (opts.limit != null) params.set('limit', String(opts.limit));
    const qs = params.toString();
    return apiFetch<{ sideQuestions: SideQuestionRow[] }>(
      `/sessions/${encodeURIComponent(sessionId)}/side-questions${qs ? `?${qs}` : ''}`,
    ).then((r) => r.sideQuestions);
  },
};
