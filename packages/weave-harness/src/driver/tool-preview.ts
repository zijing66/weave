/**
 * 工具调用展示面（非能力槽）：harness 把工具事件的宿主专有字段解析成
 * 抽象展示模型，server 随事件行下发，web 只按模型渲染、不认工具名/键形。
 */

export interface ToolPreviewField {
  label: string;
  value: string;
}

export interface ToolPreviewDiff {
  before: string;
  after: string;
}

/** 一条工具调用的抽象展示模型。 */
export interface ToolPreview {
  /** 工具名（原样展示）。 */
  name: string;
  /** 单行摘要（工具名 + 关键参数）；文本导出/事件链/滚动带共用。 */
  summary: string;
  /** 核心参数（skill 名 / 文件路径 / pattern / URL / query / description）。 */
  primary?: string;
  /** 补充说明（args / prompt / description / 问题正文）。 */
  secondary?: string;
  /** 多行输入正文（命令、计划、prompt、Notebook 代码）。 */
  body?: string;
  /** 附加键值参数（offset / limit / path / glob / 选项等）。 */
  fields?: ToolPreviewField[];
  /** 工具结果或报错（PostToolUse / PostToolUseFailure）。 */
  result?: string;
  /** 改动对（Edit/MultiEdit/Write）：气泡里摆 diff。 */
  diff?: ToolPreviewDiff;
  /** 该调用是否意味着打开实时预览（computer-use / Playwright 一类）。 */
  opensPreview?: boolean;
}

/** 归一化工具事件输入（与 server NormalizedHookPayload 结构兼容）。 */
export interface ToolPreviewInput {
  eventType: string;
  toolName: string | null;
  toolInput: unknown;
  toolResponse: unknown;
  raw: unknown;
}

export interface ToolPreviewSurface {
  /** 解析工具事件为抽象模型；非工具事件/无工具名/不支持 → null。 */
  toolPreviewOf(event: ToolPreviewInput): ToolPreview | null;
}
