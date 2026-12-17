import type { EnableOverride, Harness, ToolScope } from '@weavecode/core';
import type { InitContext, InitPipeline } from './init/pipeline.js';
import type { FileAssetCategory } from './shared/file-specs.js';

/**
 * 抽象定义的家：能力接口 + HarnessDriver + HarnessRegistry + supports
 * （槽清单以本处 HarnessCapability 为唯一权威）。
 * 依赖硬约束：本包仅依赖 @weavecode/core（永不依赖 server/cli，防 statusline/i18n 成环）。
 */

/** 可插拔能力槽——driver 声明持有哪些，注册表按能力检索。 */
export type HarnessCapability =
  | 'init'
  | 'events'
  | 'assets'
  | 'resume'
  | 'detect'
  | 'plugins'
  | 'pluginState'
  | 'messaging'
  | 'questions'
  | 'capture'
  | 'statusline'
  | 'logs'
  | 'config'
  | 'edits'
  | 'images'
  | 'promptOrigins'
  | 'narration'
  | 'commands'
  | 'provision'
  | 'liveness'
  | 'rewind'
  | 'activity'
  | 'usage'
  | 'widgets';

/**
 * 采集集成的 user 档状态（tool-object-model §2.6 基石）。
 */
export interface CaptureState {
  /** user 档采集组已写入 user settings（= 所有项目的事件都被采集）。 */
  installed: boolean;
  /** user 级 helper 脚本就位（installed 而脚本缺 = 半安装，重装即修复）。 */
  helperPresent: boolean;
}

/** user 档采集面读写依赖（测试注入 home）。 */
export interface CaptureDeps {
  /** 覆盖用户主目录（测试注入）；缺省 os.homedir()。 */
  home?: string;
}

/**
 * 生成脚本的健康（诊断面只读）：脚本正文即 harness 知识（它上报哪些旁路事实），
 * 故判据归各 harness，server 只聚合不自拼。
 */
export interface CaptureScriptHealth {
  /** 生效的是哪一支：user 档采集 installed 即 user，否则项目档；两处都没有 = none。 */
  source: 'user' | 'project' | 'none';
  /** 生效脚本文件在。 */
  present: boolean;
  /** 带 weave 版本标记（weave 生成物；无标记 = 用户自写，weave 不认）。 */
  weaveOwned: boolean;
  /** 标记里读到的生成版本；读不到 = null。 */
  generatedVersion: string | null;
  /** 脚本含会话 inbox 凭据上报（判据 = 正文出现 PromptInboxSpec.socketEnv）。 */
  reportsInbox: boolean;
  /** 脚本含 pane 定位 env 上报。 */
  reportsPaneEnv: boolean;
}

/**
 * 采集安装面：weave 事件采集集成（整个 dashboard 的地基）按工具对象建模，
 * user 档安装/启用是硬性要求——跨项目采集，不依赖逐项目 init。安装即启用
 * （user settings 里有采集组 = 采集在 firing，无独立启停开关）。
 */
export interface CaptureSurface {
  readonly harness: Harness;
  /** user 档采集状态。 */
  readUserCapture(deps?: CaptureDeps): Promise<CaptureState>;
  /** 幂等安装：user 级 helper 脚本 + user settings 采集组（version 语义参数，脚本标记用）。 */
  installUserCapture(deps: CaptureDeps & { version: string }): Promise<void>;
  /** 幂等停用：清扫 user settings 采集组 + 删 user 级脚本（带标记才删）。 */
  uninstallUserCapture(deps?: CaptureDeps): Promise<void>;
  /** 项目档去重：user 档接管时清扫该项目 settings 的采集组（缺/坏文件 = 已达目的）。 */
  stripProjectCapture(projectPath: string): Promise<void>;
  /** 生效采集脚本的健康（诊断面；`projectPath` 缺省只判 user 档）。 */
  scriptHealth(deps?: CaptureDeps & { projectPath?: string }): Promise<CaptureScriptHealth>;
}

/**
 * 插件**启用态**槽：只读/写「某 harness 的插件是否启用」，不含安装与市场
 * （那些在 `plugins` 槽）。Codex 无安装/市场面但有启用态（config.toml），
 * 故启用态单独成槽——路由可枚举本槽，不再写 `if (runtime === 'claude')`。
 */
export interface PluginStateSurface {
  /** 读全局启用态 map（键 = 注册键或插件名，值 = 是否启用）；缺失/损坏 → 空对象。 */
  readGlobalEnabled(): Promise<Record<string, boolean>>;
  /** 写单键（其余键保留；文件可创建）。 */
  writeGlobalEnabled(key: string, enabled: boolean): Promise<void>;
}

/** init 槽类型：以 InitContext 构造 InitPipeline 子类（图① InitTemplateClass）。 */
export type InitTemplateClass = new (ctx: InitContext) => InitPipeline;

/**
 * 事件接入源——字段名保留 `source`，结构兼容 server 的 HookAdapter
 * （实现见 `claude/event-source.ts`，批 4b 迁入）。
 */
export interface EventSource {
  readonly source: Harness;
  readonly events: readonly string[];
  normalize(report: unknown, projectId: number): unknown;
}

/**
 * 一条从外部日志读出来的原始上报 + 它的真实时刻（历史回填不能印成插入时刻）。
 * `report` 与 hook 上报同形，故 server 拿它走**同一个** `EventSource.normalize`。
 */
export interface LogRecord {
  report: { eventType: string; sessionId?: string; cwd?: string; payload: unknown };
  /** 事件真实时刻（ISO；日志行自带时间戳优先，缺失才用文件 mtime）。 */
  at: string;
}

export interface LogPollOptions {
  /** 游标 / 边读缓存落点（daemon 传 `<dataDir>/logs/<harness>`）。 */
  stateDir: string;
  /**
   * 只采这些工作目录的会话（daemon 从 projects 表 + 项目 `.weave/config.yaml` 算出）。
   * 命中即把**该目录原文**回填进 `report.cwd`——路径归一（大小写、分隔符、解析）
   * 是日志源自己的事，调用方按原样等值匹配即可。
   */
  cwdWhitelist: readonly string[];
  /** 单拍上限：到顶就返回，游标只推进到真读过的位置（下一拍续）。 */
  maxRecords?: number;
  maxBytes?: number;
}

/** 日志源健康（诊断面只读；「没数据」与「读不到」要分得开）。 */
export interface LogHealth {
  /** 宿主数据根（不存在 = 该 harness 没在本机用过）。 */
  root: string | null;
  /** 白名单内可读的日志文件数。 */
  files: number;
  /** 最近一次真读到新行的时刻（ISO）。 */
  lastPollAt: string | null;
  /** 最近一次错误（读不动 / 落盘失败）；正常为 null。 */
  lastError: string | null;
}

/**
 * 日志源槽：**拉取式**采集面。`events` 槽答「一份上报怎么归一」，前提是有人把
 * 上报递进来（hook 脚本写 inbox 文件）；没有 push 面的 harness（codex 只把会话
 * 写在自己的 rollout JSONL 里）需要第二个答案——这份数据从哪来。故本槽只负责
 * 「读出新行」，归一化仍归同一个 harness 的 `events` 槽：server 不认识任何
 * harness 的文件格式，harness 也不认识 projects 表。
 *
 * 契约：poll 幂等（游标落 `stateDir`，重启不重放）且守预算（到 maxRecords /
 * maxBytes 即返回）；只挑白名单工作目录的会话，别的一行都不产出。
 */
export interface LogSource {
  readonly harness: Harness;
  poll(options: LogPollOptions): Promise<LogRecord[]>;
  health(options: { stateDir: string }): Promise<LogHealth>;
}

/**
 * 资产落盘表面查询（批 4a 补全）：「某 harness 的资产落哪 / 怎么分类」的知识
 * 从 server 六处散落收敛进本接口的实现（`claude/assets.ts` / `codex/assets.ts`），
 * server 保留原函数名作薄委托——`fileAssetTargetDir` / `skillsDirFor` /
 * `classifyAgent` / `shouldIgnore` / global-config skills 常量 / codex-toml 路径。
 */
/**
 * 一条 MCP 服务器的通用形（各 harness 的落盘表示法不同：claude 是 JSON 的
 * `mcpServers[name]`，codex 是 TOML 的 `[mcp_servers.<name>]`——表示法归实现方）。
 * 类型住这里而非 server：它出现在 [[AssetSurface]] 的方法签名上，server 反向
 * import 会绕回来。
 */
export interface McpStdioConfig {
  command: string;
  args?: string[];
  env?: Record<string, string>;
}

/**
 * Streamable HTTP 形态（daemon 托管的 MCP 用这一形）：`url` 即端点，
 * `headers` 是客户端要带的头（本机令牌走它），`bearerTokenEnvVar` 只有 codex
 * 支持（Bearer 必须来自环境变量，不许写死明文）。判别靠 `'command' in cfg`。
 */
export interface McpHttpConfig {
  url: string;
  /** 宿主自己的传输标签（claude 会写 `"type": "http"`），原样保留。 */
  type?: string;
  headers?: Record<string, string>;
  bearerTokenEnvVar?: string;
}

export type McpServerConfig = McpStdioConfig | McpHttpConfig;

/** 观测到的资产文件粗分类（watch 缓存、全局文件资产树与分类器共用）。 */
export type AssetCategory =
  | 'skill'
  | 'command'
  | 'agent'
  | 'helper'
  | 'settings'
  | 'mcp'
  | 'workflow'
  | 'rule'
  | 'output-style'
  | 'instructions'
  // plugin = 插件包内一切文件；mods = 含非空 modules 的插件包全部文件
  // （同一文件的双 tag 由 web 表达，server 只给 sniff 后的单一 verdict）。
  | 'plugin'
  | 'mods'
  | 'other';

/** 全局文件资产树的白名单目录：目录名（相对 harness 全局根）+ 其下文件的资产分类。 */
export interface GlobalFileAssetDir {
  dir: string;
  category: AssetCategory;
}

export interface AssetSurface {
  /** 所属 harness——按序遍历多个 surface 时回指归属（`classifyAgent` 消费）。 */
  readonly harness: Harness;

  /** 某资产类别在指定 scope 的目标目录；无该表面则抛错（同 `fileAssetTargetDir` 语义）。 */
  targetDir(
    category: FileAssetCategory,
    scope: 'project' | 'user',
    projectPath: string,
    homedir: string,
  ): string;

  /**
   * 项目内 skills 根（相对项目根，posix 分隔）：[0] 为安装写入目标，其后为
   * 只读的生态共用根（Codex 的 `.agents/skills`——它自己两处都读；installer/
   * classifier 消费）。
   */
  projectSkillsRoots(): string[];

  /**
   * 全局 skills 根（绝对路径）：[0] 为安装写入目标，其后为只读遗留根
   * （Codex 的 deprecated `~/.codex/skills`；global-config 消费）。
   */
  globalSkillsRoots(homedir: string): string[];

  /**
   * 全局文件资产树的白名单目录（相对 harness 全局根目录，如 claude 的
   * `commands`/`agents`/`plugins`）及其资产分类；缺省 = 该 harness 无全局文件资产面。
   */
  globalFileAssetDirs?(): GlobalFileAssetDir[];

  /** 全局文件资产树的白名单文件（相对 harness 全局根目录）；缺省 = 无。 */
  globalFileAssetFiles?(): string[];

  /** weave 增量编辑的用户级配置文件（Claude `~/.claude/settings.json`；Codex `~/.codex/config.toml`）。 */
  userConfigFile(homedir: string): string;

  /**
   * MCP 服务器的可配置范围（project = 项目 `.mcp.json` / local = 宿主运行时
   * 的项目私有段 / user = 用户级配置），空数组 = 该 harness 无 MCP 面。
   * 安装属性矩阵与 web 能力判定共源。
   */
  mcpScopes(): ToolScope[];

  /**
   * MCP 配置落点（安装属性矩阵的范围落点提示数据源）：project = 项目内文件
   * 相对路径（posix）、local/user = 用户级配置文件绝对路径；该 harness 无此
   * scope 的 MCP 面 → undefined。web 按行渲染提示，不自拼 harness 路径。
   */
  mcpDest(scope: ToolScope, homedir: string): string | undefined;

  /**
   * 读某 scope 的 MCP 服务器映射（该 harness 无此 scope / 文件缺失 → 空对象）。
   * 表示法归实现方：调用方只认名字与 `McpServerConfig`，不碰文件。
   */
  mcpRead(
    scope: ToolScope,
    projectPath: string,
    homedir: string,
  ): Promise<Record<string, McpServerConfig>>;

  /** 写/覆盖一条（scope 必须在 `mcpScopes()` 内，否则抛）。 */
  mcpWrite(
    scope: ToolScope,
    projectPath: string,
    homedir: string,
    name: string,
    config: McpServerConfig,
  ): Promise<void>;

  /** 删一条；返回是否真删掉了（false → 调用方给 404）。 */
  mcpRemove(
    scope: ToolScope,
    projectPath: string,
    homedir: string,
    name: string,
  ): Promise<boolean>;

  /**
   * MCP 启停覆盖面（哪些 scope 有「装了还能整体开关」的宿主语义；缺省 = 无——
   * 装了即生效）。claude = `['project']`（settings.json 的 enabledMcpjsonServers
   * 族）；行装配据此决定挂不挂 enable 列，不再按 harness 名硬判。
   */
  mcpEnableScopes?(): ToolScope[];

  /**
   * 读某项目 MCP 启停覆写（键形归 harness：claude = settings.json 的
   * enableAllProjectMcpServers / enabledMcpjsonServers / disabledMcpjsonServers
   * 三键族）。无此面的 harness 不实现（mcpEnableScopes 缺省即无覆写面）。
   */
  mcpEnableRead?(projectPath: string): Promise<{
    overrides: Record<string, 'enabled' | 'disabled' | 'default'>;
    enableAll: boolean;
  }>;

  /** 写/清一条启停覆写；state = 'default' 即两数组都除名。 */
  mcpEnableWrite?(
    projectPath: string,
    name: string,
    state: 'enabled' | 'disabled' | 'default',
  ): Promise<void>;

  /**
   * 宿主插件缓存根（Claude `~/.claude/plugins/cache`；Codex `~/.codex/plugins/cache`）；
   * 无插件机制的 harness 返回 undefined。全局技能枚举与「某路径归属谁」消费。
   */
  pluginCacheDir?(homedir: string): string;

  /**
   * 路径归属：该相对路径（posix 已归一）是否认领为本 harness 表面
   * （`classifyAgent` 消费——按注册序找首个认领者，无人认领 = null）。
   */
  classify(relPath: string): boolean;

  /**
   * watch 忽略：本 harness 视角下该相对路径是否不在观测集
   * （`shouldIgnore` 消费——两面取 AND，任一 surface 观测即保留；
   * 项目根与 `.weave` 是中立规则，留在 server 的 `shouldIgnore`）。
   */
  ignore(relPath: string): boolean;
}

/**
 * 新会话卡片（会话行）何时出现——新建会话到卡片进列表之间的界面形态由它决定：
 * - `launch`：起手即有身份（启动就发会话级 hook，或 `precreate` 预建），真卡片随即
 *   进列表，此前只有新建按钮的加载态；
 * - `first-turn`：首个回合的 hook 才带身份——新建后先以未建档实例的身份进列表
 *   （启动条目，首条消息从它的对话发出），首条消息发出后由真卡片接替。
 */
export type SessionCardTiming = 'launch' | 'first-turn';

/** resume 执行规格——`args` 签名对齐 `resume-runner.ts` 现状调用（sessionId, prompt）。 */
export interface ResumeCommandSpec {
  /** false = 该 harness 无 resume 对等物（501 语义）。 */
  supported: boolean;
  /** 可执行文件名（如 `claude`；runner 可用环境变量覆盖）。 */
  bin: string;
  /** 拼 spawn 参数，如 `['--resume', sessionId, '-p', prompt]`。 */
  args(sessionId: string, prompt: string): string[];
  /**
   * true = prompt 经 stdin 传递（args 应忽略 prompt 参数、不含它）。使命：
   * win32 下命令行只剩 bin + 固定参数 + sessionId，无用户内容，runner 可安全
   * 经 shell 启动以解析 npm 的 .cmd shim（不经 shell 直接 spawn 必 ENOENT）。
   */
  promptStdin?: boolean;
  /**
   * 交互式终端打开参数（无 `-p` prompt），如 `['--resume', sessionId]`——
   * 「在默认终端打开会话」消费；缺省 = 该 harness 不支持交互式打开（501）。
   */
  openArgs?(sessionId: string): string[];
  /**
   * 交互式终端打开的**现算**旗标（与 openArgs 同位合并）：同 launchFlags——
   * openArgs 静态、运行时配置里的旗标走这里（agy 网关 `--model`）。
   */
  openFlags?(): Promise<string[]>;
  /**
   * 交互式启动的固定旗标（置于 openArgs 之前）：只加在「终端里起交互会话」
   * 这一侧（new-session / open-terminal），无头 `args` 不带。
   */
  launchArgs?: string[];
  /**
   * 交互式启动的**现算**旗标（与 launchArgs 同位合并，每次起会话现读）：宿主的
   * 会话级旗标依赖运行时配置（agy：网关默认模型必须显式 `--model`——内置默认
   * `gemini-3.1-pro-preview` 打网关 400）。缺省 = 不加。
   */
  launchFlags?(): Promise<string[]>;
  /**
   * 编排边级提取的无头 fork 参数：从上游会话派生一个**一次性 fork 回合**提炼
   * 信息（`['--resume', sessionId, '--fork-session', '--no-session-persistence',
   * '--session-id', forkSessionId]` 形态），不动原会话、不留转录。缺省 = 该
   * harness 无 fork 提取能力（codex 留位，调用方回落只读上游输出）。
   * `forkSessionId` 由 server 预生成并登记合成会话（ingest 侧过滤），harness 只定键形。
   */
  extractArgs?(sessionId: string, forkSessionId: string): string[];
  /**
   * `bin` 的版本下限（semver）：低于它的宿主，weave 的会话功能不可信 → 起不了
   * 新会话（UI 置灰并说明）。缺省 = 不设闸。
   */
  minVersion?: string;
  /**
   * spawn 时现算的额外 env（headless 臂合并进进程 env）：宿主要求某 env 存在才肯
   * 起（agy：`modelProvider=gemini` 硬性要求 `GEMINI_API_KEY`，实测缺它 exit 1
   * 秒退），而 daemon 冻结的 env 可能没有（setx 写用户级后进程链未刷新）；也承载
   * weave 需要的渲染 env（claude：`CLAUDE_CODE_NO_FLICKER` 等）。函数形 = 每次
   * 起会话现读，daemon 不必重启。缺省 = 不注入。
   */
  launchEnv?(): Promise<Record<string, string>>;
  /**
   * 起交互会话前的准备副作用（可选）：宿主需要先落盘的配置（claude：确保用户级
   * settings.json 的 `tui: "fullscreen"` 就位）在 spawn 前执行。失败不拦启动。
   */
  prepareLaunch?(): Promise<void>;
  /**
   * `bin` 的可执行绝对路径（spawn 时现查）：裸 bin 名靠**进程 PATH** 解析，而
   * daemon 的 PATH 冻结自启动——宿主后装进用户 PATH 时老进程链解析不到（agy：
   * `%LOCALAPPDATA%\agy\bin`，PTY CreateProcess 不走 shell、env.PATH 补丁无效，
   * 裸名 spawn 直接 exit 1）。返回 null = 沿用裸名。缺省 = 不解析。
   */
  resolveBin?(): string | null;
  /**
   * 起会话后的引导注入文本（weave new-session spawn 成功后延时打进 pane 并提交）。
   * 使命：懒建会话档案的宿主（codex 的 rollout 首条消息才落盘）靠一条**零模型调用**
   * 的本地命令（如 `/rename <项目名>`）强制建档，会话行即刻进列表。缺省 = 该
   * harness 无需引导（claude 启动即发 SessionStart）。
   */
  bootstrapText?(projectName: string): string;
  /**
   * 新会话的确定性身份预建（可选）：spawn 前先从宿主拿到会话 id，调用方以
   * `openArgs(id)` 交互 resume 形起 TUI 并起手绑定实例——宿主自己生成 id 且
   * hook env 不归当前会话进程的 harness（codex：hook 由共享 app-server 代跑）
   * 靠它消除「占位卡永不退场」。null = 预建失败，调用方回落裸起（照常可用）。
   */
  precreate?(cwd: string): Promise<string | null>;
  /** 新会话卡片何时出现（见 `SessionCardTiming`）。缺省 = `launch`。 */
  cardAt?: SessionCardTiming;
}

/**
 * 边级提取的 app-server fork 通道（`ResumeCommandSpec.extractArgs` 的 CLI 形
 * 并列）：对上游会话 fork 一个一次性会话跑一轮提炼、取回合输出。宿主分配
 * fork id ⇒ `onForkId` 在回合开跑**之前**回调（server 先登记合成会话名单再放
 * 行事件）。失败/超时 = null（调用方回落 `{upstream}`），绝不当替代来源猜。
 */
export interface ForkExtractSpec {
  run(input: {
    /** 源会话 id（宿主自己的标识；codex = thread_id，与 hook 载荷同源）。 */
    sessionId: string;
    /** 提炼/判断的 prompt 全文（判提合一的组合 JSON prompt 也走这里）。 */
    prompt: string;
    timeoutMs?: number;
    /** fork id 落定且回合开跑之前回调（合成会话登记用）。 */
    onForkId(id: string): void;
  }): Promise<string | null>;
}

/** 消息通道名——支持矩阵与原因文案的键。 */
export type MessagingChannel =
  | 'discovery'
  | 'prompt'
  | 'inject'
  | 'headless'
  | 'watch'
  | 'sideQuestion'
  | 'pathRefs';

/** 非抢占注入通道规格：注入可骑乘的事件（hook-handler 在这些事件上消化 outbox 行）。 */
export interface InjectChannelSpec {
  rideEvents: readonly string[];
}

/**
 * prompt 通道中继规格（消息域重塑）：用受限 headless 进程调 harness 原生
 * peer 消息（claude SendMessage）投到已开的目标会话。设计见
 * docs/plan/session-orchestration.md 消息域重塑节。
 */
export interface PromptRelaySpec {
  /** 中继命令（固定参数）；投递指令全文走 stdin——命令行无用户内容，win32 .cmd shim 可安全经 shell 启动。 */
  readonly bin: string;
  readonly args: readonly string[];
  /** 目标会话里消息显示的发送方名（claude：`-n <senderName>`）。 */
  readonly senderName: string;
  /**
   * 中继 stdin 指令全文（server 只传语义参数：peer 寻址名 + 原文 + 单向标记）。
   * `oneWay`（手动面）：中继会话发完即退、没有接收面，载荷须带「无需回复」注记，
   * 否则目标会把消息当聊天、回给一个已消失的 @senderName。编排域（序列步）传
   * false——**双向对话保留**，注记不加，原样投递。
   */
  instruction(peerName: string, text: string, opts: { oneWay: boolean }): string;
  /** sessionId → peer 寻址名（在 peer 注册表中登记 = 会话开着才有）；null = 未登记，走终端兜底或排队。 */
  resolve(sessionId: string): { name: string } | null;
}

/**
 * 附件类型：`image` = 宿主认得图（claude 的粘贴处理器按
 * `\.(png|jpe?g|gif|webp)$` 把路径变成 `[Image #N]` 占位 + 真 image block）；
 * `file` = 其它文件，**宿主没有附件形态**，提示词里只有一条路径，由模型自己读。
 */
export type AttachKind = 'image' | 'file';

/**
 * 附件随 prompt 投递的对齐面：「一个已落盘的文件怎么被这个 harness 认出来」是
 * harness 表示法（claude = 裸绝对路径、一行一条），server 只传语义参数（原文 +
 * 落盘件的可读路径 / 媒体类型 / 原文件名），怎么引用归这里。null = 该 harness
 * 不接受任何附件。
 */
export interface AttachSpec {
  /** 收哪些类型；`image` 缺席 = 图片入口不摆，`file` 缺席 = 文件入口不摆。 */
  readonly kinds: readonly AttachKind[];
  /**
   * 把「用户原文 + 已落盘附件」合成投递 prompt 文本。files 恒非空；text 可为空
   * （纯附件发送）。返回值走三条层投递，**用户原文不得被改写**（回执比对靠它做包含
   * 匹配）——只允许追加引用形态。原文里已含某附件路径（web 占位胶囊的原地展开）
   * 时该附件不再追加；删掉胶囊路径即从原文消失，追加自动恢复。
   */
  composePrompt(
    text: string,
    files: readonly { path: string; mediaType: string; name: string }[],
  ): string;
  /**
   * 终端注入的图片通道声明（缺席 = 无此通道，带图投递回落路径行粘贴）：
   * 宿主只认「剪贴板 + 粘贴键」进图片（写临时 images/N.png → 输入框变
   * `[Image #N]` 占位 + 提交出真 image block）；路径文本无论怎么注入都只是
   * 普通文本（2026-12-04 实测定案，headless 与外部终端同判）。keySequence 是
   * 触发宿主粘贴的裸键序（headless stdin 逐字节直达）。
   */
  readonly terminalImagePaste?: { readonly keySequence: string };
}

/** 一条项目内路径的类型（`PathRefSpec.kinds` 的取值）。 */
export type PathRefKind = 'file' | 'dir';

/** 引用的一段行区间：1 基、含两端（`start === end` 即单行）。 */
export interface PathRefLines {
  start: number;
  end: number;
}

/**
 * 路径引用面：「一条项目内路径怎么被这个 harness 认出来」是 harness 表示法
 * （claude = `@<相对路径>` 的 mention 文法），server 只传路径与类型，web 只把
 * 服务端回给的表达式**当不透明字符串**贴进输入框——两侧都不自拼。null = 该
 * harness 没有这种引用文法（入口不渲染）。
 */
export interface PathRefSpec {
  /** 该 harness 能引用什么。 */
  readonly kinds: readonly PathRefKind[];
  /** 认不认行区间（false = 选择器只给整文件/整目录引用，不摆设行号选择）。 */
  readonly lines: boolean;
  /** 贴进 prompt 的表达式；path 为项目相对路径（会话 cwd = 项目根）。 */
  expression(input: { path: string; kind: PathRefKind; lines?: PathRefLines }): string;
  /**
   * `expression` 的逆运算：从一段**现成文本**里认出引用表达式（粘贴回填 /
   * 取回队列消息时把表达式还原成胶囊）。只认文法、不问存在——「这个路径真在
   * 项目里吗」是调用方拿文件索引判的，不归文法。
   */
  recognize(text: string): RecognizedRef[];
}

/** `PathRefSpec.recognize` 认出的一处引用：`start`/`end` 是在原文里的下标区间。 */
export interface RecognizedRef {
  start: number;
  end: number;
  /** 原文那一段（调用方可以拿 `expression` 归一后替换）。 */
  ref: string;
  path: string;
  kind: PathRefKind;
  lines?: PathRefLines;
}

/**
 * 旁路会话（宿主 TUI 里的侧问，claude = `/btw`）规格：问一次不打断主回合的
 * 轻量提问。**宿主既不留转录也不发 prompt 事件**（claude 侧问查询 `skipTranscript`），
 * 问题与回答都不落任何文件——所以「谁发的谁记」：weave 打出去的提问自己记，
 * 回答按这里给的判据从采集事件里认领。null = 该 harness 没有这种机制。
 */
export interface SideQuestionSpec {
  /** 提问命令（命令文法归 harness，server 只传用户原文）。 */
  command(question: string): string;
  /** 形态校验：单行、无控制字符（CR 会提前提交）、长度上限。 */
  validate(question: string): { ok: true; text: string } | { ok: false; error: string };
  /**
   * 这条采集事件是不是一次旁路回答；是就返回全文，否则 null。
   * 判据归 harness（claude：`SubagentStop` 且宿主没给这个 agent 留转录——
   * 普通子 agent 与 skill 子 agent 都有转录，skipTranscript 的 fork 才没有）。
   */
  answerOf(eventType: string, payload: unknown): string | null;
  /**
   * 读屏通道（codex = `/side`）：宿主的侧边会话 ephemeral——零落盘、零 hook
   * 事件，回答只能从 pane 屏幕取。声明了它，server 走「开面板 → 发问句 →
   * 轮询读屏 → 关面板」的同步路径；缺省 = 事件认领路径（claude）。
   */
  screen?: SideQuestionScreenSpec;
  /** 发起侧问的前置条件说明（不满足时 409 文案直用）；缺省 = 无前置。 */
  prerequisite?: string;
}

/** 读屏通道的 harness 侧文法（屏幕形态是版本耦合知识，判据全在这里）。 */
export interface SideQuestionScreenSpec {
  /** 开侧边面板的键序（如 `/side` + 提交键）。 */
  openKeys: string;
  /** 提交键（实测 CR 单发比连体稳——TUI 启动/切换面板时常吃掉连体的 CR）。 */
  submitKey: string;
  /** 关面板键（codex = ctrl+c）。 */
  closeKey: string;
  /**
   * 屏幕上有没有开着的侧边面板（收尾键序的前置闸：面板已被用户关掉时，
   * closeKey 会落进主线程语境——忙时弹中断确认菜单、闲时直接退出 TUI，
   * 盲打比不收尾糟得多）。
   */
  panelOpen(screen: string): boolean;
  /**
   * 从屏幕文本提取回答。`before` = 问句发出前的屏幕快照（区分新旧内容）；
   * `done` = 回合已落定（还在跑时 false，调用方继续轮询）；`answer` = null 且
   * done = 判不出（如实落 timeout，不猜——屏幕文法随宿主版本变）。
   */
  extractAnswer(
    question: string,
    before: string,
    now: string,
  ): { answer: string | null; done: boolean };
}

/** 信封渲染入参。 */
export interface MessageMeta {
  /** 发起方展示名（dashboard / 会话标题 / cli）。 */
  fromLabel: string;
  at: string;
  mode: string;
}

/**
 * 阻塞式问答的选项（含作答键序——宿主模态框只吃键盘）。键序给的是**原子表**：
 * 每个元素 = 一次独立击键写。宿主把同一批到达的多个文本字符当成一次粘贴/过滤
 * 输入（实测「11」把数字当筛选字串、一个都不选），故「数字 + 数字」必须分两次发。
 */
export interface BlockingQuestionOption {
  /** 击键原子（`[1-9]` 选项序号 / `\t` 下一个 tab / `\r` 回车 / `\x1b[B` 下移 / `n` 备注框）。 */
  keys: readonly string[];
  label: string;
  description?: string | null;
  /** 宿主自有尾行「自定义输入」：keys 只选中该行（多选 = 勾选），文本由作答侧拼在中间。 */
  input?: boolean;
  /** input 行：进文本框前要打的焦点键（多选 = 下移该行之前的行数；单选数字即变文本框，不给）。 */
  textFocus?: readonly string[];
  /** input 行：文本之后要打的键（多选 = 移出文本框到内联 Next/Submit 再回车；单选 = 回车）。 */
  textTail?: readonly string[];
  /** 宿主自有尾行「结束整个提问去聊天」：按下 keys 即结束提问，后续键序不再打。 */
  chat?: boolean;
  /** 预览模式右栏原文（该选项被高亮时宿主显示的东西；含宿主「不展示/无预览」的占位串）。 */
  preview?: string | null;
  /** 预览模式：keys 只挪高亮，**提交另需这一串**——但同问选了 input 行时由该行的尾键提交。 */
  commit?: readonly string[];
}

/** 阻塞式问答的问题面（PreToolUse 载荷归一化；web 直渲染，选项原文展示）。 */
export interface BlockingQuestion {
  /** 稳定键（作答路由定位：`<tool>:<头或问句前缀>`；提交步 = `<tool>:submit`）。 */
  key: string;
  header?: string | null;
  question: string;
  options: readonly BlockingQuestionOption[];
  multiSelect: boolean;
  /** 提交步：宿主模态框尾部的「提交/取消」屏（`questions≥2 || 任一 multiSelect` 才有）——
   *  不是宿主的第 n 个问题 tab，web 把它渲染成弹窗底部的动作。 */
  submit?: boolean;
  /** 宿主预览模式（单选且任一选项带 `preview`）：左右分栏（选项 | 预览），尾行只有 chat，
   *  自定义文本走 `n` 备注行。选项文案与描述在宿主这一形态下**不渲染**（右栏取而代之）。 */
  previewMode?: boolean;
}

/** 一次工具调用带的计划内容（正文 / 计划文件路径，两样都可能缺）。 */
export interface PlanDraft {
  /** 正文（模型直接给的，或写计划文件那次调用带的 content）。 */
  text: string | null;
  /** 计划文件路径：正文不在事件里时由 server 现读（批准后宿主可能已删）。 */
  filePath: string | null;
}

/**
 * 计划模式面：ExitPlanMode 交出的「待批阅的计划」。正文两条来源——老模型塞在
 * `tool_input.plan` 里；2.1.296 起 tool_input 恒空，宿主改成让模型先把计划写进
 * 计划文件（路径随计划模式提醒下发，宿主自己不留副本），故正文也可能只在那次
 * Write/Edit 的 content 里。dashboard 拿它当一条对话气泡摆出来给人批阅。
 */
export interface PlanSpec {
  /** 提交计划待批阅的工具名。 */
  readonly tool: string;
  /** 写计划文件用的工具名（正文在这类调用的 content 里）。 */
  readonly writeTools: readonly string[];
  /** 计划文件路径里必有的一段：择行用（把整轮 Write 都捞回来太重）。 */
  readonly fileHint: string;
  /** 这次工具调用带的计划内容；与计划无关返回 null。 */
  draftOf(toolName: string | null, toolInput: unknown, toolResponse: unknown): PlanDraft | null;
}

/** 阻塞提问前模型写下的说明正文（转录里认）。 */
export interface PreQuestionText {
  /** 该条 assistant 消息的时刻（ISO UTC，转录 timestamp）。 */
  at: string;
  text: string;
}

/**
 * 阻塞式交互面（会话卡住等输入：AskUserQuestion / 计划确认 / 权限确认）：
 * 哪些工具会挂起、权限通知类型、问题面归一化与作答键序全归 harness——
 * server 只做状态机与终端传输，web 只渲染不拼键序。
 */
export interface BlockingPromptSpec {
  /** 计划模式规格；null = 该 harness 没有计划概念（不摆计划气泡）。 */
  readonly plan: PlanSpec | null;
  /** 阻塞工具名：PreToolUse 置位、PostToolUse 同名清除。 */
  readonly blockingTools: readonly string[];
  /** 权限确认的 Notification 类型（raw.notification_type）；null = 无此机制。 */
  readonly permissionNotificationType: string | null;
  /**
   * 宿主在此（些）权限模式（raw.permission_mode）下**不弹**权限对话框——
   * 该时段的权限 Notification 恒为噪声，server 直接忽略；空数组 = 无模式概念。
   */
  readonly silentPermissionModes: readonly string[];
  /**
   * 权限确认的问题面。选项行数与键义**随宿主形态变**（同一份 3 行面发给 2 行对话框
   * 会把「别再问」打成「拒绝」），故上下文要带齐形态判据：最近一次 PreToolUse 的
   * 工具面 + Notification 正文 + 会话当时的权限模式。
   */
  permissionQuestion(context: {
    toolName: string | null;
    toolInput: unknown;
    /** 宿主对话框原文（Notification 的 raw.message）；缺键 = null。 */
    message: string | null;
    /** 会话当时的权限模式（latch 自 raw.permission_mode）；null = 未知。 */
    permissionMode: string | null;
  }): BlockingQuestion;
  /** 阻塞工具的 PreToolUse toolInput → 问题列表（含合成问题：计划确认的 toolInput 恒空）。 */
  parseQuestions(toolName: string, toolInput: unknown): BlockingQuestion[];
  /**
   * 事件弹框（不是工具、也非权限提醒的对话框，如 claude 的「Switch model?」、
   * codex 的审批框）：事件到达且**对话框确实要弹**时返回问题面，否则 null。条件
   * （弹不弹）是 harness 知识——宿主自己有一套触发判据，猜错就成幽灵问题（面板
   * 有问、终端无框，键序会打进输入框）。落定沿用 permission 态口径（后续任何非
   * Notification 事件即了结）。载荷 = 归一化视图（toolName/toolInput 已提升到
   * 顶层；raw 里的同名键被 compactRaw 折叠成引用，读工具面必须走顶层）。
   */
  eventQuestion(
    eventType: string,
    payload: { raw: unknown; toolName: string | null; toolInput: unknown },
  ): BlockingQuestion | null;
  /**
   * 阻塞提问前模型写下的说明正文（转录尾部最后一条阻塞工具调用之前的 assistant
   * 文本；claude 把一条 assistant 消息拆成相邻多行，正文与工具调用同 message.id）。
   * 阻塞提问不发 Stop ⇒ hook 事件里没有这段话，转录是唯一来源。null = 没有
   * （没在提问 / 提问前没写字）。
   */
  preQuestion?(transcriptPath: string | null): Promise<PreQuestionText | null>;
  /**
   * 阻塞工具的 PostToolUse toolResponse → 用户的作答（对话面板回显：TUI 里
   * 「User answered …」那段，hook 域没有 UPS，不解析就整段不可见）。null =
   * 该落定笔不含可解析的作答（不摆）。载荷 = 归一化视图（toolResponse 在顶层）。
   */
  parseAnswers?(toolName: string, toolResponse: unknown): Array<{ question: string; answer: string }> | null;
}

/**
 * 会话本地收件箱直投规格（层①-a，**harness 专属机制**：claude = inbox socket）。
 * server 只做通用传输（连地址 → 写帧 → 关），协议与键名归 harness；无此机制的
 * harness 声明 null（缺席无法渲染「为什么置灰」）。
 */
export interface PromptInboxSpec {
  /** 会话把「可直投地址」导出的环境变量名（hook 脚本据此读取上报）。 */
  readonly socketEnv: string;
  /** 会话把「凭据」导出的环境变量名。 */
  readonly tokenEnv: string;
  /** 该平台是否必须带认证（claude：native Windows 必须，POSIX 可选）。 */
  requiresAuthOn(platform: string): boolean;
  /** 组帧：一次连接要写的完整字节串（分隔符由 harness 定）。token = null 即无凭据。 */
  frame(input: { token: string | null; text: string }): string;
}

/**
 * 宿主自带的排队投递（codex queue）：消息写进目标会话自己的队列——活会话 <1s 注入、
 * 没开的会话下次 resume 自动领走，且**在宿主眼里就是用户输入**（没有带外来源位）。
 * 这层比终端击键更接近「用户本人发送」，故手动面也允许走它（层序见 MessageDeliverer）。
 *
 * `command` 一次给全 bin + argv：win32 的 `codex` 是 npm `.cmd` 垫片，CreateProcess
 * 不认，必须由 harness 换成可直接 spawn 的入口（node + 包 bin）；用户正文只出现在
 * argv 里、不经 shell 拼接。
 */
export interface QueuedPromptSpec {
  command(sessionId: string, text: string): { bin: string; args: string[] };
  /** 单次超时（毫秒）——队列是一次性小操作，挂住即当失败回落下一层。 */
  readonly timeoutMs?: number;
}

/**
 * 会话 pane 定位 env 的信源。hook 旁路上报的 env 生在会话自己的进程树里才可信
 * （claude）；hook 由宿主共享 daemon 代跑的 harness（codex）env 冻结在 daemon
 * 启动地，系统性失真——改信 weave 起会话时的 spawn 回执起点（`launch`）。
 */
export type PaneEnvSource = 'hook' | 'launch';

/**
 * 会话消息能力面（session-orchestration 批 1）：每 harness 一份声明式规格，
 * server 的 MessageDeliverer 按面裁决支持状态与编排控制；claude = 完整参考实现，
 * codex = 显式不支持面（缺席无法渲染「为什么置灰」）。设计见
 * docs/plan/session-orchestration.md 第三章。
 */
export interface MessagingSurface {
  readonly harness: Harness;
  /** 会话发现：该 harness 会话能否成为编排目标。 */
  readonly discovery: boolean;
  /** prompt 通道（层① 原生 peer 消息中继）；null = 无原生机制（层② 终端 send-text 兜底或层③ 队列）。 */
  readonly prompt: PromptRelaySpec | null;
  /** 会话本地收件箱直投（层①-a，毫秒级）；null = 该 harness 没有这类机制。 */
  readonly promptInbox: PromptInboxSpec | null;
  /** 宿主自带的排队投递（宿主侧队列）；null = 该 harness 没有这类机制。 */
  readonly queuedPrompt: QueuedPromptSpec | null;
  /** 非抢占注入通道（忙排）；null = 不支持。 */
  readonly inject: InjectChannelSpec | null;
  /** 无头强制回合通道（闲投）；null = 不支持。引用 resume 槽规格对象，不复制。 */
  readonly headless: ResumeCommandSpec | null;
  /**
   * 边级提取的 app-server fork 通道（`ResumeCommandSpec.extractArgs` 的 CLI 形
   * 并列：不拼命令行，fork 承继会话历史跑一轮取输出）。codex = `thread/fork`
   * RPC（ephemeral，回合通知流收输出）；缺省缺席 = 该 harness 只有 CLI 形可用。
   * server 的 EdgeExtract 按面分流（有 spec 走这里、有 extractArgs 走 headless
   * runner），键形与传输归 harness，server 只传语义参数。
   */
  readonly forkExtract?: ForkExtractSpec;
  /** 空闲信号事件名（watch 触发源）；空数组 = 不支持空闲订阅。 */
  readonly idleSignals: readonly string[];
  /** 会话 pane 定位 env 的信源（hook 旁路上报 vs weave 起会话的 spawn 回执起点）。 */
  readonly paneEnvSource: PaneEnvSource;
  /** 注入信封渲染（缺省 = server 的 weave 统一信封）。 */
  renderEnvelope?(text: string, meta: MessageMeta): string;
  /** 附件随 prompt 的对齐面；null = 该 harness 不收附件（web 据此置灰附件钮）。 */
  readonly attach: AttachSpec | null;
  /** 项目内路径的引用文法；null = 该 harness 没有这种文法（web 据此不渲染入口）。 */
  readonly pathRefs: PathRefSpec | null;
  /** 旁路会话（侧问）；null = 该 harness 没有这种机制（web 据此不渲染入口）。 */
  readonly sideQuestion: SideQuestionSpec | null;
  /**
   * 中断键梯子（按序试，每记之后读屏）。键语义是 harness 知识，各面显式声明
   * （claude / codex = Kitty 协议 Esc → 裸 ESC → Ctrl+B 兜底；agy 的 Ctrl+B 是
   * 后台化不是中断，梯子少一档 `ESC_KITTY → 裸 ESC`）。无服务端缺省档。
   */
  readonly interruptKeys: readonly string[];
  /** 不支持通道的语义原因（409 文案与 UI tooltip 直用）。 */
  readonly unsupportedReasons?: Partial<Record<MessagingChannel, string>>;
}

/** detect 返回结构（批 5 定）：harness 标识 + `dir` 下是否命中其标记。 */
export interface DetectResult {
  harness: Harness;
  present: boolean;
}

/** 探测策略——scan/status 认 harness 标记，批 5 消费（scan/status/meta 三处）。 */
export interface Detector {
  /** 识别标记（如 `.claude` / `CLAUDE.md`）。 */
  markers: readonly string[];
  /** `dir` 下是否命中该 harness 标记。 */
  present(dir: string): boolean;
  /** 执行探测并返回结果。 */
  detect(dir: string): DetectResult;
}

/** installed_plugins.json（schema v2）单键值：安装记录数组（每键可多版本）。 */
export interface InstalledPluginRecord {
  scope?: PluginScope;
  installPath?: string;
  version?: string;
  installedAt?: string;
  lastUpdated?: string;
  /** project 记录的所属项目（project-scope 卸载按它定 cwd——宿主按 cwd 匹配）。 */
  projectPath?: string;
}

/** 安装 scope（宿主三分：user / project / local）——每条安装记录按自己的 scope 卸。 */
export type PluginScope = 'user' | 'project' | 'local';

/** 已安装插件包（全局 skill/plugin 聚合与全局文件树归属消费）。 */
export interface InstalledPluginPack {
  /** 注册键 `<name>@<marketplace>`。 */
  pluginKey: string;
  name: string;
  market: string;
  /** 安装目录（绝对路径）。 */
  installPath: string;
  description?: string;
}

/** 全局安装结果（幂等命中已装时同样返回）。 */
export interface PluginInstallInfo {
  /** 注册键 = `<name>@<marketplace>`。 */
  key: string;
  /** 调用前已装（幂等短路，未跑安装链）。 */
  alreadyInstalled: boolean;
  scope?: string;
  /** 插件缓存目录（installed_plugins.json 的 installPath）。 */
  installPath?: string;
  version?: string;
}

/**
 * 市场身份：**外部市场导入**的包按它自己所属的市场安装（键形 `<name>@<market>`），
 * 不占 weave 的自建市场。缺省（不带）= weave 自己的包（内置包 / SPI 插件）→
 * 走自建市场 `@weave`。
 */
export interface MarketplaceRef {
  /** 市场名 = CC 键 `<name>@<market>` 的后半段（如 `claude-code-playground`）。 */
  name: string;
  /** 市场目录（内含 `.claude-plugin/marketplace.json`）；仅 globalInstall 消费。 */
  dir?: string;
}

export interface GlobalInstallOptions {
  /** 插件名覆盖（缺省读 srcDir 的 `.claude-plugin/plugin.json`）。 */
  name?: string;
  /** 无 manifest 包在 marketplace 目标副本合成最小 plugin.json 用（不写源目录）。 */
  version?: string;
  description?: string;
  /** 市场身份：给出即按该市场安装（缺省走 weave 自建市场）。 */
  marketplace?: MarketplaceRef;
}

/**
 * 插件安装与启用面（批 3）：harness 的「全局安装 + 项目启用」知识全部收在
 * 实现（`claude/plugins.ts`）——marketplace/installed_plugins/项目 settings
 * 的路径与键形不外泄，server 只经本接口编排（H1-H5 结论见
 * docs/plan/cc-plugin-verification.md）。
 */
export interface PluginSurface {
  /** 项目插件位（绝对路径）。宿主不扫描该目录——仅存量副本与清理语义消费。 */
  projectPluginDir(projectPath: string): string;
  /** 注册键 `<name>@<marketplace>`（键形是 harness 知识，实现期就已定，不外泄给
   *  调用方拼装）；`market` 缺省 = weave 自建市场。 */
  pluginKey(name: string, market?: string): string;
  /** `pluginKey` 的逆运算。与拼装点成对——键形知识只留同一处，服务端与 web 都
   *  不得自己 split `@`。`market` = 插件的 namespace（市场身份）。 */
  parsePluginKey(key: string): { name: string; market: string };
  /** 全局安装（两步 CLI 链；幂等：已装直接返回安装信息）。 */
  globalInstall(srcDir: string, opts?: GlobalInstallOptions): Promise<PluginInstallInfo>;
  /** 读 installed_plugins.json 的插件映射（缺失/损坏 → 空对象）。 */
  readInstalled(): Promise<Record<string, InstalledPluginRecord[]>>;
  /** 插件是否已全局安装（`market` 缺省 = weave 自建市场）。 */
  isInstalled(name: string, market?: string): Promise<boolean>;
  /** 卸载（与 harness CLI 对齐；幂等——未安装直接返回；marketplace 源保留）。
   *  逐 scope 卸：每条安装记录按**它自己的** scope 删（全局记录 `--scope user`、
   *  项目记录 `--scope project`）——漏删的残留记录会让宿主继续列出"已安装"。 */
  uninstall(name: string, market?: string): Promise<void>;
  /** 注销市场（按注册时的落点路径反查注册名；幂等——未注册直接返回）。
   *  **宿主语义：连带级联卸载该市场的全部插件（含其数据）**——调用方须先过
   *  破坏性确认。server 只传市场目录这一语义参数，known_marketplaces 的文件
   *  位置、名键、CLI 子命令都是 harness 自己的表示法。 */
  removeMarketplace(marketDir: string): Promise<void>;
  /** 项目 settings 的 enabledPlugins（键 `name@<market>`；缺省 false）。 */
  readProjectEnabled(projectPath: string, name: string, market?: string): Promise<boolean>;
  /** 写项目 enabledPlugins 单键（其余键保留，文件可创建）。 */
  setProjectEnabled(
    projectPath: string,
    name: string,
    enabled: boolean,
    market?: string,
  ): Promise<void>;
  /** 全局 settings 的 enabledPlugins 全量读（键为 `name@marketplace`）。 */
  readGlobalEnabled(): Promise<Record<string, boolean>>;
  /** 全局 settings 单键写（其余键保留，文件可创建）。 */
  writeGlobalEnabled(key: string, enabled: boolean): Promise<void>;
  /** 插件可装/可启用档位（installScopes 数据行；行行携带于 ToolStateRow）。 */
  pluginScopes(): readonly PluginScope[];
  /** 三档 enabledPlugins 覆写读（local > project > user 链原料；键 = 注册键；
   *  未列 = 无覆写 = inherit——区别于显式 false）。 */
  readEnabledOverrides(
    projectPath: string,
  ): Promise<Record<PluginScope, Record<string, boolean>>>;
  /** 写某档覆写（'on'/'off' 写单键；'inherit' 删该档键 = 回落下一档；
   *  其余键保留，文件可创建）。 */
  setEnabledOverride(
    projectPath: string,
    scope: PluginScope,
    key: string,
    state: EnableOverride,
  ): Promise<void>;
  /**
   * 插件包清单相对路径（如 `.claude-plugin/plugin.json`）；缺省 = 该 harness
   * 无插件包清单概念（toolkit 扫描按此识别 CC 原生包）。
   */
  packManifestFile?(): string;
  /**
   * 已安装插件包枚举（全局 skill/plugin 聚合消费）；缺省 = 无枚举面。
   */
  installedPacks?(home?: string): Promise<InstalledPluginPack[]>;
  /**
   * 宿主版本探测（mod 类插件包的启用闸）；缺省 = 无版本闸。
   */
  hostVersion?(): Promise<string | null>;
  /**
   * 宿主版本下限（mod 类插件包启用闸；与 hostVersion 成对，缺省 = 无版本闸）。
   */
  readonly minHostVersion?: readonly number[];
}

/** 生成状态栏脚本的运行参数——两样都是调用方（server）的事实：缓存落点归
 *  dataDir 布局，版本号归包身份；harness 不自取。 */
export interface StatuslineGenerateContext {
  cacheDir: string;
  version: string;
}

/**
 * 状态栏面：宿主能不能被注入自定义状态栏、能填哪些块、脚本落在哪、怎么接线。
 *
 * 「哪几块」是 harness 知识（claude 的块来自它 statusline stdin JSON 的字段），
 * 故词表与渲染器都归各 harness 的实现；server 只做持久化与装配、web 只渲染
 * 能力表给出来的块。`tui: 'none'` 的 harness 不是「没做」，而是宿主结构上没有
 * 这个面（如 codex 的 `tui.status_line` 只能选内置条目、不接受 shell 命令）。
 */
export interface StatuslineSurface {
  /** 该 harness 的状态栏能填哪些块（key 由 harness 定义，web 只认这串）。 */
  readonly segments: readonly string[];
  /** TUI 通道：`injectable` = 能注入宿主 TUI；`none` = 宿主没有这个面。 */
  readonly tui: 'injectable' | 'none';
  /** 脚本相对项目根的落点（posix，供 init 漂移检测比对面）。 */
  readonly scriptRelPath: string;
  /** 生成宿主运行的渲染脚本（配置形状归 harness，槽位不做假设）。 */
  generate(config: unknown, ctx: StatuslineGenerateContext): string;
  /** 把宿主指针接到脚本上（claude = `.claude/settings.json` 的 `statusLine` 键）。 */
  wire(projectPath: string, opts: { scriptPath: string; refreshInterval: number }): Promise<void>;
  /**
   * 渲染脚本已经算好、留在缓存里的块事实（key = segment key，值 = token 表）——
   * dashboard 侧要摆同样的块就从这儿取，不自算第二份。没有缓存即 null。
   */
  facts?(cacheDir: string, cwd: string): StatuslineFacts | null;
}

/** 缓存里的块事实：与 `buildPreviewItems` 吃的 token 表同形。 */
export type StatuslineFacts = Record<string, Record<string, string>>;

/**
 * 配置档位：host 读配置文件的四个落点。`global` 指宿主单独放「全局 config」键的
 * 那个文件（claude = `~/.claude.json`，与 settings 文件不是一回事）。
 */
export type ConfigFileId = 'user' | 'project' | 'projectLocal' | 'global';

/** 一个档位的落点；`profiles` = 该档支持本地多份配置（快照/切换）。 */
export interface ConfigFileSpec {
  id: ConfigFileId;
  path(ctx: { projectPath: string | null; homedir: string }): string;
  profiles: boolean;
}

/**
 * 词表里的一条键。条目的**类型原文**（含枚举说明）来自官方文档，web 自己决定控件；
 * `options` 只是从类型文案里认出来的候选值，认窄了不致命（前端始终留手填口）。
 */
export interface ConfigKeySpec {
  key: string;
  /** 文档主题（分组表头）。 */
  group: string;
  type: string;
  options?: readonly string[];
  /** 文档默认值原文（展示用，不是结构化值）。 */
  default?: string;
  description: string;
  /** 该键在哪个文件生效；`managed` = 只在组织托管设置里认。 */
  scope: 'any' | 'managed' | 'user' | 'project' | 'local' | 'global';
  deprecated?: boolean;
  /** 由「Fields for」表补出的子字段（文档没有独立条目）。 */
  nested?: boolean;
  /**
   * 值的容器形状：`map` = 键名由用户起（模型名、技能名…，拼不成点号路径）、
   * `array` = 有序列表。有它时 `fields` / `valueType` + `valueOptions` 描述**值**。
   */
  shape?: 'map' | 'array';
  /** 值（map）/ 元素（array）是对象时，它有哪些字段。 */
  fields?: readonly ConfigFieldSpec[];
  /** 值（map）/ 元素（array）是标量时的类型与枚举；`fields` 非空则以字段为准。 */
  valueType?: string;
  valueOptions?: readonly string[];
}

/** 对象值的一个字段（`type` / `options` 与顶层键同文法，控件也同一套）。 */
export interface ConfigFieldSpec {
  name: string;
  type: string;
  options?: readonly string[];
  description?: string;
}

/** 数组里的一条 weave 托管条目：`path` 是数组的点号路径，`entry` 是那条的当前值。 */
export interface ConfigManagedEntry {
  path: string;
  entry: string;
}

/** `env` 块里可写的环境变量（值恒为字符串，`kind` 只决定输入控件）。 */
export interface ConfigEnvVarSpec {
  name: string;
  description: string;
  kind: 'string' | 'boolean' | 'number' | 'list' | 'enum' | 'path';
  options?: readonly string[];
}

export interface ConfigCatalog {
  groups: readonly string[];
  keys: readonly ConfigKeySpec[];
  envVars: readonly ConfigEnvVarSpec[];
}

/** 网关配置子面的一个线格式（wireProtocol / wire_api 类键的候选；词表与 catalog 同源）。 */
export interface ConfigGatewayWireFormat {
  id: string;
  label: string;
}

/**
 * 网关配置子面（首装引导/配置页网关步骤消费）：自定义网关的落档、键形、线格式
 * 词表与默认值、多文件副产物编排全是 harness 知识，归本面；server 只传语义参数
 * （baseUrl/key/model/wireFormat），web 只渲染表单——不写任何 harness 键形。
 * 缺席（undefined）= 该 harness 无网关引导（web 不出表单/步骤）。
 */
/** 网关档案的模型清单一条（harness 无关的中立形状；键形投影归 gateway 子面）。 */
export interface ConfigGatewayModel {
  /** 模型真名（落到各 harness 配置里的值）。 */
  id: string;
  /** 展示名（缺省 = 同 id）。 */
  name?: string;
  /**
   * 档位/角色标记（可缺席）：claude 的别名档（default/opus/sonnet/haiku/fable）、
   * agy 的默认模型位（'default'）。缺席 = 清单里的普通成员。
   */
  tier?: string;
}

/**
 * 默认权限子面：把「模型默认权限档」写进 harness 自己的配置文件（配置页向导的
 * 可选步，推荐档 = 全部权限）。档位词表、键形、投影全归 harness；`current`
 * 对不上词表（用户手配了别的组合）答 null，不猜档。
 */
export interface ConfigPermissionsSurface {
  /** 落哪个档（缺省态恒 'user'）。 */
  readonly file: ConfigFileId;
  /**
   * 项目级覆盖落点（可选）：项目档的权限键官方词表 scope any、项目档覆盖全局的
   * harness 才给（claude = 'project'、codex = 'project'；agy 无项目配置面缺席）。
   * 缺席 = 项目视图该步只读展示全局态。
   */
  readonly projectFile?: ConfigFileId;
  /** 档位词表（label/description 用英文原文，同配置面约定）。 */
  readonly modes: ReadonlyArray<{ id: string; label: string; description?: string }>;
  /** 推荐档 id（= 全部权限档）。 */
  readonly recommended: string;
  /** 现配置落在哪个档；未配置或组合对不上词表 = null。 */
  current(values: Record<string, unknown>): string | null;
  /** 纯函数投影：现值 + 档位 → 整档新值（未知键原样保留）。 */
  apply(values: Record<string, unknown>, mode: string): Record<string, unknown>;
  /** 清除：删本面写过的键，回宿主默认语义（纯函数）。 */
  reset(values: Record<string, unknown>): Record<string, unknown>;
}

export interface ConfigGatewaySurface {
  /** 表单落哪个档（agy = global / claude、codex = user）。 */
  readonly file: ConfigFileId;
  /**
   * 项目级覆盖落点（可选）：支持「项目档独立激活网关」的 harness 才给
   * （claude = 'project'，env 键 scope any、项目档覆盖全局）。缺席 = 不支持
   * 项目级（codex 的 PROJECT_LOCAL_CONFIG_DENYLIST 剥 model_provider——仓库
   * 内容不许决定凭据去向，官方安全裁决；agy 无项目配置面）。
   */
  readonly projectFile?: ConfigFileId;
  /** 线格式候选；>1 个 web 才出选择器。 */
  readonly wireFormats: readonly ConfigGatewayWireFormat[];
  readonly defaultWireFormat: string;
  /**
   * 模型槽位词表（可选，缺席 = 无槽位制）：档案清单逐档位落的键组（claude 的
   * 五档能力映射）。web 按它渲染槽位行，不写 harness 名。
   */
  readonly modelSlots?: ReadonlyArray<{
    id: string;
    label: string;
    optional?: boolean;
    /** false = 该槽没有独立显示名配置。 */
    supportsName?: boolean;
  }>;
  /** 逐模型字段 spec（可选，缺席 = 无逐项制）：喂 web 的逐项编辑器（agy）。 */
  readonly modelFields?: readonly ConfigFieldSpec[];
  /** 单值制标记（可选）：清单只作候选，激活只写一个模型键（codex）。 */
  readonly singleModelField?: boolean;
  /**
   * apply 的 sideEffects 会写哪些档（静态已知）：server 预读这些档现值作
   * `sideViews` 传入，供面在纯函数里做 side 档的合并投影（agy 的 customModels）。
   */
  readonly sideFiles?: readonly ConfigFileId[];
  /** 该档现值里网关配置好没有（进度条步骤判读；不猜——探不到给 pending）。 */
  configured(values: Record<string, unknown>): { state: 'ok' | 'pending'; detail?: string };
  /** 三参 + 线格式 → 合并后的整档值（纯函数，写盘归调用方；幂等，未知键原样保留）。 */
  apply(input: {
    view: Record<string, unknown>;
    baseUrl: string;
    authToken: string;
    model?: string;
    /** 模型清单整组投影（激活带清单的档案时给；缺席 = 只按 model 单值，旧行为）。 */
    models?: readonly ConfigGatewayModel[];
    /** side 档现值（只读输入；`sideFiles` 声明的档，server 预读）。 */
    sideViews?: Partial<Record<ConfigFileId, Record<string, unknown>>>;
    wireFormat: string;
  }): {
    values: Record<string, unknown>;
    /** 主档之外的副产物（agy 的 settings.json `modelProvider=gemini` 补写、claude
     * 的 `.claude.json` `hasCompletedOnboarding` 置位）：
     * `values` 是要并进该档现值**顶层的键**（浅合并后整档写），不是整档替身。 */
    sideEffects?: ReadonlyArray<{ file: ConfigFileId; values: Record<string, unknown> }>;
  };
  /**
   * 反向识别：从该档现值里读出正在用的自定义网关（网关表单预填/展示用——各
   * harness 落点不同，键形归本面）；null = 没配自定义网关。authToken 是用户自己
   * 配置文件里的值，回填到本人界面的表单不算泄露。
   */
  current?(values: Record<string, unknown>): {
    baseUrl: string;
    authToken: string;
    wireFormat?: string;
  } | null;
  /**
   * 切回官方默认：清掉网关键后的整档值（纯函数，键形归面——claude 删 env 四键、
   * codex 把 model_provider 指回 openai、agy 关 gateway.enabled）。官方凭据
   * （OAuth/登录态）不动，清完官方通道即恢复。
   */
  reset(view: Record<string, unknown>): {
    values: Record<string, unknown>;
    sideEffects?: ReadonlyArray<{ file: ConfigFileId; values: Record<string, unknown> }>;
  };
}

/** 模型列表接口返回的一条（字段名归 harness，web 只认 id/name）。 */
export interface ConfigModelOption {
  id: string;
  name?: string;
  createdAt?: string;
}

/**
 * 配置面：一个 harness 的配置文件**词表 + 读写**。
 *
 * 为什么整块归 harness：文件落点、键形、哪些键是 weave 自己写进去的（改了就断
 * 采集/插件/statusline）、模型列表接口的文法，全是 harness 知识；server 只做
 * 存储、深路径合并与 HTTP 传输，web 只渲染词表。
 */
export interface ConfigSurface {
  readonly harness: Harness;
  /** 该 harness 的配置文件档位（project 档在 `projectPath` 缺省时路径无意义）。 */
  files(ctx: { projectPath: string | null; homedir: string }): ConfigFileSpec[];
  /** 某档可见的词表（`global` 档只列本档生效的键）。 */
  catalog(file: ConfigFileId): ConfigCatalog;
  /** 读该档的配置；文件不存在 → 空对象。`global` 档只回本档可见的键。 */
  read(file: ConfigFileId, ctx: { projectPath: string | null; homedir: string }): Promise<Record<string, unknown>>;
  /** 整体写（原子）：`global` 档只把可见键并回文件，其余键原样保留。 */
  write(
    file: ConfigFileId,
    ctx: { projectPath: string | null; homedir: string },
    values: Record<string, unknown>,
  ): Promise<void>;
  /**
   * weave 写进去的键（按当前值判，如 statusLine 只有指向 weave 脚本时才算）：
   * 表单里只读并指向对应面板——手改会把采集/插件/statusline 改坏。
   */
  managedKeys(values: Record<string, unknown>): readonly string[];
  /**
   * weave 写进数组里的条目（行级托管）：只有这些行只读，同一个数组里用户自己的行照常
   * 增删——按「整个数组」判会把 30 条用户规则一起锁死。
   */
  managedEntries(values: Record<string, unknown>): readonly ConfigManagedEntry[];
  /**
   * 模型列表（HTTP 调宿主自己的 API）。`baseUrl` / 凭据缺省时由实现从配置里取；
   * 传输在实现侧，server 只传语义参数。`homedir` 供实现解析配置里的相对路径
   * （codex 的 `model_catalog_json` 相对 CODEX_HOME）。`file` 让实现知道当前
   * 档位——项目档缺地址/凭据时可继承 user 档的 env（claude）。
   */
  models(input: {
    values: Record<string, unknown>;
    file?: ConfigFileId;
    homedir?: string;
    baseUrl?: string | null;
    apiKey?: string | null;
    authToken?: string | null;
    timeoutMs?: number;
    /** 'test' = 只验连通/凭据、不回清单（models 恒空）；缺省 'list'。 */
    mode?: 'test' | 'list';
    /** test 模式的探测模型（表单草稿值；实现可忽略）。 */
    probeModel?: string;
  }): Promise<{
    models: ConfigModelOption[];
    baseUrl: string;
    /** 凭据验没验过：`ok` = 网关真应答了 / `set` = 有凭据但没验（只按本地配置列清单）/ `none` = 无凭据。 */
    credential: 'ok' | 'set' | 'none';
  }>;
  /** 活文件的表示格式（raw 视图的编辑语言；快照/漂移 diff 也按它渲染）。 */
  readonly rawFormat: 'json' | 'toml';
  /** 网关配置子面（可选）：缺席 = 该 harness 无网关引导。 */
  readonly gateway?: ConfigGatewaySurface;
  /**
   * 默认模型键位（可选）：模型配置步「写进配置」落在哪个档的哪个键（点号路径）。
   * `listFile` = 拉模型清单读哪个档（缺省同 `file`；agy 清单在 user 档、写入落
   * global 档）。缺席 = 该 harness 无程序化模型键（模型步 unsupported）。
   */
  readonly modelSetting?: {
    file: ConfigFileId;
    key: string;
    listFile?: ConfigFileId;
    /** 项目视图落哪个档（支持项目级网关覆盖的 harness 才给；缺省 = 无项目级）。 */
    projectFile?: ConfigFileId;
  };
  /**
   * 默认权限子面（可选）：缺席 = 该 harness 无持久化权限键（向导不出该步）。
   * 档位 = 键值组合，投影全归面（apply 纯函数），server/web 零键形。恒用户级档。
   */
  readonly permissions?: ConfigPermissionsSurface;
  /** 活文件原文 → 值对象（解析失败抛错，调用方给 400）。 */
  parseRaw(text: string): Record<string, unknown>;
  /** 值对象 → 活文件原文（write 落盘前的最后一跳，格式归 harness）。 */
  serializeRaw(values: Record<string, unknown>): string;
}

/** 一处改动：改前 → 改后。宿主只给片段（claude 的 Edit 就是 old_string/new_string）就只摆片段。 */
export interface EditHunk {
  /** 改前的文本；整文件新写 = 空串（「新建」在汇总里也是一处改动，不能消失）。 */
  before: string;
  /** 改后的文本。 */
  after: string;
}

/** 按时间序返回的一处改动（同一文件可以有多条，汇总归 server）。 */
export interface FileEdit {
  /** 文件绝对路径——相对项目的展示名由 server 算，宿主不拼。 */
  path: string;
  hunk: EditHunk;
  /** 这处改动的时刻（ISO）；宿主没带 → null。 */
  at: string | null;
}

/**
 * 会话改动面（「这次对话把哪些文件改成了什么样」）：读哪、怎么认改文件的调用都是
 * harness 知识（claude = 转录里的 Edit/Write/MultiEdit 工具调用），server 不解析
 * 宿主格式，只按文件汇总后交前端渲染 diff。
 */
export interface EditsSurface {
  /** 该会话的全部改动（时间序）；读不到（无转录 / 路径未知 / 半路出错）→ null（不猜）。 */
  sessionEdits(req: {
    sessionId: string;
    /** 转录路径（server 的探针答，宿主不自己拼目录）；null = 不知道在哪。 */
    transcriptPath: string | null;
  }): Promise<FileEdit[] | null>;
}

/**
 * 一轮的 token 用量（宿主计量条目里现成的数字，weave 不折算成本）。
 * 输入侧各分项原样带出——cache 命中与否价差悬殊，聚合丢了就没法后补。
 */
export interface UsageTurn {
  /** 该轮完成时刻（转录条目 timestamp）；宿主没带 → null。 */
  at: string | null;
  inputTokens: number;
  outputTokens: number;
  cacheReadInputTokens: number;
  cacheCreationInputTokens: number;
  /** 推理侧 token（codex 的 reasoning_output_tokens；claude 恒 0）。 */
  reasoningTokens: number;
  /** 该轮完成后模型上下文窗口的占用（input + cache + output 之和；无据 → null）。 */
  contextTokens: number | null;
}

/**
 * 会话用量面：token 计量只活在转录/rollout（hook 域不记 usage），读取恒被动
 * （打开会话详情时按需全量读一遍），不落库、不在 ingest 里扫。缺这个槽 =
 * 该 harness 的转录里没有可认的计量条目（前端如实置灰）。
 */
export interface UsageSurface {
  /** 各轮用量（时间序）；读不到（无转录 / 路径未知 / 半路出错）→ null（不猜）。 */
  sessionUsage(req: {
    sessionId: string;
    /** 转录路径（server 的探针答，宿主不自己拼目录）；null = 不知道在哪。 */
    transcriptPath: string | null;
  }): Promise<UsageTurn[] | null>;
}

/** 一枚 MCP App widget 的宿主中立声明（SEP-1865 io.modelcontextprotocol/ui）。 */
export interface WidgetRef {
  /** ui:// scheme 的资源 URI。 */
  resourceUri: string;
  /** 宿主透传的可见域；weave 是 host，'app' 与否 v1 不门控，字段保真。 */
  visibility: readonly ('model' | 'app')[];
  /** 宿主偏好的展示形态；宿主没给（claude 无此键）→ null（缺省 inline）。 */
  displayMode: 'inline' | 'fullscreen' | null;
}

/**
 * 转录/rollout 里一次「带 widget 面」的 MCP 工具调用（时间序）。
 * 载体自带 widget 声明的（codex rollout 的 mcpAppUi）直接带出；转录不落
 * _meta 的（claude 实测定案）恒 null，由 server 侧对 MCP server 做 tools/list 补齐。
 */
export interface WidgetCallRow {
  /** 调用标识（claude = tool_use id；codex = item id）——与结果段配对用。 */
  callId: string;
  /** 调用时刻（ISO）；载体没带 → null。 */
  at: string | null;
  /** 中立工具键：claude = `mcp__<server>__<tool>` 全名；codex = `<server>/<tool>`。 */
  toolKey: string;
  server: string;
  tool: string;
  /** 调用入参（capFields 同源裁剪）。 */
  input: unknown;
  /** 结果态（与结果段配对后填；配不上 → null）。 */
  status: 'ok' | 'error' | null;
  /** 结果摘要（capFields 裁剪；渲染态用，不承担全量）。 */
  output: unknown;
  widget: WidgetRef | null;
}

/**
 * 会话 widget 面：SEP-1865 widget 载体调用的只读扫描，恒被动（打开会话时
 * 按需读一遍转录/rollout），不落库、不在 ingest 里扫。widget 声明本体
 * （resourceUri → HTML）归 server 侧 daemon MCP client，本槽只答载体事实。
 */
export interface WidgetsSurface {
  readonly harness: Harness;
  /** 该会话全部 widget 载体调用（时间序）；读不到 → null（不猜）。 */
  sessionWidgets(req: {
    sessionId: string;
    /** 转录路径（server 的探针答，宿主不自己拼目录）；null = 不知道在哪。 */
    transcriptPath: string | null;
  }): Promise<WidgetCallRow[] | null>;
}

/** 一张粘贴进宿主输入框的图（转录里的 image block 解出来的原始字节）。 */
export interface PromptImage {
  /** MIME（`image/png` 这类）；认不出的类型上游就该丢掉。 */
  mediaType: string;
  bytes: Uint8Array;
}

/** 转录里的一条 user 消息 + 它随附的图（时间序）。 */
export interface PromptImageSet {
  /** 该条消息的正文（宿主保留 `[Image #N]` 占位——匹配事件时按它归一比对）。 */
  text: string;
  /** 消息时刻（ISO）；宿主没带 → null。 */
  at: string | null;
  images: PromptImage[];
}

/**
 * 入站图采集面：宿主输入框里粘的图**只活在转录**（hook 载荷只有 `[Image #N]` 占位），
 * server 因此在这里问「这段对话里的图长什么样」，再自己落 uploads + 挂到开轮事件。
 * 缺这个槽 = 该 harness 的入站图无处可取（对话里只剩占位记号）。
 */
export interface ImagesSurface {
  /** 带图的那几条 user 消息（时间序）；读不到（无转录 / 路径未知 / 半路出错）→ null（不猜）。 */
  sessionImages(req: {
    sessionId: string;
    /** 转录路径（server 的探针答，宿主不自己拼目录）；null = 不知道在哪。 */
    transcriptPath: string | null;
  }): Promise<PromptImageSet[] | null>;
}

/** 开轮 prompt 的来源（转录 user 行顶层 turnOrigin，宿主权威）：human = 用户手敲
 *  （缺省），scheduled = 定时任务触发，peer = 跨会话注入……按宿主词表如实透传。 */
export interface PromptOriginSet {
  /** 转录行 promptId（= hook UPS 载荷的 `raw.prompt_id`，对齐键实测同形）。 */
  promptId: string;
  origin: string;
}

/**
 * prompt 来源面：定时任务/跨会话注入的开轮在 hook 载荷里**没有**来源标记
 * （`source` 恒 harness 名），只在转录 user 行顶层（`turnOrigin`）——server 在
 * events 响应侧问这里，按 promptId 对齐后给对话气泡区分展示（用户裁决
 * 2026-12-05：定时任务气泡换色 + tag）。缺这个槽 = 该 harness 无来源信息（如实缺席）。
 */
export interface PromptOriginsSurface {
  sessionPromptOrigins(req: {
    sessionId: string;
    transcriptPath: string | null;
  }): Promise<PromptOriginSet[] | null>;
}

/** 转录里的一段 assistant 正文（时间序）。 */
export interface NarrationText {
  /** 该条 assistant 消息的时刻（ISO UTC，转录 timestamp）；宿主没带 → null。 */
  at: string | null;
  text: string;
  /** 转录行标识（claude = 行 uuid）；宿主没带 → 缺省，消费方按时刻兜底。 */
  uuid?: string;
  /** 显式轮次（claude = 转录行 turnPosition）：同一 (promptIndex, turnIndex) 的
   *  连续段归一轮，轮内最后一段是回答——前端据此分组，不再靠「后面紧跟 user」猜。 */
  promptIndex?: number;
  turnIndex?: number;
  /** 该行 API usage（claude = message.usage；in 含 cache 读/建）：气泡时间旁的
   *  token 读数用。宿主没带 → 缺省。 */
  tokens?: { in: number; out: number };
}

/**
 * 旁白采集面：模型在一轮里的**全部** assistant 正文（时间序）。hook 域只有
 * Stop 的 `last_assistant_message` 一个文本载体——一轮里多次输出（写工具后又
 * 补一段收尾）只有最后一句能进对话气泡，前面的没有任何事件照会，转录是唯一
 * 来源。缺这个槽 = 该 harness 的中间输出无处可取（对话里只有每轮收尾那句）。
 */
export interface NarrationSurface {
  /** 全部 assistant 正文（时间序，含每轮收尾那句）；读不到 → null（不猜）。 */
  sessionNarration(req: {
    sessionId: string;
    /** 转录路径（server 的探针答，宿主不自己拼目录）；null = 不知道在哪。 */
    transcriptPath: string | null;
  }): Promise<NarrationText[] | null>;
  /**
   * 行文法（增量监视用）：喂一行转录原文，吐该行认出的段（0 或 1 段）。
   * 与 `sessionNarration` 共用同一份文法——全量读是「逐行 feed」，增量监视是
   * 「只 feed 新增字节切出的行」。缺省 = 该 harness 不支持增量监视（web 退回
   * 轮边界补采）。
   */
  lineParser?(line: string): NarrationText | null;
  /**
   * 状态化行文法工厂（可选）：每次增量监视新建一个解析器实例（claude 的轮次
   * 继承跨拍延续）。优先于 `lineParser`；缺省回落 `lineParser`。
   */
  createLineParser?(): (line: string) => NarrationText | null;
}

/**
 * 聊天窗口 `/` 提示里的一条命令：内建命令来自宿主（版本快照，随升级复核），
 * 其余按目录现扫（自定义命令 / skill / 插件 skill）。
 */
export interface HarnessCommand {
  /** 不含触发符；插件/skill 命令带 `<plugin>:<skill>` 形态。 */
  name: string;
  /** 一句话说明（skill 取 SKILL.md frontmatter）。 */
  description: string;
  /** 参数提示（形如 `<model>` / `<file>`）；没有参数就省略。 */
  argsHint?: string;
  source: 'builtin' | 'command' | 'skill' | 'plugin';
  /** 触发符：缺省 `/`；codex 的 skill 是 `$name`。前端按它展示与插胶囊。 */
  sigil?: '/' | '$';
  /**
   * 宿主能不能在**句子中间**（前后空白）认出这条命令：claude 的 skill / 插件 /
   * 自定义命令走 mention 扫描可以，内建只在整条输入开头分派；codex 只有
   * `$skill` 是 mention（且无前置边界），`/` 命令一律只在开头。缺省 = 只在
   * 开头可用——前端据此决定句中敲触发符时菜单还弹不弹、气泡还认不认。
   */
  inline?: boolean;
}

/**
 * 输入框里的一种「命令形态」：宿主自己执行、**不当作一条 prompt 提交**的敲法。
 * 触发符归 harness（claude = `/` 斜杠命令与 `!` bash 模式，codex = `/` 命令），
 * 投递闸据此走命令的短回执窗口（这类输入多半不发 prompt 提交事件），前端据此
 * 给输入框上色（颜色是渲染层的事，这里只答形态）。
 */
export interface CommandInputMode {
  /** 形态。`bash` = 宿主本地 shell 模式（claude 输入框在此时变品红）。 */
  readonly kind: 'slash' | 'bash';
  /** 触发符：trim 后以此开头即该形态。 */
  readonly sigil: string;
  /** 触发符后必须紧跟命令名（`/name`）才算；bash 模式是整行命令行，不要求。 */
  readonly named: boolean;
}

/** 这段输入命中哪种命令形态（触发符表归 harness）；null = 普通 prompt。 */
export function commandModeAt(
  text: string,
  modes: readonly CommandInputMode[],
): CommandInputMode | null {
  const t = text.trim();
  for (const mode of modes) {
    if (!t.startsWith(mode.sigil)) continue;
    if (mode.named && !/^[A-Za-z][A-Za-z0-9:_-]*(\s|$)/.test(t.slice(mode.sigil.length))) continue;
    return mode;
  }
  return null;
}

/** 转录里的一条命令执行记录（内建命令不发 hook 事件，只有转录记着）。 */
export interface CommandExecution {
  name: string;
  args: string;
  /** 执行时刻（ISO UTC）。 */
  at: string;
  /** 宿主回显的输出原文；命令没有输出就省略。 */
  output?: string;
  /**
   * 触发符（缺省 `/`）：web 据此拼展示原文（`${sigil}${name} ${args}`）并给气泡
   * 染色——claude 的 bash 模式（`!cmd`）转录记的是 `<bash-input>`，name = 命令行
   * 原文、sigil = `!`，气泡与输入框的 bash 形态同色（品红）。
   */
  sigil?: '/' | '!';
}

/**
 * 命令面：聊天窗口 `/` 的候选清单 + 命令执行的返显。
 * `executions` 答 null = 该 harness 的转录不记命令执行（前端如实说明，不空转）。
 */
export interface CommandsSurface {
  readonly harness: Harness;
  /** 输入框的命令形态表（触发符 + 形态）；空表 = 该 harness 没有命令形态。 */
  readonly inputModes: readonly CommandInputMode[];
  /** 该会话此刻可用的命令（项目级命令按项目路径现扫；`homedir` 缺省 = 本机家目录）。 */
  list(req: { projectPath: string; homedir?: string }): Promise<HarnessCommand[]>;
  /** 转录里的命令执行（时间序）；读不到（无转录 / 路径未知 / 半路出错）→ null（不猜）。 */
  executions(transcriptPath: string | null): Promise<CommandExecution[] | null>;
}

/**
 * 安装形态检查面（init 环境备置消费）：答「这台机器上该 harness 的多副面孔是否
 * 互相打架」。有桌面端 + CLI 双形态的 harness（codex）在此声明冲突判据与修法；
 * 单形态 harness（claude）不补槽——没有冲突可言，调用方按槽缺席跳过。
 */
export interface ProvisionCheck {
  /** 桌面端（GUI app）是否在本机。 */
  desktopApp: boolean;
  /** 共享后台（daemon 包）是否在本机。 */
  daemonPackage: boolean;
  /** 检出的冲突（英文原文，i18n 由调用方包一层）。 */
  warnings: readonly string[];
  /** 每条冲突对应的官方修法命令。 */
  hints: readonly string[];
}

export interface ProvisionSurface {
  readonly harness: Harness;
  /** 多形态冲突检查；缺席 = 单形态无冲突。 */
  check?(bin: string): Promise<ProvisionCheck>;
  /** init 预写文件夹信任；缺席 = 该 harness 无需预写。 */
  prewriteTrust?(projectPath: string): Promise<void>;
}

/**
 * 会话存活面：答「这个 harness 的会话进程还活着吗」。判据是 harness 专属知识
 * （claude = `~/.claude/sessions/<pid>.json` 注册表 + kill 0；codex = thread-writer-locks
 * 独占锁），server 不自拼。探测是异步批量（codex 的锁探针要 spawn PowerShell），
 * 消费方要同步 map——由装配层缓存（见 server 的 liveness 装配助手）。
 */
export interface LivenessSurface {
  readonly harness: Harness;
  /**
   * 批量探测给定会话的存活。只输出**判得动**的条目（判不动的会话不进 map，
   * 上游把「查不到」当未知，不许误判死）；`ids` 缺省 = 全量。
   */
  alive(ids?: readonly string[]): Promise<Map<string, boolean>>;
  /**
   * 同步快照（可选）：探测零 spawn 的面（claude = 注册表 + kill 0）直接现算，
   * 合并装配按此逐拍取新鲜值；未声明 = 探测有开销（codex 锁探针 spawn），
   * 由装配层缓存（周期刷新）。
   */
  aliveSync?(ids?: readonly string[]): Map<string, boolean>;
  /**
   * 同一会话的活实例清单（可选）：Web 终端 PTY 与外部终端 `--resume` 会同时打开
   * 同一会话，两个进程写同一份转录——消费方据此告警与防双开。只输出**真活着**
   * 的 pid，**按起进程时刻升序（先来在前）**——防双开闸的新实例挤掉旧实例按
   * 此序取最老者；缺时间戳的实例排最前。未声明 = 本 harness 没有「同会话多
   * 实例」这个概念（不判）。
   */
  instances?(ids?: readonly string[]): Map<string, number[]>;
  /**
   * 从 hook 旁路上报的 env 提取该会话自己的进程 pid（claude = `CLAUDE_PID`）；
   * 缺省 = 该 harness 无此概念（认不出 = null，调用方一律不下手）。
   */
  pidOfEnv?(env: Readonly<Record<string, string>>): number | null;
}

/** 一次对话回退（宿主 rewind）：退掉的区间 = `[boundaryAt, at)`。 */
export interface RewindMark {
  /**
   * 回退后第一条新 prompt 的时刻（ISO，**不含**）——该时刻起是新分支，
   * 晚于它的气泡不属于被退掉的那段。
   */
  at: string;
  /**
   * 被退掉的第一条 prompt 的时刻（ISO，**含**）；null = 从会话开头退起。
   */
  boundaryAt: string | null;
}

/** 确认屏上的一个选项（宿主真实渲染的那份；weave 不自己编档位）。 */
export interface RewindPickerOption {
  /** 屏上原样的选项文案（`Restore conversation` / `Summarize from here` …）。 */
  label: string;
  /** 宿主此刻把焦点放在这一项上。 */
  selected: boolean;
  /** 「什么都不做」那一项（`Never mind`）：等于取消，前端不摆。 */
  cancel: boolean;
}

/** 回退面板里的一条（索引是**列表绝对索引**，含被窗口裁掉的条目）。 */
export interface RewindPickerItem {
  index: number;
  /** 可回退到的消息原文；null = 不是消息行（`(current)` / 前会话行 / 认不出的行）。 */
  text: string | null;
  /** 焦点指针落在这条上（屏上可读；选完先核对再回车）。 */
  focused: boolean;
}

/** 回退面板当前一屏（可视窗口）。 */
export interface RewindPickerView {
  items: RewindPickerItem[];
  /** 窗口上方被裁掉的条数（屏上 `↑ N more`）。 */
  moreAbove: number;
  /** 窗口下方被裁掉的条数。 */
  moreBelow: number;
  /**
   * 列表里有没有「前会话行」（`/resume … (previous session)`，`--resume` 首屏才有）。
   * 它不属于当前转录 ⇒ 该行没法用转录对账，调用方据此回落读屏数据。
   */
  previousSession: boolean;
}

/**
 * `/rewind` 交互面板的宿主文法：怎么开、屏上长什么样、键怎么打。
 * 面板是宿主 TUI 的模态界面，weave 只能读屏 + 打键——故「屏文」「键字节」
 * 都是 harness 知识，server 只跑「打开 → 读屏 → 按索引打键 → 在宿主给的选项里选一项」的循环。
 */
export interface RewindPickerSpec {
  /** 唤醒面板的命令原文（server 经层② 打进输入框并提交）。 */
  openCommand: string;
  /**
   * 「面板此刻开着」的屏上锚（开面板失败时用它区分「面板开着但不认识」与「命令没生效」）。
   * 用面板标题这类**转录里不会出现**的行，别拿头行句子——那半句在对话正文里也有。
   */
  listHeader: RegExp;
  /** 解析列表屏；不是列表屏 → null。 */
  parseList(screen: string): RewindPickerView | null;
  /**
   * 确认屏的选项表（宿主渲染的编号行 + `❯` 焦点）；不是确认屏 → null。
   * **选项只能从屏上读**：同一会话不同消息能退的东西不一样（有的消息挂了文件改动、
   * 有的没有），列表头猜不出来。
   */
  parseConfirm(screen: string): RewindPickerOption[] | null;
  /** 确认屏里回显的「被选中那条消息」原文（核对落点；取不到 → null）。 */
  confirmPrompt?(screen: string): string | null;
  /** 屏上输入框里未发送的内容（`''` = 空，读不到 = null）——命令只能从空输入框敲。 */
  pendingInputOf?(screen: string): string | null;
  /** 屏上有没有「正在跑回合」的证据（此时敲命令会被当普通消息排队）。 */
  busyOf?(screen: string): boolean;
  /** 面板开着但没有任何可回退点（空面板也是面板：要按 Esc 关掉，不能当没开）。 */
  emptyOf?(screen: string): boolean;
  /** 键字节（含 Kitty 键盘协议编码；`clearInput` = 清空当前输入行的控制字节）。 */
  keys: { up: string; down: string; accept: string; cancel: string; clearInput: string };
}

/**
 * 对话回退面：宿主的 rewind（claude = Esc Esc / `/rewind`，退回代码与/或对话）
 * 在转录里留下的痕迹归 harness 解析，server 只把「哪些气泡被回退了」交给前端
 * 置灰展示。缺这个槽 = 该 harness 的回退不可观测（前端不摆「已回退」标记）。
 */
export interface RewindSurface {
  /**
   * 该会话的全部回退（时间序）；读不到（无转录 / 路径未知 / 半路出错）→
   * null（不猜）。没有回退 = 空数组。
   */
  sessionRewinds(req: {
    sessionId: string;
    /** 转录路径（server 的探针答，宿主不自己拼目录）；null = 不知道在哪。 */
    transcriptPath: string | null;
  }): Promise<RewindMark[] | null>;
  /** 回退面板文法；缺位 = 该 harness 的回退只能人工在 TUI 里做（前端不摆入口）。 */
  picker?: RewindPickerSpec;
  /**
   * **当前分支**上可回退的用户 prompt（转录驱动，列表内容与索引的唯一真源）。
   * 顺序 = 宿主面板顺序（旧→新），`index` = 面板列表绝对索引（`(current)` 不在此列）。
   * 读不到 / 轮次表有缺档 → null（调用方回落读屏，并把结果当不可信）。
   */
  sessionRewindPoints?(req: {
    sessionId: string;
    transcriptPath: string | null;
  }): Promise<RewindPoint[] | null>;
  /**
   * 执行回退（无面板通道：回退点带执行键时 server 直接调，不走读屏打键）。
   * codex = app-server `thread/revert`（只裁持久对话历史、不回退本地文件）；
   * claude = `claude --bg --resume <id> --resume-session-at <uuid>`（原地回退保
   * 原 id、上下文回退不裁转录，新回合的 parentUuid 链回指 = TUI rewind 同构痕迹；
   * 只做会话回退，无 code 档——文件回退仍走 `picker` 面板）。
   * 缺位 = 该 harness 只能走 `picker` 面板驱动。失败抛错（调用方如实回报，
   * 回退不可逆、绝不静默半途）。
   */
  revert?(req: { sessionId: string; point: RewindPoint }): Promise<void>;
}

/** 一个可回退点（面板里的一行消息）。 */
export interface RewindPoint {
  /** 面板列表绝对索引（0-based，与宿主 `(current)` 之前的位置一致）。 */
  index: number;
  /** 该条用户 prompt 的全文（屏上只会按宽度截断显示）。 */
  text: string;
  /** 转录时刻（ISO）。 */
  at: string;
  /**
   * 执行键（`revert` 直退通道的入参）。形状归 harness——codex = rollout 的
   * turn_id，claude = 转录链行的消息 uuid（宿主 `--resume-session-at` 吃它）；
   * server/web 当不透明字符串、从不反解。
   */
  turnId?: string;
}

/**
 * 会话标题读写面：宿主侧**用户自定义名**（codex = thread name，落 session_index
 * 与 sqlite threads.name）的读写通道。读 = 宿主持久层 diff 采纳（TUI 改名反显
 * 前端）；写 = 官方 RPC（thread/name/set，前端改名进宿主）。claude 只挂读半边
 * ——名字写走 hook session_title 双向管线（本面无 setSessionTitle），读则补
 * 注册表里的派生默认名（hook 从不上报 `session_title` 的会话也能有名字）。
 */
export interface SessionTitleSurface {
  readonly harness: Harness;
  /** 宿主侧当前名（自定义或宿主派生）；无名/无文件返回 null（宿主清除名字时置空串 → null）。 */
  sessionTitleOf(sessionId: string): Promise<string | null>;
  /** 批量读（列表一次取一批名）：只输出有名字的会话；缺位 = 逐条调 sessionTitleOf。 */
  sessionTitlesOf?(sessionIds: readonly string[]): Promise<Map<string, string>>;
  /** 当前名的记账来源（宿主 `nameSource`）：`user`/`hook` = 用户意志已落盘（权威，
   *  压过 hook 上报的滞后内存名）；`derived`/null = 宿主派生或未记账。缺位 = 该
   *  harness 不区分来源。 */
  titleSourceOf?(sessionId: string): Promise<string | null>;
  /** 经官方通道写宿主侧名字；trim 后空串抛错，宿主拒绝/超时/协议不认识抛错。
   *  缺位 = 该 harness 的写另有通道（claude = hook 回执 pending）。 */
  setSessionTitle?(sessionId: string, name: string): Promise<void>;
}

/**
 * 项目记忆文件面（编排记忆出口的写入端）：harness 专属的「这个 harness 的
 * 会话开工时读哪个项目文件」知识——claude = CLAUDE.local.md（私有备注）、
 * codex = AGENTS.md（惯例入库）。文件身份、认领区块文法、滑动窗口都归本面，
 * server 只传语义参数（项目路径 + 判决文本）。每项目各一份，跟项目的 harness
 * 接入集合走（superagent 仓不是写入落点，只是示例编排的家）。
 */
export interface MemorySinkSurface {
  readonly harness: Harness;
  /**
   * 往项目记忆文件的认领区块追加一条机器判决：区块外用户内容字节不动，
   * 区块内按滑动窗口裁旧。落点文件随行返回（画布/日志显示）。
   */
  appendVerdict(req: {
    projectPath: string;
    text: string;
  }): Promise<{ ok: true; file: string } | { ok: false; error: string }>;
}

/**
 * 认证态探测面（首装引导消费）：答「这台机器上该 harness 的宿主认证好没有」。
 * 判据是 harness 专属知识（落盘键 / 凭据库 / env），server 不自拼；探测必须
 * 轻量（引导卡每次挂载都问），不许起宿主进程。`state` 只有三档——`'ok'` =
 * 已认证可起会话、`'none'` = 未认证（`reason` 给引导文案的依据）、`'unknown'`
 * = 探不到（不猜）。harness 专属细分态（如 agy 的网关/key/OAuth）走 `detail`
 * 自由字符串，web 只透传展示不解析。
 */
export interface AuthProbeSurface {
  readonly harness: Harness;
  /** 官方登录命令（如 codex 的 `codex login`）；缺省 = 起宿主按提示登录。 */
  readonly loginCommand?: string;
  probe(ctx: { homedir: string }): Promise<{
    state: 'ok' | 'none' | 'unknown';
    /** 细分态（harness 自由词表，web 只透传）。 */
    detail?: string;
    /** 未认证时的引导依据（英文原文，i18n 由调用方包一层）。 */
    reason?: string;
    /** ok 走的是自定义网关而非官方登录（web 据此区分「已登录」与「网关认证」）。 */
    viaGateway?: boolean;
  }>;
  /**
   * 官方路活检测（配置页展开「官方登录」时消费）：官方端点真发一枪（可达性）
   * + 官方凭据落盘判据（认证）。缺席 = web 不出这两行。
   */
  checkOfficial?(ctx: { homedir: string }): Promise<{ reachable: boolean; authenticated: boolean }>;
  /**
   * 网关路活检测（配置页展开「自定义网关」且已激活时消费）：网关真发一枪
   * （可达性）+ 凭该网关拉模型列表能成（认证通过）。缺席 = web 不出这两行。
   */
  checkGateway?(ctx: { homedir: string }): Promise<{ reachable: boolean; authenticated: boolean }>;
}


export interface ActivityAgentRow {
  agentId: string;
  agentType?: string;
  description?: string;
  status: 'running' | 'completed';
  /** 子 agent 独立转录绝对路径（详情端点的白名单锚点）；null = 不知道在哪。 */
  transcriptPath: string | null;
  startedAt: string | null;
  /** 转录最后写入时刻：事件账缺账时 server 用它判静默期（久未动 = 已结束）。 */
  updatedAt?: string | null;
}

export interface ActivityTaskRow {
  id: string;
  subject: string;
  activeForm?: string;
  status: string;
  blocks: string[];
  blockedBy: string[];
}

export interface ActivityShellRow {
  taskId: string;
  command?: string;
  description?: string;
  status: string;
  /** 输出文件绝对路径；null = 没找到（tmp 扫描与事件提取都落空）。 */
  outputPath: string | null;
}

/** 会话内定时任务（hook `session_crons` 快照；宿主 2.1.319 schema 实测恒 4 键）。 */
export interface ActivityCronRow {
  id: string;
  /** cron 表达式原样（5 段）。 */
  schedule: string;
  recurring: boolean;
  /** 到点投给会话的正文（宿主已截到 1000 字符）。 */
  prompt: string;
  /** durable = 项目 `.claude/scheduled_tasks.json` 文件面；session = 会话内存（hook 快照）。 */
  source: 'session' | 'durable';
}

/** `claude --bg` 后台会话（`~/.claude/jobs/<8hex>/state.json`，宿主自维护全状态）。 */
export interface ActivityBackgroundSessionRow {
  jobId: string;
  name: string | null;
  /** 实测五态：working/idle/done/failed/stopped——原样透传不译。 */
  state: string;
  detail: string | null;
  tempo: string | null;
  /** inFlight 折叠。 */
  pending: { tasks: number; queued: number };
  /** claude 会话 UUID：与 weave 会话行同源，关联钩子。 */
  sessionId: string | null;
  /** 归属过滤键（cwd 前缀判项目）。 */
  cwd: string | null;
  startedAt: string | null;
  updatedAt: string | null;
}

/** Workflow 单个阶段（journal.jsonl 的 started/result 事件归组；phase 宿主权威）。 */
export interface ActivityWorkflowPhase {
  name: string;
  /** 该阶段的子 agent（label = journal started 的 label，截断；status 按 result 事件配对）。 */
  agents: Array<{
    agentId: string;
    label: string;
    status: 'running' | 'completed';
  }>;
}

/** Workflow 工具编排运行：磁盘面 = `<subagents>/workflows/<runId>/`（journal + agent metas，
 *  phase 结构宿主权威）；快照面 = background_tasks 的 type:'workflow' 条目（status 权威）。 */
export interface ActivityWorkflowRow {
  runId: string;
  name?: string;
  status: string;
  description?: string;
  /** 磁盘面解析出的阶段结构（快照-only 行没有——如实缺席）。 */
  phases?: ActivityWorkflowPhase[];
  /** 起止时刻（磁盘面：journal 目录首/末文件 mtime——journal 事件本身无时间戳）。 */
  startedAt?: string;
  updatedAt?: string;
}

/** 宿主原生 SendMessage 工具调用（跨会话消息流水；append-only）。 */
export interface ActivityMessageRow {
  direction: 'out' | 'in';
  /** out = 收件人；in = 发送方名字（cross-session-message 的 from-name）。 */
  peer: string;
  summary?: string;
  /** 正文首行预览（out 的 message 首行 / in 的包裹内正文首行）。 */
  preview?: string;
  /** 完整正文（popup 查看用；4k 上限裁尾）。 */
  body?: string;
  ok: boolean | null;
  at: string;
}

export interface ActivitySnapshot {
  agents: ActivityAgentRow[];
  /** 当前存在的任务清单（宿主清空目录后文件没了 ⇒ null，不再从事件账重建）。 */
  tasks: ActivityTaskRow[] | null;
  shells: ActivityShellRow[];
  /** 四类扩展全部可空：null = 该 harness 不报/本会话没有（不摆空壳）。 */
  crons?: ActivityCronRow[] | null;
  backgroundSessions?: ActivityBackgroundSessionRow[] | null;
  workflows?: ActivityWorkflowRow[] | null;
  messages?: ActivityMessageRow[] | null;
}

/** 会话活动的七个类（面板分组固定序）。 */
export type ActivityKind =
  | 'agents'
  | 'tasks'
  | 'shells'
  | 'crons'
  | 'backgroundSessions'
  | 'workflows'
  | 'messages';

export interface ActivitySurface {
  /**
   * 本 harness 声明支持的活动类（面板分组与端点合账按它过滤——**不同 harness
   * 支持范围不一样，不与 claude 对齐**）：未声明的类 server 不合账不下发、web
   * 不摆分组。claude = 全七类；shells/messages 两类是 server 事件账
   * （frameFacts 协议扩展）喂的，声明它们的前提是事件面也建了。
   */
  kinds: readonly ActivityKind[];
  /** 文件面快照：subagents 目录 + tasks 目录（shell 归 server 账本合入）。 */
  sessionActivity(req: {
    sessionId: string;
    /** 主转录路径（server 的探针答，宿主不自己拼目录）；null = 不知道在哪。 */
    transcriptPath: string | null;
    /** 项目根（scheduled_tasks.json 等项目级文件的定位源；server 查库得出，绝不收前端路径）。 */
    projectPath?: string;
  }): Promise<
    Pick<ActivitySnapshot, 'agents' | 'tasks' | 'crons' | 'backgroundSessions' | 'workflows'> | null
  >;
  /**
   * 子 agent 独立转录的 assistant 正文段（增量）：offset = 上次读到的字节位，
   * 返回 nextOffset 供续读。transcriptPath 必须是 subagents/ 下的文件（调用方
   * 先过 `subagentsDirOf` 白名单），null = 文件不在。
   */
  agentTranscript(req: {
    transcriptPath: string;
    offset?: number;
  }): Promise<{ segs: NarrationText[]; nextOffset: number | null } | null>;
  /**
   * 后台 shell 输出尾部。路径**只从盘上找**（`<tmp>/claude/<cwdSlug>/<会话id>/tasks/<taskId>.output`
   * 扫描；resume 换过会话 id 的目录段 ≠ 现会话 id，实测 84ac7ff3 vs 6e3e6094
   * ——绝不由会话 id 拼路径），白名单 = 命中文件必须落在该扫描目录内。
   */
  shellOutput(req: {
    taskId: string;
    cwd: string | null;
    sessionId: string;
    bytes?: number;
  }): Promise<{ text: string; truncated: boolean } | null>;
  /** 子 agent 转录目录（详情端点白名单判据用）；null = 主转录路径未知。 */
  subagentsDirOf(transcriptPath: string | null): string | null;
  /**
   * 活动面轻指纹（后台会话等文件面状态变化不产生 hook 事件）：值变即触发
   * 前端重拉 /activity 合账。缺省 = 无文件面指纹。
   */
  stamp?(): string;
}

/**
 * 转录探测面（非能力槽）：会话转录尾部的宿主事实（中断标记 / 模型 / 模式 /
 * 档位 / 上下文占用 / 最后输出）与事件账的档位兜底。各 harness 实现自己的
 * 转录文法；server 只读不解析。缺席的字段 = 该 harness 无此事实。
 */
export interface TranscriptProbeSurface {
  readonly harness: Harness;
  interruptMarkerAt?(tail: string): number | null;
  interruptMarkerEndsTail?(tail: string): boolean;
  modelAt?(tail: string): string | null;
  modeAt?(tail: string): string | null;
  effortAt?(tail: string): { level: string; at: string | null } | null;
  contextTokensAt?(tail: string): number | null;
  lastAssistantOutputAt?(tail: string): { at: string; outputTokens: number } | null;
  /** 从事件原始载荷的模型字段析出档位（agy：模型 slug 尾段）；缺省 = 无兜底。 */
  effortFromModelName?(model: unknown): string | null;
}

/** 单个 harness 的驱动：id/displayName 必填，能力槽按批次补齐。 */
export interface HarnessDriver {
  id: Harness;
  displayName: string;
  capabilities: readonly HarnessCapability[];
  init?: InitTemplateClass;
  events?: EventSource;
  assets?: AssetSurface;
  resume?: ResumeCommandSpec;
  detect?: Detector;
  plugins?: PluginSurface;
  pluginState?: PluginStateSurface;
  messaging?: MessagingSurface;
  questions?: BlockingPromptSpec;
  capture?: CaptureSurface;
  statusline?: StatuslineSurface;
  logs?: LogSource;
  config?: ConfigSurface;
  edits?: EditsSurface;
  images?: ImagesSurface;
  promptOrigins?: PromptOriginsSurface;
  narration?: NarrationSurface;
  commands?: CommandsSurface;
  provision?: ProvisionSurface;
  liveness?: LivenessSurface;
  rewind?: RewindSurface;
  activity?: ActivitySurface;
  usage?: UsageSurface;
  widgets?: WidgetsSurface;
  /** 不入 capabilities 清单——无 web 面，消费点仅 server 两处（dispatcher diff 采纳 / PATCH rename RPC）。 */
  titles?: SessionTitleSurface;
  /** 不入 capabilities 清单——无 web 面，消费点仅编排引擎的记忆出口（memory-exit 分发）。 */
  memorySink?: MemorySinkSurface;
  /** 认证态探测（首装引导消费）；缺席 = 该 harness 无认证闸（引导卡不显示认证行）。 */
  authProbe?: AuthProbeSurface;
  /** 转录探测面（非能力槽）；缺席 = 该 harness 无转录事实探测。 */
  transcriptProbe?: TranscriptProbeSurface;
}

/**
 * 能力槽注册表：先到先得（同 id 重复注册抛错，对齐插件先加载者胜）；
 * `register` 返回 disposer 恢复注册前快照（cordis effect 语义）。
 */
export class HarnessRegistry {
  private readonly drivers = new Map<Harness, HarnessDriver>();

  /** 注册驱动；重复 id 抛错。disposer 幂等，只移除自己注册的那份（不误删后继同 id 注册）。 */
  register(driver: HarnessDriver): () => void {
    if (this.drivers.has(driver.id)) {
      throw new Error(`harness driver already registered: ${driver.id}`);
    }
    this.drivers.set(driver.id, driver);
    let disposed = false;
    return () => {
      if (disposed) return;
      disposed = true;
      if (this.drivers.get(driver.id) === driver) this.drivers.delete(driver.id);
    };
  }

  /** 按 id 取驱动，缺失返回 undefined。 */
  get(id: Harness): HarnessDriver | undefined {
    return this.drivers.get(id);
  }

  /** 全部驱动（注册顺序的快照数组）。 */
  all(): HarnessDriver[] {
    return [...this.drivers.values()];
  }

  /** 声明了该能力的驱动（按注册顺序）。 */
  byCapability(capability: HarnessCapability): HarnessDriver[] {
    return this.all().filter((d) => d.capabilities.includes(capability));
  }

  /** 取某 harness 的 init 槽类型；未注册或未补槽返回 undefined。 */
  initFor(id: Harness): InitTemplateClass | undefined {
    return this.drivers.get(id)?.init;
  }

  /** 按 id 移除驱动；返回是否存在。 */
  unregister(id: Harness): boolean {
    return this.drivers.delete(id);
  }
}

/** driver 是否声明拥有该能力。 */
export function supports(driver: HarnessDriver, capability: HarnessCapability): boolean {
  return driver.capabilities.includes(capability);
}
