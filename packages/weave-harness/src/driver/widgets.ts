/**
 * widgets / images / promptOrigins / narration 面
 */

import type { Harness } from '@weavecode/core';

/** MCP Apps 展示模式（SEP-1865：inline 默认，fullscreen / pip 可选）。 */
export type WidgetDisplayMode = 'inline' | 'fullscreen' | 'pip';

/** 一枚 MCP App widget 的宿主中立声明（SEP-1865 io.modelcontextprotocol/ui）。 */
export interface WidgetRef {
  /** ui:// scheme 的资源 URI。 */
  resourceUri: string;
  /** SEP-1865 工具可见域（缺省 model+app；View tools/call 要求含 app）。 */
  visibility: readonly ('model' | 'app')[];
  /** 宿主偏好的展示形态；宿主没给（claude 无此键）→ null（缺省 inline）。 */
  displayMode: WidgetDisplayMode | null;
  /** 卡片声明支持的展示模式（资源 _meta.ui.availableDisplayModes）；缺省未声明。 */
  availableDisplayModes?: readonly WidgetDisplayMode[];
}

/**
 * 转录/rollout 里一次 MCP 工具调用（时间序）。`widget` 是宿主结果里自带的
 * 触发证据（claude = 结果行 `mcpMeta._meta.ui.resourceUri`；codex = `mcpAppUi`），
 * null 表示结果未携带证据；标准绑定以 server 侧 tools/list 的工具定义为主。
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
 * 按需读一遍转录/rollout），不落库、不在 ingest 里扫。`widget` 非空表示载体
 * 结果携带了 App 证据（null = 普通 MCP 调用/未携带）；声明本体（resourceUri →
 * HTML）归 server 侧 daemon MCP client，本槽只答载体事实。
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
  /** origin 行的正文指纹：排队的补充消息会复用当前轮 promptId，必须再比正文
   *  才能把「定时任务回合里用户插话」与真正的定时任务 prompt 分开。 */
  promptDigest: string;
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
  /** 版本化事实库的稳定标识（游标/去重用；非 store 来源可缺席）。 */
  key?: string;
  seq?: number;
  generation?: number;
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
