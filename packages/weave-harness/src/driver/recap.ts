import type { Harness } from '@weavecode/core';

/** 会话最近一条 recap（宿主生成的一句话回顾，不是逐轮总结）。 */
export interface SessionRecap {
  /** 生成时刻（ISO UTC）；宿主没带 → null。 */
  at: string | null;
  text: string;
  /** 转录行标识（claude = 行 uuid）；宿主没带 → 缺省。 */
  uuid?: string;
}

/**
 * 会话 recap 面：宿主自动生成的会话回顾（如 claude 的 away_summary）。
 * 只取**最近一条**；无该面 / 读不到 → null（不猜）。
 */
export interface RecapSurface {
  readonly harness: Harness;
  sessionRecap(req: {
    sessionId: string;
    /** 转录路径（server 的探针答，宿主不自己拼目录）；null = 不知道在哪。 */
    transcriptPath: string | null;
  }): Promise<SessionRecap | null>;
  /** 增量监视行文法（可选）：喂一行转录原文，认出一条 recap；缺省 = 无实时推送。 */
  lineParser?(line: string): SessionRecap | null;
}
