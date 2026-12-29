/**
 * 输出产物面（非能力槽）：从会话转录增量提取可能产出的文档路径。
 * 识别归 harness（转录格式/工具调用知识），扩展名过滤与文件系统校验归 server。
 */

export interface ArtifactCandidate {
  /** 转录里出现的原始路径（绝对/相对/~/…，server 负责定基解析）。 */
  path: string;
  /** 事件时刻（ISO）；宿主未带 → null。 */
  at: string | null;
  /** write = 写入工具直接改文件；command = 命令/工具输出中的路径；mention = 回复/输出提及。 */
  kind: 'write' | 'command' | 'mention';
  toolName?: string;
  /** 来源片段（命令/输出/回复，截断由 harness 做）。 */
  snippet?: string;
}

export interface ArtifactsSurface {
  /** 从 byte offset 增量扫转录，只返回命中 extensions 的候选。 */
  sessionArtifacts(req: {
    sessionId: string;
    transcriptPath: string | null;
    offset?: number;
    tail?: string;
    extensions: readonly string[];
  }): Promise<{
    candidates: ArtifactCandidate[];
    nextOffset: number;
    nextTail?: string;
    reset: boolean;
  } | null>;
}
