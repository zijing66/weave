/**
 * capture / logs 面：hook 声明采集、事件源与拉取式日志源
 */

import type { Harness } from '@weavecode/core';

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
  /** 项目档采集是否可用（claude 项目 settings；缺省 false = 只有 user 档）。 */
  readonly supportsProjectCapture?: boolean;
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
  /** 宿主 hooks 信任态（只读；true/false/null=未知；无信任闸的 harness 不实现）。 */
  readHooksTrust?(deps?: CaptureDeps): Promise<boolean | null>;
}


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
