/**
 * resume 面：会话启动/恢复与 fork 提炼规格
 */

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
  /** 无头 `args` 前的现算旗标（同 launchFlags，但用于 headless spawn）。缺省 = 不加。 */
  headlessFlags?(): Promise<string[]>;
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
