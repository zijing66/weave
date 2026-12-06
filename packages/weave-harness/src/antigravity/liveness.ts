import { statSync } from 'node:fs';
import path from 'node:path';
import type { LivenessSurface } from '../driver.js';
import { agyHome } from './home.js';

/**
 * agy 会话存活判定。agy 没有进程注册表或锁文件（官方未文档化；同会话双开只有
 * TUI 内的 advisory banner），可判的只有**weave 自己 spawn 的实例**——由 server
 * 的 spawn 回执记 pid、走 kill 0（零 spawn、同步）。外部终端起的会话判不动：
 * 不进 map（当未知），绝不误判死。
 *
 * 辅助信号（transcript mtime 新鲜度）不作存活判据——写完一轮后长时间空闲的活
 * 会话会被误判死；只供 server 侧「静默期」类启发式（非本面职责）。
 */

/** transcript 目录（会话 id = 目录名）；存在性只作诊断，不作存活。 */
export function agyBrainDirOf(sessionId: string, home?: string): string {
  return path.join(agyHome(home), 'brain', sessionId);
}

/** transcript 最近写入时刻；读不到 = null（不猜）。 */
export function agyTranscriptMtimeOf(sessionId: string, home?: string): number | null {
  try {
    return statSync(path.join(agyBrainDirOf(sessionId, home), '.system_generated', 'logs', 'transcript.jsonl')).mtimeMs;
  } catch {
    return null;
  }
}

/**
 * agy 的存活面：**查无登记 = 未知**（不输出）——weave spawn 记的 pid 由 server
 * 侧持有（`kill 0` 同步判），本面只提供 transcript 辅助读。v1 不实现 `alive`
 * 的批量探测（没有可 spawn 的判据）；server 装配层对「查不到」的会话一律当未知。
 */
export const ANTIGRAVITY_LIVENESS: LivenessSurface = {
  harness: 'antigravity',
  async alive(ids) {
    // 无可靠判据：恒回空图（全不判）。外部会话的「未知」比误判死正确。
    void ids;
    return new Map();
  },
};
