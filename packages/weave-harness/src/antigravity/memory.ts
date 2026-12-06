import type { MemorySinkSurface } from '../driver.js';
import { createClaimBlockMemorySink } from '../shared/memory-sink.js';

/**
 * agy 的项目记忆文件 = `AGENTS.md`（HARNESS_INSTRUCTION_FILES 同名——agy 兼容
 * 读它，且与 codex 撞名时 instruction-link 本就链到同一实体，双 harness 项目
 * 写一次两边都见）。认领区块滑动窗口裁旧；区块外用户内容字节不动。
 */
export const ANTIGRAVITY_MEMORY: MemorySinkSurface = createClaimBlockMemorySink(
  'antigravity',
  'AGENTS.md',
  {
    start: '<!-- weave:verdicts:start -->',
    end: '<!-- weave:verdicts:end -->',
    header:
      '<!-- Machine-maintained by weave orchestration; entries inside this block are trimmed automatically. -->',
    maxEntries: 20,
  },
);
