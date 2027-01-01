/**
 * titles / memorySink / authProbe / transcriptProbe / sessionModels 面
 */

import type { Harness } from '@weavecode/core';
import type { ModelAliasTarget } from '../claude/model-aliases.js';

/**
 * 会话模型目录面（非能力槽）：宿主 `/model` 此刻认的模型清单，连同各模型可调的
 * 思考强度档位。静态别名表（core `modelNames`）答不了的那部分 harness 挂本面
 * （目录随网关 / 宿主版本变）；清单项的 alias = `/model` 收的模型 ID，actual =
 * 宿主的展示名。null = 取不到（宿主未装 / 起不来 / 超时）。
 */
export interface SessionModelsSurface {
  readonly harness: Harness;
  list(ctx: { homedir: string }): Promise<ModelAliasTarget[] | null>;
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
  /**
   * 事件模式与转录模式合成展示模式（缺省 = 事件优先、转录兜底）。harness 若能从
   * 转录拿到比事件更准的档位（codex：事件 permission_mode 只有 default /
   * bypassPermissions，转录带 permission_profile + approval_policy），由此改写优先级。
   */
  resolveMode?(eventMode: string | null, transcriptMode: string | null): string | null;
  effortAt?(tail: string): { level: string; at: string | null } | null;
  contextTokensAt?(tail: string): number | null;
  contextWindowAt?(tail: string): number | null;
  lastAssistantOutputAt?(tail: string): { at: string; outputTokens: number } | null;
  /** 从事件原始载荷的模型字段析出档位（agy：模型 slug 尾段）；缺省 = 无兜底。 */
  effortFromModelName?(model: unknown): string | null;
  /** 一行转录 → 对白正文（仅 user/assistant 文本；工具调用/结果/thinking/系统行返回 null）。 */
  conversationTextOfLine?(line: string): string | null;
  /** 对话行预筛（PCRE 正回顾，rg -P 用）：匹配可能承载对白正文的行，避免巨量工具行进输出。 */
  conversationLineFilter?(): string;
}
