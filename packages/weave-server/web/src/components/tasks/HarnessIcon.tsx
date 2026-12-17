import type { Harness } from '@weavecode/core/harness';
import { useHarnessCatalog } from '@/lib/harness-catalog';
import { visualOf } from '@/lib/harness-visuals';
import { cn } from '@/lib/utils';

/**
 * harness 图标：形状 / 配色 / 动效按 descriptor 的 styleToken 查本地展示表，
 * 未知 harness 回落通用 spinner。running = 动效（index.css harness-run-*；有
 * runningIcon 的走彩色卷闸门刷新）；非 running = 同形静态暗色。
 */
export function HarnessIcon({
  harness,
  running = false,
  className,
}: {
  harness?: Harness | null;
  running?: boolean;
  className?: string;
}) {
  const catalog = useHarnessCatalog();
  const visual = visualOf(catalog.get(harness)?.styleToken);
  if (running && visual.runningIcon) {
    const RunningIcon = visual.runningIcon;
    return (
      <span className={cn('relative inline-flex shrink-0', visual.runAnimation, className)}>
        <RunningIcon className="h-3.5 w-3.5 opacity-35" />
        <RunningIcon className="harness-shutter absolute inset-0 h-3.5 w-3.5" />
      </span>
    );
  }
  const Icon = visual.icon;
  return (
    <span className={cn('inline-flex shrink-0', running && visual.runAnimation, className)}>
      <Icon
        className={cn(
          'h-3.5 w-3.5',
          running ? cn(visual.iconRunning, visual.breatheAnimation) : visual.iconIdle,
        )}
      />
    </span>
  );
}
