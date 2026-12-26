import type { Harness } from '@weavecode/core';
import { ANTIGRAVITY_DRIVER } from './antigravity/index.js';
import { CLAUDE_DRIVER } from './claude/index.js';
import { CODEX_DRIVER } from './codex/index.js';
import { HarnessRegistry, type HarnessDriver } from './driver.js';

/**
 * 运行时驱动总表——**加 harness = 这里加一行**（`satisfies` 穷尽，漏加即
 * 编译失败）；注册与消费皆由本表派生，不再手写 id 清单。
 *
 * init 槽不在此（init 实现半球留 cli，由 `weave-cli/src/init/wiring.ts`
 * unregister + 携带 init 重新注册）——但 init 的**生成期望态**在 harness
 * （`init/generated.ts`），daemon 的 init 文件漂移检测/自动同步直接调它，
 * 与 cli 落盘同一套生成器。
 */
export const HARNESS_DRIVERS = {
  claude: CLAUDE_DRIVER,
  codex: CODEX_DRIVER,
  antigravity: ANTIGRAVITY_DRIVER,
} satisfies Record<Harness, HarnessDriver>;

/** 注册表全量注册点：遍历驱动表（唯一装配样板出处）。 */
export function registerRuntimeDrivers(reg: HarnessRegistry): void {
  for (const driver of Object.values(HARNESS_DRIVERS)) reg.register(driver);
}

/** 新建注册表并灌入运行时驱动（消费方一行装配样板的唯一出处）。 */
export function createRuntimeRegistry(): HarnessRegistry {
  const reg = new HarnessRegistry();
  registerRuntimeDrivers(reg);
  return reg;
}

/** worker 线程等非注册表场景按 harness 静态取转录投影面（不实例化注册表）。 */
export function transcriptProjectorOf(harness: string): HarnessDriver['transcriptProjector'] {
  return (HARNESS_DRIVERS as Record<string, HarnessDriver | undefined>)[harness]?.transcriptProjector;
}
