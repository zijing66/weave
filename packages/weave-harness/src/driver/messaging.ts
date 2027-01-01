/**
 * messaging / questions / attach / pathRefs / sideQuestion / promptInbox / queuedPrompt 面
 */

import type { Harness } from '@weavecode/core';
import type { ResumeCommandSpec, ForkExtractSpec } from './resume.js';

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

/** 引用的路径基准：项目相对（缺省）或绝对路径。 */
export type PathRefBase = 'project' | 'absolute';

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
  /** 认不认绝对路径引用（false = 跨项目/绝对路径入口置灰）。 */
  readonly absolute: boolean;
  /** 贴进 prompt 的表达式；base 缺省 project（path 为项目相对路径）。 */
  expression(input: {
    path: string;
    kind: PathRefKind;
    lines?: PathRefLines;
    base?: PathRefBase;
  }): string;
  /**
   * `expression` 的逆运算：从一段**现成文本**里认出引用表达式（粘贴回填 /
   * 取回队列消息时把表达式还原成胶囊）。只认文法、不问存在——「这个路径真在
   * 项目里吗」是调用方拿文件索引判的，不归文法。
   */
  recognize(text: string, opts?: { base?: PathRefBase }): RecognizedRef[];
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
  /** 绝对模式返回 `'absolute'`；项目相对模式保持缺席。 */
  base?: PathRefBase;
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
