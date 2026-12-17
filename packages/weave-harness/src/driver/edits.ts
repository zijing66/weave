/**
 * edits / usage 面
 */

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
