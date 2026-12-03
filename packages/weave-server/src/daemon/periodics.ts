import type { OrchestrationEngine } from '../hooks/orchestration-engine.js';
import type { RpgGoalEngine } from '../rpg/goal-engine.js';
import { sweepDisplacedWebInstances } from './session-open.js';

/**
 * daemon 周期任务装配——两个入口共用（start.ts 生产 / dev-entry.ts 开发）。
 * 每加一个扩展点/定时器只在这里写一次：漏写一边就是 dev 模式静默缺功能
 * （dev-entry 曾静默漏掉整条 hook 管道，同因）。
 */
export interface DaemonPeriodics {
  stop(): void;
}

export function wireDaemonPeriodics(deps: {
  orchestrationEngine: Pick<OrchestrationEngine, 'cronTick'>;
  goalEngine: Pick<RpgGoalEngine, 'tick'>;
  displace: Parameters<typeof sweepDisplacedWebInstances>[0];
}): DaemonPeriodics {
  // 编排 cron：30s 一枪（同分钟只 fire 一次、跑着的跳过）。
  const cronTimer = setInterval(() => deps.orchestrationEngine.cronTick(), 30_000);
  cronTimer.unref();
  // 反向挤掉：用户手动在外部终端 --resume（宿主注册表登记了 pid）时，同一会话
  // 的 web PTY 实例让位——手动起的赢，不必等用户从 UI 关。
  const displaceTimer = setInterval(() => sweepDisplacedWebInstances(deps.displace), 15_000);
  displaceTimer.unref();
  // goal 驱动循环（G6 批4b）：回合账归 ingest 落库（重启可续），推进节拍随 cron
  // 同 30s 一枪（引擎内 90s 冷却自限频率；目标忙/判死不投，v1 不自动拉起）。
  const goalTimer = setInterval(() => deps.goalEngine.tick(), 30_000);
  goalTimer.unref();
  return {
    stop: (): void => {
      clearInterval(cronTimer);
      clearInterval(displaceTimer);
      clearInterval(goalTimer);
    },
  };
}
