/**
 * Harness 类型与注册表——纯类型 + 纯常量（零 node、零 zod）。
 *
 * 经 `@weavecode/core/harness` subpath 暴露给 web：主入口 re-export platform/fs
 * 含 node 依赖，web 不能 import；web 直引的 core 源 = 本文件与 tool.ts。
 * 接口与 Registry 不在这里（会与 @weavecode/harness 成环），见该包 driver.ts。
 */

/**
 * harness 名单表——**全仓唯一名单来源**：`Harness` 联合、zod 值域
 * （`types.ts` 的三处 schema）、`HARNESS_KEYS` 皆由此派生。
 * 加 harness = 这里加一项（下面四表由 `satisfies Record<Harness, …>` 催补，
 * 漏加即编译失败）。
 */
export const HARNESS_NAMES = ['claude', 'codex', 'antigravity'] as const;

/** 一期闭合联合；从名单表派生（不手写 union，防与名单脱节）。 */
export type Harness = (typeof HARNESS_NAMES)[number];

/**
 * 读侧归一/校验：该值是否属于 harness 名单。全仓统一用它，
 * **不得再写 `x === 'claude' || x === 'codex'`**（加 harness 必漏改）。
 */
export function isHarness(value: unknown): value is Harness {
  return typeof value === 'string' && (HARNESS_NAMES as readonly string[]).includes(value);
}

/**
 * 事件采集面注册表——按 harness 声明，不设全局事件数组（CROSS §2.2：
 * 并集会造出非法规则、交集会砍掉独有事件）。规范名为 PascalCase。
 */
export const HARNESS_EVENTS = {
  claude: [
    'PreToolUse',
    'PostToolUse',
    'UserPromptSubmit',
    'SessionStart',
    'Stop',
    /** 回合因 API 错误收尾时**代替 Stop** 发（rate_limit / auth / billing…，带 error）——
     *  不登记它这一轮的收尾就永远等不到。无决策控制，纯通知。 */
    'StopFailure',
    'SubagentStop',
    'Notification',
    /** 工具执行失败（抛错 / MCP 错误结果；带 error / is_interrupt / duration_ms）——
     *  权限拒绝与执行前校验拒绝都不发（那是 PermissionDenied / 无事件）。 */
    'PostToolUseFailure',
    /** 即将向用户请求工具权限（比 permission_prompt 的 ~6s 延迟即时；带
     *  permission_suggestions）。可编程 allow/deny，weave 只采集不裁决。 */
    'PermissionRequest',
    /** auto 模式分类器拒绝工具调用（带 reason）——仅 auto 模式发。 */
    'PermissionDenied',
    /** 子代理启动（agent_id / agent_type）——与 SubagentStop 成对，生命周期补全。 */
    'SubagentStart',
    /** 压缩开始（宿主在压缩前发，携带 trigger=manual/auto）——压缩态的实时信号。 */
    'PreCompact',
    /** 会话退出（宿主进程收尾时发，只覆盖正常退出：kill / 关窗口不发）——退出即清的信号。 */
    'SessionEnd',
    /** 模型切换确认（`/model <名>` / 模型选择器 / fast mode 升档前发，带 from/to 与
     *  prompt_cache_warm）——宿主那句「Switch model?」的信号，问题面由它合成。 */
    'PreModelSwitch',
    /** 模型切换落定（切换真发生后发）——确认框了结的信号（答「No, go back」不发）。 */
    'PostModelSwitch',
  ] as const,
  /**
   * Codex 采集（主源 = codex hooks，兜底尾读 rollout JSONL）——事件名是**规范名**：
   * codex 的线名（`Interrupt` / `task_complete` / …）由 adapter 归一，服务端与 web
   * 只认这一列。0.163 的 hooks 引擎载荷与 claude 逐字同形。
   */
  codex: [
    /** 会话开始：hook 的 `SessionStart`，或 rollout 首行 `session_meta`（新开 / resume / fork）。 */
    'SessionStart',
    /** 用户输入（hook 的 `UserPromptSubmit`；rollout 兜底读 `user_message` / `item_completed(UserMessage)`）。 */
    'UserPromptSubmit',
    /** 回合收尾（hook 的 `Stop` 自带 `last_assistant_message`；rollout 兜底靠行序补位）。 */
    'Stop',
    /** 回合被中断——codex 线名是 `Interrupt`，adapter 翻成规范名。 */
    'TurnAborted',
    /** 工具执行收尾（hook 的 `PostToolUse`；rollout 兜底读 `CommandExecution` / `FileChange` / `McpToolCall`）。 */
    'PostToolUse',
    /** 会话退出（hook 的 `SessionEnd`，只覆盖正常退出）——退出即清的信号。 */
    'SessionEnd',
    /** 压缩开始（带 trigger=manual/auto）。 */
    'PreCompact',
    /** 压缩收尾。 */
    'PostCompact',
    /** 子代理启动（agent_id / agent_type）——与 SubagentStop 成对。 */
    'SubagentStart',
    /** 子代理收尾（带 last_assistant_message 与 agent_transcript_path）。 */
    'SubagentStop',
    /** 即将向用户弹审批对话框（exec / apply_patch / 权限授予 / MCP 工具；带
     *  tool_name / tool_input / permission_mode）——对话框本身是 transient 事件
     *  不落 rollout，hook 是唯一采集口。weave 只采集不裁决（不回 decision）。 */
    'PermissionRequest',
  ] as const,
  /**
   * Antigravity 采集（主源 = agy hooks，兜底尾读 brain transcript JSONL）——
   * 事件名是规范名，agy 线名由 adapter 归一。headless `-p` 与 TUI（1.5.25，
   * 2026-12-15 长会话实测）触发的都是 SessionStart / PreInvocation /
   * PostInvocation / Stop；UserPromptSubmit / PreToolUse / PostToolUse 订阅着
   * 但宿主不发，登记只为宿主哪天发了即生效。SessionEnd 线名存在
   * （`HARNESS_EVENTS` 词表校验过），何时发未实测——先登记，捕获不到即如实缺行。
   */
  antigravity: [
    /** 会话开始：hook 的 `SessionStart`——首条 prompt 时才发，不是进程启动时。 */
    'SessionStart',
    /** 用户输入：transcript `USER_INPUT` 行（兜底源轮询合成）。 */
    'UserPromptSubmit',
    /** 一次 LLM 调用开始（agy 线名 `PreInvocation` 同名直译——无 claude 对应行，独占登记）。 */
    'PreInvocation',
    /** 一次 LLM 调用收尾（agy 线名 `PostInvocation`）。 */
    'PostInvocation',
    /** 工具调用前（agy 线名 `PreToolUse`，支持 matcher；实测未触发）。 */
    'PreToolUse',
    /** 工具执行收尾（hook 的 `PostToolUse`；实测未触发）。 */
    'PostToolUse',
    /** 回合收尾（hook 的 `Stop`，带 terminationReason / fullyIdle / lastUserInput）。 */
    'Stop',
    /** 转录 `ERROR_MESSAGE` 行（transcript-only——agy hooks 无此事件，capture 订阅集
     *  要排除；重试逐条落行、弃回合连 Stop 都没有，错误行是唯一证据）。
     *  不是回合开/关信号、不是工具事件——只进事件链展示（raw.error）。 */
    'ErrorMessage',
    /** 会话退出（agy 线名 `SessionEnd`；只覆盖正常退出）。 */
    'SessionEnd',
  ] as const,
} satisfies Record<Harness, readonly string[]>;

/**
 * 回合内事件表——「工具正在执行」的正面信号（turnOpen 的补充判据）：
 * claude 宿主对「回合运行中发来的消息」先发 UPS（入队时刻）、再收上一回合的
 * Stop，出队开跑的新回合**不再发第二条 UPS** ⇒ 「最后 UPS 晚于最后 Stop」在这类
 * 排队回合上误判已关。最后收尾之后仍有工具事件 = 回合实际还开着。
 * 只收工具执行三态——Notification（idle 提示）/ SubagentStop（away 总结）在
 * 回合收尾后也会来，不算回合在跑。
 */
export const HARNESS_TOOL_EVENTS = {
  claude: ['PreToolUse', 'PostToolUse', 'PostToolUseFailure'] as const,
  codex: ['PostToolUse'] as const,
  /** agy：两个工具 hook 订阅着、实测未触发——回合在跑的信号见 `HARNESS_LIFECYCLE.antigravity.turnStart`。 */
  antigravity: ['PreToolUse', 'PostToolUse'] as const,
} satisfies Record<Harness, readonly string[]>;

/**
 * inject（同步 additionalContext）白名单——按 harness 分表。
 * 规则的 harness 为 'any' 时不允许 inject（两 harness 注入通道不同）。
 */
export const INJECTABLE_EVENTS = {
  claude: ['PostToolUse', 'UserPromptSubmit', 'SessionStart', 'Stop', 'SubagentStop'] as const,
  /**
   * codex 0.163+ 的 hooks 引擎输出与 claude 同形（0.164 二进制内嵌的
   * `*.command.output` schema 实证）：UserPromptSubmit / SessionStart /
   * PostToolUse 都带 `hookSpecificOutput.additionalContext`；Stop 与
   * SubagentStop 的 schema 没有该字段，故不登记。
   */
  codex: ['UserPromptSubmit', 'SessionStart', 'PostToolUse'] as const,
  /**
   * agy 的 hooks 输出 `additionalContext`（1.5.21+）在哪些事件真被应用未逐一
   * 实测——先只登记 TUI 实测有触发且语义上吃上下文注入的事件；注入通道接通
   * 前该表只影响规则面板的选项，不出错。
   */
  antigravity: ['UserPromptSubmit', 'SessionStart', 'PostToolUse'] as const,
} satisfies Record<Harness, readonly string[]>;

/**
 * sessionTitle 生效事件表——hookSpecificOutput.sessionTitle 只在这些事件被
 * Claude Code 真正应用；工具事件（PostToolUse/Stop 等）下发即弃（hook_success
 * 落档但 custom-title 不变，2.1.296 实测）。改名交付（hook-handler）与回执
 * 落定（dispatcher）都以此表为门——在非生效事件交付并落定，会把 pending 误清
 * 而会话从未更名，改名从此永不再投递。
 */
export const TITLE_EFFECTIVE_EVENTS = {
  claude: ['SessionStart', 'UserPromptSubmit'] as const,
  /** Codex 无标题通道；空值占位，类型完整。 */
  codex: [] as const,
  /** agy 无 sessionTitle 通道（hookSpecificOutput.sessionTitle 是 claude 专属）。 */
  antigravity: [] as const,
} satisfies Record<Harness, readonly string[]>;

/**
 * 全 harness 事件**并集**——插件 manifest 的 `requires.events` /
 * `subscribe.events` 校验值域。插件不绑单一 harness，故按全集校验；
 * 有事件的 harness 只有 claude 时，并集即 `HARNESS_EVENTS.claude`（行为不变）。
 */
export const HARNESS_EVENT_UNION: readonly string[] = [
  ...new Set(Object.values(HARNESS_EVENTS).flat()),
];

/** 落盘表面映射：模板/资产按 target 分流的单一事实源。 */
export const HARNESS_DIRS = {
  claude: { projectDir: '.claude', userDir: '.claude' },
  codex: { projectDir: '.codex', userDir: '.codex' },
  /** agy 的工作区目录（hooks.json / skills / rules 都在 `.agents/` 下）。 */
  antigravity: { projectDir: '.agents', userDir: '.agents' },
} satisfies Record<Harness, { projectDir: string; userDir: string }>;

/**
 * 指令文件名注册表——harness 的「项目指令文件」知识单点（Claude Code 读
 * CLAUDE.md，Codex 读 AGENTS.md）。`weave init` 的指令文件合一（instruction-link）、
 * 卸载的指令文件清扫与白名单、init 提交候选路径皆由此派生，不得在 cli 内写字面量。
 * 数组首项 = 合一时持有内容的主名（合一时主名在前、次名链到主名）。
 */
export const HARNESS_INSTRUCTION_FILES = {
  claude: ['CLAUDE.md'] as const,
  codex: ['AGENTS.md'] as const,
  /**
   * agy 兼容双支持（`.agents/` 与 `.gemini/`；`AGENTS.md` 与 codex 撞名）——
   * instruction-link 合一序里 AGENTS.md 已由 codex 持有（首项主名），agy 次名
   * 链到同一主名不产生第二个实体。`.agents/rules/` 是 agy 独有读面，v1 不进表。
   */
  antigravity: ['AGENTS.md'] as const,
} satisfies Record<Harness, readonly string[]>;

/** 指令文件名（由注册表派生，不手写 union）。 */
export type InstructionFile = (typeof HARNESS_INSTRUCTION_FILES)[Harness][number];

/** 指令文件归属的 init 组件开关（components.claudeMd / components.agentsMd）。 */
export const HARNESS_INSTRUCTION_COMPONENT = {
  claude: 'claudeMd',
  codex: 'agentsMd',
  antigravity: 'agentsMd',
} as const satisfies Record<Harness, 'claudeMd' | 'agentsMd'>;

/**
 * 本机私有指令面注册表——各 harness 宿主原生加载的 local 指令文件（不进仓、
 * `.git/info/exclude` 清单由此派生）。**两 harness 不同构**（2026-11-03 源码
 * 实测定案）：claude 的 `CLAUDE.local.md` 是**追加**（与 CLAUDE.md 叠加生效）；
 * codex 的 `AGENTS.override.md` 是**覆盖**（agents_md.rs 的 candidate_filenames
 * 命中即返回——override 在则同目录 AGENTS.md 不被宿主读取）。semantics 字段
 * 让提示文案如实分叉，不把 override 冒充补充。
 *
 * init 的写入策略（local-first，实现见 weave-cli init/instruction-files.ts）：
 * claude 恒写本文件；codex 仅当根目录没有 AGENTS.md 时才写 override——已有
 * 共享文件时块并入 AGENTS.md，避免 override 压掉用户自己的共享指令。
 */
export const HARNESS_LOCAL_INSTRUCTION_FILES = {
  claude: { file: 'CLAUDE.local.md', semantics: 'append' },
  codex: { file: 'AGENTS.override.md', semantics: 'override' },
  /** agy 的 local 指令面未实测出对等物（`.agents/rules/` 是目录不是单文件）——v1 给 AGENTS.md 同款占位，语义 override。 */
  antigravity: { file: 'AGENTS.override.md', semantics: 'override' },
} as const satisfies Record<
  Harness,
  { file: string; semantics: 'append' | 'override' }
>;

export type LocalInstructionSemantics = (typeof HARNESS_LOCAL_INSTRUCTION_FILES)[Harness]['semantics'];

/** 任务分组生命周期表的条目形状（D7）——分组差异是 harness 知识。 */
export interface HarnessLifecycle {
  /** 开启一个 turn 组的事件（组头）。 */
  open: string;
  /**
   * 宿主开始干活时自己发出的开轮信号（`open` 与工具事件之外；没有就写空）。
   * `open` 是分组头，未必由宿主即时发出：靠拉取式兜底合成的 `open` 到账时刻不定，
   * 宿主的会话启动标记又可能晚于它（起落标记算收尾）⇒ 这种 harness 不在这里声明
   * 宿主自己的信号，首个回合就整轮判「已收尾」。
   */
  turnStart: readonly string[];
  /** 关闭组的事件（一轮对话结束，含失败收尾）。 */
  close: readonly string[];
  /** `close` 里**非正常**收尾的那部分（组头照「未正常结束」标，不冒充正常闭环）。 */
  closeFailed: readonly string[];
  /** 只作标记的会话级事件（open 组遇之按中断关组，其余不切组）。 */
  sessionMarkers: readonly string[];
  /** 组内计数、不独立成组。 */
  subagentStop: string;
  /**
   * 阻塞式问答工具（组头「问答 ×n」计数；`questions` 规格的 blockingTools 共用
   * 此表——谁是问答工具只说一处）。空数组 = 该 harness 无阻塞问答。
   */
  questionTools: readonly string[];
  /**
   * 会话退出事件（旁路事实——inbox 凭据 / pane 定位——随进程作废的信号）；
   * null = 该 harness 没有这个概念。与 `close` 不同义：`close` 是一轮对话结束，
   * 这个是一整个会话结束。**只覆盖正常退出**（kill / 关窗口不发）。
   *
   * 注意这个事件**不等于进程死亡**：claude 在同一 TUI 里 `/resume` 换会话也会发
   * `SessionEnd{reason:'resume'}`（进程、pane、实例归接班会话）。是不是真退出由
   * harness adapter 判（claude `sessionHandoffOf`），server 不得据此直接杀实例/关 pane。
   */
  sessionExit: string | null;
}

/**
 * 任务分组生命周期表（D7）——server/web 分组一律经表参数，
 * 不散落 `if (source==='claude')`；web 经 tasks/lifecycle.ts 常量镜像。
 */
export const HARNESS_LIFECYCLE = {
  claude: {
    open: 'UserPromptSubmit',
    turnStart: [],
    close: ['Stop', 'StopFailure'],
    closeFailed: ['StopFailure'],
    sessionMarkers: ['SessionStart', 'SessionEnd'],
    subagentStop: 'SubagentStop',
    questionTools: ['AskUserQuestion', 'ExitPlanMode'],
    sessionExit: 'SessionEnd',
  },
  /**
   * Codex（主源 hooks，兜底 rollout；事件名见 HARNESS_EVENTS.codex）。
   * `TurnAborted` 只进 `close` 不进 `closeFailed`：用户按 ESC 自己断掉的回合
   * 若落「失败」态，比说「打开」更误导。codex 没有「回合因 API 错误收尾」的
   * 独立事件，故 `closeFailed` 恒空。
   */
  codex: {
    open: 'UserPromptSubmit',
    turnStart: [],
    close: ['Stop', 'TurnAborted'],
    closeFailed: [],
    sessionMarkers: ['SessionStart', 'SessionEnd'],
    subagentStop: 'SubagentStop',
    questionTools: [],
    sessionExit: 'SessionEnd',
  },
  /**
   * agy（headless 实测：Stop 带 terminationReason/fullyIdle；SessionStart 在
   * 会话首条 prompt 时发）。closeFailed 恒空：Stop 的 terminationReason 何时
   * 表「失败收尾」未实测，不冒充分类。UserPromptSubmit 由兜底源轮询合成
   * （TUI 与 headless 都没有这条 hook），常常早于首条 prompt 时才发的
   * SessionStart 到账，而 SessionStart 算收尾 ⇒ 首个回合要认宿主自己的
   * PreInvocation 才判得开。
   */
  antigravity: {
    open: 'UserPromptSubmit',
    /** 每次 LLM 调用开始都发；PostInvocation 只是一次调用收尾，不是信号。 */
    turnStart: ['PreInvocation'],
    close: ['Stop'],
    closeFailed: [],
    sessionMarkers: ['SessionStart', 'SessionEnd'],
    subagentStop: 'SubagentStop',
    questionTools: [],
    sessionExit: 'SessionEnd',
  },
} satisfies Record<Harness, HarnessLifecycle>;

/**
 * 空壳会话（仅一条 SessionStart）的「宿主已丢弃」豁免窗：存活登记面查不到 +
 * 已过此窗 ⇒ 再没有进程会以这个 id 发事件，可提前清扫，不必等满 1 小时无 prompt
 * 保活期。null = 该 harness 没有可信的存活登记面，不提前清（走保活期）。
 * 窗长取各自存活判据的竞态窗（claude 注册表落盘 / codex thread 锁建立都可能晚于
 * 事件），只防「刚起就被清」这一种误判。codex 给得更宽：它的存活面是 15s 一拍的
 * 异步探针缓存、探针失败回空图，窗太短会把「这拍没探到」读成「宿主已丢弃」。
 */
export const HARNESS_SHELL_DISCARD_GRACE_MS: Record<Harness, number | null> = {
  claude: 90_000,
  codex: 5 * 60_000,
  /**
   * agy 有判活面（presence 锁探针）但事件稀疏：SessionStart 首条 prompt 才发，
   * 「仅一条 SessionStart」的行可能是首回合死在网络里的活会话（probe 回合死在
   * 模型网络时 hook 全体哑火，锁 mtime 仍新鲜）——锁探针失败拍提前清会误读，
   * 不提前清，走保活期。
   */
  antigravity: null,
};

/** 压缩信号表的条目形状（谁在压缩、哪些事件是压缩）——压缩差异是 harness 知识。 */
export interface HarnessCompaction {
  /** 压缩开始事件：置实时「压缩中」态的唯一信号（最新事件是它即压缩中）。 */
  start: string | null;
  /** 压缩收尾事件类型（`start` 之后宿主发的那一笔）；无则 null。 */
  end: string | null;
  /** 收尾事件的 `raw.source` 取值——同类型事件有多种来源（startup/resume/clear/compact）时用它认出来。 */
  endSource: string | null;
}

/**
 * 压缩信号表——「会话在压缩上下文」按 harness 声明（web 经 tasks/lifecycle.ts
 * 常量镜像）：压缩态 = 最新事件是 `start`（后续任何事件 / 超窗自然顶掉）；
 * 事件链那一笔 = `end` 事件且 raw.source === `endSource`。全 null = 该 harness
 * 无压缩概念。claude 的收尾笔是 `SessionStart(source=compact)`（实测压缩串 =
 * PreCompact → 摘要 → 收尾重启，收尾笔早就在采集面里，故事件链标记对存量会话
 * 即时可见；而实时态要看 `start`，须重跑 weave init 才有）。
 */
export const HARNESS_COMPACTION = {
  claude: { start: 'PreCompact', end: 'SessionStart', endSource: 'compact' },
  /** Codex 待调研；空值占位，类型完整。 */
  codex: { start: null, end: null, endSource: null },
  /** agy 有 /compact 命令但压缩的 hook 信号未实测；空值占位。 */
  antigravity: { start: null, end: null, endSource: null },
} satisfies Record<Harness, HarnessCompaction>;

/** 会话控制面的条目形状（执行模式切换 / 模型切换）——差异是 harness 知识。 */
export interface HarnessSessionControl {
  /**
   * 执行模式取值词表（宿主自己的名字，展示原样；个别 harness 的界面显示名
   * 与 permission_mode 原值不同时由 modeLabels 映射）。空 = 该 harness 无执行
   * 模式概念、没有切换这回事。**切换是一记键，不按这张表轮转**——宿主自己算
   * 下一个模式（实测还会被计划提案、auto 闸插手），故表只供识别与展示。
   */
  modeNames: readonly string[];
  /** 模式展示名（permission_mode 原值 → 宿主界面显示名）；缺省展示原值。 */
  modeLabels?: Readonly<Record<string, string>>;
  /**
   * 模型名候选（宿主**别名**，如 claude 的 default/opus/sonnet/haiku/fable）。
   * 只收稳定别名——网关会增删的具体模型 ID 不进表，由用户按 `/model <名字>` 自填
   * （名字形态由服务端验）。空 = 无模型切换概念。
   */
  modelNames: readonly string[];
  /**
   * 宣告「此刻跑的是哪个模型」的事件名：换模型落定、以及把模型交还宿主重定的
   * 会话重开。只用于 daemon 重启后**回读库**补那个内存闩——取这几类里最新的
   * 一条，落定事件才答得出新值，最新是重开则旧答案作废（不补）。空 = 无从回读。
   */
  modelFactEvents: readonly string[];
  /**
   * 思考强度（推理档位）可调词表（宿主自己的名字，展示原样）。空 = 该 harness
   * 没有程序化调整通道（控件不渲染）。**模型能力差异不进表**——同一 harness 里
   * 各模型的支持档位不同，宿主自己降档并回报，表只给全梯子供白名单与展示。
   */
  effortLevels: readonly string[];
  /** 档位切换命令模板（`{level}` 占位）；缺省 = `/effort {level}`（codex 走 `/model --reasoning={level}`）。 */
  effortCommandTemplate?: string;
  /**
   * 模型×档位关联：基模型名前缀 → 该模型可用的档位子集（effortLevels 的子集，
   * 保持全梯子顺序）。最长的命中前缀生效；都不命中 = 全梯子可用（未知模型不
   * 置灰）。缺省 = 无关联、全梯子。宿主自己按模型家族出档位变体（agy 实证：
   * `variantForEffort` 出 slug 变体、选不到精确档落 `nearestEffortModel`）——
   * 前端置灰是提示不是闸，打过去宿主自己落最近档。
   */
  modelEffortLevels?: readonly { prefix: string; levels: readonly string[] }[];
}

/**
 * 当前模型可用的档位子集：`modelEffortLevels` 里**最长命中前缀**的 levels；都没
 * 命中（或表未声明关联）= 全梯子。模型名未知 = 全梯子（不猜）。
 */
export function effortLevelsForModel(
  control: HarnessSessionControl,
  modelName: string | null | undefined,
): readonly string[] {
  const all = control.effortLevels;
  if (!control.modelEffortLevels?.length || !modelName) return all;
  let best: { prefix: string; levels: readonly string[] } | null = null;
  for (const e of control.modelEffortLevels) {
    if (modelName.startsWith(e.prefix) && (!best || e.prefix.length > best.prefix.length)) {
      best = e;
    }
  }
  return best?.levels ?? all;
}

/**
 * 会话控制面表——「怎么切执行模式 / 模型 / 档位」按 harness 声明（web 经
 * tasks/lifecycle.ts 常量镜像）；键序不在本表（服务端投递键序的事，见
 * message-deliverer，同 ESC 先例），档位命令形态可经 effortCommandTemplate 覆盖。
 * 全空 = 该 harness 无此概念。
 */
export const HARNESS_SESSION_CONTROL: Record<Harness, HarnessSessionControl> = {
  claude: {
    modeNames: ['default', 'acceptEdits', 'plan', 'auto', 'dontAsk', 'bypassPermissions', 'manual'],
    modelNames: ['default', 'opus', 'sonnet', 'haiku', 'fable'],
    modelFactEvents: ['PostModelSwitch', 'SessionStart'],
    effortLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
  },
  /**
   * codex：Codex hook 的 permission_mode 只按 approval_policy 发 default /
   * bypassPermissions（schema 里其余枚举从不产出），真实档位由 Codex transcript
   * probe 从 rollout `turn_context` / `thread_settings_applied` 的
   * approval_policy + permission_profile 解析（见 `CODEX_TRANSCRIPT_PROBE.modeAt`）。
   * modelNames 留空：模型候选与各模型档位走 harness 会话模型目录面（`codex/models.ts`
   * 读宿主模型目录文件；目录外模型宿主 `/model` 不认）；目录取不到时 web 回落自填。
   * 档位词表取二进制 ReasoningEffort 枚举，切换走 `/model --reasoning=<level>`（0.174 实测）。
   */
  codex: {
    modeNames: ['read-only', 'workspace', 'ask-for-approval', 'approve-for-me', 'full-access', 'yolo', 'no-approval', 'custom'],
    modeLabels: {
      'read-only': 'Read Only',
      workspace: 'Workspace',
      'ask-for-approval': 'Ask for approval',
      'approve-for-me': 'Approve for me',
      'full-access': 'Full Access',
      yolo: 'YOLO',
      'no-approval': 'No approval',
      custom: 'Custom permissions',
      default: 'Ask for approval',
      bypassPermissions: 'No approval',
    },
    modelNames: [],
    modelFactEvents: [],
    effortLevels: ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'],
    effortCommandTemplate: '/model --reasoning={level}',
  },
  /**
   * agy：`--mode accept-edits|auto|plan` 与 `/model` `/effort` 均为一等命令
   * （changelog 实证）。modeNames 缺 default（agy 的默认 auto 由宿主自己管，
   * 表只收显式旗标值）；modelNames 留空按 `/model <名>` 自填口径（模型 ID 随
   * 网关变，不进封闭枚举）；effortLevels 五档 changelog 实证。
   */
  antigravity: {
    modeNames: ['accept-edits', 'plan', 'auto'],
    modelNames: [],
    modelFactEvents: [],
    effortLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
    // 内置模型家族的 slug 变体只有 low/medium/high（二进制 2026-12-08 实测：
    // gemini-4-carbon-{low,medium,high} / gemini-3.1-pro-{low,high}）；xhigh|max
    // 只在 customModels.thinkingLevel 与会话级 /effort 可达。宿主选不到精确档
    // 会落 nearestEffortModel，前端置灰只是提示。
    modelEffortLevels: [
      { prefix: 'gemini-4-carbon', levels: ['low', 'medium', 'high'] },
      { prefix: 'gemini-3.1-pro', levels: ['low', 'medium', 'high'] },
      { prefix: 'gemini-4-argon', levels: ['low', 'medium', 'high'] },
      { prefix: 'gemini-4-hydrogen', levels: ['low', 'medium', 'high'] },
    ],
  },
};

/**
 * weave 自动化动作类型词表（G6 自动化命名铁则，RPG 稿 §八）：weave 自动起的
 * 会话自留 title 用 `[weave] <类型>·<主体>·<语境>` 语法——项目会话列表里自动化的
 * 一眼可辨。**词表是唯一权威**（新自动化入口加类型先加行）；拼装唯一拼装点 =
 * server 侧 `weaveTitle`（rpg 域），不分散拼字符串。
 */
export const WEAVE_TITLE_TYPES = ['出征', '协调', '修炼', '决策', '修补'] as const;

/** weave 自动化会话 title 的类型字段（`WEAVE_TITLE_TYPES` 的元素）。 */
export type WeaveTitleType = (typeof WEAVE_TITLE_TYPES)[number];

/**
 * 渲染块协议——对话内嵌可视化的引用行文法与 fragment 契约（跨 harness 统一，
 * 模型侧由 skill 教；文法与 codex Desktop 的 visualize 引用行兼容）。
 * 识别唯一实现 = web 的 visualizeSegments；服务端只读端点的白名单与大小上限
 * 亦从此表取值。suffix 可缺席（codex TUI 实测如此）。
 */
export const VISUALIZATION_PROTOCOL = {
  /** 引用行开头：U+E200 + `visualize` + U+E202，其后紧跟 JSON。 */
  referencePrefix: '\u{e200}visualize\u{e202}',
  /** 引用行结尾（可缺席）。 */
  referenceSuffix: '\u{e201}',
  /**
   * 同义写法（识别侧一并接受，生成侧仍以上面的 canonical 形为准）：模型实测
   * 会把三枚私有区字符整组写成 LANGUAGE TAG 区（U+E200→U+E0000、U+E202→
   * U+E0001、U+E201→U+E0002）——屏上全不可见、语义一致，认不出整块就静默
   * 退化成普通文本（2026-10-30 转录实测）。**降级形（裸 `visualize`）也认**：
   * 压缩摘要这一层常把不可见字符整个吃掉，模型据摘要复述时写出的就是裸行
   * （同日实测两条，都在压缩之后）。裸行只在一整行恰好是 `visualize` + 合法
   * JSON 且带 path 时才成立，正文里的提及（带前缀文字 / 反引号包裹）不命中。
   * **字面转义形也认**（2026-11-17 转录实测第三种写法）：模型把私有区字符按
   * 码位名字面写出（`U+E200visualizeU+E202{...}`，六个 ASCII 字符）——压缩
   * 摘要与 skill 文档都教「U+E200」这个名字，模型照抄字面量比写出真字符容易。
   */
  referencePrefixAliases: ['\u{e0000}visualize\u{e0001}', 'U+E200visualizeU+E202', 'visualize'],
  referenceSuffixAliases: ['\u{e0002}', 'U+E201'],
  /** fragment 文件大小上限（字节）——对齐 codex 的 2MB 口径。 */
  maxFragmentBytes: 2 * 1024 * 1024,
} as const;

/**
 * 引用行的**行级解析唯一实现**（server 读取口与 web 切段同判据：前缀 + 可选
 * 后缀 + 合法 JSON；调用方各自再叠自己的语义——server 只认 path，web 另认
 * title/mode 与「带协议标记的坏行渲染占位」）。认不出返回 null（调用方当普通
 * 文本）。
 */
export function parseVisualizationRef(line: string): { path: string; title?: string; mode?: 'wide' } | null {
  const prefixes = [VISUALIZATION_PROTOCOL.referencePrefix, ...VISUALIZATION_PROTOCOL.referencePrefixAliases];
  const suffixes = [VISUALIZATION_PROTOCOL.referenceSuffix, ...VISUALIZATION_PROTOCOL.referenceSuffixAliases];
  const prefix = prefixes.find((p) => line.startsWith(p));
  if (!prefix) return null;
  let body = line.slice(prefix.length);
  const suffix = suffixes.find((s) => body.endsWith(s));
  if (suffix) body = body.slice(0, -suffix.length);
  try {
    const parsed = JSON.parse(body) as { path?: unknown; title?: unknown; mode?: unknown };
    if (typeof parsed.path !== 'string' || !parsed.path) return null;
    return {
      path: parsed.path,
      ...(typeof parsed.title === 'string' && parsed.title ? { title: parsed.title } : {}),
      ...(parsed.mode === 'wide' ? { mode: 'wide' as const } : {}),
    };
  } catch {
    return null;
  }
}

/**
 * 宠物精灵契约——桌面宠物窗的资产文法与动画时长表（跨 harness 统一，
 * 模型侧由 skill 教；资产格式与 codex 的 v2 pet 兼容，社区现成资产可直接导入）。
 * 网格/行号/帧时长与 codex TUI 的 default_animations 对齐（2026-10-31 考证）；
 * 时长表是宿主内建默认，manifest 不写时长。
 */
export const PET_SPRITE_CONTRACT = {
  /** 单元格尺寸与列数（8 列 × 192×208）。 */
  cellWidth: 192,
  cellHeight: 208,
  columns: 8,
  /** v1 = 9 行（仅标准动画）；v2 = 11 行（+2 行 16 方向注视）。 */
  rowsV1: 9,
  rowsV2: 11,
  /** v2 标记值：manifest 缺此值按 v1 处理，2288 高的资产会被拒。 */
  spriteVersionV2: 2,
  /** spritesheet 文件大小上限（字节）。 */
  maxSpritesheetBytes: 8 * 1024 * 1024,
  /**
   * 行号 → 帧数与时长（ms）。idle 单列时长；其余 uniform 帧间隔 + 尾帧加长。
   * 播放模式：主循环 ×3 后接 idle 帧回落（loop_start = 主段帧数）。
   */
  animations: {
    idle: { row: 0, frames: 6, durationsMs: [1680, 660, 660, 840, 840, 1920] },
    'running-right': { row: 1, frames: 8, frameMs: 120, finalMs: 220 },
    'running-left': { row: 2, frames: 8, frameMs: 120, finalMs: 220 },
    waving: { row: 3, frames: 4, frameMs: 140, finalMs: 280 },
    jumping: { row: 4, frames: 5, frameMs: 140, finalMs: 280 },
    failed: { row: 5, frames: 8, frameMs: 140, finalMs: 240 },
    waiting: { row: 6, frames: 6, frameMs: 150, finalMs: 260 },
    running: { row: 7, frames: 6, frameMs: 120, finalMs: 220 },
    review: { row: 8, frames: 6, frameMs: 150, finalMs: 280 },
    // v2 增补行（借 v2 预留的行 9/10，11 行资产向前兼容 v1 消费方按缺行跳过）：
    enter: { row: 9, frames: 8, frameMs: 90, finalMs: 200 }, // 入场：丝降 → 触底弹跳 → 落定
    sleep: { row: 10, frames: 6, frameMs: 420, finalMs: 900 }, // 睡觉：倒挂丝上闭眼呼吸（循环值守）
    /**
     * 特别玩法：enter 以 reverse 播放 = 离场（升丝离开）。reverse 只对 enter
     * 定义，web player 按 opts.reverse 走倒帧；时长表原样适用。
     */
  } as const,
} as const;

/**
 * 可选 harness 键序（= 名单表）：`--harness` flag 值域与 init 交互多选的
 * 选项表共用（批 5）。经名单表派生而非 `Object.keys(HARNESS_EVENTS)`——
 * 单一来源，顺序即名单顺序。
 */
export const HARNESS_KEYS: readonly Harness[] = HARNESS_NAMES;

/**
 * 全部 harness 的指令文件名（按名表顺序去重）。首项为主名（合一时持有内容），
 * 其后为次名（链到主名）——`weave init` 的合一、卸载清扫与提交候选共用此序。
 */
export const INSTRUCTION_FILES: readonly InstructionFile[] = [
  ...new Set(HARNESS_KEYS.flatMap((h) => [...HARNESS_INSTRUCTION_FILES[h]])),
];

/** 全部 local 指令文件名（exclude 清单与检测共用，由 local 面注册表派生）。 */
export const LOCAL_INSTRUCTION_FILES: readonly string[] = HARNESS_KEYS.map(
  (h) => HARNESS_LOCAL_INSTRUCTION_FILES[h].file,
);

/**
 * prompt 长度策略（不分 harness——paste 通道归终端，四个后端都有）：
 * 阈值以内走直投层序；超过阈值一律层② **整块粘贴**（宿主折叠成 paste 块），
 * 因为 socket 直投的宿主端 inbound 尺寸上限未知，不让长文去撞它。
 * 硬顶之外拒收：前端据此提前提示，不必等一条英文 400。
 * 数值随 `/messaging/capabilities` 下发，web 不自带第二份。
 */
export const PROMPT_PASTE_THRESHOLD_CHARS = 2_000;
export const PROMPT_MAX_CHARS = 200_000;
